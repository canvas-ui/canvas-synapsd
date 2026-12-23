'use strict';

import { ulid } from 'ulid';
import debugInstance from 'debug';
import PrefixedStore from '../utils/PrefixedStore.js';
import { normalizeBitmapKey } from '../indexes/bitmaps/lib/keys.js';
import { EVENTS, createEvent } from '../utils/events.js';

const debug = debugInstance('canvas:synapsd');

// Owns tree metadata, defaults, cached instances, selection, and forwarding.
export default class TreeRegistry {
    #internalStore;
    #bitmapIndex;
    #createTreeInstance;
    #publish;
    #onContextCollection;
    #treeCache = new Map();
    #treeMetadata = new Map();
    #defaultTreeIds = { context: null, directory: null };
    // Membership key prefix of every tree, built when first asked for and
    // dropped when a tree is created, deleted or the registry is loaded.
    #membershipScopes = null;

    constructor({ internalStore, bitmapIndex, createTreeInstance, publish, onContextCollection }) {
        this.#internalStore = internalStore;
        this.#bitmapIndex = bitmapIndex;
        this.#createTreeInstance = createTreeInstance;
        this.#publish = publish;
        this.#onContextCollection = onContextCollection;
    }

    async initialize(defaultTrees) {
        await this.#loadTreeRegistry();
        await this.#ensureDefaultTrees(defaultTrees);
    }

