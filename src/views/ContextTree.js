'use strict';

// Utils
import roaring from 'roaring';
import EventEmitter from 'eventemitter2';
import debugInstance from 'debug';
const debug = debugInstance('canvas:synapsd:context-tree');

// Modules
import TreeNode from './lib/TreeNode.js';
import LayerIndex from './lib/LayerIndex.js';
import BaseLayer from '../schemas/internal/layers/BaseLayer.js';
import { EVENTS } from '../utils/events.js';
import { buildTreeEventPayload } from './lib/treeEvents.js';

// Legacy default written by older BaseLayer; replaced at render time so
// pre-existing context layers don't show "Canvas layer" in the UI.
const LEGACY_DEFAULT_DESCRIPTION = 'Canvas layer';

// ULID/UUID detection: starts with 'layer/' or looks like a raw ID (26-char ULID or UUID with dashes)
const looksLikeId = (s) => typeof s === 'string' && (s.startsWith('layer/') || /^[0-9A-Z]{26}$/.test(s) || s.includes('-'));

/**
 * ContextTree
 *
 * Directory-like tree structure where each "directory" resembles a database view
 * constructed out of "context layers" tied to bitmaps. Layers(and therefore bitmaps)
 * are always indexed based on uuids but presented with the name of the layer(or its
 * label if present) as a standard path string.
 *
 * A example tree path "/foo/bar/baz" therefore represents 3 layers:
 * - foo (uuid1)
 * - bar (uuid2)
 * - baz (uuid3)
 *
 * Listing documents for path /foo/bar/baz does a logical AND of all 3 bitmaps.
 * /foo/reports/2024 and /bar/reports/2024 represent the same "reports" layer,
 * a position within the tree filters your documents.
 *
 * This architecture enables a set of very interesting features besides giving you
 * data deduplication out of the box. We can index content wherever its located and
 * present it in an evolving ad-hoc tree structure that suits your current context.
 *
 * Module was originally part of tha canvas _context_ and later _workspace_ module
 * but is now being moved to synapsd as it is conceptually a better fit, esp with the
 * more bitmap-centric methods we're adding(mergeUp/mergeDown etc).
 */
class ContextTree extends EventEmitter {

    // Data store
    #dataStore = null; // Single data store for layers and the persistent tree structure
    #bitmapCollection = null;
    #treeId = null;
    #treeName = null;
    #settings = {};

    // Runtime state
    #initialized = false;

    #db = null;
    #layerIndex;

    constructor(options = {}) {
        super({
            wildcard: true,
            delimiter: '.',
            newListener: false,
            maxListeners: 100,
            ...(options.eventEmitterOptions || {}),
        });

        if (!options.dataStore) { throw new Error('ContextTree requires a dataStore reference'); }
        this.#dataStore = options.dataStore;


        // Initialize the layer index class
        this.#layerIndex = new LayerIndex(this.#dataStore, options);
        if (options.db) {
            this.#db = options.db;
        }
        this.#bitmapCollection = options.bitmapCollection || null;
        this.#treeId = options.treeId || null;
        this.#treeName = options.treeName || options.name || this.#treeId;
        this.#settings = options.settings && typeof options.settings === 'object' ? options.settings : {};

        // Options

        // Root node
        this.rootLayer = null;
        this.root = null;
    }

    async initialize() {
        debug('Initializing context tree...');
        await this.#layerIndex.initializeIndex();

        // Root layer is always created by the layer index(as a built-in layer)
        // TODO: We should probably move the logic here
        const rootLayer = this.#layerIndex.getLayerByName('/');
        if (!rootLayer) { throw new Error('Root layer not found'); }

        // Root node
        this.rootLayer = rootLayer;
        this.root = new TreeNode(rootLayer.id, rootLayer);

        // Load the tree from the data store
        await this.#loadTreeFromDataStore();

        debug('Context tree initialized');
        debug(JSON.stringify(this.buildJsonTree(), null, 2));

        this.#initialized = true;
    }

    // Reload rolled-back tree state without replacing the public tree instance.
    async reload() {
        await this.#layerIndex.reload();
        await this.initialize();
    }

    /**
     * ============================================================================
     * Getters / Setters
     * ============================================================================
     */

