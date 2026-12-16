'use strict';

import roaring from 'roaring';
import { bitmapBatches } from '../bitmaps/pages.js';
import fs from 'fs';
import path from 'path';
import debugInstance from 'debug';
import { ArgumentError } from '../../utils/errors.js';
import { foldSearchText } from '../../utils/search-text.js';
const debug = debugInstance('canvas:synapsd:lance-index');
import * as lancedb from '@lancedb/lancedb';
const { MatchQuery, BooleanQuery, Operator, Occur } = lancedb;

// Default version-retention window for optimize(): prune dataset versions older
// than 1 day (Lance's own default is 7). Env-overridable in hours.
const CLEANUP_RETENTION_HOURS = Math.max(0, Number(process.env.CANVAS_LANCE_RETENTION_HOURS) || 24);
function defaultCleanupCutoff() {
    return CLEANUP_RETENTION_HOURS > 0 ? new Date(Date.now() - CLEANUP_RETENTION_HOURS * 3600 * 1000) : null;
}

/**
 * Tokenizer config for the BM25 index. Kept in one place so the on-disk
 * signature (see #ensureFtsIndex) can detect changes and rebuild the index
 * on existing data without the operator having to nuke the lance dir.
 *
 * We use an **ngram** base tokenizer (character n-grams) so substring and
 * concatenated/camelCase matches work — the recurring pain point. With `simple`,
 * "JobsIreland.ie" indexed as [jobsireland, ie] and a search for "ireland" or
 * "jobs" missed it; with ngram, "ireland" matches the `jobsireland` substring.
 * - ngramMinLength/MaxLength 3..4: trigram+quadgram. Good recall, bounded index
 *   size (our fields — titles/URLs/short notes — are tiny).
 * - prefixOnly false: index ngrams anywhere in the token, not just the prefix.
 * - lowercase + asciiFolding fold case/accents ("Café" → "cafe").
 * - stem off: stemming is a word-token transform and meaningless on ngrams.
 * Because the field is ngram-tokenized, fuzzy matching on top over-expands —
 * `#buildFtsQuery` uses exact (fuzziness 0) MatchQueries when IS_NGRAM.
 */
const FTS_INDEX_CONFIG = {
    withPosition: false,   // phrases match through cross-word ngrams instead; saves index size
    baseTokenizer: 'ngram',
    lowercase: true,
    stem: false,
    removeStopWords: false,
    asciiFolding: true,
    maxTokenLength: 60,
    ngramMinLength: 3,
    ngramMaxLength: 4,
    prefixOnly: false,
};
const FTS_CONFIG_SIGNATURE = JSON.stringify(FTS_INDEX_CONFIG);
const IS_NGRAM = FTS_INDEX_CONFIG.baseTokenizer === 'ngram';

/**
 * Split free text into normalized alphanumeric words. A pasted URL/path like
 * `file:///docs/report.pdf` becomes [file, docs, report, pdf]. On the ngram
 * index a word shorter than the smallest gram cannot match anything, so it is
 * dropped here rather than poisoning an all-words query.
 */
function tokenizeWords(text) {
    if (typeof text !== 'string') { return []; }
    const min = IS_NGRAM ? FTS_INDEX_CONFIG.ngramMinLength : 1;
    return text
        .split(/[^\p{L}\p{N}]+/u)
        .filter(t => t.length >= min && t.length <= FTS_INDEX_CONFIG.maxTokenLength);
}

/**
 * The search-text grammar every caller shares (UI, REST, MCP, CLI): a
 * double-quoted segment is a phrase that must occur verbatim (a case- and
 * accent-insensitive substring, see foldSearchText; an unclosed quote runs to
 * the end), everything else is a bare word. A `-` or `!` in front of a word or
 * phrase excludes documents containing it. `match: 'exact'` makes the whole string one phrase.
 * @returns {{ phrases: string[], words: string[], excludedPhrases: string[], excludedWords: string[] }}
 */
