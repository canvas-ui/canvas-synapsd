'use strict';

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Db from '../src/index.js';
import SearchWriteQueue from '../src/write/SearchWriteQueue.js';
import LanceIndex from '../src/indexes/lance/index.js';
import VectorIndex from '../src/indexes/lance/VectorIndex.js';
import * as lancedb from '@lancedb/lancedb';

const note = (title, content = title) => ({ schema: 'data/schema/note', data: { title, content } });
// File docs carry their searchable text in metadata.text (see blob-text-fts.test.js).
const fileDoc = (name, text) => ({
    schema: 'data/schema/file',
    data: {},
    checksumArray: [`sha256/${name}`],
    locations: [{ url: `stored://workspace:data/${name}`, metadata: { filename: name } }],
    metadata: { contentType: 'text/markdown', filename: name, text: { content: text, truncated: false, mimeType: 'text/markdown' } },
});
const ids = (hits) => [...(hits?.data ?? hits)];

// ── Unit: queue semantics against fake stores ──────────────────────────────

function fakes({ purgeOk = true, ftsOk = true, readWaitMs, highWater = 0 } = {}) {
    const calls = [];
    const lockLog = [];
    let locked = false;
    const lance = {
        presenceKey: 'internal/lance/fts',
        async writeBatch({ upserts, deletes }) {
            calls.push({ table: 'fts', upserts: upserts.map((d) => d.id), deletes });
            return ftsOk ? { ok: true, tick: upserts.map((d) => d.id), untick: deletes } : { ok: false, tick: [], untick: [] };
        },
    };
    const vectors = {
        async purgeDocuments(ids) {
            if (!purgeOk) { throw new Error('vector table offline'); }
            calls.push({ table: 'vec', upserts: [], deletes: ids });
            return ['internal/embed/vectors/text', 'internal/embed/seen/text'];
        },
        seenKey: (space) => `internal/embed/seen/${space}`,
        async get() {
            return {
                dim: 1, presenceKey: 'internal/embed/vectors/text',
                async writeBatch({ upserts, deletes }) {
                    calls.push({ table: 'vec', upserts: upserts.map((u) => u.docId), deletes });
                    return { ok: true, tick: upserts.map((u) => u.docId), untick: deletes };
                },
            };
        },
    };
    const bitmapIndex = {
        async tick(key, ids) { lockLog.push({ op: 'tick', key, ids, locked }); },
        async untick(key, ids) { lockLog.push({ op: 'untick', key, ids, locked }); },
    };
    const writes = {
        async withWriteLock(fn) { locked = true; try { return await fn(); } finally { locked = false; } },
    };
    const queue = new SearchWriteQueue({ getDocument: () => ({}), getLance: () => lance, vectors, bitmapIndex, writes, delayMs: 10_000, highWater, ...(readWaitMs ? { readWaitMs } : {}) });
    return { queue, calls, lockLog };
}

