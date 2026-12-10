import { isAvailableLocation } from '../utils/document-locations.js';
import { documentRelations, relationKey } from './derivation.js';
'use strict';

// Merge schema-declared record fields from the stored document into an incoming
// one that resolved to it by checksum. Incoming keys WIN; keys the incoming write
// omitted survive. Without this, the checksum-match path replaces the stored
// document wholesale (only id/createdAt/updatedAt carry over), so a partial write
// silently destroys state it never knew about — e.g. a dotfile POST carrying one
// device's mapping wiping every other device's.
//
// Schema-declared (`static mergeOnDedupe`) rather than hardcoded, so the engine
// stays schema-agnostic.
export function mergeDedupePreservedFields(parsed, existing) {
    if (!existing) { return parsed; }
    const paths = parsed?.constructor?.mergeOnDedupe || [];

    let changed = false;
    for (const dotted of paths) {
        const segments = dotted.split('.');
        const key = segments.pop();
        const target = segments.reduce((acc, seg) => (acc == null ? acc : acc[seg]), parsed);
        const source = segments.reduce((acc, seg) => (acc == null ? acc : acc[seg]), existing);
        const prior = source?.[key];
        if (!prior || typeof prior !== 'object' || Array.isArray(prior) || !target) { continue; }

        const incoming = (target[key] && typeof target[key] === 'object' && !Array.isArray(target[key]))
            ? target[key]
            : {};
        target[key] = { ...prior, ...incoming };
        changed = true;
    }

    // Locations derive from these fields for some schemas (Dotfile links), so a
    // merge that widens the map must widen the derived locations with it.
    if (changed && typeof parsed.deriveLocations === 'function') {
        const derived = parsed.deriveLocations();
        if (derived) { parsed.locations = derived; }
    }

    // Asserted relations are structural, not content: the same content written
    // again adds its relations to the stored ones and never retracts any.
    const stored = documentRelations(existing);
    if (stored.length && parsed.data && typeof parsed.data === 'object') {
        const merged = new Map(stored.map((r) => [relationKey(r), r]));
        for (const r of documentRelations(parsed)) { merged.set(relationKey(r), r); }
        parsed.data = { ...parsed.data, relations: [...merged.values()] };
    }

    return parsed;
}

// Union extra locations into a document by url (used by in-batch content dedup,
// where two identical blobs carry different file:// locations). Mutates target.
export function mergeDocumentLocations(target, extraLocations) {
    if (!Array.isArray(extraLocations) || extraLocations.length === 0) { return; }
    if (!Array.isArray(target.locations)) { target.locations = []; }
    const seen = new Set(target.locations.map((l) => l && l.url));
    for (const loc of extraLocations) {
        const previous = target.locations.findIndex(item => item?.url === loc?.url);
        if (previous >= 0 && isAvailableLocation(loc)) {
            const { status: _status, statusChangedAt: _changed, ...details } = target.locations[previous];
            target.locations[previous] = { ...details, ...loc };
        }
        if (loc && loc.url && !seen.has(loc.url)) {
            target.locations.push(loc);
            seen.add(loc.url);
        }
    }
}

