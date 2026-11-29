import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Db from '../src/index.js';

const tab = (url) => ({ schema: 'data/schema/tab', data: { url } });

// The journal sink is the record of what was written: one entry per committed
// document mutation, whether or not the write emitted events.
describe('Write journal', () => {
    let rootPath;
    let db;
    let journal;

    beforeEach(async () => {
        rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'synapsd-journal-'));
        journal = [];
        db = new Db({ path: rootPath, backupOnOpen: false, backupOnClose: false, onJournal: (entry) => journal.push(entry) });
        await db.start();
    });

    afterEach(async () => {
        if (db) { await db.shutdown().catch(() => {}); db = null; }
        if (rootPath) { await fs.rm(rootPath, { recursive: true, force: true }); rootPath = null; }
    });

    const ops = () => journal.map((entry) => entry.op);

    test('insert, update, link, unlink and delete each report one entry', async () => {
        const id = await db.put(tab('https://example.com/a'), {
            context: { path: '/inbox' }, provenance: { origin: 'rule', causedBy: 'evt-1', depth: 1 },
        });
        await db.put({ id, data: { url: 'https://example.com/a', title: 'A' } });
        await db.link(id, { context: { path: '/projects/x' } });
        await db.unlink(id, { context: { path: '/projects/x' } });
        await db.delete(id);

        expect(ops()).toEqual(['insert', 'update', 'link', 'unlink', 'delete']);
        const [insert, , link, unlink, removed] = journal;
        expect(insert.ids).toEqual([id]);
        expect(insert.documents[0].schema).toBe('data/schema/tab');
        expect(insert.context).toEqual({ path: '/inbox' });
        expect(insert.provenance).toEqual({ origin: 'rule', causedBy: 'evt-1', depth: 1 });
        expect(typeof insert.at).toBe('number');
        expect(link.context).toEqual({ path: '/projects/x' });
        expect(unlink.context.path).toEqual(['/projects/x']);
        // A delete carries the document as it was, since it can no longer be read.
        expect(removed.documents[0].data.url).toBe('https://example.com/a');
    });

    test('writes that emit no events are still journaled', async () => {
        const events = [];
        db.on('document.inserted', (evt) => events.push(evt));
        db.on('document.linked', (evt) => events.push(evt));
        db.on('document.deleted', (evt) => events.push(evt));

        const id = await db.put(tab('https://example.com/quiet'), { context: { path: '/inbox' }, emitEvent: false });
        await db.link(id, { context: { path: '/filed' }, emitEvent: false });
        await db.delete(id, { emitEvent: false });

        expect(events).toHaveLength(0);
        expect(ops()).toEqual(['insert', 'link', 'delete']);
        expect(journal.every((entry) => entry.silent === true)).toBe(true);
    });

    test('putMany reports inserts with their documents; linkMany only new memberships', async () => {
        const ids = await db.putMany([tab('https://example.com/1'), tab('https://example.com/2')], { context: { path: '/inbox' } });
        expect(journal).toHaveLength(1);
        expect(journal[0].op).toBe('insert');
        expect(journal[0].ids).toEqual(ids);
        expect(journal[0].documents.map((doc) => doc.data.url)).toEqual(['https://example.com/1', 'https://example.com/2']);

        await db.linkMany(ids, { context: { path: '/filed' } });
        await db.linkMany(ids, { context: { path: '/filed' } });
        const links = journal.filter((entry) => entry.op === 'link');
        expect(links).toHaveLength(1);
        expect(links[0].ids).toEqual(ids);

        await db.deleteMany(ids);
        const removed = journal.at(-1);
        expect(removed.op).toBe('delete');
        expect(removed.documents).toHaveLength(2);
    });

    test('a rolled-back batch reports nothing', async () => {
        await expect(db.batch(async () => {
            await db.put(tab('https://example.com/rollback'), { context: { path: '/inbox' } });
            throw new Error('abort');
        })).rejects.toThrow('abort');
        expect(journal).toHaveLength(0);
    });

    test('a throwing sink does not fail the write', async () => {
        const failing = new Db({
            path: await fs.mkdtemp(path.join(os.tmpdir(), 'synapsd-journal-throw-')), backupOnOpen: false, backupOnClose: false,
            onJournal: () => { throw new Error('sink down'); },
        });
        await failing.start();
        try {
            await expect(failing.put(tab('https://example.com/ok'), { context: { path: '/inbox' } })).resolves.toEqual(expect.any(Number));
        } finally {
            await failing.shutdown().catch(() => {});
        }
    });
});