export function parseSearchText(queryString, { match } = {}) {
    const parsed = { phrases: [], words: [], excludedPhrases: [], excludedWords: [] };
    const text = typeof queryString === 'string' ? foldSearchText(queryString).trim() : '';
    if (!text) { return parsed; }
    if (match === 'exact') {
        const phrase = text.replace(/^"+|"+$/g, '').trim();
        if (phrase) { parsed.phrases.push(phrase); }
        return parsed;
    }
    const rest = text
        .replace(/(^|\s)[!-]"([^"]*)(?:"|$)/g, (_, lead, inner) => {
            const phrase = inner.trim();
            if (phrase) { parsed.excludedPhrases.push(phrase); }
            return lead;
        })
        .replace(/"([^"]*)(?:"|$)/g, (_, inner) => {
            const phrase = inner.trim();
            if (phrase) { parsed.phrases.push(phrase); }
            return ' ';
        });
    for (const token of rest.split(/\s+/)) {
        if (!token) { continue; }
        const excluded = /^[!-]/.test(token);
        const words = tokenizeWords(excluded ? token.slice(1) : token);
        (excluded ? parsed.excludedWords : parsed.words).push(...words);
    }
    return parsed;
}

/**
 * A query made of exclusions alone has nothing to rank; it is a caller
 * mistake, not an empty result.
 * @throws {ArgumentError}
 */
export function assertSearchable(queryString, options = {}) {
    const parsed = parseSearchText(queryString, options);
    if (parsed.phrases.length || parsed.words.length) { return; }
    if (parsed.excludedPhrases.length || parsed.excludedWords.length) {
        throw new ArgumentError(`Exclusions need at least one search term: "${String(queryString).trim()}"`, 'query');
    }
}

/** True when the query asks for verbatim matching (quoted text or match: 'exact'). */
export function isExactQuery(queryString, options = {}) {
    return parseSearchText(queryString, options).phrases.length > 0;
}