    metadata() { return this.#treeMetadata.values(); }

    async reloadCached() {
        for (const tree of this.#treeCache.values()) { await tree.reload(); }
    }


    async listTrees(type = null) {
        const trees = Array.from(this.#treeMetadata.values());
        return type ? trees.filter((tree) => tree.type === type) : trees;
    }

    getTree(nameOrId) {
        if (!nameOrId) {
            return null;
        }

        const directMatch = this.#treeMetadata.get(String(nameOrId));
        if (directMatch) {
            return this.#instantiateTree(directMatch);
        }

        const normalized = this.#normalizeTreeName(nameOrId);
        for (const meta of this.#treeMetadata.values()) {
            if (this.#normalizeTreeName(meta.name) === normalized) {
                return this.#instantiateTree(meta);
            }
        }

        return null;
    }

    getDefaultContextTree() {
        return this.#getDefaultTreeByType('context');
    }

    getDefaultDirectoryTree() {
        return this.#getDefaultTreeByType('directory');
    }

    async createTree(name, type = 'context', options = {}) {
        const normalizedName = this.#normalizeTreeName(name);
        if (!normalizedName) { throw new Error('Tree name is required'); }
        if (!['context', 'directory'].includes(type)) { throw new Error(`Unsupported tree type "${type}"`); }
        if (this.getTree(name)) { throw new Error(`Tree already exists: ${name}`); }

        const now = new Date().toISOString();
        const meta = {
            id: options.id || ulid(),
            name: String(name).trim(),
            type,
            createdAt: now,
            updatedAt: now,
            isDefault: options.isDefault ?? !this.#defaultTreeIds[type],
            // Generic per-tree settings bag; synapsd only interprets generic
            // flags (e.g. linkContextRoot) — policy names live at the caller.
            settings: options.settings && typeof options.settings === 'object'
                ? { ...options.settings }
                : {},
        };

        await this.#internalStore.put(this.#treeMetaKey(meta.id), meta);
        this.#treeMetadata.set(meta.id, meta);
        this.#membershipScopes = null;
        if (meta.isDefault || !this.#defaultTreeIds[type]) {
            this.#defaultTreeIds[type] = meta.id;
        }

        const tree = this.#instantiateTree(meta);
        await tree.initialize();
        if (type === 'context' && meta.id === this.#defaultTreeIds.context) {
            this.#onContextCollection(tree.collection || this.contextCollection(meta.id));
        }

        this.#publish(EVENTS.TREE_CREATED, createEvent(EVENTS.TREE_CREATED, { treeId: meta.id, treeName: meta.name, treeType: meta.type }));
        return meta;
    }

    async deleteTree(nameOrId) {
        const meta = this.#resolveTreeMeta(nameOrId);
        if (!meta) { throw new Error(`Tree not found: ${nameOrId}`); }
        await this.#deleteTreeStorage(meta);
        this.#treeMetadata.delete(meta.id);
        this.#treeCache.delete(meta.id);
        this.#membershipScopes = null;
        if (this.#defaultTreeIds[meta.type] === meta.id) {
            this.#defaultTreeIds[meta.type] = null;
            const next = (await this.listTrees(meta.type))[0];
            if (next) {
                this.#defaultTreeIds[meta.type] = next.id;
            }
            if (meta.type === 'context') this.#onContextCollection(next ? this.contextCollection(next.id) : null);
        }
        this.#publish(EVENTS.TREE_DELETED, createEvent(EVENTS.TREE_DELETED, { treeId: meta.id, treeName: meta.name, treeType: meta.type }));
        return true;
    }

    async renameTree(nameOrId, newName) {
        const meta = this.#resolveTreeMeta(nameOrId);
        if (!meta) { throw new Error(`Tree not found: ${nameOrId}`); }
        if (this.getTree(newName)) { throw new Error(`Tree already exists: ${newName}`); }
        meta.name = String(newName).trim();
        meta.updatedAt = new Date().toISOString();
        await this.#internalStore.put(this.#treeMetaKey(meta.id), meta);
        // Update the cached instance so `tree.name` reflects the rename instead
        // of the stale construction-time value.
        const cached = this.#treeCache.get(meta.id);
        if (cached) { cached.name = meta.name; }
        this.#publish(EVENTS.TREE_RENAMED, createEvent(EVENTS.TREE_RENAMED, { treeId: meta.id, treeName: meta.name, treeType: meta.type }));
        return meta;
    }

    /**
     * Every place a document is filed, from the membership keys its reverse
     * index entry holds: one entry per tree, in `listTrees()` order, as
     * `{ tree, treeId, type, paths }`. A context tree entry also carries
     * `layers`, the ids of the layers held there without the root layer;
     * `paths` are the paths those layers cover.
     */
    documentPlacements(membershipKeys) {
        const { trees } = this.#scopes();
        const held = this.#heldPerTree(membershipKeys);
        return trees.map((scope, index) => this.#placement(scope, held[index]));
    }

    /** The entry `documentPlacements` gives for one tree. */
    documentPlacement(nameOrId, membershipKeys) {
        const tree = this.getTree(nameOrId);
        if (!tree) { throw new Error(`Tree not found: ${nameOrId}`); }
        const { trees } = this.#scopes();
        const index = trees.findIndex((scope) => scope.meta.id === tree.id);
        return this.#placement(trees[index], this.#heldPerTree(membershipKeys)[index]);
    }

    #scopes() {
        if (!this.#membershipScopes) {
            const trees = [];
            const byPrefix = new Map();
            for (const meta of this.#treeMetadata.values()) {
                const collection = meta.type === 'directory' ? this.directoryCollection(meta.id) : this.contextCollection(meta.id);
                byPrefix.set(normalizeBitmapKey(collection.prefix), trees.length);
                trees.push({ meta, tree: this.#instantiateTree(meta) });
            }
            this.#membershipScopes = { trees, byPrefix };
        }
        return this.#membershipScopes;
    }

    // Splits membership keys by the tree they belong to; what is left of each
    // key is the node or layer id in lower case. A membership key is
    // `vfs/<tree>/<node>` or `context/<tree>/<layer>`; tags, features and the
    // rest are skipped by their first letter.
    #heldPerTree(membershipKeys) {
        const { trees, byPrefix } = this.#scopes();
        const held = trees.map(() => []);
        for (const key of membershipKeys) {
            const first = key.charCodeAt(0);
            if (first !== 118 && first !== 99) { continue; }
            const cut = key.indexOf('/', key.indexOf('/') + 1);
            if (cut < 0) { continue; }
            const index = byPrefix.get(key.slice(0, cut + 1));
            if (index !== undefined) { held[index].push(key.slice(cut + 1)); }
        }
        return held;
    }

    #placement({ meta, tree }, keys) {
        const placement = { tree: meta.name, treeId: meta.id, type: meta.type, paths: [] };
        if (meta.type === 'directory') {
            for (const key of keys) {
                const path = tree.getPathByNodeKey(key);
                if (path && !placement.paths.includes(path)) { placement.paths.push(path); }
            }
            return placement;
        }
        placement.layers = [];
        if (keys.length === 0) { return placement; }
        placement.paths = tree.pathsCoveredByLayers(keys);
        const rootId = tree.rootLayer?.id;
        for (const key of keys) {
            const layer = tree.getLayerByKey(key);
            if (layer && layer.id !== rootId) { placement.layers.push(layer.id); }
        }
        return placement;
    }

    getTreePaths(nameOrId) {
        const tree = this.getTree(nameOrId);
        if (!tree) { throw new Error(`Tree not found: ${nameOrId}`); }
        return tree.paths;
    }

    getTreeJson(nameOrId) {
        const tree = this.getTree(nameOrId);
        if (!tree) { throw new Error(`Tree not found: ${nameOrId}`); }
        return tree.buildJsonTree();
    }

    // Emit a tree.document.* event for a context/directory selection. Emitting on
    // the tree means #registerTreeEvents stamps treeId/treeName/treeType, and the
    // workspace runtime listener adds workspaceId — the shape clients (browser
    // extension auto-open/close, web UI) rely on. Carries documentIds + the path
    // so consumers can fetch/close by id without inline document bodies.
    // Public: emit a tree-scoped document event for an already-known selection
    // (e.g. a scoped purge that deleted ids at a specific tree+path). Lets callers
    // that hold the selector drive cross-client auto-close without per-doc
    // membership reconstruction. Pass whichever of context/directory applies.
    emitTreeDocumentEvent(eventName, { context = null, directory = null, documentIds = [] } = {}) {
        this.emitDocumentEvent(eventName, 'context', context, documentIds);
        this.emitDocumentEvent(eventName, 'directory', directory, documentIds);
    }

    /**
     * Internal methods
     */

    async #loadTreeRegistry() {
        this.#treeMetadata.clear();
        this.#membershipScopes = null;
        this.#defaultTreeIds = { context: null, directory: null };

        const treeIds = new Set();
        for await (const key of this.#internalStore.getKeys({
            start: 'tree/',
            end: 'tree/\uffff',
        })) {
            const match = String(key).match(/^tree\/([^/]+)\/meta$/);
            if (match) {
                treeIds.add(match[1]);
            }
        }

        for (const treeId of treeIds) {
            const meta = this.#internalStore.get(this.#treeMetaKey(treeId));
            if (!meta) { continue; }
            this.#treeMetadata.set(meta.id, meta);
            if (meta.isDefault && !this.#defaultTreeIds[meta.type]) {
                this.#defaultTreeIds[meta.type] = meta.id;
            }
        }
    }

