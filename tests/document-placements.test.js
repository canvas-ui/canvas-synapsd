'use strict';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Db from '../src/index.js';
import DirectoryTree from '../src/views/DirectoryTree.js';

const note = (title) => ({ schema: 'data/schema/note', data: { title, content: title } });
const ok = (result) => {
    if (result && typeof result === 'object' && result.error) { throw new Error(result.error); }
    return result;
};

// What listDocumentPlacements must answer, recomputed from the reverse index
// and the trees as they are at this moment, with nothing remembered between
// calls: node paths come from the tree's JSON, layers from the layer store.
async function recomputed(db, id) {
    const keys = await db.getBitmapsForDocument(id);
    const placements = [];
    for (const meta of await db.listTrees()) {
        const tree = db.getTree(meta.id);
        const prefix = `${meta.type === 'directory' ? 'vfs' : 'context'}/${meta.id.toLowerCase()}/`;
        const held = keys.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
        const placement = { tree: meta.name, treeId: meta.id, type: meta.type, paths: [] };
        if (meta.type === 'directory') {
            const pathOf = new Map();
            const walk = (node, at) => {
                pathOf.set(String(node.id).toLowerCase(), at);
                for (const child of node.children) { walk(child, `${at === '/' ? '' : at}/${child.name}`); }
            };
            walk(tree.buildJsonTree(), '/');
            placement.paths = [...new Set(held.map((key) => pathOf.get(key)).filter(Boolean))];
        } else {
            const set = new Set(held);
            const json = tree.buildJsonTree();
            if (set.has(String(json.id).toLowerCase())) { placement.paths.push('/'); }
            const descend = (node, at) => {
                for (const child of node.children) {
                    if (!set.has(String(child.id).toLowerCase())) { continue; }
                    placement.paths.push(`${at}/${child.name}`);
                    descend(child, `${at}/${child.name}`);
                }
            };
            descend(json, '');
            placement.layers = held
                .map((key) => tree.getLayerById(key) ?? tree.getLayerById(key.toUpperCase()))
                .filter((layer) => layer && layer.id !== tree.rootLayer.id)
                .map((layer) => layer.id);
        }
        placements.push(placement);
    }
    return placements;
}