// An e-mail address, domain or URL, a file name, a long number, a hex digest,
// or a code such as INV-2026-0042.
const IDENTIFIER_TOKEN = /^(?:[^\s@]+@[^\s@]+\.[^\s@]+|(?:https?:\/\/|www\.)\S+|[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+|#?\d{3,}|[0-9a-f]{16,}|[\p{L}]{1,6}[-_/]?\d{2,}[\p{L}\p{N}-]*)$/iu;

/**
 * True when the text is made of identifiers rather than words: at least half
 * of its tokens are addresses, domains, URLs, file names, numbers, digests or
 * codes. Such a query has no meaning for a dense embedding to approximate and
 * ranks on the lexical index alone.
 */
export function isIdentifierQuery(queryString) {
    const tokens = String(queryString || '').trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) { return false; }
    const identifiers = tokens.filter((token) => IDENTIFIER_TOKEN.test(token.replace(/^["']|["',;:]+$/g, ''))).length;
    return identifiers * 2 >= tokens.length;
}

/**
 * LanceIndex - FTS and vector search via LanceDB
 *
 * Vectors/embeddings are consumer-provided. SynapsD is a document store,
 * not an ML pipeline. Consumers pass pre-computed embeddings on insert.
 */
class LanceIndex {

    #db = null;
    #table = null;
    #rootPath;
    #tableName;
    #ftsBitmapKey;
    #bitmapIndex;
    #ftsColumn = 'fts_text';
    #readBarrier = null;

    constructor(options = {}) {
        this.#rootPath = options.rootPath;
        this.#tableName = options.tableName || 'documents';
        this.#ftsBitmapKey = options.ftsBitmapKey || 'internal/lance/fts';
        this.#bitmapIndex = options.bitmapIndex || null;
    }

    get isReady() { return !!this.#table; }

    /** Presence bitmap key: ids that have an FTS row. */
    get presenceKey() { return this.#ftsBitmapKey; }

    /**
     * Awaited before every read, so a query sees writes still sitting in the
     * search write queue (read-your-writes without making writers wait).
     */
    setReadBarrier(fn) { this.#readBarrier = typeof fn === 'function' ? fn : null; }

    #row(doc) {
        const ftsArray = typeof doc.generateFtsData === 'function' ? doc.generateFtsData() : null;
        return {
            id: doc.id,
            schema: doc.schema,
            updatedAt: doc.updatedAt,
            fts_text: Array.isArray(ftsArray) ? foldSearchText(ftsArray.join('\n')) : '',
        };
    }

    /**
     * One Lance round trip for a queued batch: a single predicate delete (only
     * for ids that may have a row) and a single append — one fragment instead of
     * one per document. Bitmap bookkeeping is RETURNED, not applied: the caller
     * applies it under the database write lock.
     * @returns {{ ok: boolean, tick: number[], untick: number[] }}
     */
    async writeBatch({ upserts = [], deletes = [] } = {}) {
        if (!this.#table) { return { ok: false, tick: [], untick: [] }; }
        const rows = new Map();
        for (const doc of upserts) { if (doc?.id) { rows.set(Number(doc.id), this.#row(doc)); } }
        const removed = deletes.map(Number).filter((id) => id && !rows.has(id));
        const stale = [...await this.#idsWithRows([...rows.keys()]), ...removed];
        try {
            if (stale.length) { await this.#table.delete(`id IN (${stale.join(',')})`); }
            if (rows.size) { await this.#table.add([...rows.values()]); }
        } catch (e) {
            debug(`LanceIndex writeBatch failed: ${e.message}`);
            return { ok: false, tick: [], untick: [] };
        }
        return { ok: true, tick: [...rows.keys()], untick: removed };
    }

    /**
     * The ids among `ids` that may already have a row. A predicate delete has no
     * index on `id` to use — it scans every fragment, and each single-row add
     * makes another, so put latency grew with the table (26 ms → 285 ms over
     * 1500 puts; 16 s on a busy workspace, all under the global write lock).
     * New documents never have a row, so the FTS presence bitmap lets their
     * insert skip the delete. Without a bitmap, assume every id may have one.
     */
    async #idsWithRows(ids) {
        if (!this.#bitmapIndex) { return ids; }
        try {
            const present = await this.#bitmapIndex.getBitmap(this.#ftsBitmapKey, false);
            if (!present) { return ids; }
            return ids.filter((id) => present.has(Number(id)));
        } catch (_) {
            return ids;
        }
    }

    async initialize() {
        try {
            if (!this.#rootPath) { throw new Error('LanceIndex rootPath required'); }
            if (!fs.existsSync(this.#rootPath)) {
                fs.mkdirSync(this.#rootPath, { recursive: true });
            }

            this.#db = await lancedb.connect(this.#rootPath);

            try {
                this.#table = await this.#db.openTable(this.#tableName);
            } catch (_) {
                // Create table with schema
                const sampleRow = {
                    id: 0,
                    schema: 'sample',
                    updatedAt: new Date().toISOString(),
                    fts_text: 'sample text',
                };
                await this.#db.createTable(this.#tableName, [sampleRow]);
                this.#table = await this.#db.openTable(this.#tableName);
                await this.#table.delete('id = 0');
            }

            // Ensure BM25 index on fts_text exists
            await this.#ensureFtsIndex();

            // Ensure FTS membership bitmap exists
            if (this.#bitmapIndex) {
                await this.#bitmapIndex.createBitmap(this.#ftsBitmapKey);
            }

            debug('LanceIndex initialized');
        } catch (error) {
            debug(`LanceDB initialization failed: ${error.message}`);
            this.#db = null;
            this.#table = null;
        }
    }

    /**
     * BM25 full-text search via LanceDB index.
     * Returns { pageIds, totalCount, error } — caller loads docs from LMDB.
     * Scope is a Roaring bitmap. Only null means unrestricted.
     */
    async ftsQuery(queryString, scope = null, opts = {}) {
        await this.#readBarrier?.();
        if (!this.#table) {
            return { pageIds: [], totalCount: 0, error: 'LanceDB not ready' };
        }

        // limit 0 = every match (the spec's explicit opt-in), paged by nothing.
        const limit = Math.max(0, Number(opts.limit ?? 50));
        const offset = Math.max(0, Number(opts.offset ?? 0));
        if (scope?.isEmpty) { return { pageIds: [], totalCount: 0, error: null }; }

        const parsed = parseSearchText(queryString, { match: opts.match });
        if (parsed.phrases.length === 0 && parsed.words.length === 0) {
            assertSearchable(queryString, { match: opts.match });
            // Nothing searchable (e.g. all punctuation) — empty, not error.
            return { pageIds: [], totalCount: 0, error: null };
        }

        // A small scope can be applied inside Lance. For a broad mask, stream
        // BM25 rows and test membership before counting against the page budget.
        const budget = opts.membersOnly || !limit ? Infinity : (limit + offset) * 10 + 1000;
        const verify = parsed.phrases.length || parsed.excludedPhrases.length || parsed.excludedWords.length;
        const run = async (requireAllWords) => {
            const query = this.#table.search(await this.#buildFtsQuery(parsed, { requireAllWords }));
            const members = new roaring.RoaringBitmap32();
            const pageIds = [];
            const columns = verify ? ['id', '_score', this.#ftsColumn] : ['id', '_score'];
            const needles = parsed.phrases.map(foldSearchText);
            const forbidden = [...parsed.excludedPhrases, ...parsed.excludedWords].map(foldSearchText);
            let pushed = false;
            if (scope && scope.maximum() - scope.minimum() + 1 === scope.size) {
                query.where(`id BETWEEN ${scope.minimum()} AND ${scope.maximum()}`);
                pushed = true;
            }
            query.limit((!scope || pushed) && !verify && Number.isFinite(budget) ? budget : 0x7fffffff);
            outer: for await (const batch of query.select(columns)) {
                for (const row of batch) {
                    const id = Number(row.id);
                    if ((scope && !scope.has(id)) || members.has(id)) { continue; }
                    if (verify) {
                        const text = foldSearchText(row[this.#ftsColumn] || '');
                        if (!needles.every(n => text.includes(n)) || forbidden.some(n => text.includes(n))) { continue; }
                    }
                    if (!opts.membersOnly && members.size >= offset && (!limit || pageIds.length < limit)) { pageIds.push(id); }
                    members.add(id);
                    if (members.size >= budget || members.size === scope?.size) { break outer; }
                }
            }
            return { pageIds, totalCount: members.size, error: null, ...(opts.membersOnly ? { members } : {}) };
        };
        try {
            const strict = parsed.words.length + parsed.phrases.length > 1;
            const result = await run(strict);
            if (!result.totalCount && strict && parsed.words.length) { return await run(false); }
            return result;
        } catch (e) {
            debug(`ftsQuery: BM25 search failed: ${e.message}`);
            return { pageIds: [], totalCount: 0, error: e.message };
        }
    }

    async backfill(live, documentsStore, parseDoc, batchSize = 1000, { all = false, onProgress } = {}) {
        if (!this.#table || !live?.size) { return; }
        const covered = await this.#bitmapIndex.getBitmap(this.#ftsBitmapKey, false);
        const missing = covered ? roaring.RoaringBitmap32.andNot(live, covered) : live.clone();
        let indexed = live.size - missing.size;
        for (const ids of bitmapBatches(missing, batchSize)) {
            const docs = [];
            for (const row of await documentsStore.getMany(ids)) {
                if (!row) { continue; }
                try { docs.push(parseDoc(row)); }
                catch (e) { debug(`backfill: failed to parse doc ${row.id}: ${e.message}`); }
            }
            const result = await this.writeBatch({ upserts: docs });
            if (!result.ok) { throw new Error('Failed to backfill search index'); }
            if (result.tick.length) { await this.#bitmapIndex.tick(this.#ftsBitmapKey, result.tick); }
            indexed += result.tick.length;
            onProgress?.({ indexed, totalDocs: live.size });
            if (!all) { break; }
        }
    }

    /**
     * Wipe the FTS table and reset the coverage bitmap. Used to recover from a
     * drift where the LMDB coverage bitmap claims docs are indexed but the Lance
     * table is missing their rows (e.g. the table dir was rebuilt/lost while the
     * bitmap persisted). After this, a full backfill re-adds every document with
     * no duplicate rows.
     */
    async clearFts() {
        if (!this.#table) { return; }
        try { await this.#table.delete('id >= 0'); } catch (e) { debug(`clearFts: table delete failed: ${e.message}`); }
        if (this.#bitmapIndex) {
            try { await this.#bitmapIndex.deleteBitmap(this.#ftsBitmapKey); } catch (_) { }
            try { await this.#bitmapIndex.createBitmap(this.#ftsBitmapKey); } catch (_) { }
        }
        debug('clearFts: table + coverage bitmap reset');
    }

    /** Index health/size snapshot for diagnostics UIs. */
    async stats() {
        if (!this.#table) { return { ready: false }; }
        let ftsRows = 0;
        try { ftsRows = await this.#table.countRows(); } catch (_) { }
        let indexedDocs = 0;
        if (this.#bitmapIndex) {
            try { const bm = await this.#bitmapIndex.getBitmap(this.#ftsBitmapKey, false); indexedDocs = bm ? bm.size : 0; } catch (_) { }
        }
        return { ready: true, ftsRows, indexedDocs };
    }

    // Compact fragments AND prune old dataset versions (default 1-day retention;
    // Lance's own default is 7 days). Pass a Date to override, or null to keep the
    // Lance default. Env-overridable via CANVAS_LANCE_RETENTION_HOURS.
    async optimize({ cleanupOlderThan = defaultCleanupCutoff() } = {}) {
        if (!this.#table) { return null; }
        try {
            const opts = cleanupOlderThan ? { cleanupOlderThan } : undefined;
            const stats = await this.#table.optimize(opts);
            debug(`optimize: compacted ${stats?.compaction?.fragmentsRemoved ?? '?'} fragments`);
            return stats;
        } catch (e) {
            debug(`optimize: ${e.message}`);
            return null;
        }
    }

    /**
     * Build the FTS query for a parsed search text.
     *
     * Naive BM25 (`table.search(rawString, 'fts')`) routed the string through
     * Lance's query parser, so `:` `/` `"` in URLs broke parsing and a single
     * typo returned nothing. Instead the text is parsed here (parseSearchText)
     * and assembled from MatchQuery clauses:
     *
     * - A phrase is one Must clause requiring every ngram Lance produces for
     *   the WHOLE phrase. The ngram tokenizer does not split on spaces or
     *   punctuation, so grams like `td s` and `s.r.` encode word adjacency and
     *   the clause is a near-exact substring match on the existing index — no
     *   positions needed (a PhraseQuery is meaningless on ngrams anyway). The
     *   rare gram collision is removed by #verifyPhrases.
     * - A word is one clause: Must when `requireAllWords`, else Should.
     *
     * Lance's `Operator.And` on an ngram MatchQuery does not require every
     * ngram (0.39: "winter" matched "summer window" via a shared "win"), so
     * every AND is spelled out as one Must clause per ngram. The ngrams come
     * from Lance's own tokenizer with the index config, so folding/lowercasing
     * match the index exactly and the answer is identical on indexed and
     * not-yet-indexed rows.
     *
     * @returns {Promise<FullTextQuery|null>} null when nothing is searchable
     */
    async #buildFtsQuery({ phrases, words }, { requireAllWords }) {
        const exact = (text) => new MatchQuery(text, this.#ftsColumn, { fuzziness: 0, operator: Operator.Or });
        const gramsOf = async (text) => [...new Set((await lancedb.tokenize(text, FTS_INDEX_CONFIG)).map((t) => t.text))];
        const allOf = (grams, fallback) => grams.length <= 1
            ? exact(grams[0] || fallback)
            : new BooleanQuery(grams.map((gram) => [Occur.Must, exact(gram)]));

        const toWord = async (word) => {
            if (IS_NGRAM) { return allOf(await gramsOf(word), word); }
            // Word tokenizers: each token is a whole word, so length-scaled
            // fuzziness gives typo tolerance (fuzzy on top of ngrams would
            // over-expand wildly).
            const fuzziness = word.length <= 3 ? 0 : word.length <= 6 ? 1 : 2;
            return new MatchQuery(word, this.#ftsColumn, { fuzziness, prefixLength: 1, maxExpansions: 50, operator: Operator.Or });
        };
        const toPhrase = async (phrase) => {
            if (IS_NGRAM) { return allOf(await gramsOf(phrase), phrase); }
            // Word tokenizers carry no positions here either: require every
            // word and let #verifyPhrases enforce adjacency.
            const parts = tokenizeWords(phrase);
            if (parts.length === 0) { return exact(phrase); }
            return new BooleanQuery(parts.map((w) => [Occur.Must, exact(w)]));
        };

        const clauses = [];
        for (const phrase of phrases) { clauses.push([Occur.Must, await toPhrase(phrase)]); }
        const wordOccur = requireAllWords ? Occur.Must : Occur.Should;
        for (const word of words) { clauses.push([wordOccur, await toWord(word)]); }

        if (clauses.length === 0) { return null; }
        if (clauses.length === 1) { return clauses[0][1]; }
        return new BooleanQuery(clauses);
    }

    async #ensureFtsIndex() {
        if (!this.#table) { return; }

        // Rebuild only when the tokenizer config changed since last build — a
        // signature column on the (single-purpose) table records what built the
        // current index, so existing data picks up new tokenizer settings
        // without forcing a costly rebuild on every startup.
        let needsRebuild = true;
        try {
            const indices = await this.#table.listIndices();
            const hasFts = indices.some(idx => Array.isArray(idx.columns)
                ? idx.columns.includes(this.#ftsColumn)
                : idx.column === this.#ftsColumn);
            if (hasFts) {
                needsRebuild = (await this.#readFtsSignature()) !== FTS_CONFIG_SIGNATURE;
            }
        } catch (e) {
            debug(`ensureFtsIndex: listIndices failed, will (re)build: ${e.message}`);
        }

        if (!needsRebuild) { return; }

        try {
            await this.#table.createIndex(this.#ftsColumn, {
                config: lancedb.Index.fts(FTS_INDEX_CONFIG),
                replace: true,
            });
            await this.#writeFtsSignature();
            debug('ensureFtsIndex: (re)built FTS index with current tokenizer config');
        } catch (e) {
            if (!e.message?.includes('already exists')) {
                debug(`ensureFtsIndex: ${e.message}`);
            }
        }
    }

    #signaturePath() {
        return path.join(this.#rootPath, '.fts-config-signature');
    }

    async #readFtsSignature() {
        try {
            return await fs.promises.readFile(this.#signaturePath(), 'utf8');
        } catch (_) {
            return null;
        }
    }

    async #writeFtsSignature() {
        try {
            await fs.promises.writeFile(this.#signaturePath(), FTS_CONFIG_SIGNATURE, 'utf8');
        } catch (e) {
            debug(`writeFtsSignature: ${e.message}`);
        }
    }
}

export default LanceIndex;
