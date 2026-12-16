import debugInstance from 'debug';
import { AsyncLocalStorage } from 'node:async_hooks';
const debug = debugInstance('canvas:synapsd:search-queue');

/**
 * Write-behind queue for everything that lives in Lance: FTS rows, dense
 * vectors, and their compaction/maintenance.
 *
 * Why: the database write lock serializes every document write. Lance work
 * used to run inside it — a single-document FTS upsert does a predicate
 * delete that scans every table fragment, and each one-row append adds a
 * fragment, so a plain `put` grew to 16 s on a busy workspace and every other
 * write (a 14 ms paste) queued behind it. Search indexing is derived data and
 * may lag the source of truth by a moment; user writes must not wait for it.
 *
 * Model:
 * - Writers enqueue and return. Entries coalesce per document (last write
 *   wins; a delete supersedes a pending upsert).
 * - One lane: batches flush in order, after `delayMs` or once `maxBatch`
 *   entries are pending. A flush does ONE delete + ONE append per table, then
 *   applies the presence/seen bitmap bookkeeping in a single short critical
 *   section on the write lock.
 * - Deletes resolve with whether the Lance rows are gone — document deletion
 *   gates id recycling on that, asynchronously.
 * - Reads (FTS/vector queries) call `settle()` first: pending writes flush
 *   before the query runs (read-your-writes), bounded by `readWaitMs` per
 *   query so nested search legs cannot multiply the wait during compaction.
 * - `exclusive(fn)` runs maintenance (optimize, clears, backfills) on the
 *   lane between batches.
 *
 * Lock order is lane → write lock, never the reverse: nothing holding the
 * write lock may await the lane (enqueue methods never await).
 */
export default class SearchWriteQueue {
    #getDocument;
    #getLance; #vectors; #bitmapIndex; #writes;
    #delayMs; #maxBatch; #readWaitMs; #highWater;
    #fts = new Map();      // id -> { doc } | { delete: true }
    #invalidated = new Set();
    #vec = new Map();      // space -> Map(id -> { upsert })
    #waiters = [];         // { ids:Set<number>, resolve } — delete completion
    #embedWaiters = [];    // { space, id, resolve } — embedding stored
    #lane = Promise.resolve();
    #timer = null;
    #flushQueued = null;
    #accepting = true;
    #reads = new AsyncLocalStorage();
    #maintenance = new Map(); // index handle -> successful writes since compaction
    #maintenanceTimer = null;
    #lastWrite = 0;

    constructor({ getDocument, getLance, vectors, bitmapIndex, writes, delayMs = 250, maxBatch = 500, readWaitMs = 1500, highWater = 2000 }) {
        this.#getDocument = getDocument;
        this.#getLance = getLance;
        this.#vectors = vectors;
        this.#bitmapIndex = bitmapIndex;
        this.#writes = writes;
        this.#delayMs = delayMs;
        this.#maxBatch = maxBatch;
        this.#readWaitMs = readWaitMs;
        this.#highWater = highWater;
    }

