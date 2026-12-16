'use strict';

import roaring from 'roaring';
import fs from 'fs';
import path from 'path';
import debugInstance from 'debug';
const debug = debugInstance('canvas:synapsd:vector-index');
import * as lancedb from '@lancedb/lancedb';
import { Schema, Field, Float64, Int32, Utf8, Float32, FixedSizeList } from 'apache-arrow';

// Default version-retention window for optimize(): prune dataset versions older
// than 1 day (Lance's own default is 7). Env-overridable in hours.
const CLEANUP_RETENTION_HOURS = Math.max(0, Number(process.env.CANVAS_LANCE_RETENTION_HOURS) || 24);
function defaultCleanupCutoff() {
    return CLEANUP_RETENTION_HOURS > 0 ? new Date(Date.now() - CLEANUP_RETENTION_HOURS * 3600 * 1000) : null;
}

/**
 * One dense table per embedding space with a row per document chunk.
 * QueryEngine fuses document-level lexical results and dense rankings.
 *
 * Vectors are consumer/worker-provided floats. This class only stores and
 * searches them — it does not run the embedding model.
 */
export default class VectorIndex {

    #db = null;
    #table = null;
    #rootPath;
    #tableName;
    #dim;
    #model;
    #vectorBitmapKey;
    #readBarrier;
    #bitmapIndex;
    #annIndex;
    #dimMismatch = null; // { tableDim, configuredDim, rows } when init refused a non-empty table

    constructor(options = {}) {
        this.#rootPath = options.rootPath;
        this.#tableName = options.tableName || 'vec_text';
        this.#dim = options.dim || 384;
        // Space-level model label, stamped as row provenance (upsert opts.model
        // overrides per push). synapsd still owns no model semantics — this is
        // a passive provenance string supplied by the embedd service / caller.
        this.#model = options.model || '';
        // Presence ledger key. Callers supply it (always model-keyed — see the
        // embedding ledger key notes in SynapsD); this fallback only covers a
        // bare VectorIndex constructed without one.
        this.#vectorBitmapKey = options.vectorBitmapKey || 'internal/embed/vectors/text/unknown';
        this.#readBarrier = typeof options.readBarrier === 'function' ? options.readBarrier : null;
        this.#bitmapIndex = options.bitmapIndex || null;
        // annIndex:false pins the space to exact scans (see ensureVectorIndex).
        this.#annIndex = options.annIndex !== false;
    }