describe('SearchWriteQueue', () => {
    test('coalesces per document and writes one batch per table', async () => {
        const { queue, calls } = fakes();
        queue.upsertText([{ id: 1 }, { id: 2 }]);
        queue.upsertText([{ id: 1 }]);          // re-index of 1 collapses
        expect(queue.pending).toBe(2);
        await queue.flush();
        expect(calls).toEqual([{ table: 'fts', upserts: [1, 2], deletes: [] }]);
        expect(queue.pending).toBe(0);
    });

    test('a delete supersedes a pending upsert and pending embeddings', async () => {
        const { queue, calls } = fakes();
        queue.upsertText([{ id: 7 }]);
        const embedded = queue.storeEmbeddings('text', 7, 'data/schema/note', null, [{ chunkId: 0, vector: [1] }]);
        const gone = queue.deleteDocs([7]);
        await queue.flush();
        await expect(gone).resolves.toBe(true);
        await expect(embedded).resolves.toBe(false);
        expect(calls).toEqual([
            { table: 'fts', upserts: [], deletes: [7] },
            { table: 'vec', upserts: [], deletes: [7] },
        ]);
    });

    test('embeddings are acknowledged on enqueue below the high-water mark', async () => {
        const { queue, calls } = fakes({ highWater: 100 });
        await expect(queue.storeEmbeddings('text', 11, 'data/schema/note', null, [])).resolves.toBe(true);
        expect(calls).toHaveLength(0); // accepted, not yet written
        await queue.flush();
        expect(calls).toEqual([{ table: 'vec', upserts: [11], deletes: [] }]);
    });

    test('a vector cleanup failure blocks free-pool admission', async () => {
        const { queue } = fakes({ purgeOk: false });
        const gone = queue.deleteDocs([7]);
        await queue.flush();
        expect(await gone).toBe(false);
    });

    test('a failed Lance delete reports the ids as not clean (no recycling)', async () => {
        const { queue } = fakes({ ftsOk: false });
        const gone = queue.deleteDocs([3]);
        await queue.flush();
        await expect(gone).resolves.toBe(false);
    });

    test('bitmap bookkeeping is applied under the write lock, seen ledger included', async () => {
        const { queue, lockLog } = fakes();
        queue.upsertText([{ id: 4 }]);
        const stored = queue.storeEmbeddings('text', 5, 'data/schema/note', null, []);
        await queue.flush();
        await expect(stored).resolves.toBe(true);
        expect(lockLog.length).toBeGreaterThan(0);
        expect(lockLog.every((entry) => entry.locked)).toBe(true);
        expect(lockLog).toContainEqual({ op: 'tick', key: 'internal/embed/seen/text', ids: [5], locked: true });
    });

    test('exclusive maintenance runs after queued writes, on the lane', async () => {
        const { queue, calls } = fakes();
        queue.upsertText([{ id: 9 }]);
        const order = [];
        await queue.exclusive(async () => { order.push(['optimize', calls.length]); });
        expect(order).toEqual([['optimize', 1]]); // the pending batch landed first
    });

    test('settle waits for pending writes, but a busy lane never stalls a read past readWaitMs', async () => {
        const { queue, calls } = fakes({ readWaitMs: 100 });
        queue.upsertText([{ id: 1 }]);
        await queue.settle();                    // idle lane: the write lands first
        expect(calls).toHaveLength(1);

        const compaction = queue.exclusive(() => new Promise((resolve) => setTimeout(resolve, 600)));
        queue.upsertText([{ id: 2 }]);
        const started = Date.now();
        await queue.settle();                    // lane busy: give up at the cap
        const waited = Date.now() - started;
        expect(waited).toBeGreaterThanOrEqual(90);
        expect(waited).toBeLessThan(500);
        await compaction;
        await queue.flush();
        expect(calls).toHaveLength(2);
    });

    test('nested reads share a barrier but concurrent queries and later queries each flush their writes', async () => {
        const { queue, calls } = fakes();
        queue.upsertText([{ id: 1 }]);
        let release;
        const held = new Promise((resolve) => { release = resolve; });
        let entered;
        const started = new Promise((resolve) => { entered = resolve; });
        const first = queue.read(async () => {
            expect(calls).toHaveLength(1);
            entered();
            await held;
            // Newly arrived work must not restart this query's wait budget.
            queue.upsertText([{ id: 3 }]);
            await Promise.all([queue.settle(), queue.read(() => queue.settle())]);
            expect(calls).toHaveLength(2);
        });
        try {
            await started;
            queue.upsertText([{ id: 2 }]);
            await queue.read(async () => { expect(calls).toHaveLength(2); });
        } finally {
            release();
            await first;
            await queue.read(async () => { expect(calls).toHaveLength(3); });
            await queue.close();
        }
    });
});

// ── Integration: the database writes behind, reads see their writes ───────