describe('document placements', () => {
    let rootPath;
    let db;
    let files;
    let projects;
    const ids = new Map();

    const dir = (treePath) => ({ directory: { tree: files.id, path: treePath } });
    const ctx = (treePath) => ({ context: { tree: projects.id, path: treePath } });
    const placed = async (name, treeName) => (await db.listDocumentPlacements(ids.get(name))).find((entry) => entry.tree === treeName);
    const layerNames = (entry) => entry.layers.map((id) => projects.getLayerById(id).name);

    // Every document, against the recomputed answer and the single-tree lookups.
    async function verify() {
        for (const id of ids.values()) {
            const placements = await db.listDocumentPlacements(id);
            expect(placements).toEqual(await recomputed(db, id));
            for (const entry of placements) {
                expect(await db.listDocumentTreeMemberships(id, entry.treeId)).toEqual(entry.paths);
                if (entry.type === 'directory') { expect(await db.listDocumentTreePaths(id, entry.treeId)).toEqual(entry.paths); }
                else { expect(await db.listDocumentContextLayers(id, entry.treeId)).toEqual(entry.layers); }
            }
        }
    }
    // Reads before the change too, so an answer remembered from before it would show.
    async function change(action) {
        await verify();
        ok(await action());
        await verify();
    }

    beforeEach(async () => {
        rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'synapsd-placements-'));
        db = new Db({ path: rootPath, backupOnOpen: false, backupOnClose: false, semantic: { enabled: false } });
        await db.start();
        await db.createTree('files', 'directory', { isDefault: false });
        await db.createTree('projects', 'context', { isDefault: false });
        files = db.getTree('files');
        projects = db.getTree('projects');
        ids.clear();
        ids.set('report', await db.put(note('report'), { ...dir('/clients/acme/2026'), ...ctx('/work/acme/2026') }));
        ids.set('contract', await db.put(note('contract'), { ...dir('/clients/acme'), ...ctx('/work/acme') }));
        ids.set('photo', await db.put(note('photo'), { ...dir('/photos'), ...ctx('/home/2026') }));
        ids.set('loose', await db.put(note('loose'), {}));
    });

    afterEach(async () => {
        if (db) { await db.shutdown().catch(() => {}); db = null; }
        if (rootPath) { await fs.rm(rootPath, { recursive: true, force: true }); rootPath = null; }
    });

    test('one entry per tree, in listTrees order, with layers on context trees only', async () => {
        const trees = await db.listTrees();
        const placements = await db.listDocumentPlacements(ids.get('report'));

        expect(placements.map((entry) => entry.treeId)).toEqual(trees.map((tree) => tree.id));
        expect(placements.map((entry) => entry.type)).toEqual(trees.map((tree) => tree.type));
        const inFiles = placements.find((entry) => entry.tree === 'files');
        expect(inFiles).toEqual({ tree: 'files', treeId: files.id, type: 'directory', paths: ['/clients/acme/2026'] });
        const inProjects = placements.find((entry) => entry.tree === 'projects');
        expect(inProjects.paths).toEqual(['/', '/work', '/work/acme', '/work/acme/2026']);
        expect(layerNames(inProjects).sort()).toEqual(['2026', 'acme', 'work']);
        for (const entry of placements) { expect('layers' in entry).toBe(entry.type === 'context'); }

        const loose = await db.listDocumentPlacements(ids.get('loose'));
        expect(loose.find((entry) => entry.tree === 'files').paths).toEqual([]);
        expect(loose.find((entry) => entry.tree === 'projects')).toMatchObject({ paths: [], layers: [] });
        await verify();
    });

    test('rejects a missing document id and a tree of the wrong kind', async () => {
        await expect(db.listDocumentPlacements(null)).rejects.toThrow(/Document ID required/);
        await expect(db.listDocumentTreePaths(ids.get('report'), 'projects')).rejects.toThrow(/not a directory tree/);
        await expect(db.listDocumentContextLayers(ids.get('report'), 'files')).rejects.toThrow(/not a context tree/);
        await expect(db.listDocumentTreeMemberships(ids.get('report'), 'nowhere')).rejects.toThrow(/Tree not found/);
    });

    test('a renamed folder renames the path of everything below it', async () => {
        await change(() => files.movePath('/clients/acme', '/clients/acme-corp'));
        expect((await placed('contract', 'files')).paths).toEqual(['/clients/acme-corp']);
        expect((await placed('report', 'files')).paths).toEqual(['/clients/acme-corp/2026']);
        expect((await placed('photo', 'files')).paths).toEqual(['/photos']);
    });

    test('a moved folder moves the path of everything below it, again after a second move', async () => {
        await change(() => files.movePath('/clients/acme', '/archive/old/acme'));
        expect((await placed('report', 'files')).paths).toEqual(['/archive/old/acme/2026']);
        await change(() => files.movePath('/archive', '/photos/archive'));
        expect((await placed('report', 'files')).paths).toEqual(['/photos/archive/old/acme/2026']);
        expect((await placed('contract', 'files')).paths).toEqual(['/photos/archive/old/acme']);
        await change(() => files.movePath('/photos/archive/old/acme/2026', '/2026'));
        expect((await placed('report', 'files')).paths).toEqual(['/2026']);
        expect((await placed('contract', 'files')).paths).toEqual(['/photos/archive/old/acme']);
    });

    test('a removed folder is no longer a placement, and its name can be used again', async () => {
        await change(() => files.removePath('/clients/acme/2026', true));
        expect((await placed('report', 'files')).paths).toEqual([]);
        expect((await placed('contract', 'files')).paths).toEqual(['/clients/acme']);
        await change(() => files.removePath('/clients', true));
        expect((await placed('contract', 'files')).paths).toEqual([]);

        await change(() => db.link(ids.get('report'), { ...dir('/clients/acme/2026'), features: [] }));
        expect((await placed('report', 'files')).paths).toEqual(['/clients/acme/2026']);
    });

    test('a copied folder is a placement of every document it took over, and takes new ones', async () => {
        const listed = async (treePath) => (await db.list({ ...dir(treePath), idsOnly: true, limit: 0 })).slice().sort();
        await change(() => files.copyPath('/clients', '/clients-copy', true));
        expect((await placed('report', 'files')).paths.sort()).toEqual(['/clients-copy/acme/2026', '/clients/acme/2026']);
        expect((await placed('contract', 'files')).paths.sort()).toEqual(['/clients-copy/acme', '/clients/acme']);
        expect((await placed('photo', 'files')).paths).toEqual(['/photos']);
        // What a folder lists and what its documents say about themselves agree.
        expect(await listed('/clients-copy/acme/2026')).toEqual([ids.get('report')]);
        expect(await listed('/clients-copy/acme')).toContain(ids.get('contract'));

        await change(async () => { ids.set('added', await db.put(note('added'), dir('/clients-copy/acme'))); });
        expect((await placed('added', 'files')).paths).toEqual(['/clients-copy/acme']);
        await change(() => files.movePath('/clients-copy', '/renamed-copy'));
        expect((await placed('added', 'files')).paths).toEqual(['/renamed-copy/acme']);
        expect((await placed('report', 'files')).paths.sort()).toEqual(['/clients/acme/2026', '/renamed-copy/acme/2026']);

        // Leaving the original folder keeps the document filed in the copy, and removing the copy ends that.
        await change(() => db.unlink(ids.get('report'), { context: null, ...dir('/clients/acme/2026') }));
        expect((await placed('report', 'files')).paths).toEqual(['/renamed-copy/acme/2026']);
        await change(() => files.removePath('/renamed-copy', true));
        expect((await placed('report', 'files')).paths).toEqual([]);
        expect((await placed('contract', 'files')).paths).toEqual(['/clients/acme']);
    });

    test('a folder copied without its subfolders takes only its own documents', async () => {
        await change(() => files.copyPath('/clients/acme', '/acme-only', false));
        expect((await placed('contract', 'files')).paths.sort()).toEqual(['/acme-only', '/clients/acme']);
        expect((await placed('report', 'files')).paths).toEqual(['/clients/acme/2026']);
    });

    test('linking and unlinking a document changes only that document', async () => {
        await change(() => db.link(ids.get('report'), { ...dir('/photos'), features: [] }));
        expect((await placed('report', 'files')).paths).toEqual(['/clients/acme/2026', '/photos']);
        await change(() => db.link(ids.get('loose'), { ...dir('/'), features: [] }));
        expect((await placed('loose', 'files')).paths).toEqual(['/']);
        await change(() => db.unlink(ids.get('report'), { context: null, ...dir('/clients/acme/2026') }));
        expect((await placed('report', 'files')).paths).toEqual(['/photos']);
        expect((await placed('photo', 'files')).paths).toEqual(['/photos']);
    });

    test('a folder created after a lookup is found, also in the default directory tree', async () => {
        await change(() => files.insertPath('/clients/acme/2026/q1'));
        await change(async () => { ids.set('q1', await db.put(note('q1'), dir('/clients/acme/2026/q1'))); });
        expect((await placed('q1', 'files')).paths).toEqual(['/clients/acme/2026/q1']);

        const directory = db.getDefaultDirectoryTree();
        await change(async () => { ids.set('inbox', await db.put(note('inbox'), { directory: { path: '/inbox/2026' } })); });
        expect((await placed('inbox', directory.name)).paths).toEqual(['/inbox/2026']);
        await change(() => directory.movePath('/inbox', '/archive'));
        expect((await placed('inbox', directory.name)).paths).toEqual(['/archive/2026']);
    });

    test('a folder move that is rolled back leaves the paths as they were', async () => {
        await verify();
        await expect(db.batch(async () => {
            ok(await files.movePath('/clients/acme', '/clients/gone'));
            expect((await placed('report', 'files')).paths).toEqual(['/clients/gone/2026']);
            throw new Error('abandon the batch');
        })).rejects.toThrow('abandon the batch');
        expect((await placed('report', 'files')).paths).toEqual(['/clients/acme/2026']);
        expect((await placed('contract', 'files')).paths).toEqual(['/clients/acme']);
        await verify();
    });

    test('context paths follow inserts, moves and removals of the paths that carry the layers', async () => {
        await change(() => projects.insertPath('/work/acme/2026/q1'));
        await change(async () => { ids.set('q1', await db.put(note('q1'), ctx('/work/acme/2026/q1'))); });
        expect((await placed('q1', 'projects')).paths).toEqual(['/', '/work', '/work/acme', '/work/acme/2026', '/work/acme/2026/q1']);

        // The moved branch sits under a layer these documents do not hold.
        await change(() => projects.insertPath('/clients'));
        await change(() => projects.movePath('/work/acme', '/clients', true));
        expect((await placed('report', 'projects')).paths).toEqual(['/', '/work']);
        expect(layerNames(await placed('report', 'projects')).sort()).toEqual(['2026', 'acme', 'work']);

        await change(() => projects.movePath('/clients/acme', '/work', true));
        expect((await placed('report', 'projects')).paths).toEqual(['/', '/work', '/work/acme', '/work/acme/2026']);

        await change(() => projects.removePath('/work/acme/2026', true));
        expect((await placed('report', 'projects')).paths).toEqual(['/', '/work', '/work/acme']);
        // The layer outlives the path: it is still part of the membership.
        expect(layerNames(await placed('report', 'projects')).sort()).toEqual(['2026', 'acme', 'work']);
    });

    test('a renamed layer renames the paths, a deleted layer leaves the membership', async () => {
        await change(() => projects.renameLayer('acme', 'acme-corp'));
        expect((await placed('report', 'projects')).paths).toEqual(['/', '/work', '/work/acme-corp', '/work/acme-corp/2026']);
        // A move onto the same node in another case renames its layer.
        await change(() => projects.movePath('/work/acme-corp', '/work/Acme-Corp'));
        expect((await placed('contract', 'projects')).paths).toEqual(['/', '/work', '/work/Acme-Corp']);

        await change(() => projects.removePath('/home/2026', false));
        await change(() => projects.removePath('/work/Acme-Corp/2026', false));
        await change(() => projects.deleteLayer('2026'));
        expect(layerNames(await placed('report', 'projects')).sort()).toEqual(['Acme-Corp', 'work']);
        expect(layerNames(await placed('photo', 'projects'))).toEqual(['home']);
    });

    test('merge down gives every document of the leaf layer its new ancestors, and subtract down takes them back', async () => {
        const listed = async (treePath) => (await db.list({ ...ctx(treePath), idsOnly: true, limit: 0 })).slice().sort();
        await change(() => projects.insertPath('/clients'));
        await change(() => projects.movePath('/work/acme', '/clients', true));
        // The moved branch sits under a layer its documents do not hold yet.
        expect((await placed('report', 'projects')).paths).toEqual(['/', '/work']);
        expect(await listed('/clients/acme/2026')).toEqual([]);

        // `2026` is also the layer of the photo under /home, so both documents follow it.
        await change(() => projects.mergeDown('/clients/acme/2026'));
        expect((await placed('report', 'projects')).paths).toEqual(['/', '/clients', '/clients/acme', '/clients/acme/2026', '/work']);
        expect(layerNames(await placed('report', 'projects')).sort()).toEqual(['2026', 'acme', 'clients', 'work']);
        expect((await placed('photo', 'projects')).paths).toEqual(['/', '/clients', '/clients/acme', '/clients/acme/2026', '/home', '/home/2026']);
        expect((await placed('contract', 'projects')).paths).toEqual(['/', '/work']);
        expect(await listed('/clients/acme/2026')).toEqual([ids.get('report'), ids.get('photo')].sort());

        await change(() => projects.subtractDown('/clients/acme/2026'));
        expect((await placed('report', 'projects')).paths).toEqual(['/', '/work']);
        expect(layerNames(await placed('report', 'projects')).sort()).toEqual(['2026', 'work']);
        expect((await placed('photo', 'projects')).paths).toEqual(['/', '/home', '/home/2026']);
        expect(await listed('/clients/acme/2026')).toEqual([]);
    });

    test('merging and subtracting a layer by name does the same for its documents', async () => {
        await change(() => projects.insertPath('/archive'));
        await change(() => projects.mergeLayer('acme', ['archive']));
        expect((await placed('report', 'projects')).paths).toContain('/archive');
        expect((await placed('contract', 'projects')).paths).toContain('/archive');
        expect((await placed('photo', 'projects')).paths).not.toContain('/archive');
        await change(() => projects.subtractLayer('acme', ['archive']));
        expect((await placed('report', 'projects')).paths).not.toContain('/archive');
        expect(layerNames(await placed('contract', 'projects')).sort()).toEqual(['acme', 'work']);
    });

    test('a copied context branch shares its layers, so documents are filed under the copy at once', async () => {
        await change(() => projects.insertPath('/archive'));
        await change(() => projects.copyPath('/work/acme', '/archive', true));
        await change(() => db.link(ids.get('loose'), { ...ctx('/archive/acme'), features: [] }));
        expect((await placed('loose', 'projects')).paths).toEqual(['/', '/archive', '/archive/acme']);
    });

    test('a shared layer counts only where the rest of the path is held, whatever the width of the tree', async () => {
        for (let index = 0; index < 40; index++) { ok(await projects.insertPath(`/area${index}/2026`)); }
        await verify();
        expect((await placed('photo', 'projects')).paths).toEqual(['/', '/home', '/home/2026']);
        await change(() => db.link(ids.get('photo'), { ...ctx('/area7/2026'), features: [] }));
        expect((await placed('photo', 'projects')).paths).toEqual(['/', '/area7', '/area7/2026', '/home', '/home/2026']);
    });

    test('a created tree appears, a renamed tree changes its name, a deleted tree is gone', async () => {
        await change(() => db.createTree('later', 'directory', { isDefault: false }));
        expect(await placed('report', 'later')).toEqual({ tree: 'later', treeId: db.getTree('later').id, type: 'directory', paths: [] });
        await change(() => db.link(ids.get('report'), { directory: { tree: 'later', path: '/first' }, features: [] }));
        expect((await placed('report', 'later')).paths).toEqual(['/first']);

        await change(() => db.renameTree('later', 'sooner'));
        expect(await placed('report', 'later')).toBeUndefined();
        expect((await placed('report', 'sooner')).paths).toEqual(['/first']);

        await change(() => db.createTree('topics', 'context', { isDefault: false }));
        await change(() => db.link(ids.get('report'), { context: { tree: 'topics', path: '/law' }, features: [] }));
        expect((await placed('report', 'topics')).paths).toEqual(['/', '/law']);

        await change(() => db.deleteTree('sooner'));
        expect(await placed('report', 'sooner')).toBeUndefined();
        await change(() => db.deleteTree('files'));
        await change(() => db.deleteTree('projects'));
        expect((await db.listDocumentPlacements(ids.get('report'))).map((entry) => entry.tree)).toEqual((await db.listTrees()).map((tree) => tree.name));
        expect((await placed('report', 'topics')).paths).toEqual(['/', '/law']);
    });

    test('placements survive a restart', async () => {
        await change(() => files.movePath('/clients/acme', '/clients/acme-corp'));
        // Trees are listed in another order after a restart; the entries are the same.
        const byTree = (placements) => [...placements].sort((a, b) => a.treeId.localeCompare(b.treeId));
        const all = async () => Promise.all([...ids.values()].map(async (id) => byTree(await db.listDocumentPlacements(id))));
        const before = await all();
        await db.shutdown();
        db = new Db({ path: rootPath, backupOnOpen: false, backupOnClose: false, semantic: { enabled: false } });
        await db.start();
        files = db.getTree('files');
        projects = db.getTree('projects');
        expect(await all()).toEqual(before);
        expect((await placed('report', 'files')).paths).toEqual(['/clients/acme-corp/2026']);
        await verify();
    });
});

