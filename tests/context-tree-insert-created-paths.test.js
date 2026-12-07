'use strict';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Db from '../src/index.js';

const note = (title) => ({ schema: 'data/schema/note', data: { title, content: title } });

// A context path is a set of layers, so a new tree node can file documents
// that already carry its layers without any document write. The insert event
// names the nodes it added so a listener can look at those members only.
describe('tree.path.inserted names the context tree nodes it created', () => {
    let rootPath;
    let db;
    let tree;
    let inserted;

    beforeEach(async () => {
        rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'synapsd-created-paths-'));
        db = new Db({ path: rootPath, backupOnOpen: false, backupOnClose: false });
        await db.start();
        await db.createTree('projects', 'context', { isDefault: false });
        tree = db.getTree('projects');
        inserted = [];
        db.on('tree.path.inserted', (event) => { if (event.treeId === tree.id) inserted.push(event); });
    });

    afterEach(async () => {
        if (db) { await db.shutdown().catch(() => {}); db = null; }
        if (rootPath) { await fs.rm(rootPath, { recursive: true, force: true }); rootPath = null; }
    });

    test('every new node is listed, shallowest first, and existing ancestors are not', async () => {
        await tree.insertPath('/work');
        expect(inserted.at(-1).createdPaths).toEqual(['/work']);

        await tree.insertPath('/work/music/live');
        expect(inserted.at(-1).path).toBe('/work/music/live');
        expect(inserted.at(-1).createdPaths).toEqual(['/work/music', '/work/music/live']);

        const events = inserted.length;
        await tree.insertPath('/work/music');
        expect(inserted.length).toBe(events);
    });

    test('a node made of existing layers reports the documents it now files', async () => {
        await tree.insertPath('/work');
        await tree.insertPath('/music');
        const id = await db.put(note('both'), { context: { tree: tree.id, path: '/work' } });
        await db.link(id, { context: { tree: tree.id, path: '/music' } });

        await tree.insertPath('/work/music');
        const event = inserted.at(-1);
        expect(event.createdPaths).toEqual(['/work/music']);
        expect(event.createdLayers).toEqual([]);
        expect((await tree.memberIds(event.createdPaths[0])).map(Number)).toEqual([id]);
    });
});
