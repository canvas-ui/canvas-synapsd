'use strict';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Db from '../src/index.js';

const note = (title) => ({ schema: 'data/schema/note', data: { title, content: title } });

// has() answers for a selection of trees: a document filed only in another
// tree is not "in" the default context. existingIds() is existence alone.
describe('existingIds', () => {
    let rootPath;
    let db;

    beforeEach(async () => {
        rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'synapsd-existing-ids-'));
        db = new Db({ path: rootPath, backupOnOpen: false, backupOnClose: false });
        await db.start();
    });

    afterEach(async () => {
        if (db) { await db.shutdown().catch(() => {}); db = null; }
        if (rootPath) { await fs.rm(rootPath, { recursive: true, force: true }); rootPath = null; }
    });

    test('returns the ids that are stored, in the order given, wherever they are filed', async () => {
        await db.createTree('archive', 'directory', { isDefault: false });
        const filed = await db.put(note('filed'));
        const elsewhere = await db.put(note('elsewhere'), { context: null, directory: { tree: 'archive', path: '/2026' } });
        const gone = await db.put(note('gone'));
        await db.delete(gone);

        expect(db.existingIds([elsewhere, 999999, gone, filed])).toEqual([elsewhere, filed]);
        expect(db.existingIds([])).toEqual([]);
        expect(() => db.existingIds(filed)).toThrow('must be an array');
    });
});