    get pending() {
        let n = this.#fts.size + this.#invalidated.size;
        for (const m of this.#vec.values()) { n += m.size; }
        return n;
    }

    open() { this.#accepting = true; }

    // ── Enqueue (never awaits: safe inside the write lock) ───────────────────

    /** Index (or re-index) documents' FTS rows. */
    upsertText(docs = []) {
        if (!this.#accepting) { return; }
        for (const doc of docs) {
            if (doc?.id) { this.#fts.set(Number(doc.id), { doc }); }
        }
        this.#schedule();
    }

    // Clear every model generation before accepting the next revision.
    invalidateVectors(ids) {
        if (!this.#accepting) { return; }
        for (const id of ids) {
            this.#invalidated.add(id);
            for (const entries of this.#vec.values()) { entries.delete(id); }
        }
        this.#schedule();
    }

    /**
     * Remove documents' FTS + vector rows. Resolves true once they are gone
     * (false if a Lance delete failed) — the gate for recycling their ids.
     */
    deleteDocs(ids = []) {
        const list = ids.map(Number).filter(Boolean);
        if (!list.length) { return Promise.resolve(true); }
        if (!this.#accepting) { return Promise.resolve(false); }
        for (const id of list) {
            this.#fts.set(id, { delete: true });
            for (const entries of this.#vec.values()) { entries.delete(id); }
        }
        const done = new Promise((resolve) => this.#waiters.push({ ids: new Set(list), resolve }));
        this.#schedule();
        return done;
    }

    /**
     * Store a document's chunk vectors in a space. Resolves true as soon as the
     * write is accepted — the embedder runs one document at a time, so waiting
     * out the batch delay would cap it at a few docs/s. Backpressure instead:
     * past `highWater` pending entries it resolves only once written (true) or
     * dropped (false), so vectors cannot pile up in memory faster than Lance
     * absorbs them.
     */
    storeEmbeddings(space, docId, schema, updatedAt, chunks, opts = {}) {
        const id = Number(docId);
        if (!id || !this.#accepting) { return Promise.resolve(false); }
        if (this.#fts.get(id)?.delete) { return Promise.resolve(false); }
        const upsert = { docId: id, schema, updatedAt, chunks, model: opts.model, revision: opts.revision };
        if (!this.#current(upsert)) { return Promise.resolve(false); }
        this.#space(space).set(id, { upsert });
        const done = new Promise((resolve) => this.#embedWaiters.push({ space, id, resolve }));
        this.#schedule();
        return this.pending > this.#highWater ? done : Promise.resolve(true);
    }

    #current({ docId, revision }) {
        const row = this.#getDocument(docId);
        if (!row || !revision) { return !!row; }
        return row.version === revision.version && row.createdAt === revision.createdAt;
    }

    // ── Lane ─────────────────────────────────────────────────────────────────

    /** Run maintenance on the lane, after everything already queued. */
    exclusive(fn) {
        return this.#run(async () => {
            await this.#flushNow();
            return fn();
        });
    }

    /** Flush whatever is pending now; resolves when it is written. */
    flush() {
        if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
        if (!this.#flushQueued) {
            this.#flushQueued = this.#run(() => this.#flushNow()).finally(() => {
                this.#flushQueued = null;
                // Entries that arrived after the drain loop's last check would
                // otherwise wait for the next enqueue to schedule them.
                if (this.pending > 0) { this.#schedule(); }
            });
        }
        return this.#flushQueued;
    }

    /**
     * One bounded indexing wait for a whole query, including its nested FTS,
     * vector and refinement reads. Separate concurrent queries get their own
     * barrier; a busy lane must not charge readWaitMs again for every leg.
     */
    read(fn) {
        if (this.#reads.getStore()) { return fn(); }
        return this.#reads.run({}, async () => {
            await this.settle();
            return fn();
        });
    }

    /** Read barrier: pending writes land before a query, within readWaitMs. */
    settle() {
        const read = this.#reads.getStore();
        if (read) { return read.barrier ??= this.#settle(); }
        return this.#settle();
    }

    async #settle() {
        if (this.pending === 0 && !this.#flushQueued) { return; }
        let timer;
        const cap = new Promise((resolve) => { timer = setTimeout(resolve, this.#readWaitMs); });
        try {
            await Promise.race([this.flush().catch(() => {}), cap]);
        } finally {
            clearTimeout(timer);
        }
    }

    /** Stop accepting, write out everything pending (shutdown). */
    async close() {
        this.#accepting = false;
        clearTimeout(this.#maintenanceTimer);
        this.#maintenanceTimer = null;
        this.#maintenance.clear();
        await this.flush().catch((e) => debug(`close flush failed: ${e.message}`));
        await this.#lane;
    }

    // One table per idle turn. Lance optimize is indivisible, so keep it
    // serialized with writes and give queued batches priority before starting.
    #recordWrite(index, documents) {
        if (!this.#accepting) { return; }
        this.#lastWrite = Date.now();
        const state = this.#maintenance.get(index) ?? { batches: 0, documents: 0, due: 0 };
        state.batches++;
        state.documents += documents;
        this.#maintenance.set(index, state);
        if (!state.due && (state.batches >= 50 || state.documents >= 500)) {
            state.due = this.#lastWrite + 60_000;
            this.#scheduleMaintenance();
        }
    }

    #scheduleMaintenance() {
        if (this.#maintenanceTimer || !this.#accepting) { return; }
        const next = [...this.#maintenance].find(([, state]) => state.due);
        if (!next) { return; }
        const [index, state] = next;
        this.#maintenanceTimer = setTimeout(() => {
            this.#run(async () => {
                if (!this.#accepting || this.pending || this.#maintenance.get(index) !== state) { return; }
                const now = Date.now();
                if (now < state.due && now - this.#lastWrite < 5000) { return; }
                this.#maintenance.delete(index);
                try {
                    const stats = await index.optimize();
                    if (stats === null) { throw new Error('optimize did not complete'); }
                    await index.ensureVectorIndex?.({ rebuild: false });
                } catch (error) {
                    debug(`background compaction failed: ${error.message}`);
                    // Keep the table eligible for retry after more writes.
                    state.due = 0;
                    if (this.#accepting) { this.#maintenance.set(index, state); }
                }
            }).finally(() => {
                this.#maintenanceTimer = null;
                this.#scheduleMaintenance();
            });
        }, 5000);
        this.#maintenanceTimer.unref?.();
    }

    // Called on the lane when a table is cleared, optimized or detached.
    forgetMaintenance(index) { this.#maintenance.delete(index); }

    #space(space) {
        if (!this.#vec.has(space)) { this.#vec.set(space, new Map()); }
        return this.#vec.get(space);
    }

    #schedule() {
        if (this.pending >= this.#maxBatch) { void this.flush().catch(e => debug(`batch failed: ${e.message}`)); return; }
        if (this.#timer || this.#flushQueued) { return; }
        this.#timer = setTimeout(() => { this.#timer = null; void this.flush().catch(e => debug(`batch failed: ${e.message}`)); }, this.#delayMs);
        this.#timer.unref?.();
    }

    #run(task) {
        // Indexing can outlive the read that triggered its flush. Events from
        // that work must not pass the initiating query's barrier to new reads.
        return this.#reads.exit(() => {
            const result = this.#lane.then(task);
            this.#lane = result.catch((e) => debug(`lane task failed: ${e.message}`));
            return result;
        });
    }

    async #flushNow() {
        while (this.pending > 0) {
            const fts = this.#fts; this.#fts = new Map();
            const vec = this.#vec; this.#vec = new Map();
            const waiters = this.#waiters; this.#waiters = [];
            const embedWaiters = this.#embedWaiters; this.#embedWaiters = [];
            const invalidated = this.#invalidated; this.#invalidated = new Set();
            try {
                await this.#writeBatch(fts, vec, waiters, embedWaiters, invalidated);
            } catch (e) {
                for (const waiter of [...waiters, ...embedWaiters]) { waiter.resolve(false); }
                throw e;
            }
        }
    }

    async #writeBatch(fts, vec, waiters, embedWaiters, invalidated) {
        const failed = new Set(); // ids whose delete did not complete
        const bitmapOps = [];     // [op, key, ids]
        const seen = new Map();   // seenKey -> embedding jobs

        const lance = this.#getLance();
        if (fts.size) {
            const upserts = []; const deletes = [];
            for (const [id, entry] of fts) { if (entry.delete) { deletes.push(id); } else { upserts.push(entry.doc); } }
            const res = await lance?.writeBatch({ upserts, deletes });
            if (res?.ok) {
                this.#recordWrite(lance, fts.size);
                bitmapOps.push(['tick', lance.presenceKey, res.tick], ['untick', lance.presenceKey, res.untick]);
            } else {
                deletes.forEach((id) => failed.add(id));
            }
            for (const id of deletes) { invalidated.add(id); }
        }
        if (invalidated.size) {
            const ids = [...invalidated];
            try {
                const keys = await this.#vectors.purgeDocuments(ids, vi => this.#recordWrite(vi, ids.length));
                for (const key of keys) { bitmapOps.push(['untick', key, ids]); }
            } catch (e) {
                debug(`vector cleanup failed: ${e.message}`);
                ids.forEach(id => failed.add(id));
            }
        }

        const stored = new Set();
        for (const [space, entries] of vec) {
            const vi = await this.#vectors.get(space);
            if (!vi) { continue; }
            const upserts = [];
            for (const { upsert } of entries.values()) {
                if (this.#current(upsert) && Array.isArray(upsert.chunks)
                    && upsert.chunks.every(c => Array.isArray(c?.vector) && c.vector.length === vi.dim)) {
                    upserts.push(upsert);
                }
            }
            if (!upserts.length) { continue; }
            const res = await vi.writeBatch({ upserts, deletes: [] });
            if (!res.ok) { continue; }
            this.#recordWrite(vi, upserts.length);
            bitmapOps.push(['tick', vi.presenceKey, res.tick], ['untick', vi.presenceKey, res.untick]);
            // Every processed embedding (even 0 chunks — a deliberate skip) is
            // marked seen, or reconcile re-fetches it forever.
            const seenKey = this.#vectors.seenKey(space);
            for (const u of upserts) { stored.add(`${space}:${u.docId}`); }
            if (upserts.length) { seen.set(seenKey, [...(seen.get(seenKey) || []), ...upserts]); }
        }

        const applicable = bitmapOps.filter(([, key, ids]) => key && ids.length);
        if (applicable.length || seen.size) {
            try {
                await this.#writes.withWriteLock(async () => {
                    for (const [key, jobs] of seen) {
                        const ids = jobs.filter(job => this.#current(job)).map(job => job.docId);
                        if (ids.length) { applicable.push(['tick', key, ids]); }
                    }
                    for (const [op, key, ids] of applicable) {
                        await this.#bitmapIndex[op](key, ids);
                    }
                });
            } catch (e) {
                for (const waiter of waiters) { for (const id of waiter.ids) { failed.add(id); } }
                stored.clear();
                debug(`bitmap bookkeeping skipped: ${e.message}`);
            }
        }

        for (const { ids, resolve } of waiters) { resolve(![...ids].some((id) => failed.has(id))); }
        for (const { space, id, resolve } of embedWaiters) { resolve(stored.has(`${space}:${id}`)); }
    }
}