describe('directory tree node paths', () => {
    // A store whose writes land only when the test lets them.
    function fixture(rows) {
        const records = new Map(rows.map((row) => [`nodes/${row.id}`, row]));
        const waiting = [];
        const tree = new DirectoryTree({
            dataStore: {
                get: (key) => records.get(key),
                put: (key, value) => new Promise((resolve) => { waiting.push(() => { records.set(key, value); resolve(); }); }),
                remove: async (key) => { records.delete(key); },
            },
            bitmapIndex: { createCollection: () => ({ deleteBitmap: async () => true }) }, treeId: 'test-tree',
        });
        const land = () => { for (const write of waiting.splice(0)) { write(); } };
        return { tree, records, waiting, land };
    }
    const rows = () => [
        { id: 'root', name: '/', childIds: ['A'] },
        { id: 'A', name: 'a', parentId: 'root', childIds: ['B'] },
        { id: 'B', name: 'b', parentId: 'A', childIds: [] },
    ];

    test('a reload forgets paths read before the store was put back', async () => {
        const { tree, records } = fixture(rows());
        await tree.initialize();
        expect(tree.getPathByNodeId('B')).toBe('/a/b');
        records.set('nodes/A', { id: 'A', name: 'restored', parentId: 'root', childIds: ['B'] });
        await tree.reload();
        expect(tree.getPathByNodeId('B')).toBe('/restored/b');
    });

    test('a path read while a rename is being written does not outlive the write', async () => {
        const { tree, waiting, land } = fixture(rows());
        await tree.initialize();
        const moving = tree.movePath('/a', '/renamed');
        while (waiting.length < 3) { await new Promise((resolve) => setImmediate(resolve)); }
        // The store still holds the old name: this read is correct now and must not be kept.
        expect(tree.getPathByNodeId('B')).toBe('/a/b');
        land();
        await moving;
        expect(tree.getPathByNodeId('B')).toBe('/renamed/b');
        expect(tree.getPathByNodeId('A')).toBe('/renamed');
    });

    test('a removed node has no path, whoever still holds its id', async () => {
        const { tree, waiting, land } = fixture(rows());
        await tree.initialize();
        expect(tree.getPathByNodeId('B')).toBe('/a/b');
        const removing = tree.removePath('/a', true);
        while (waiting.length < 1) { await new Promise((resolve) => setImmediate(resolve)); }
        land();
        await removing;
        expect(tree.getPathByNodeId('B')).toBeNull();
        expect(tree.getPathByNodeId('A')).toBeNull();
    });

    test('keys name nodes in lower case, and the root by its own id', async () => {
        const { tree } = fixture([
            { id: 'root', name: '/', childIds: ['01ARZ3NDEKTSV4RRFFQ69G5FAV'] },
            { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', name: 'inbox', parentId: 'root', childIds: [] },
        ]);
        await tree.initialize();
        expect(tree.getPathByNodeKey('01arz3ndektsv4rrffq69g5fav')).toBe('/inbox');
        expect(tree.getPathByNodeKey('root')).toBe('/');
        expect(tree.getPathByNodeKey('01arz3ndektsv4rrffq69g5faw')).toBeNull();
        expect(tree.getPathByNodeKey('')).toBeNull();
    });
});