    get layers() {
        if (!this.#initialized) { throw new Error('ContextTree not initialized'); }
        return this.#layerIndex.listLayers();
    }

    get id() { return this.#treeId; }
    get name() { return this.#treeName; }
    // Keep the cached instance name in sync when the tree is renamed in the
    // registry, otherwise callers that read `tree.name` (e.g. persisting a
    // share's treeName) capture the stale construction-time name.
    set name(value) { if (value) {this.#treeName = String(value);} }
    get type() { return 'context'; }
    get settings() { return this.#settings; }
    get collection() { return this.#bitmapCollection; }

    get paths() {
        return this.#buildPathArray();
    }

    getLayer(name, options = {}) {
        if (!this.#initialized) { throw new Error('ContextTree not initialized'); }
        if (!name) { return undefined; }
        return this.#layerIndex.getLayerByName(name, options);
    }

    getLayerById(id) {
        if (!this.#initialized) { throw new Error('ContextTree not initialized'); }
        if (!id) { return undefined; }
        return this.#layerIndex.getLayerByID(id);
    }

    /** The stored layer a membership bitmap key names; keys carry layer ids in lower case. */
    getLayerByKey(key) {
        if (!this.#initialized) { throw new Error('ContextTree not initialized'); }
        return this.#layerIndex.getLayerByKey(key);
    }

    getPathByLayerId(id) {
        if (!this.#initialized) { throw new Error('ContextTree not initialized'); }
        if (!id) { return null; }
        if (id === this.rootLayer?.id) { return '/'; }

        const findPath = (node, parentPath = '') => {
            const currentPath = node.payload?.name === '/'
                ? '/'
                : (!parentPath || parentPath === '/' ? `/${node.payload.name}` : `${parentPath}/${node.payload.name}`);

            if (node.id === id) {
                return currentPath === '//' ? '/' : currentPath;
            }

            for (const child of node.getSortedChildren()) {
                const childPath = findPath(child, currentPath);
                if (childPath) {
                    return childPath;
                }
            }

            return null;
        };

        return findPath(this.root, '');
    }

    /**
     * Paths whose every layer is in `layerIds`: the paths a document holding
     * exactly those layers is filed under. A layer shared by several paths
     * (`2026` under `/Fotky` and `/Cestovanie`) only counts where the rest of
     * the path is held too. Ids are accepted as stored or in the lower case
     * of a bitmap key.
     *
     * The walk looks the held layers up among a node's children, so its cost
     * follows the number of layers held and paths covered, whatever the width
     * of the tree.
     *
     * @param {Iterable<string>} layerIds
     * @returns {Array<string>} paths in tree order, ancestors before descendants
     */
    pathsCoveredByLayers(layerIds) {
        if (!this.#initialized) { throw new Error('ContextTree not initialized'); }
        // A node is keyed by its layer's id as stored: a ULID in upper case, or
        // a fixed id in lower case.
        const held = new Set();
        for (const id of layerIds ?? []) {
            const text = String(id);
            held.add(text).add(text.toUpperCase()).add(text.toLowerCase());
        }
        const paths = [];
        if (this.rootLayer?.id && held.has(String(this.rootLayer.id))) { paths.push('/'); }

        const descend = (node, parentPath) => {
            const covered = [];
            if (node.children.size <= held.size) {
                for (const child of node.children.values()) { if (held.has(child.id)) { covered.push(child); } }
            } else {
                for (const id of held) {
                    const child = node.children.get(id);
                    if (child) { covered.push(child); }
                }
            }
            if (covered.length > 1) { covered.sort((a, b) => a.payload.name.localeCompare(b.payload.name)); }
            for (const child of covered) {
                const path = `${parentPath}/${child.payload.name}`;
                paths.push(path);
                descend(child, path);
            }
        };
        descend(this.root, '');
        return paths;
    }

    getLayerForPath(path) {
        const normalizedPath = this.#normalizePath(path);
        debug(`Getting layer for normalized path "${normalizedPath}"`);
        try {
            const nodes = this.#getNodesForPath(normalizedPath);
            if (!nodes || nodes.length === 0) {
                return null; // Should not happen if root always exists
            }
            // The last node in the array corresponds to the final segment of the path
            const finalNode = nodes[nodes.length - 1];
            // finalNode.payload is the Layer instance captured when the tree was
            // built. Layer mutations (updateLayer / lock / unlock) round-trip
            // through the LayerIndex store and reconstruct fresh instances, so
            // the node payload goes stale. Resolve the live layer by id so path
            // reads reflect edits and lock state; fall back to the payload only
            // if the layer is no longer in the index (e.g. root).
            const live = finalNode?.id ? this.#layerIndex.getLayerByID(finalNode.id) : null;
            return live || finalNode.payload; // Return the Layer object
        } catch (error) {
            debug(`Failed to get layer for path "${normalizedPath}": ${error.message}`);
            return null; // Return null if path resolution failed
        }
    }

    /**
     * ============================================================================
     * Layer methods
     * ============================================================================
     */

    async listLayers(filter = {}) {
        if (!this.#initialized) { throw new Error('ContextTree not initialized'); }
        // Back-compat: listLayers() with no args still returns every layer.
        // listLayers({ type: 'canvas' }) filters by layer type.
        const typeFilter = typeof filter === 'string' ? filter : filter?.type;
        const keys = await this.#layerIndex.listLayers(); // ['layer/<uuid>', ...]
        const result = [];
        for (const key of keys) {
            try {
                const layer = this.#layerIndex.getLayerByID(key);
                if (!layer) { continue; }
                if (typeFilter && layer.type !== typeFilter) { continue; }
                result.push(layer);
            } catch (e) {
                debug(`listLayers: failed to reconstruct layer ${key}: ${e.message}`);
            }
        }
        return result;
    }

    async renameLayer(nameOrId, newName) {
        if (!this.#initialized) { throw new Error('ContextTree not initialized'); }
        if (!newName) { throw new Error('New name required'); }

        // Bitmaps are keyed by ULID, not by name. No bitmap rename needed - O(1) rename!
        const layer = await this.#layerIndex.renameLayer(String(nameOrId), String(newName));
        // Persist updated tree JSON to reflect renamed layer names
        await this.recalculateTree();
        return layer;
    }

    async updateLayer(nameOrId, updates = {}) {
        if (!this.#initialized) { throw new Error('ContextTree not initialized'); }
        const layer = await this.#layerIndex.updateLayer(String(nameOrId), { ...updates });
        this.#emitTreeEvent(EVENTS.TREE_LAYER_UPDATED, {
            layerId: layer.id,
            layerName: layer.name,
            layerType: layer.type,
            path: this.getPathByLayerId(layer.id),
            updates: Object.keys(updates || {}),
        });
        return layer;
    }

    async deleteLayer(nameOrId) {
        if (!this.#initialized) { throw new Error('ContextTree not initialized'); }
        let layer = null;
        // A name can look like an id (`2024-archive`), so a miss by id is a name.
        layer = (looksLikeId(nameOrId) ? this.getLayerById(nameOrId) : null) || this.getLayer(String(nameOrId));
        if (!layer) { throw new Error(`Layer not found: ${nameOrId}`); }

        // Clean up the associated bitmap (keyed by ULID)
        if (this.#bitmapCollection) {
            try {
                debug(`Cleaning up bitmap for layer ${layer.name} (ID: ${layer.id})`);
                await this.#bitmapCollection.deleteBitmap(layer.id);
                debug(`Successfully deleted bitmap for layer ${layer.name}`);
            } catch (error) {
                debug(`Warning: Failed to delete bitmap for layer ${layer.name}: ${error.message}`);
            }
        }

        await this.#layerIndex.removeLayer(layer);
        // Rebuild tree to drop references to the deleted layer
        await this.recalculateTree();
        return true;
    }

    async lockLayer(nameOrId, lockBy) {
        if (!this.#initialized) { throw new Error('ContextTree not initialized'); }
        if (!lockBy) { throw new Error('Locking layer requires a lockBy parameter'); }
        const layer = (looksLikeId(nameOrId) ? this.getLayerById(nameOrId) : null) || this.getLayer(String(nameOrId));
        if (!layer) { throw new Error(`Layer not found: ${nameOrId}`); }
        layer.lock(lockBy);
        await this.#layerIndex.persistLayer(layer);
        return true;
    }

    async unlockLayer(nameOrId, lockBy) {
        if (!this.#initialized) { throw new Error('ContextTree not initialized'); }
        if (!lockBy) { throw new Error('Unlocking layer requires a lockBy parameter'); }
        const layer = (looksLikeId(nameOrId) ? this.getLayerById(nameOrId) : null) || this.getLayer(String(nameOrId));
        if (!layer) { throw new Error(`Layer not found: ${nameOrId}`); }
        layer.unlock(lockBy);
        await this.#layerIndex.persistLayer(layer);
        return {
            unlockedBy: lockBy,
            isStillLocked: layer.isLocked,
            lockedBy: [...layer.lockedBy],
        };
    }

    // A merge or a subtraction changes whole bitmaps: every document of the
    // source layer gains or loses the target layers. Each document's reverse
    // index entry names the layers it holds, so it is changed to match.
    async #followInReverseIndex(action, sourceId, targetIds) {
        const synapses = this.#db?.synapses;
        if (!synapses || targetIds.length === 0) { return; }
        const source = await this.#bitmapCollection.getBitmap(sourceId, false);
        if (!source || source.size === 0) { return; }
        const sourceKey = this.#bitmapCollection.makeKey(sourceId);
        const keys = targetIds.map((id) => this.#bitmapCollection.makeKey(id)).filter((key) => key !== sourceKey);
        if (keys.length) { await synapses[action](source, keys); }
    }

    async mergeLayer(layerId, layerArray) {
        if (!this.#bitmapCollection) { throw new Error('Bitmap collection not passed to ContextTree, functionality not available'); }
        try {
            const sourceLayer = this.getLayer(layerId) || this.getLayerById(layerId);
            if (!sourceLayer) {
                return { data: null, count: 0, error: `Source layer "${layerId}" not found.` };
            }

            const targetLayers = Array.isArray(layerArray) ? layerArray : [layerArray];
            const targetIds = [];

            for (const targetId of targetLayers) {
                const targetLayer = this.getLayer(targetId) || this.getLayerById(targetId);
                if (!targetLayer) {
                    debug(`Target layer "${targetId}" not found, skipping.`);
                    continue;
                }
                targetIds.push(targetLayer.id);
            }

            if (targetIds.length === 0) {
                return { data: [], count: 0, error: 'No valid target layers found.' };
            }

            const affected = await this.#bitmapCollection.mergeBitmap(sourceLayer.id, targetIds);
            await this.#followInReverseIndex('addToMany', sourceLayer.id, targetIds);
            this.#emitTreeEvent(EVENTS.TREE_LAYER_MERGED, {
                source: sourceLayer.name,
                targets: targetIds,
                affected,
            });
            return { data: affected, count: affected.length, error: null };
        } catch (error) {
            debug(`Error merging layer "${layerId}": ${error.message}`);
            return { data: null, count: 0, error: error.message };
        }
    }

    async subtractLayer(layerId, layerArray) {
        if (!this.#bitmapCollection) { throw new Error('Bitmap collection not passed to ContextTree, functionality not available'); }
        try {
            const sourceLayer = this.getLayer(layerId) || this.getLayerById(layerId);
            if (!sourceLayer) {
                return { data: null, count: 0, error: `Source layer "${layerId}" not found.` };
            }

            const targetLayers = Array.isArray(layerArray) ? layerArray : [layerArray];
            const targetIds = [];

            for (const targetId of targetLayers) {
                const targetLayer = this.getLayer(targetId) || this.getLayerById(targetId);
                if (!targetLayer) {
                    debug(`Target layer "${targetId}" not found, skipping.`);
                    continue;
                }
                targetIds.push(targetLayer.id);
            }

            if (targetIds.length === 0) {
                return { data: [], count: 0, error: 'No valid target layers found.' };
            }

            const affected = await this.#bitmapCollection.subtractBitmap(sourceLayer.id, targetIds);
            await this.#followInReverseIndex('removeFromMany', sourceLayer.id, targetIds);
            this.#emitTreeEvent(EVENTS.TREE_LAYER_SUBTRACTED, {
                source: sourceLayer.name,
                targets: targetIds,
                affected,
            });
            return { data: affected, count: affected.length, error: null };
        } catch (error) {
            debug(`Error subtracting layer "${layerId}": ${error.message}`);
            return { data: null, count: 0, error: error.message };
        }
    }

    /**
     * Resolve a path into { leaf, ancestors } layer ids for the path-scoped
     * bitmap ops. Root and canvas leaves carry no path bitmap (see
     * resolveLayerIds), so they are never a source nor a target.
     */
    #pathBitmapLayers(path) {
        const normalizedPath = this.#normalizePath(path);
        const nodes = this.#getNodesForPath(normalizedPath).slice(1); // drop root
        if (nodes.length === 0) { throw new Error('Cannot operate on the root path'); }
        const leaf = nodes[nodes.length - 1].payload;
        if (leaf.type === 'canvas') { throw new Error(`"${leaf.name}" is a canvas (a saved view), it has no path bitmap`); }
        const ancestors = nodes.slice(0, -1)
            .map((node) => node.payload)
            .filter((layer) => layer.type !== 'canvas');
        return { normalizedPath, leaf, ancestors };
    }

    /**
     * "Merge down": OR the leaf layer's bitmap into EVERY ancestor layer on
     * `path`, so that reading the path (AND of all segments) yields the leaf's
     * documents. Use after moving a node under ancestors that have not yet
     * "seen" its documents (/home/music/rock → /music/playlists/genre/rock).
     *
     * Source/targets are derived from the path, so — unlike mergeLayer() —
     * the caller cannot accidentally swap them and pour an ancestor into its
     * descendants.
     *
     * @returns {{ data: { path, source, targets, affected }, count, error }}
     */
    async mergeDown(path) {
        if (!this.#bitmapCollection) { throw new Error('Bitmap collection not passed to ContextTree, functionality not available'); }
        try {
            const { normalizedPath, leaf, ancestors } = this.#pathBitmapLayers(path);
            const targetIds = ancestors.map((layer) => layer.id);
            const affected = targetIds.length
                ? await this.#bitmapCollection.mergeBitmap(leaf.id, targetIds)
                : [];
            await this.#followInReverseIndex('addToMany', leaf.id, targetIds);
            if (targetIds.length) {
                this.#emitTreeEvent(EVENTS.TREE_LAYER_MERGED, {
                    source: leaf.name,
                    sourceId: leaf.id,
                    targets: targetIds,
                    affected,
                    path: normalizedPath,
                    direction: 'down',
                });
            }
            return {
                data: { path: normalizedPath, source: leaf.id, targets: targetIds, affected },
                count: affected.length,
                error: null,
            };
        } catch (error) {
            debug(`Error merging down path "${path}": ${error.message}`);
            return { data: null, count: 0, error: error.message };
        }
    }

    /**
     * Inverse of mergeDown(): AND-NOT the leaf layer's bitmap out of every
     * ancestor layer on `path`. Documents that live in an ancestor for other
     * reasons are removed too (bitmaps carry no provenance) — this is the
     * "undo" of a merge down, not a surgical unlink.
     */
    async subtractDown(path) {
        if (!this.#bitmapCollection) { throw new Error('Bitmap collection not passed to ContextTree, functionality not available'); }
        try {
            const { normalizedPath, leaf, ancestors } = this.#pathBitmapLayers(path);
            const targetIds = ancestors.map((layer) => layer.id);
            const affected = targetIds.length
                ? await this.#bitmapCollection.subtractBitmap(leaf.id, targetIds)
                : [];
            await this.#followInReverseIndex('removeFromMany', leaf.id, targetIds);
            if (targetIds.length) {
                this.#emitTreeEvent(EVENTS.TREE_LAYER_SUBTRACTED, {
                    source: leaf.name,
                    sourceId: leaf.id,
                    targets: targetIds,
                    affected,
                    path: normalizedPath,
                    direction: 'down',
                });
            }
            return {
                data: { path: normalizedPath, source: leaf.id, targets: targetIds, affected },
                count: affected.length,
                error: null,
            };
        } catch (error) {
            debug(`Error subtracting down path "${path}": ${error.message}`);
            return { data: null, count: 0, error: error.message };
        }
    }

    async convertLayer(layerId, targetType) {
        try {
            const converted = await this.#layerIndex.convertLayer(layerId, targetType);
            await this.recalculateTree();
            this.#emitTreeEvent(EVENTS.TREE_LAYER_CONVERTED, {
                layerId: converted.id,
                layerName: converted.name,
                layerType: converted.type,
            });
            return { data: converted, count: 1, error: null };
        } catch (error) {
            debug(`Error converting layer "${layerId}": ${error.message}`);
            return { data: null, count: 0, error: error.message };
        }
    }

    /**
     * ============================================================================
     * Path methods
     * ============================================================================
     */

    async insertPath(path = '/', nodeOrOptions, autoCreateLayers = true, insertOptions = {}) {
        // Back-compat overload:
        // - insertPath(path)
        // - insertPath(path, node)
        // - insertPath(path, node, autoCreateLayers)
        // - insertPath(path, { leafType: 'canvas' })
        // - insertPath(path, node, autoCreateLayers, { leafType: 'canvas' })
        let node = nodeOrOptions;
        if (nodeOrOptions && typeof nodeOrOptions === 'object' && !(nodeOrOptions instanceof TreeNode)) {
            insertOptions = nodeOrOptions;
            node = null;
        }

        const leafType = insertOptions?.leafType || 'context';
        const normalizedPath = this.#normalizePath(path);
        debug(`Inserting normalized path "${normalizedPath}" (original: "${path}") into the context tree`);

        try {
            if (normalizedPath === '/' && !node) {
                return {
                    data: [this.rootLayer.id],
                    count: 1,
                    error: null,
                };
            }

            if (this.pathExists(normalizedPath)) {
                const existingLeaf = this.getLayerForPath(normalizedPath);
                if (existingLeaf && leafType && existingLeaf.type !== leafType) {
                    return {
                        data: [],
                        count: 0,
                        error: `Path "${normalizedPath}" already exists as type "${existingLeaf.type}". Pick a different path for the new ${leafType}.`,
                    };
                }
                debug(`Normalized path "${normalizedPath}" already exists, skipping`);
                return {
                    data: this.pathToLayerIds(normalizedPath),
                    count: this.pathToLayerIds(normalizedPath).length,
                    error: null,
                };
            }

            let currentNode = this.root;
            let child;
            const layerIds = [];
            const createdLayers = [];
            const createdPaths = [];

            const layerNames = normalizedPath.split('/').filter(Boolean);
            for (let index = 0; index < layerNames.length; index++) {
                const layerName = layerNames[index];
                const isLeaf = index === layerNames.length - 1;
                const desiredType = isLeaf ? leafType : 'context';
                const existingChild = this.#findChildByName(currentNode, layerName);
                if (existingChild && existingChild.payload.type !== desiredType) {
                    return {
                        data: [],
                        count: 0,
                        error: `Path segment "${layerName}" already exists at this location as type "${existingChild.payload.type}". Pick a different name for the new ${desiredType}.`,
                    };
                }

                let layer = this.#layerIndex.getLayerByName(layerName, { type: desiredType });
                if (!layer) {
                    debug(`Layer "${layerName}" not found in layerIndex`);
                    if (autoCreateLayers) {
                        const createOpts = { type: desiredType };
                        if (isLeaf && desiredType === 'canvas') {
                            if (insertOptions.querySpec !== undefined) { createOpts.querySpec = insertOptions.querySpec; }
                            if (insertOptions.metadata !== undefined) { createOpts.metadata = insertOptions.metadata; }
                        }
                        debug(`Creating layer "${layerName}"`);
                        layer = await this.#layerIndex.createLayer(layerName, createOpts);
                        createdLayers.push(layer);
                    } else {
                        return {
                            data: [],
                            count: 0,
                            error: `Layer "${layerName}" not found at path "${normalizedPath}" and autoCreateLayers is disabled`,
                        };
                    }
                }
                // Prevent circular paths: this segment case-insensitively resolves to a
                // layer already used as an ancestor in the current path.
                if (layerIds.includes(layer.id)) {
                    return {
                        data: [], count: 0,
                        error: `Path "${normalizedPath}" creates a circular reference: segment "${layerName}" resolves to layer "${layer.name}" which already appears at an ancestor level`,
                    };
                }

                layerIds.push(layer.id);
                child = currentNode.getChild(layer.id);

                if (!child) {
                    if (existingChild) {
                        return {
                            data: [],
                            count: 0,
                            error: `Path segment "${layerName}" resolves ambiguously at "${normalizedPath}".`,
                        };
                    }
                    child = new TreeNode(layer.id, layer);
                    currentNode.addChild(child);
                    createdPaths.push(`/${layerNames.slice(0, index + 1).join('/')}`);
                }

                currentNode = child;
            }

            if (node) {
                currentNode.addChild(node);
                debug(`Attached provided node ${node.id} (${node.payload.name}) to path "${normalizedPath}"`);
            }

            await this.#saveTreeToDataStore();
            debug(`Path "${normalizedPath}" inserted successfully.`);

            this.#emitTreeEvent(EVENTS.TREE_PATH_INSERTED, {
                path: normalizedPath,
                layerIds,
                createdLayers: createdLayers.map(layer => ({
                    id: layer.id,
                    name: layer.name,
                    type: layer.type,
                })),
                // The tree nodes this call added, shallowest first. A document
                // that carries every layer of one of them is filed there from
                // now on, without a document write.
                createdPaths,
            });

            return {
                data: layerIds,
                count: layerIds.length,
                error: null,
            };
        } catch (error) {
            debug(`Error inserting path "${normalizedPath}": ${error.message}`);
            return {
                data: [],
                count: 0,
                error: error.message,
            };
        }
    }

    /**
     * Move a node under `pathTo`. Bitmaps are untouched by design (a layer IS
     * its bitmap; tree position is only a filter) — pass `{ mergeDown: true }`
     * to also OR the moved layer into its new ancestors so the new path reads
     * its documents immediately (see mergeDown()).
     */
    async movePath(pathFrom, pathTo, recursive = false, options = {}) {
        if (recursive && typeof recursive === 'object') { options = recursive; recursive = Boolean(options.recursive); }
        const mergeDown = Boolean(options?.mergeDown);
        const normalizedPathFrom = this.#normalizePath(pathFrom);
        const normalizedPathTo = this.#normalizePath(pathTo);
        debug(`Moving normalized path "${normalizedPathFrom}" under "${normalizedPathTo}"${recursive ? ' recursively' : ''}${mergeDown ? ' + mergeDown' : ''}`);

        try {
            let sourceNodes, destNodes, nodeToMove, sourceParentNode, destNode;

            try {
                sourceNodes = this.#getNodesForPath(normalizedPathFrom);
                if (sourceNodes.length < 2) {
                    throw new Error('Cannot move the root path itself.');
                }
                nodeToMove = sourceNodes[sourceNodes.length - 1];
                sourceParentNode = sourceNodes[sourceNodes.length - 2];

                destNodes = this.#getNodesForPath(normalizedPathTo);
                destNode = destNodes[destNodes.length - 1];

            } catch (error) {
                return {
                    data: null,
                    count: 0,
                    error: `Move failed: ${error.message}`,
                };
            }

            const layer = nodeToMove.payload;

            // Precondition: Cannot move a locked layer
            if (layer.isLocked) {
                return {
                    data: null,
                    count: 0,
                    error: `Cannot move path "${normalizedPathFrom}": Layer "${layer.name}" (ID: ${layer.id}) is locked.`,
                };
            }

            // Detect same-node (rename-in-place): source and destination resolve to the
            // same layer. This happens when the path differs only in case, e.g. /bar → /Bar.
            if (nodeToMove.id === destNode.id) {
                const newName = normalizedPathTo.split('/').filter(Boolean).pop();
                if (!newName) {
                    return { data: null, count: 0, error: 'Invalid destination path for rename' };
                }
                if (newName === layer.name) {
                    // True no-op — name already matches
                    return { data: { pathFrom: normalizedPathFrom, pathTo: normalizedPathTo, layerId: layer.id, layerName: layer.name }, count: 1, error: null };
                }
                const renamed = await this.#layerIndex.renameLayer(layer.name, newName);
                await this.recalculateTree();
                this.#emitTreeEvent(EVENTS.TREE_PATH_MOVED, {
                    pathFrom: normalizedPathFrom, pathTo: normalizedPathTo,
                    recursive: false, layerId: renamed.id, layerName: renamed.name, layerType: renamed.type,
                });
                return { data: { pathFrom: normalizedPathFrom, pathTo: normalizedPathTo, layerId: renamed.id, layerName: renamed.name }, count: 1, error: null };
            }

            const alreadyExistsAtDest = destNode.hasChild(nodeToMove.id);
            if (alreadyExistsAtDest) {
                return {
                    data: null,
                    count: 0,
                    error: `Destination "${normalizedPathTo}" already contains "${layer.name}".`,
                };
            }

            const nameCollision = this.#findChildByName(destNode, layer.name);
            if (nameCollision && nameCollision.id !== nodeToMove.id) {
                return {
                    data: null,
                    count: 0,
                    error: `Destination "${normalizedPathTo}" already contains a layer named "${layer.name}".`,
                };
            }

            debug(`Attaching node ${nodeToMove.id} to ${destNode.id}`);
            destNode.addChild(nodeToMove);

            // Always remove from the original parent
            debug(`Removing node ${nodeToMove.id} from ${sourceParentNode.id}`);
            sourceParentNode.removeChild(nodeToMove.id);

            await this.#saveTreeToDataStore();

            // Emit event
            this.#emitTreeEvent(EVENTS.TREE_PATH_MOVED, {
                pathFrom: normalizedPathFrom,
                pathTo: normalizedPathTo,
                recursive,
                mergeDown,
                layerId: layer.id,
                layerName: layer.name,
                layerType: layer.type,
            });

            let merged = null;
            if (mergeDown && layer.type !== 'canvas' && this.#bitmapCollection) {
                const movedPath = normalizedPathTo === '/' ? `/${layer.name}` : `${normalizedPathTo}/${layer.name}`;
                merged = await this.mergeDown(movedPath);
                if (merged.error) { debug(`mergeDown after move failed: ${merged.error}`); }
            }

            debug(`Path "${normalizedPathFrom}" successfully moved under "${normalizedPathTo}".`);
            return {
                data: {
                    pathFrom: normalizedPathFrom,
                    pathTo: normalizedPathTo,
                    layerId: layer.id,
                    layerName: layer.name,
                    ...(merged ? { mergeDown: merged.data, mergeDownError: merged.error } : {}),
                },
                count: 1,
                error: null,
            };
        } catch (error) {
            debug(`Error moving path "${normalizedPathFrom}" to "${normalizedPathTo}": ${error.message}`);
            return {
                data: null,
                count: 0,
                error: error.message,
            };
        }
    }

    async copyPath(pathFrom, pathTo, recursive = false) {
        const normalizedPathFrom = this.#normalizePath(pathFrom);
        const normalizedPathTo = this.#normalizePath(pathTo);
        debug(`Copying normalized path "${normalizedPathFrom}" under "${normalizedPathTo}"${recursive ? ' recursively' : ''}`);

        let sourceNode, destParentNode;

        try {
            const sourceNodes = this.#getNodesForPath(normalizedPathFrom);
            if (sourceNodes.length < 1) {throw new Error('Source path does not resolve to any nodes.');} // Should not happen if root exists
            sourceNode = sourceNodes[sourceNodes.length - 1];

            // Get the destination parent node
            const destParentNodes = this.#getNodesForPath(normalizedPathTo);
            if (destParentNodes.length < 1) {throw new Error('Destination path does not resolve to any nodes.');}
            destParentNode = destParentNodes[destParentNodes.length - 1];

        } catch (error) {
            debug(`Copy operation failed during path resolution: ${error.message}`);
            // Re-throw or return false
            throw new Error(`Copy failed: ${error.message}`);
            // return false;
        }

        if (!sourceNode || !destParentNode) {
            debug('Copy failed: Source or destination node not found after resolution.');
            return false; // Or throw
        }

        const layer = sourceNode.payload;

        // Create a new TreeNode instance for the copy
        // It shares the layer payload but is a distinct node in the tree structure
        const targetNode = new TreeNode(layer.id, layer);

        if (destParentNode.hasChild(targetNode.id)) {
            throw new Error(`Destination "${normalizedPathTo}" already contains "${layer.name}".`);
        }
        const nameCollision = this.#findChildByName(destParentNode, layer.name);
        if (nameCollision) {
            throw new Error(`Destination "${normalizedPathTo}" already contains a layer named "${layer.name}".`);
        }

        destParentNode.addChild(targetNode);
        debug(`Added node ${targetNode.id} (${layer.name}) under ${destParentNode.id} (${destParentNode.payload?.name || 'root'})`);

        // --- Recursive Call Logic ---
        if (recursive && sourceNode.hasChildren) {
            // Construct the full path where the node was copied TO (for the next level's destination)
            const fullCopiedPath = normalizedPathTo === '/' ? `/${layer.name}` : `${normalizedPathTo}/${layer.name}`;

            for (const child of sourceNode.children.values()) {
                const childLayer = child.payload;
                if (!childLayer || !childLayer.name) {
                    debug(`Skipping copy of child with invalid payload under ${sourceNode.id}`);
                    continue;
                }
                // Construct the source path for the child
                const childName = childLayer.name; // Already normalized
                const sourceChildPath = normalizedPathFrom === '/' ? `/${childName}` : `${normalizedPathFrom}/${childName}`;

                // Recursive call - await ensures sequential processing if needed
                try {
                    await this.copyPath(sourceChildPath, fullCopiedPath, true);
                } catch(error) {
                    debug(`Recursive copy failed for child ${sourceChildPath} to ${fullCopiedPath}: ${error.message}`);
                    // Decide whether to continue copying siblings or stop
                    // For now, let's log and continue
                }
            }
        }

        // Save the tree state AFTER the top-level call and all its recursion completes
        // Note: This means saves only happen at the end of the initial call, not after each recursive step.
        await this.#saveTreeToDataStore();

        // Emit an event with the normalized source and destination paths
        this.#emitTreeEvent(EVENTS.TREE_PATH_COPIED, {
            pathFrom: normalizedPathFrom,
            pathTo: normalizedPathTo,
            recursive,
            layerId: layer.id,
            layerName: layer.name,
            layerType: layer.type,
        });

        debug(`Path "${normalizedPathFrom}" successfully copied under "${normalizedPathTo}".`);
        return true;
    }

    async removePath(path, recursive = false) {
        const normalizedPath = this.#normalizePath(path);
        debug(`Removing normalized path "${normalizedPath}"${recursive ? ' recursively' : ''}`);

        try {
            let nodeToRemove, parentNode;
            try {
                const nodesToRemove = this.#getNodesForPath(normalizedPath);
                nodeToRemove = nodesToRemove[nodesToRemove.length - 1];

                // Get parent using the normalized path
                const parentPath = this.#getParentPath(normalizedPath);
                const parentNodes = this.#getNodesForPath(parentPath);
                parentNode = parentNodes[parentNodes.length - 1];
            } catch (error) {
                return {
                    data: null,
                    count: 0,
                    error: `Unable to remove path, error resolving path or parent path: ${error.message}`,
                };
            }

            if (!nodeToRemove || !parentNode) {
                return {
                    data: null,
                    count: 0,
                    error: `Unable to remove path, node or parent node not found after resolution: "${normalizedPath}"`,
                };
            }

            const layer = nodeToRemove.payload;
            const childrenCount = nodeToRemove.children.size;

            // If non-recursive and node has children, move them to parent
            if (!recursive && nodeToRemove.hasChildren) {
                for (const child of nodeToRemove.children.values()) {
                    parentNode.addChild(child);
                }
            }

            parentNode.removeChild(nodeToRemove.id);
            await this.#saveTreeToDataStore();

            // Emit an event with path and removal details
            this.#emitTreeEvent(EVENTS.TREE_PATH_REMOVED, {
                path: normalizedPath,
                recursive,
                layerId: layer.id,
                layerName: layer.name,
                layerType: layer.type,
                hadChildren: childrenCount > 0,
                childrenCount,
            });

            return {
                data: {
                    path: normalizedPath,
                    layerId: layer.id,
                    layerName: layer.name,
                    hadChildren: childrenCount > 0,
                    childrenCount,
                },
                count: 1,
                error: null,
            };
        } catch (error) {
            debug(`Error removing path "${normalizedPath}": ${error.message}`);
            return {
                data: null,
                count: 0,
                error: error.message,
            };
        }
    }

    async lockPath(path, lockBy) {
        const normalizedPath = this.#normalizePath(path);
        if (!lockBy) {
            return {
                data: null,
                count: 0,
                error: 'Locking path requires a lockBy context',
            };
        }
        debug(`Locking normalized path "${normalizedPath}" by context "${lockBy}"`);

        try {
            const nodes = this.#getNodesForPath(normalizedPath);
            let changed = false;
            const lockedLayerIds = [];

            // Operate only on nodes representing actual path segments (skip root at index 0)
            for (const node of nodes.slice(1)) {
                const layer = node.payload;
                // --- DEBUG LOGGING ---
                debug(`Checking layer ${layer.id} (${layer.name}). LockedBy: ${JSON.stringify(layer.lockedBy)}. Checking for context: ${lockBy}`);
                // --- END DEBUG ---
                if (!layer.isLockedBy(lockBy)) { // Check if NOT already locked by this context
                    debug(`--> Layer ${layer.id} (${layer.name}) NOT locked by ${lockBy}. Locking now.`);
                    layer.lock(lockBy);
                    await this.#layerIndex.persistLayer(layer);
                    changed = true; // <-- Set to true only if a change was made
                    lockedLayerIds.push(layer.id);
                    debug(`Layer ${layer.id} (${layer.name}) locked by ${lockBy}`);
                } else {
                    debug(`--> Layer ${layer.id} (${layer.name}) IS ALREADY locked by ${lockBy}. Skipping.`);
                }
            }

            if (changed) { // <-- Event emitted only if changed === true
                this.#emitTreeEvent(EVENTS.TREE_PATH_LOCKED, { path: normalizedPath, lockBy });
            }

            return {
                data: {
                    path: normalizedPath,
                    lockBy,
                    layerIds: lockedLayerIds,
                },
                count: lockedLayerIds.length,
                error: null,
            };
        } catch (error) {
            debug(`Error locking path "${normalizedPath}": ${error.message}`);
            return {
                data: null,
                count: 0,
                error: error.message,
            };
        }
    }

    async unlockPath(path, lockBy) {
        const normalizedPath = this.#normalizePath(path);
        if (!lockBy) {
            return {
                data: null,
                count: 0,
                error: 'Unlocking path requires a lockBy context',
            };
        }
        debug(`Unlocking normalized path "${normalizedPath}" by context "${lockBy}"`);

        try {
            const nodes = this.#getNodesForPath(normalizedPath); // Use normalized
            const stillLockedIds = [];
            const unlockedLayerIds = [];
            let changed = false;

            // Operate only on nodes representing actual path segments (skip root at index 0)
            for (const node of nodes.slice(1)) {
                const layer = node.payload;
                if (layer.isLockedBy(lockBy)) {
                    layer.unlock(lockBy); // Returns true if still locked by others, false if now fully unlocked
                    await this.#layerIndex.persistLayer(layer);
                    changed = true;
                    unlockedLayerIds.push(layer.id);
                    debug(`Layer ${layer.id} (${layer.name}) unlocked by ${lockBy}`);
                }
                // Check the final state after unlock
                if (layer.isLocked) {
                    stillLockedIds.push(layer.id);
                }
            }

            if (changed) {
                this.#emitTreeEvent(EVENTS.TREE_PATH_UNLOCKED, { path: normalizedPath, lockBy, stillLockedIds });
            }

            return {
                data: {
                    path: normalizedPath,
                    lockBy,
                    unlockedLayerIds,
                    stillLockedIds,
                },
                count: unlockedLayerIds.length,
                error: null,
            };
        } catch (error) {
            debug(`Error unlocking path "${normalizedPath}": ${error.message}`);
            return {
                data: null,
                count: 0,
                error: error.message,
            };
        }
    }

    /**
     * ============================================================================
     * Document methods
     * ============================================================================
     */

    async put(document, contextSpec = '/', featureBitmapArray = []) {
        const normalizedContextSpec = this.#normalizePath(contextSpec);
        if (!this.#db) { throw new Error('Database instance not passed to ContextTree, functionality not available'); }
        const selector = this.#buildContextSelector(normalizedContextSpec);
        const resultId = await this.#db.put(document, selector, featureBitmapArray);
        if (resultId) {
            const layerNames = this.#pathToLayerNames(normalizedContextSpec);
            this.#emitTreeEvent(EVENTS.TREE_DOCUMENT_INSERTED, {
                documentId: resultId,
                contextSpec: normalizedContextSpec,
                layerNames,
            });
        }
        return resultId;
    }

    async putMany(docArray, contextSpec = '/', featureBitmapArray = []) {
        const normalizedContextSpec = this.#normalizePath(contextSpec);
        if (!this.#db) { throw new Error('Database instance not passed to ContextTree, functionality not available'); }
        const selector = this.#buildContextSelector(normalizedContextSpec);
        const results = await this.#db.putMany(docArray, selector, featureBitmapArray);
        if (results) {
            const documentIds = Array.isArray(results) ? results : docArray.map((doc, index) => results[index] || doc.id); // Placeholder logic
            const layerNames = this.#pathToLayerNames(normalizedContextSpec);
            this.#emitTreeEvent(EVENTS.TREE_DOCUMENT_INSERTED_BATCH, {
                documentIds,
                contextSpec: normalizedContextSpec,
                layerNames,
            });
        }
        return results;
    }

    async link(documentId, contextSpec = '/', featureBitmapArray = [], options = {}) {
        const normalizedContextSpec = this.#normalizePath(contextSpec);
        if (!this.#db) { throw new Error('Database instance not passed to ContextTree, functionality not available'); }
        const selector = this.#buildContextSelector(normalizedContextSpec);
        const result = await this.#db.link(documentId, selector, featureBitmapArray, options);
        if (result) {
            const layerNames = this.#pathToLayerNames(normalizedContextSpec);
            this.#emitTreeEvent(EVENTS.TREE_DOCUMENT_INSERTED, {
                documentId,
                contextSpec: normalizedContextSpec,
                layerNames,
            });
        }
        return result;
    }

    async unlink(documentId, contextSpec = null, featureBitmapArray = [], options = {}) {
        const normalizedContextSpec = this.#normalizePath(contextSpec);
        if (!this.#db) { throw new Error('Database instance not passed to ContextTree, functionality not available'); }
        const selector = this.#buildContextSelector(normalizedContextSpec);
        const result = await this.#db.unlink(documentId, selector, featureBitmapArray, options);
        if (result) {
            const layerNames = this.#pathToLayerNames(normalizedContextSpec);
            this.#emitTreeEvent(EVENTS.TREE_DOCUMENT_REMOVED, {
                documentId,
                contextSpec: normalizedContextSpec,
                layerNames,
            });
        }
        return result;
    }

    async linkMany(docIdArray, contextSpec = '/', featureBitmapArray = [], options = {}) {
        const normalizedContextSpec = this.#normalizePath(contextSpec);
        if (!this.#db) { throw new Error('Database instance not passed to ContextTree, functionality not available'); }
        const selector = this.#buildContextSelector(normalizedContextSpec);
        const results = await this.#db.linkMany(docIdArray, selector, featureBitmapArray, options);
        if (results) {
            const layerNames = this.#pathToLayerNames(normalizedContextSpec);
            this.#emitTreeEvent(EVENTS.TREE_DOCUMENT_INSERTED_BATCH, {
                documentIds: docIdArray,
                contextSpec: normalizedContextSpec,
                layerNames,
            });
        }
        return results;
    }

    async unlinkMany(docIdArray, contextSpec = null, featureBitmapArray = [], options = {}) {
        const normalizedContextSpec = this.#normalizePath(contextSpec);
        if (!this.#db) { throw new Error('Database instance not passed to ContextTree, functionality not available'); }
        const selector = this.#buildContextSelector(normalizedContextSpec);
        const results = await this.#db.unlinkMany(docIdArray, selector, featureBitmapArray, options);
        if (results) {
            const layerNames = this.#pathToLayerNames(normalizedContextSpec);
            this.#emitTreeEvent(EVENTS.TREE_DOCUMENT_REMOVED_BATCH, {
                documentIds: docIdArray,
                contextSpec: normalizedContextSpec,
                layerNames,
            });
        }
        return results;
    }

    async delete(documentId) {
        if (!this.#db) { throw new Error('Database instance not passed to ContextTree, functionality not available'); }
        const result = await this.#db.delete(documentId);
        if (result) {
            this.#emitTreeEvent(EVENTS.TREE_DOCUMENT_DELETED, {
                documentId,
            });
        }
        return result;
    }

    async deleteMany(docIdArray, options = {}) {
        if (!this.#db) { throw new Error('Database instance not passed to ContextTree, functionality not available'); }
        const results = await this.#db.deleteMany(docIdArray, options);
        if (results) {
            this.#emitTreeEvent(EVENTS.TREE_DOCUMENT_DELETED_BATCH, {
                documentIds: docIdArray,
            });
        }
        return results;
    }

    /**
     * ============================================================================
     * Find / Query methods
     * ============================================================================
     */

    // The db scopes a query by a `context` SELECTOR ({ tree, path }); `tree` and
    // `path` at the top level of a spec are read by nobody (see parseSpec). A
    // path passed that way silently dropped the scope, and every path in the
    // tree answered with every document in the workspace.
    #scopedSpec(spec) {
        const { path: _path, context: _context, tree: _tree, attributes, ...rest } = spec;
        return {
            ...rest,
            context: { tree: this.id, path: this.#normalizePath(spec.path ?? spec.context ?? '/') },
            features: spec.features ?? attributes ?? null,
        };
    }

    async search(spec = {}) {
        if (!this.#db) { throw new Error('Database instance not passed to ContextTree, functionality not available'); }
        return await this.#db.search(this.#scopedSpec(spec));
    }

    async list(spec = {}) {
        if (!this.#db) { throw new Error('Database instance not passed to ContextTree, functionality not available'); }
        return await this.#db.list(this.#scopedSpec(spec));
    }

    /** Exact path membership for exports. Contexts intersect ancestor layers;
     * canvas nodes are saved views and have no independent membership.
     * Native bitmaps and their composition remain inside SynapsD.
     */
    async memberIds(path = '/') {
        return (await this.membershipBitmap(path)).toArray();
    }

    async membershipBitmap(path) {
        const nodes = this.#getNodesForPath(this.#normalizePath(path));
        if (nodes.at(-1).payload?.type === 'canvas') { return new roaring.RoaringBitmap32(); }
        const layers = nodes.slice(1).filter(node => node.payload?.type !== 'canvas').map(node => node.id);
        if (!layers.length) { layers.push(this.rootLayer.id); }
        return this.#bitmapCollection.AND(layers);
    }

    /**
     * ============================================================================
     * Utils and Private Methods
     * ============================================================================
     */


    // List child layer names at `path`. Mirrors DirectoryTree.listDirectories()
    // so both tree types present children identically to FS-like consumers.
    async listDirectories(path = '/') {
        try {
            const nodes = this.#getNodesForPath(this.#normalizePath(path));
            return nodes[nodes.length - 1].getSortedChildren().map((child) => child.payload.name);
        } catch (error) {
            debug(`listDirectories failed for "${path}": ${error.message}`);
            return [];
        }
    }

    /**
     * Ids of the child layers of `path` (one level deeper), except canvas
     * leaves (saved queries, not places). What `currentPathOnly` subtracts.
     */
    childLayerIds(path = '/') {
        try {
            const nodes = this.#getNodesForPath(this.#normalizePath(path));
            return nodes[nodes.length - 1].getSortedChildren()
                .filter((child) => child.payload?.type !== 'canvas')
                .map((child) => child.id);
        } catch (error) {
            debug(`childLayerIds failed for "${path}": ${error.message}`);
            return [];
        }
    }

    pathExists(path) {
        const normalizedPath = this.#normalizePath(path);
        try {
            this.#getNodesForPath(normalizedPath);
            return true;
        } catch (error) {
            // #getNodesForPath throws if path is invalid or doesn't exist
            debug(`Path existence check failed for normalized path "${normalizedPath}": ${error.message}`);
            return false;
        }
    }

    pathToLayerIds(path) {
        const normalizedPath = this.#normalizePath(path);
        try {
            const nodes = this.#getNodesForPath(normalizedPath);
            // Exclude the root node's ID unless the path is exactly "/"
            return nodes.slice(1).map(node => node.id); // node.id is the layer ID
        } catch (error) {
            debug(`Failed to convert normalized path "${normalizedPath}" to layer IDs: ${error.message}`);
            return []; // Return empty array if path is invalid
        }
    }

    /**
     * Resolve an array of layer names to their ULID-based IDs.
     * Used by SynapsD to key bitmaps by ULID instead of name.
     *
     * Canvas-type layers are intentionally excluded: a canvas is a saved view
     * (filter / querySpec) anchored at a tree node, not a path bitmap. Including
     * the canvas layer in path-based AND/OR composition would (a) make INSERT
     * into a path ending in a canvas tick a layer no read can find, and (b)
     * make READ at that path require docs to be in the canvas bitmap, which
     * defeats the point of "canvas is a view onto parent contents".
     *
     * Result: insert/read at /a/b/<canvas-leaf> behave identically to /a/b
     * at the bitmap level. The canvas's own filter is applied separately by
     * higher-level read paths.
     *
     * @param {Array<string>} layerNames - Array of layer names
     * @returns {Array<string>} Array of non-canvas layer IDs (skips '/' root, unresolvable names, and canvas leaves)
     */
    resolveLayerIds(layerNames) {
        const path = Array.isArray(layerNames)
            ? layerNames.join('/')
            : String(layerNames ?? '/');
        try {
            return this.#getNodesForPath(path)
                .slice(1)
                .filter((node) => node.payload?.type !== 'canvas')
                .map((node) => node.id);
        } catch (error) {
            debug(`Failed to resolve layer IDs from path nodes for "${path}": ${error.message}`);
        }

        const names = Array.isArray(layerNames) ? layerNames : String(layerNames ?? '/').split('/').filter(Boolean);
        const ids = [];
        for (const name of names) {
            if (name === '/') { continue; } // Skip root for bitmap operations
            const layer = this.#layerIndex.getLayerByName(name, { type: 'context' });
            if (!layer) { continue; }
            ids.push(layer.id);
        }
        return ids;
    }

    buildJsonTree(node = this.root) {
        const buildTree = (currentNode) => {
            const children = currentNode.getSortedChildren()
                .filter((child) => child instanceof TreeNode)
                .map((child) => buildTree(child));

            let layer = this.#layerIndex.getLayerByID(currentNode.id);
            if (!layer) { layer = this.rootLayer; }
            return createLayerInfo(layer, children);
        };

        const createLayerInfo = (payload, children = []) => {
            // Normalize the name to avoid issues with paths
            const normalizedName = payload.name === '/' ? '/' : payload.name;

            // Render-time fallback: pre-existing layers persisted "Canvas layer"
            // as their description regardless of type. Substitute the type-aware
            // default so old context layers don't read "Canvas layer" in the UI.
            const description = (!payload.description || payload.description === LEGACY_DEFAULT_DESCRIPTION)
                ? BaseLayer.defaultDescriptionFor(payload.type)
                : payload.description;

            const info = {
                id: payload.id,
                type: payload.type,
                name: normalizedName, // Use normalized name
                label: payload.label,
                description,
                color: payload.color,
                locked: payload.isLocked ?? false,
                lockedBy: payload.lockedBy ?? [],
                children,
            };

            // Always emit metadata — UI may attach styling/applet hints to any
            // layer type, not just canvases. Empty object when unset.
            info.metadata = payload.metadata ?? {};

            // querySpec is canvas-only: emitting it on context layers would
            // imply they have one, which they don't.
            if (payload.type === 'canvas' && payload.querySpec) {
                info.querySpec = payload.querySpec;
            }

            return info;
        };

        return buildTree(node);
    }

    async recalculateTree() {
        debug('Recalculating tree after layer changes');
        // Create a copy of the current tree without deleted layers
        const newRoot = new TreeNode(this.rootLayer.id, this.rootLayer);

        const rebuildTree = (oldNode, newParent) => {
            for (const child of oldNode.getSortedChildren()) {
                const layer = this.#layerIndex.getLayerByID(child.id);
                if (layer) {
                    const newChild = new TreeNode(layer.id, layer);
                    newParent.addChild(newChild);

                    if (child.hasChildren) {
                        rebuildTree(child, newChild);
                    }
                }
            }
        };

        rebuildTree(this.root, newRoot);
        this.root = newRoot;
        await this.#saveTreeToDataStore();

        // Emit a recalculation event
        this.#emitTreeEvent(EVENTS.TREE_RECALCULATED);
    }

    #getParentPath(path) {
        // This should operate on an already normalized path
        const normalizedPath = this.#normalizePath(path); // Ensure it's normalized
        return normalizedPath.split('/').slice(0, -1).join('/') || '/';
    }

    #buildPathArray() {
        const paths = [];
        // Traversal uses node.payload.name which is assumed to be normalized (by LayerIndex/BaseLayer)
        const traverseTree = (node, parentPath) => {
            // Construct path segments using the (already normalized) layer name
            const currentSegment = node.payload.name;
            const path = !parentPath || parentPath === '/' ? `/${currentSegment}` : `${parentPath}/${currentSegment}`;

            // Handle root case where name is '/'
            const displayPath = (path === '//' || path === '/') ? '/' : path;

            if (node.children.size > 0) {
                paths.push(displayPath); // Add intermediate paths too
                for (const child of node.getSortedChildren()) {
                    traverseTree(child, displayPath); // Pass the constructed path
                }
            } else {
                paths.push(displayPath); // Add leaf paths
            }
        };
        // Start traversal from root node, parent path is initially empty
        traverseTree(this.root, '');
        // Remove potential duplicates and the root path if added separately by logic
        const uniquePaths = [...new Set(paths)].filter(p => p !== '/');
        // Add root path explicitly
        uniquePaths.unshift('/');

        return uniquePaths; // Already sorted during tree traversal
    }

    #buildTreeFromJson(rootNodeData) {
        if (!rootNodeData || !rootNodeData.id || rootNodeData.name === undefined) {
            debug('Invalid or missing root node data for buildTreeFromJson.');
            return null;
        }

        const buildNodeRecursive = (nodeData) => {
            if (!nodeData || !nodeData.id || nodeData.name === undefined) {
                debug('Skipping invalid node data during tree build:', nodeData);
                return null;
            }

            const storedName = nodeData.name;
            let layer = this.#layerIndex.getLayerByID(nodeData.id);

            if (!layer) {
                // This case implies inconsistency between stored tree and LayerIndex init
                console.warn(`Layer '${storedName}' (ID: ${nodeData.id}) not found by ID during tree build. Attempting name lookup.`);
                layer = this.#layerIndex.getLayerByName(storedName, { type: nodeData.type || 'context' });
                if (!layer) {
                    // If still not found, something is wrong. Skip this node.
                    console.error(`Failed to find or reconstruct layer '${storedName}' (ID: ${nodeData.id}) during tree build. Skipping node.`);
                    return null;
                    // Alternatively, throw new Error(`...`);
                }
                // If reconstructed, ensure its name matches what we expected
                if (this.#layerIndex.normalizeLayerName(layer.name) !== this.#layerIndex.normalizeLayerName(storedName)) {
                    console.error(`Name mismatch after direct fetch for layer ID ${layer.id}: Expected '${storedName}', got '${layer.name}'. Skipping node.`);
                    return null;
                }
            }

            // Create TreeNode using the definitive Layer instance
            const treeNode = new TreeNode(layer.id, layer);

            // Recursively build children
            if (nodeData.children && Array.isArray(nodeData.children)) {
                for (const childData of nodeData.children) {
                    const childNode = buildNodeRecursive(childData);
                    if (childNode) { // Only add if child was successfully built
                        treeNode.addChild(childNode);
                    }
                }
            }
            return treeNode;
        };

        // Start building from the root data
        return buildNodeRecursive(rootNodeData);
    }

    async #saveTreeToDataStore() {
        debug('Saving in-memory context tree to database');
        const data = this.buildJsonTree();
        try {
            await this.#dataStore.put('tree', data);
            debug('Tree saved successfully.');

            // Emit a save event
            this.#emitTreeEvent(EVENTS.TREE_SAVED);

            return true;
        } catch (error) {
            debug(`Error saving tree to database: ${error.message}`);

            // Emit an error event
            this.#emitTreeEvent(EVENTS.TREE_ERROR, {
                operation: 'save',
                error: error.message,
            });

            throw error;
        }
    }

    #loadTreeFromDataStore() {
        debug('Loading tree from the data store...');
        const jsonTreeData = this.#dataStore.get('tree');
        if (!jsonTreeData) {
            debug('No persistent Tree data found in the data store, using default initial tree.');
            // Ensure this.root is the default initialized root (should be set earlier in initialize())
            if (!this.root || this.root.id !== this.rootLayer.id) {
                this.root = new TreeNode(this.rootLayer.id, this.rootLayer);
                debug('Initialized with default root node as persistent data was missing.');
            }
            return false; // Indicate load was skipped
        }

        debug('Found persistent Tree data in the data store, re-building tree...');
        const loadedRootNode = this.#buildTreeFromJson(jsonTreeData);

        if (!loadedRootNode) {
            debug('Failed to build tree from persistent data. Using default initial tree.');
            // Ensure this.root is the default initialized root
            if (!this.root || this.root.id !== this.rootLayer.id) {
                this.root = new TreeNode(this.rootLayer.id, this.rootLayer);
                debug('Initialized with default root node due to build failure.');
            }
            return false; // Indicate load failed
        }

        this.root = loadedRootNode; // Assign the successfully built tree

        // Emit a load event
        this.#emitTreeEvent(EVENTS.TREE_LOADED);

        return true;
    }

    #getNodesForPath(path) {
        if (path === '/' || !path) {
            return [this.root]; // Root path only has the root node
        }

        const layerNames = path.split('/').filter(Boolean);
        if (layerNames.length === 0 && path !== '/') {
            throw new Error(`Invalid path format: "${path}"`);
        }

        const nodes = [];
        let currentNode = this.root;
        nodes.push(currentNode); // Include root node

        for (const layerName of layerNames) {
            const child = this.#findChildByName(currentNode, layerName);
            if (!child) {
                throw new Error(`Path segment "${layerName}" does not exist at this location in the tree: "${path}"`);
            }

            nodes.push(child);
            currentNode = child;
        }

        return nodes;
    }

    #findChildByName(parentNode, name) {
        if (!parentNode) { return null; }
        const normalized = this.#layerIndex.normalizeLayerName(name);
        return Array.from(parentNode.children.values())
            .find((child) => this.#layerIndex.normalizeLayerName(child.payload?.name) === normalized) || null;
    }

    #pathToLayerNames(path) {
        if (!path || path === '/') {
            return [];
        }

        // Handle array input - process each path independently and flatten results
        if (Array.isArray(path)) {
            const allLayerNames = new Set();
            for (const p of path) {
                const layerNames = this.#pathToLayerNames(p);
                layerNames.forEach(name => allLayerNames.add(name));
            }
            return Array.from(allLayerNames);
        }

        try {
            const nodes = this.#getNodesForPath(path);
            // Skip the root node (index 0) and map others to payload.name
            return nodes.slice(1).map(node => node.payload.name);
        } catch (error) {
            // If path doesn't resolve in the *current* tree, return empty or log?
            // This might happen if contextSpec refers to layers not yet in the tree structure,
            // even if valid for the DB operation itself.
            debug(`Could not resolve path "${path}" to layer names for event: ${error.message}`);
            return []; // Return empty array for safety
        }
    }

    #buildContextSelector(path) {
        return {
            tree: this.#treeId,
            path,
        };
    }

    #normalizePath(path) {
        if (path === null || path === undefined) {
            // Decide handling: return null, '/', or throw error? Returning '/' seems safest for contextSpec defaults.
            return '/';
        }

        // Handle array input - normalize each path independently
        if (Array.isArray(path)) {
            return path.map(p => this.#normalizePath(p));
        }

        let normalized = String(path).trim();
        if (!normalized) {
            return '/'; // Treat empty string as root
        }

        // Ensure it starts with a single slash if not already root
        if (normalized !== '/' && !normalized.startsWith('/')) {
            normalized = '/' + normalized;
        }
        // Remove trailing slash unless it's the root path
        if (normalized !== '/' && normalized.endsWith('/')) {
            normalized = normalized.slice(0, -1);
        }

        // Collapse multiple slashes
        normalized = normalized.replace(/\/+/g, '/');

        // Split, process segments, rejoin
        const segments = normalized.split('/');
        const normalizedSegments = segments.map(segment => {
            if (segment === '') {return '';} // Keep empty segments from split('/')
            // Consumer apps may URL-encode paths; we accept both raw and encoded segments.
            try { segment = decodeURIComponent(segment); } catch (_) { /* ignore */ }

            // Keep UTF-8 + spaces; sanitize the same way layers do.
            return this.#layerIndex.sanitizeLayerName(segment);
        });

        // Rejoin, handling potential empty segments if original was just '/' or '//'
        normalized = normalizedSegments.join('/');
        if (normalized === '') {return '/';} // If all segments were removed or empty

        // Final check for root representation
        if (normalized === '/') {return '/';}
        // Ensure starting slash if lost during join/map (e.g., path was '/foo')
        if (!normalized.startsWith('/')) {normalized = '/' + normalized;}

        return normalized;
    }

    #emitTreeEvent(eventName, payload = {}) {
        const event = buildTreeEventPayload(this, eventName, payload);
        if (this.#db?.emitTreeEvent) { this.#db.emitTreeEvent(this, eventName, event); }
        else { this.emit(eventName, event); }
    }
}

export default ContextTree;
