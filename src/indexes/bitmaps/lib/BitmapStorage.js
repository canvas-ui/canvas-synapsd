import roaring from 'roaring';

const { RoaringBitmap32 } = roaring;
const WIDTH = 2 ** 16;

// A portable Roaring cookie starts with 0x3a or 0x3b. A zero byte marks a
// directory of high words, itself one portable Roaring container (<= 8208 B).
// Segment values retain absolute IDs, so native Roaring operations suffice.
function directory(value) {
    return value?.[0] === 0 ? RoaringBitmap32.deserialize(value.subarray(1), true) : null;
}

function* highWords(bitmap) {
    if (Array.isArray(bitmap)) {
        const words = new Set();
        for (const id of bitmap) { words.add(id >>> 16); }
        yield* words;
        return;
    }
    if (bitmap.isEmpty) { return; }
    const first = bitmap.minimum() >>> 16;
    const last = bitmap.maximum() >>> 16;
    if (bitmap.size < last - first) {
        let previous = -1;
        for (const id of bitmap) {
            const high = id >>> 16;
            if (previous !== high) { yield high; previous = high; }
        }
        return;
    }
    for (let high = first; high <= last; high++) {
        if (bitmap.rangeCardinality(high * WIDTH, (high + 1) * WIDTH)) { yield high; }
    }
}

export default class BitmapStorage {
    constructor(roots, segments) {
        this.roots = roots;
        this.segments = segments;
    }

    read(key) {
        const value = this.roots.get(key);
        if (!value) { return null; }
        const words = directory(value);
        if (!words) { return RoaringBitmap32.deserialize(value, true); }
        const result = new RoaringBitmap32();
        for (const high of words) {
            const part = this.segments.get([key, high]);
            if (!part) { throw new Error(`Missing bitmap segment ${key}/${high}`); }
            result.orInPlace(RoaringBitmap32.deserialize(part, true));
        }
        return result;
    }

    remove(key) {
        const words = directory(this.roots.get(key));
        if (!words) { return this.roots.remove(key); }
        return this.roots.transactionSync(() => {
            for (const high of words) { this.segments.removeSync([key, high]); }
            return this.roots.removeSync(key);
        });
    }

    write(key, bitmap, changed) {
        const previous = directory(this.roots.get(key));
        // Inline small values and individual containers. Promote once, keeping
        // incremental writes segmented even if cardinality fluctuates.
        if (!previous && ((bitmap.minimum() >>> 16) === (bitmap.maximum() >>> 16)
            || (bitmap.size <= 4096 && bitmap.getSerializationSizeInBytes(true) <= 8208))) {
            this.roots.putSync(key, bitmap.serialize(true));
            return;
        }

        this.roots.transactionSync(() => {
            const partial = previous && changed;
            const words = partial ? previous.clone() : new RoaringBitmap32();
            for (const high of highWords(partial ? changed : bitmap)) {
                const mask = new RoaringBitmap32().addRange(high * WIDTH, (high + 1) * WIDTH);
                const part = RoaringBitmap32.and(bitmap, mask);
                if (part.isEmpty) {
                    if (words.has(high)) { this.segments.removeSync([key, high]); }
                    words.remove(high);
                } else {
                    this.segments.putSync([key, high], part.serialize(true));
                    words.add(high);
                }
            }
            if (previous && !partial) {
                for (const high of RoaringBitmap32.andNot(previous, words)) {
                    this.segments.removeSync([key, high]);
                }
            }
            if (!previous || !previous.isEqual(words)) {
                this.roots.putSync(key, Buffer.concat([Buffer.from([0]), words.serialize(true)]));
            }
        });
    }
}