describe('write-behind search indexing', () => {
    let rootPath;
    let db;

    afterEach(async () => {
        if (db) { await db.shutdown().catch(() => {}); db = null; }
        if (rootPath) { await fs.rm(rootPath, { recursive: true, force: true }); rootPath = null; }
    });

    async function open(options = {}) {
        rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'synapsd-search-queue-'));
        db = new Db({ path: rootPath, backupOnOpen: false, backupOnClose: false, ...options });
        await db.start();
    }

    test('a search right after a put finds it (read-your-writes)', async () => {
        await open({ searchQueue: { delayMs: 60_000 } }); // only the read barrier can flush it
        const id = await db.put(fileDoc('birds.md', 'pelican migration routes'));
        expect(ids(await db.search({ query: 'pelican migration', mode: 'fts', idsOnly: true }))).toContain(id);
    });

    test('hybrid search shares one indexing wait across image, text and FTS reads', async () => {
        const vector = [1, 0, 0, 0, 0, 0, 0, 0];
        const spaces = Object.fromEntries(['text', 'image'].map((space) => [space, {
            table: `vec_${space}_wait_test`, model: 'wait-test', dim: vector.length, annIndex: false,
            bitmapKey: `internal/embed/vectors/${space}/wait-test`,
            seenKey: `internal/embed/seen/${space}/wait-test`,
        }]));
        const readWaitMs = 125;
        await open({
            searchQueue: { delayMs: 60_000, readWaitMs },
            semantic: { enabled: true, spaces, embedQuery: async () => vector },
        });
        const id = await db.put(fileDoc('pelican.md', 'pelican migration'));
        for (const space of ['text', 'image']) {
            await db.storeDocumentEmbeddings(id, 'data/schema/file', new Date().toISOString(),
                [{ chunkId: 0, text: 'pelican migration', vector }], { space });
        }
        await db.flushSearchIndex();

        let release;
        const held = new Promise((resolve) => { release = resolve; });
        let entered;
        const started = new Promise((resolve) => { entered = resolve; });
        const optimize = jest.spyOn(LanceIndex.prototype, 'optimize').mockImplementation(async () => {
            entered();
            await held;
        });
        const maintenance = db.optimizeLance();
        await started;
        // Keep a real write queued behind maintenance for the whole search.
        await db.put(fileDoc('queued.md', 'waiting for maintenance'));
        const timers = jest.spyOn(globalThis, 'setTimeout');
        try {
            const reads = {
                hybrid: () => db.search({ query: 'pelican', idsOnly: true }),
                query: () => db.query('pelican', { idsOnly: true }),
                rank: () => db.rank(null, 'pelican', { idsOnly: true }),
                vector: () => db.searchByVector(vector, {}, { idsOnly: true }),
                refined: () => db.searchRefined(['pelican', 'migration'], {}, { idsOnly: true }),
                compound: () => db.searchCompound([{ queries: ['pelican'] }, { queries: ['migration'] }], { idsOnly: true }),
                list: () => db.list({ idsOnly: true }),
                plainRank: () => db.rank(null, null, { idsOnly: true }),
                plainQuery: () => db.query(null, { idsOnly: true }),
            };
            const waits = {};
            for (const [name, read] of Object.entries(reads)) {
                timers.mockClear();
                const hits = await read();
                expect([...hits].map((hit) => hit.id ?? hit)).toContain(id);
                waits[name] = timers.mock.calls.filter(([, delay]) => delay === readWaitMs).length;
            }
            expect(waits).toEqual({ hybrid: 1, query: 1, rank: 1, vector: 1, refined: 1, compound: 1, list: 0, plainRank: 0, plainQuery: 0 });
        } finally {
            timers.mockRestore();
            release();
            await maintenance;
            await db.flushSearchIndex();
            optimize.mockRestore();
        }
    });

    test('updates re-index and deletes drop out of search', async () => {
        await open();
        const id = await db.put(fileDoc('q3.md', 'quarterly figures'));
        await db.put({ id, ...fileDoc('q3-v2.md', 'annual summary') });
        expect(ids(await db.search({ query: 'quarterly figures', mode: 'fts', idsOnly: true }))).not.toContain(id);
        expect(ids(await db.search({ query: 'annual summary', mode: 'fts', idsOnly: true }))).toContain(id);

        await db.delete(id);
        expect(ids(await db.search({ query: 'annual summary', mode: 'fts', idsOnly: true }))).not.toContain(id);
    });

    test('a put never waits for search-index compaction', async () => {
        const reports = [];
        await open({ onSlowWrite: (r) => reports.push(r), slowWriteMs: 0.001 });
        await db.putMany(Array.from({ length: 50 }, (_, i) => note(`seed ${i}`)));
        const optimizing = db.optimizeLance();
        await db.put(note('during compaction'));
        await optimizing;
        // No document write ever queued behind the optimize on the write lock.
        expect(reports.some((r) => r.ahead.some((op) => /optimize/i.test(op.method || '')))).toBe(false);
    });

    test('shutdown writes out queued rows (survive a restart)', async () => {
        await open({ searchQueue: { delayMs: 60_000 } });
        const id = await db.put(fileDoc('kept.md', 'persisted through restart'));
        await db.shutdown();
        db = new Db({ path: rootPath, backupOnOpen: false, backupOnClose: false });
        await db.start();
        expect(ids(await db.search({ query: 'persisted through restart', mode: 'fts', idsOnly: true }))).toContain(id);
    });
});

