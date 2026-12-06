'use strict';

// Utils
import debugInstance from 'debug';
const debug = debugInstance('canvas:synapsd:synapses');

/**
 * Synapses - Inverted index for bidirectional Document <-> Layer linking
 *
 * Manages the reverse index (DocID -> LayerID[]).
 */
export default class Synapses {

    constructor(dataset, bitmapIndex) {
        if (!dataset) { throw new Error('Synapses dataset required'); }
        if (!bitmapIndex) { throw new Error('BitmapIndex instance required'); }

        this.dataset = dataset; // LMDB store: DocID (uint32) -> JSON Array of strings
        this.bitmapIndex = bitmapIndex;
        debug('Synapses index initialized');
    }

    /**
     * Link a document to one or more layers.
     * @param {number} docId - Document ID
     * @param {string|string[]} layerIds - Single layer ID or array of layer IDs
     * @param {object} options - Sync options
     * @returns {Promise<string[]>} Membership keys added by this write.
     */
    async createSynapses(docId, layerIds, options = {}) {
        if (!docId) { throw new Error('Document ID required'); }
        const layers = Array.isArray(layerIds) ? layerIds : [layerIds];
        if (layers.length === 0) { return []; }

        debug(`createSynapses: Linking doc ${docId} to ${layers.length} layers`);

        if (options.syncBitmaps !== false) {
            await this.bitmapIndex.tickMany(layers, docId);
        }

        const existingLayers = await this.listSynapses(docId);

        // Merge new layers with existing ones (Set Union)
        const uniqueLayers = new Set(existingLayers);
        const added = [];
        for (const layer of layers) {
            if (!uniqueLayers.has(layer)) {
                uniqueLayers.add(layer);
                added.push(layer);
            }
        }

        // Only write if there's a change
        if (added.length) {
            const newLayerList = Array.from(uniqueLayers);
            await this.dataset.put(docId, newLayerList);
            debug(`createSynapses: Updated doc ${docId} reverse index. Total layers: ${newLayerList.length}`);
        }

        return added;
    }

    /**
     * "Magical" Link - Inherit layer memberships from related documents.
     *
     * @param {number} docId - Target Document ID to link
     * @param {number[]} relatedDocIds - Source Document IDs to copy from
     * @returns {Promise<number>} Count of new links created
     */
    async createSynapsesFromDocs(docId, relatedDocIds) {
        if (!docId || !Array.isArray(relatedDocIds) || relatedDocIds.length === 0) {
            return 0;
        }

        debug(`createSynapsesFromDocs: Inheriting layers for doc ${docId} from ${relatedDocIds.length} docs`);

        // Collect all layers from all related docs
        const collectedLayers = new Set();

        for (const relatedId of relatedDocIds) {
            const layers = await this.listSynapses(relatedId);
            for (const layer of layers) {
                collectedLayers.add(layer);
            }
        }

        if (collectedLayers.size === 0) {
            debug('createSynapsesFromDocs: No layers found to inherit');
            return 0;
        }

        const layersArray = Array.from(collectedLayers);
        await this.createSynapses(docId, layersArray);

        return layersArray.length;
    }

    /**
     * Get all layers a document belongs to.
     *
     * @param {number} docId
     * @returns {Promise<string[]>} Array of layer IDs
     */
    async listSynapses(docId) {
        return this.keysOf(docId);
    }

    /**
     * The same answer without a promise: the read itself is synchronous.
     *
     * @param {number} docId
     * @returns {string[]}
     */
    keysOf(docId) {
        if (!docId) { return []; }
        const layers = this.dataset.get(docId);
        return Array.isArray(layers) ? layers : [];
    }

    /**
     * Add membership keys to many documents, for a caller that has already
     * changed the bitmaps as a whole: a copied folder, a merged layer. Keys
     * are bitmap keys as stored, in lower case.
     *
     * @param {Iterable<number>} docIds
     * @param {string[]} layerIds
     */
    async addToMany(docIds, layerIds) {
        await this.#rewriteMany(docIds, (held) => {
            const added = layerIds.filter((key) => !held.includes(key));
            return added.length ? [...held, ...added] : null;
        });
    }

    /**
     * Take membership keys away from many documents: the reverse of `addToMany`.
     *
     * @param {Iterable<number>} docIds
     * @param {string[]} layerIds
     */
    async removeFromMany(docIds, layerIds) {
        const gone = new Set(layerIds);
        await this.#rewriteMany(docIds, (held) => {
            const kept = held.filter((key) => !gone.has(key));
            return kept.length === held.length ? null : kept;
        });
    }

    // `rewrite` gives the new entry of a document, or null to leave it alone.
    async #rewriteMany(docIds, rewrite) {
        let writes = [];
        for (const docId of docIds) {
            const next = rewrite(this.keysOf(docId));
            if (!next) { continue; }
            writes.push(next.length ? this.dataset.put(docId, next) : this.dataset.remove(docId));
            if (writes.length >= 1000) { await Promise.all(writes); writes = []; }
        }
        await Promise.all(writes);
    }

    /**
     * Unlink a document from specific layers.
     *
     * @param {number} docId
     * @param {string|string[]} layerIds
     */
    async removeSynapses(docId, layerIds, options = {}) {
        if (!docId) { return; }
        const layersToRemove = Array.isArray(layerIds) ? layerIds : [layerIds];
        if (layersToRemove.length === 0) { return; }

        debug(`removeSynapses: Removing doc ${docId} from ${layersToRemove.length} layers`);

        if (options.syncBitmaps !== false) {
            await this.bitmapIndex.untickMany(layersToRemove, docId);
        }

        const currentLayers = await this.listSynapses(docId);
        if (currentLayers.length === 0) { return; }

        const layersToRemoveSet = new Set(layersToRemove);
        const newLayerList = currentLayers.filter(layer => !layersToRemoveSet.has(layer));

        if (newLayerList.length !== currentLayers.length) {
            if (newLayerList.length === 0) {
                await this.dataset.remove(docId);
                debug(`removeSynapses: Doc ${docId} removed from all layers, entry deleted`);
            } else {
                await this.dataset.put(docId, newLayerList);
                debug(`removeSynapses: Updated doc ${docId} reverse index. Remaining layers: ${newLayerList.length}`);
            }
        }
    }

    /**
     * Completely unlink a document from ALL layers.
     * Used when deleting a document.
     *
     * @param {number} docId
     * @param {object} options - { syncBitmaps } pass false to skip the bitmap untick
     *   (the caller defers it post-commit); reverse index is still cleared in-tx.
     * @returns {Promise<string[]>} The layers the doc was unlinked from (for deferral)
     */
    async clearSynapses(docId, options = {}) {
        if (!docId) { return []; }

        const currentLayers = await this.listSynapses(docId);
        if (currentLayers.length === 0) { return []; }

        debug(`clearSynapses: Unlinking doc ${docId} from all ${currentLayers.length} layers`);

        // 1. Update Forward Index (Bitmaps)
        // This is more efficient than iterating individually if untickMany is optimized
        if (options.syncBitmaps !== false) {
            await this.bitmapIndex.untickMany(currentLayers, docId);
        }

        // 2. Delete Reverse Index Entry
        await this.dataset.remove(docId);

        return currentLayers;
    }
}

