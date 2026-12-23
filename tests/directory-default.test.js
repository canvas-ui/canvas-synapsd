import { expect, test } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Db from '../src/index.js';

test('a directory-first host provisions only folders and preserves optional trees on reopen', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'synapsd-directory-default-'));
    const open = async () => {
        const db = new Db({ path: root, backupOnOpen: false, backupOnClose: false, semantic: { enabled: false },
            defaultTrees: [{ name: 'directory', type: 'directory', settings: { linkContextRoot: false, protected: true } }] });
        await db.start();
        return db;
    };
    let db;
    try {
        db = await open();
        expect((await db.listTrees()).map(tree => tree.name)).toEqual(['directory']);
        expect(db.getDefaultContextTree()).toBeNull();
        const folder = db.getDefaultDirectoryTree();
        expect(folder.settings.protected).toBe(true);
        const note = title => ({ schema: 'data/schema/note', data: { title, content: title } });
        const id = await db.put(note('school'), { paths: ['dir:/School/Photos'] });
        const loose = await db.put(note('loose'), { paths: ['dir:/'] });
        expect(await folder.memberIds('/')).toEqual([loose]);
        expect((await folder.findRecursive('/')).toArray()).toEqual([id, loose]);
        expect(await folder.memberIds('/School')).toEqual([]);
        expect(await folder.memberIds('/School/Photos')).toEqual([id]);
        await db.createTree('topics', 'context');
        await db.createTree('archive', 'directory');
        await db.link(id, { context: { tree: 'topics', path: '/Family' } });
        const other = await db.put(note('home'), { paths: ['dir:/Home/Photos'] });
        expect((await db.listDocumentPlacements(other)).filter(p => p.paths.length).map(p => p.tree)).toEqual(['directory']);
        await db.shutdown();
        db = await open();
        expect(db.getDefaultContextTree().name).toBe('topics');
        expect(db.getDefaultDirectoryTree().id).toBe(folder.id);
        expect(db.getTree('archive').type).toBe('directory');
        expect(await db.getTree('topics').memberIds('/Family')).toEqual([id]);
        const topics = db.getTree('topics');
        await db.link(id, { context: { tree: 'topics', path: '/Private' } });
        await db.unlinkContextLayers(id, topics.id, topics.resolveLayerIds('/Family'), { releaseRoot: true });
        expect(await topics.memberIds('/')).toContain(id);
        expect(await topics.memberIds('/Private')).toContain(id);
        await db.unlinkContextLayers(id, topics.id, topics.resolveLayerIds('/Private'), { releaseRoot: true });
        expect(await topics.memberIds('/')).not.toContain(id);
        expect(await db.getDefaultDirectoryTree().memberIds('/School/Photos')).toEqual([id]);
        await db.deleteTree('topics');
        expect(db.getDefaultContextTree()).toBeNull();
        await db.shutdown();
        db = await open();
        expect(await db.listTrees('context')).toEqual([]);
        expect(await db.getDefaultDirectoryTree().memberIds('/School/Photos')).toEqual([id]);
    } finally {
        await db?.shutdown();
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('changing host defaults leaves existing context and directory placements intact', async () => {
    const path = await fs.mkdtemp(os.tmpdir() + '/synapsd-existing-');
    const config = { path, backupOnOpen: false, backupOnClose: false, semantic: { enabled: false } };
    let db = new Db(config);
    try {
        await db.start();
        const note = title => ({ schema: 'data/schema/note', data: { title, content: title } });
        const contextId = db.getDefaultContextTree().id;
        const original = await db.put(note('Family'), { context: { tree: contextId, path: '/Family' } });
        const second = await db.put(note('School'), { paths: ['dir:/School'] });
        const before = await Promise.all([original, second].map(id => db.listDocumentPlacements(id)));
        await db.shutdown();
        db = new Db({ ...config, defaultTrees: [{ name: 'directory', type: 'directory' }] });
        await db.start();
        expect(db.getDefaultContextTree().id).toBe(contextId);
        expect(await Promise.all([original, second].map(id => db.listDocumentPlacements(id)))).toEqual(before);
        expect(await db.getTree(contextId).memberIds('/Family')).toEqual([original]);
    } finally {
        await db.shutdown();
        await fs.rm(path, { recursive: true, force: true });
    }
});