    // The host chooses which kinds to provision. Named trees are always loaded.
    async #ensureDefaultTrees(defaultTrees = [
        { name: 'default', type: 'context' },
        { name: 'directory', type: 'directory' },
    ]) {
        for (const { name, type, settings } of defaultTrees) {
            if (!(await this.listTrees(type)).length) {
                await this.createTree(name, type, { isDefault: true, settings });
            }
        }

        if (!this.#defaultTreeIds.context) {
            this.#defaultTreeIds.context = (await this.listTrees('context'))[0]?.id || null;
        }
        if (!this.#defaultTreeIds.directory) {
            this.#defaultTreeIds.directory = (await this.listTrees('directory'))[0]?.id || null;
        }

        if (this.#defaultTreeIds.context) {
            this.#onContextCollection(this.contextCollection(this.#defaultTreeIds.context));
        }

        for (const meta of this.#treeMetadata.values()) {
            debug('Initializing %s tree %s', meta.type, meta.id);
            await this.#instantiateTree(meta).initialize();
            debug('Initialized %s tree %s', meta.type, meta.id);
        }
    }

    #resolveTreeMeta(nameOrId, type = null) {
        const tree = this.getTree(nameOrId);
        if (!tree) {
            return null;
        }
        const meta = this.#treeMetadata.get(tree.id) || null;
        if (type && meta?.type !== type) {
            return null;
        }
        return meta;
    }

    #getDefaultTreeByType(type) {
        const treeId = this.#defaultTreeIds[type] || null;
        return treeId ? this.getTree(treeId) : null;
    }

    #instantiateTree(meta) {
        if (!meta) { return null; }
        if (this.#treeCache.has(meta.id)) {
            return this.#treeCache.get(meta.id);
        }

        const dataStore = new PrefixedStore(this.#internalStore, `tree/${meta.id}`);
        const tree = this.#createTreeInstance(meta.type, {
            dataStore,
            bitmapIndex: this.#bitmapIndex,
            treeId: meta.id,
            treeName: meta.name,
            settings: meta.settings,
            bitmapCollection: meta.type === 'directory'
                ? this.directoryCollection(meta.id)
                : this.contextCollection(meta.id),
        });

        this.#registerTreeEvents(tree, meta);
        this.#treeCache.set(meta.id, tree);
        return tree;
    }

    #registerTreeEvents(tree, meta) {
        if (tree.__synapsdTreeEventsBound) { return; }
        tree.__synapsdTreeEventsBound = true;
        const publish = this.#publish;
        tree.on('**', function (payload = {}) {
            const eventName = this.event;
            if (!eventName) { return; }
            const forwarded = payload && typeof payload === 'object' ? { ...payload } : { value: payload };
            if (!forwarded.treeId) { forwarded.treeId = meta.id; }
            if (!forwarded.treeName) { forwarded.treeName = meta.name; }
            if (!forwarded.treeType) { forwarded.treeType = meta.type; }
            if (!forwarded.source) { forwarded.source = 'tree'; }
            publish(eventName, forwarded);
        });
    }

    #treeMetaKey(treeId) {
        return `tree/${treeId}/meta`;
    }

    #normalizeTreeName(name) {
        return String(name ?? '')
            .normalize('NFKC')
            .trim()
            .replace(/\s+/g, ' ')
            .toLowerCase();
    }

    async #deleteTreeStorage(meta) {
        const internalKeys = [];
        for await (const key of this.#internalStore.getKeys({
            start: `tree/${meta.id}/`,
            end: `tree/${meta.id}/\uffff`,
        })) {
            internalKeys.push(key);
        }
        for (const key of internalKeys) {
            await this.#internalStore.remove(key);
        }

        const bitmapPrefix = meta.type === 'directory' ? `vfs/${meta.id}` : `context/${meta.id}`;
        const bitmapKeys = await this.#bitmapIndex.listBitmaps(bitmapPrefix);
        for (const key of bitmapKeys) {
            await this.#bitmapIndex.deleteBitmap(key);
        }
    }

    resolveSelection(type, spec, defaultPath = null) {
        if (typeof spec === 'string' || Array.isArray(spec)) {
            throw new Error(`Legacy ${type} path strings are no longer supported. Pass { tree, path } instead.`);
        }
        const pathFallbackKey = type === 'directory' ? 'directory' : 'context';
        const treeSelector = spec && typeof spec === 'object' && !Array.isArray(spec)
            ? (spec.tree ?? spec.treeId ?? spec.nameOrId ?? null)
            : null;
        const path = spec && typeof spec === 'object' && !Array.isArray(spec)
            ? (spec.path ?? spec[pathFallbackKey] ?? defaultPath)
            : (spec ?? defaultPath);
        const tree = treeSelector ? this.getTree(treeSelector) : this.#getDefaultTreeByType(type);
        if (!tree) {
            throw new Error(`No ${type} tree available`);
        }
        if (tree.type !== type) {
            throw new Error(`Tree "${tree.name}" is not a ${type} tree`);
        }
        return {
            tree,
            collection: type === 'context'
                ? this.contextCollection(tree.id)
                : this.directoryCollection(tree.id),
            path,
        };
    }

    resolveGenericSelection(selector = null, defaultPath = '/', fallbackType = 'context') {
        if (selector == null) {
            const tree = this.#getDefaultTreeByType(fallbackType);
            if (!tree) {
                throw new Error(`No ${fallbackType} tree available`);
            }
            return {
                type: tree.type,
                tree,
                path: defaultPath,
                spec: { tree: tree.id, path: defaultPath },
            };
        }

        if (typeof selector === 'string' || Array.isArray(selector)) {
            const tree = this.#getDefaultTreeByType(fallbackType);
            if (!tree) {
                throw new Error(`No ${fallbackType} tree available`);
            }
            return {
                type: tree.type,
                tree,
                path: selector,
                spec: { tree: tree.id, path: selector },
            };
        }

        if (typeof selector !== 'object' || Array.isArray(selector)) {
            throw new Error('Invalid tree selector');
        }

        if (Object.prototype.hasOwnProperty.call(selector, 'context')) {
            const { tree, path } = this.resolveSelection('context', {
                tree: selector.tree ?? selector.treeId ?? selector.nameOrId ?? null,
                path: selector.path ?? selector.context ?? defaultPath,
            }, defaultPath);
            return {
                type: 'context',
                tree,
                path,
                spec: { tree: tree.id, path },
            };
        }

        if (Object.prototype.hasOwnProperty.call(selector, 'directory')) {
            const { tree, path } = this.resolveSelection('directory', {
                tree: selector.tree ?? selector.treeId ?? selector.nameOrId ?? null,
                path: selector.path ?? selector.directory ?? defaultPath,
            }, defaultPath);
            return {
                type: 'directory',
                tree,
                path,
                spec: { tree: tree.id, path },
            };
        }

        const treeSelector = selector.tree ?? selector.treeId ?? selector.nameOrId ?? null;
        const tree = treeSelector ? this.getTree(treeSelector) : this.#getDefaultTreeByType(fallbackType);
        if (!tree) {
            throw new Error(`Tree not found: ${treeSelector}`);
        }

        const path = selector.path ?? defaultPath;
        return {
            type: tree.type,
            tree,
            path,
            spec: { tree: tree.id, path },
        };
    }

    contextCollection(treeId) {
        const name = `context/${treeId}`;
        return this.#bitmapIndex.getCollection(name) || this.#bitmapIndex.createCollection(name);
    }

    directoryCollection(treeId) {
        const name = `vfs/${treeId}`;
        return this.#bitmapIndex.getCollection(name) || this.#bitmapIndex.createCollection(name);
    }

    emitDocumentEvent(eventName, type, spec, documentIds) {
        if (!spec || !Array.isArray(documentIds) || documentIds.length === 0) { return; }
        try {
            const { tree, path } = this.resolveSelection(type, spec, '/');
            const contextSpec = Array.isArray(path) ? (path[0] ?? '/') : (path ?? '/');
            tree.emit(eventName, createEvent(eventName, { documentIds, contextSpec, source: 'tree' }));
        } catch (error) {
            debug(`emitDocumentEvent ${eventName} (${type}) failed: ${error.message}`);
        }
    }
}
