// Roaring slices by ordinal. Only the requested page crosses the native boundary.
export function bitmapPage(bitmap, offset = 0, limit = bitmap.size, descending = false) {
    const count = Math.min(limit, bitmap.size - offset);
    if (count <= 0) { return []; }
    const ids = bitmap.rangeUint32Array(descending ? bitmap.size - offset - count : offset, count);
    return Array.from(descending ? ids.reverse() : ids);
}

export function* bitmapBatches(bitmap, size = 4096) {
    for (let offset = 0; offset < bitmap.size; offset += size) {
        yield bitmapPage(bitmap, offset, size);
    }
}