    get isReady() { return !!this.#table; }
    get dim() { return this.#dim; }

    #schema() {
        return new Schema([
            new Field('id', new Float64()),        // docId (Float64 to match LanceIndex, avoids BigInt)
            new Field('chunkId', new Int32()),
            new Field('schema', new Utf8()),
            new Field('updatedAt', new Utf8()),
            new Field('chunkText', new Utf8()),
            new Field('vector', new FixedSizeList(this.#dim, new Field('item', new Float32(), true))),
            // Provenance: which model produced the vector, at what width, when.
            // The table separates models across configs; these columns catch
            // WITHIN-table drift (model version bump under the same name) and make
            // "re-embed everything vectorized with X" a query instead of a full wipe.
            new Field('model', new Utf8(), true),
            new Field('dim', new Int32(), true),
            new Field('embeddedAt', new Utf8(), true),
        ]);
    }

    // The fixed vector width of the on-disk table, or null if unknown. Used to
    // detect a dim change vs the configured model (triggers a recreate).
    async #tableVectorDim() {
        try {
            const schema = await this.#table.schema();
            const field = (schema?.fields || []).find((f) => f.name === 'vector');
            const size = field?.type?.listSize;
            return Number.isInteger(size) ? size : null;
        } catch (_) {
            return null;
        }
    }

    async initialize() {
        try {
            if (!this.#rootPath) { throw new Error('VectorIndex rootPath required'); }
            if (!fs.existsSync(this.#rootPath)) { fs.mkdirSync(this.#rootPath, { recursive: true }); }

            this.#db = await lancedb.connect(this.#rootPath);

            try {
                this.#table = await this.#db.openTable(this.#tableName);
                // Guard against a stale table built for a different embedding dim
                // (e.g. vec_image created at 512 before the CLIP/SigLIP 768 model was
                // wired). Recreating is only safe when the table holds nothing: a
                // non-empty table under a dim mismatch means real vectors would be
                // destroyed, so REFUSE loudly and take the space offline instead —
                // the data stays on disk for the operator to migrate or drop.
                const existingDim = await this.#tableVectorDim();
                if (existingDim !== null && existingDim !== this.#dim) {
                    let rows = 0;
                    try { rows = await this.#table.countRows(); } catch (_) { }
                    if (rows > 0) {
                        this.#dimMismatch = { tableDim: existingDim, configuredDim: this.#dim, rows };
                        this.#table = null;
                        console.warn(
                            `synapsd: VectorIndex '${this.#tableName}' REFUSING to open: on-disk dim ${existingDim} != configured ${this.#dim} ` +
                            `and the table holds ${rows} vector row(s). Recreating would destroy them. The space is offline; ` +
                            `point the config back at ${existingDim}d, use a differently-keyed table for the new model, or drop the table explicitly.`,
                        );
                        return;
                    }
                    console.warn(`synapsd: VectorIndex '${this.#tableName}': dim ${existingDim} != configured ${this.#dim}; table is empty, recreating`);
                    await this.#db.dropTable(this.#tableName);
                    this.#table = await this.#db.createEmptyTable(this.#tableName, this.#schema());
                }
            } catch (_) {
                this.#table = await this.#db.createEmptyTable(this.#tableName, this.#schema());
            }

            await this.#ensureProvenanceColumns();

            await this.#dropChunkTextIndex();

            if (this.#bitmapIndex) {
                await this.#bitmapIndex.createBitmap(this.#vectorBitmapKey);
            }

            debug(`VectorIndex initialized (table=${this.#tableName}, dim=${this.#dim})`);
        } catch (error) {
            debug(`VectorIndex initialization failed: ${error.message}`);
            this.#db = null;
            this.#table = null;
        }
    }

    // Backfill the provenance columns on tables created before they existed.
    // Legacy rows get model='' (unknown) — honest: we genuinely can't tell which
    // model produced them. Best-effort; the write path tolerates their absence.
    async #ensureProvenanceColumns() {
        if (!this.#table) { return; }
        try {
            const schema = await this.#table.schema();
            const names = new Set((schema?.fields || []).map((f) => f.name));
            const missing = [];
            if (!names.has('model')) { missing.push({ name: 'model', valueSql: "''" }); }
            if (!names.has('dim')) { missing.push({ name: 'dim', valueSql: `CAST(${this.#dim} AS INT)` }); }
            if (!names.has('embeddedAt')) { missing.push({ name: 'embeddedAt', valueSql: "''" }); }
            if (missing.length > 0) {
                await this.#table.addColumns(missing);
                debug(`VectorIndex '${this.#tableName}': backfilled provenance column(s) ${missing.map(m => m.name).join(', ')}`);
            }
        } catch (e) {
            debug(`ensureProvenanceColumns failed on '${this.#tableName}' (continuing without): ${e.message}`);
        }
    }

    /** Presence bitmap key: ids that have vector rows in this space. */
    get presenceKey() { return this.#vectorBitmapKey; }

    #rows(docId, schema, updatedAt, chunks, model, embeddedAt) {
        return chunks
            .filter(c => Array.isArray(c?.vector) && c.vector.length === this.#dim)
            .map(c => ({
                id: docId,
                chunkId: c.chunkId,
                schema: schema || '',
                updatedAt: updatedAt || embeddedAt,
                chunkText: c.text || '',
                vector: c.vector,
                model: typeof model === 'string' && model ? model : this.#model,
                dim: this.#dim,
                embeddedAt,
            }));
    }

    /**
     * Replace chunks and remove explicitly deleted IDs regardless of ledger state.
     * Bitmap bookkeeping is returned for the caller to apply under the write lock.
     * @param {{upserts?: {docId:number, schema?:string, updatedAt?:string, chunks:object[], model?:string}[], deletes?: number[]}} batch
     * @returns {Promise<{ ok: boolean, tick: number[], untick: number[] }>}
     */
    async writeBatch({ upserts = [], deletes = [] } = {}) {
        if (!this.#table) { return { ok: false, tick: [], untick: [] }; }
        const embeddedAt = new Date().toISOString();
        const byDoc = new Map();
        for (const u of upserts) {
            if (!u?.docId || !Array.isArray(u.chunks)) { continue; }
            byDoc.set(Number(u.docId), this.#rows(Number(u.docId), u.schema, u.updatedAt, u.chunks, u.model, embeddedAt));
        }
        const removed = deletes.map(Number).filter((id) => id && !byDoc.has(id));
        const candidates = [...byDoc.keys(), ...removed];
        let stale = candidates;
        if (this.#bitmapIndex && !removed.length && candidates.length) {
            try {
                const present = await this.#bitmapIndex.getBitmap(this.#vectorBitmapKey, false);
                stale = present ? candidates.filter((id) => present.has(id)) : candidates;
            } catch (_) { stale = candidates; }
        }
        const rows = [...byDoc.values()].flat();
        try {
            if (stale.length) { await this.#table.delete(`id IN (${stale.join(',')})`); }
            if (rows.length) { await this.#table.add(rows); }
        } catch (e) {
            console.warn(`synapsd: vector batch write failed (table=${this.#tableName}, docs=${candidates.length}): ${e.message}`);
            return { ok: false, tick: [], untick: [] };
        }
        const tick = [];
        const untick = [...removed];
        for (const [id, docRows] of byDoc) { (docRows.length ? tick : untick).push(id); }
        return { ok: true, tick, untick };
    }

    async clear() {
        if (!this.#table) { return false; }
        await this.#table.delete('true');
        return true;
    }

    /** Pure dense kNN. Returns { pageIds, totalCount, error } deduped to docIds (best chunk wins). */
    async vectorSearch(queryVector, scope = null, opts = {}) {
        await this.#readBarrier?.();
        if (!this.#table) { return { pageIds: [], totalCount: 0, error: 'VectorIndex not ready' }; }
        const limit = Math.max(1, Number(opts.limit ?? 50));
        const offset = Math.max(0, Number(opts.offset ?? 0));
        const depth = limit + offset;
        const fetchLimit = depth * 8 + 200;
        const best = [];
        let totalCount = 0;
        try {
            // Lance accepts SQL predicates, not Roaring masks. Restrict each
            // scan before kNN and merge disjoint partitions by cosine distance.
            for (const predicate of scopePredicates(scope)) {
                let query = this.#table.query().nearestTo(queryVector).distanceType('cosine');
                if (opts.minDistance != null || opts.maxDistance != null) {
                    query = query.distanceRange(opts.minDistance ?? undefined, opts.maxDistance ?? undefined);
                }
                if (predicate) { query = query.where(predicate); }
                const seen = new roaring.RoaringBitmap32();
                for await (const batch of query.select(['id', '_distance']).limit(fetchLimit)) {
                    for (const row of batch) {
                        const id = Number(row.id);
                        if (seen.has(id) || (scope && !scope.has(id))) { continue; }
                        seen.add(id);
                        if (seen.size <= depth) { best.push({ id, distance: row._distance }); }
                    }
                }
                totalCount += seen.size;
                best.sort((a, b) => a.distance - b.distance || a.id - b.id);
                if (best.length > depth) { best.length = depth; }
            }
        } catch (e) {
            console.warn(`synapsd: vector search failed (table=${this.#tableName}): ${e.message}`);
            return { pageIds: [], totalCount: 0, error: e.message };
        }
        const pageIds = best.slice(offset).map(row => row.id);
        const distances = opts.withDistances ? Object.fromEntries(best.map(row => [row.id, row.distance])) : null;
        return { pageIds, totalCount, error: null, distances };
    }

    /**
     * The stored vector for a document — its lowest-numbered chunk row (image
     * spaces hold one whole-image vector at chunk 0; text docs get their first
     * chunk). Feeds "more like this" queries: the caller re-runs kNN with a
     * vector that never leaves the process. Returns number[] or null.
     */
    async getDocVector(docId) {
        await this.#readBarrier?.();
        const id = Number(docId);
        if (!this.#table || !Number.isFinite(id)) { return null; }
        try {
            const rows = await this.#table.query()
                .where(`id = ${id}`)
                .select(['chunkId', 'vector'])
                .limit(16)
                .toArray();
            if (rows.length === 0) { return null; }
            rows.sort((a, b) => a.chunkId - b.chunkId);
            const vec = rows[0].vector;
            return vec ? Array.from(vec) : null;
        } catch (e) {
            debug(`getDocVector failed for ${id}: ${e.message}`);
            return null;
        }
    }

    /** Vector-table health/size snapshot for diagnostics UIs. */
    async stats() {
        if (!this.#table) {
            return this.#dimMismatch
                ? { ready: false, dim: this.#dim, error: `dim mismatch: table=${this.#dimMismatch.tableDim}d config=${this.#dim}d (${this.#dimMismatch.rows} rows preserved, space offline)` }
                : { ready: false, dim: this.#dim };
        }
        let chunkRows = 0;
        try { chunkRows = await this.#table.countRows(); } catch (_) { }
        let embeddedDocs = 0;
        if (this.#bitmapIndex) {
            try { const bm = await this.#bitmapIndex.getBitmap(this.#vectorBitmapKey, false); embeddedDocs = bm ? bm.size : 0; } catch (_) { }
        }
        let annIndex = false;
        try {
            const indices = await this.#table.listIndices();
            annIndex = indices.some(idx => Array.isArray(idx.columns) ? idx.columns.includes('vector') : idx.column === 'vector');
        } catch (_) { }
        return { ready: true, dim: this.#dim, model: this.#model || undefined, chunkRows, embeddedDocs, annIndex };
    }

    // Compact fragments AND prune old dataset versions. reindex:true re-embeds
    // churn every row (delete + re-add), so without pruning the table keeps every
    // superseded version around (Lance's default retention is 7 days) — bloating
    // disk and slowing scans. Default to a 1-day retention window; pass a Date to
    // override, or null to keep Lance's default.
    async optimize({ cleanupOlderThan = defaultCleanupCutoff() } = {}) {
        if (!this.#table) { return null; }
        try {
            const opts = cleanupOlderThan ? { cleanupOlderThan } : undefined;
            return await this.#table.optimize(opts);
        } catch (e) { debug(`optimize: ${e.message}`); return null; }
    }

    /**
     * Build an ANN index on the vector column once there are enough rows for it
     * to help. Below the threshold LanceDB brute-forces, which is faster and
     * avoids "not enough rows to train" errors. Best-effort.
     */
    async ensureVectorIndex({ rebuild = true } = {}) {
        if (!this.#table) { return; }
        // Space configured for exact scans (cross-modal retrieval + distance
        // floors need true distances; quantized ANN returns inflated ones). Drop
        // any index a previous version built so it stops poisoning results.
        if (!this.#annIndex) {
            try {
                const indices = await this.#table.listIndices();
                const vecIdx = indices.find(idx => (Array.isArray(idx.columns) ? idx.columns.includes('vector') : idx.column === 'vector'));
                if (vecIdx?.name) {
                    await this.#table.dropIndex(vecIdx.name);
                    debug(`ensureVectorIndex: dropped ANN index on ${this.#tableName} (space pinned to exact scan)`);
                }
            } catch (e) { debug(`ensureVectorIndex: drop failed: ${e.message}`); }
            return;
        }
        try {
            // optimize() incorporates new fragments into an existing index.
            // Reserve full replacement for explicit maintenance.
            if (!rebuild) {
                const indices = await this.#table.listIndices();
                if (indices.some(idx => idx.columns?.includes('vector'))) { return; }
            }
            const count = await this.#table.countRows();
            if (count < 256) { return; }
            // The metric MUST match the query path, which forces cosine for the
            // distanceRange relevance floor (#search). hnswSq() defaults to L2:
            // with an L2 index the floor compares against squared-L2 (~2−2·cos on
            // normalized vectors, so ~1.9+ for typical matches) and silently
            // excludes every hit.
            await this.#table.createIndex('vector', { config: lancedb.Index.hnswSq({ distanceType: 'cosine' }), replace: rebuild });
            debug(`ensureVectorIndex: built HNSW index over ${count} rows`);
        } catch (e) {
            if (!e.message?.includes('already exists')) { debug(`ensureVectorIndex: ${e.message}`); }
        }
    }

    // Document-level BM25 owns lexical search. A chunk index interferes with compaction.
    async #dropChunkTextIndex() {
        if (!this.#table) { return; }
        try {
            const indices = await this.#table.listIndices();
            const fts = indices.find(idx => Array.isArray(idx.columns) && idx.columns.includes('chunkText'));
            if (fts?.name) {
                await this.#table.dropIndex(fts.name);
                debug(`dropped unused chunkText FTS index (${fts.name}) on ${this.#tableName}`);
            }
        } catch (e) {
            debug(`dropChunkTextIndex: ${e.message}`);
        }
        // Remove the stale signature file left by the previous ensure logic.
        try { await fs.promises.unlink(path.join(this.#rootPath, `.${this.#tableName}-fts-signature`)); } catch (_) { /* absent */ }
    }
}

// Collapse dense scopes to one range. Bound SQL text even for sparse scopes.
function* scopePredicates(scope) {
    if (!scope) { yield null; return; }
    if (scope.isEmpty) { return; }
    const lo = scope.minimum();
    const hi = scope.maximum();
    if (hi - lo + 1 === scope.size) { yield `id BETWEEN ${lo} AND ${hi}`; return; }
    let ids = '';
    for (const id of scope) {
        ids += (ids ? ',' : '') + id;
        if (ids.length >= 32768) { yield `id IN (${ids})`; ids = ''; }
    }
    if (ids) { yield `id IN (${ids})`; }
}