describe('background compaction', () => {
    afterEach(() => jest.useRealTimers());

    function setup() {
        jest.useFakeTimers();
        const table = () => ({
            dim: 1,
            writeBatch: jest.fn(async () => ({ ok: true, tick: [], untick: [] })),
            optimize: jest.fn(async () => ({})),
        });
        const fts = table();
        const vi = { ...table(), ensureVectorIndex: jest.fn() };
        const queue = new SearchWriteQueue({
            getDocument: () => ({}), getLance: () => fts,
            vectors: { get: async () => vi, seenKey: () => 'internal/embed/seen/text' },
            writes: { withWriteLock: fn => fn() }, bitmapIndex: { tick: async () => {} },
            delayMs: 10000,
        });
        const docs = Array.from({ length: 500 }, (_, i) => ({ id: i + 1 }));
        return { queue, vi, fts, docs };
    }

    test('coalesces successful writes, maintains one table per turn and preserves ANN', async () => {
        const { queue, vi, fts, docs } = setup();
        queue.upsertText(docs);
        await queue.flush();
        for (const { id } of docs) { await queue.storeEmbeddings('text', id, 'note', null, [{ vector: [1] }]); }
        await queue.flush();
        expect(fts.optimize).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(5000);
        expect(fts.optimize).toHaveBeenCalledTimes(1);
        expect(vi.optimize).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(5000);
        expect(vi.optimize).toHaveBeenCalledTimes(1);
        expect(vi.ensureVectorIndex).toHaveBeenCalledWith({ rebuild: false });
        await queue.close();
    });

    test('defers to pending writes, retries failure after new writes and cancels on close', async () => {
        const { queue, fts, docs } = setup();
        fts.optimize.mockRejectedValueOnce(Error('busy'));
        queue.upsertText(docs);
        await queue.flush();
        queue.upsertText([docs[0]]);
        await jest.advanceTimersByTimeAsync(5000);
        expect(fts.optimize).not.toHaveBeenCalled();
        await queue.flush();
        await jest.advanceTimersByTimeAsync(15000);
        expect(fts.optimize).toHaveBeenCalledTimes(1);
        queue.upsertText([docs[0]]);
        await queue.flush();
        await jest.advanceTimersByTimeAsync(5000);
        expect(fts.optimize).toHaveBeenCalledTimes(2);
        queue.upsertText(docs);
        await queue.close();
        await jest.advanceTimersByTimeAsync(60000);
        expect(fts.optimize).toHaveBeenCalledTimes(2);
    });

    test('a detached index and failed batches do not trigger compaction', async () => {
        const { queue, fts, docs } = setup();
        queue.upsertText(docs);
        await queue.flush();
        queue.forgetMaintenance(fts);
        fts.writeBatch.mockResolvedValue({ ok: false });
        queue.upsertText(docs);
        await queue.flush();
        await jest.advanceTimersByTimeAsync(10000);
        expect(fts.optimize).not.toHaveBeenCalled();
        await queue.close();
    });
});

test('background optimization incorporates new rows without replacing an existing cosine index', async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'syn-ann-'));
    try {
        const vi = new VectorIndex({ rootPath, dim: 16 });
        await vi.initialize();
        const append = async (start, count) => {
            const upserts = Array.from({ length: count }, (_, i) => ({
                docId: start + i,
                chunks: [{ chunkId: 0, vector: Array.from({ length: 16 }, (_, j) => Math.sin((start + i) * (j + 1))) }],
            }));
            expect((await vi.writeBatch({ upserts })).ok).toBe(true);
            expect(await vi.optimize()).not.toBeNull();
        };
        await append(1, 512);
        await vi.ensureVectorIndex({ rebuild: false });
        await append(513, 64);
        const table = await (await lancedb.connect(rootPath)).openTable('vec_text');
        const version = await table.version();
        await vi.ensureVectorIndex({ rebuild: false });
        await table.checkoutLatest();
        expect(await table.version()).toBe(version);
        const [index] = await table.listIndices();
        expect(index.numIndexedRows).toBe(576);
    } finally { await fs.rm(rootPath, { recursive: true, force: true }); }
});
