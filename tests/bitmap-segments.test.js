import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import roaring from 'roaring';
import { openKeyValueStore } from '../src/storage.js';
import BitmapIndex from '../src/indexes/bitmaps/index.js';

const key = 'tag/test';
let dir, db, roots, segments, index;
function open() {
    db = openKeyValueStore({ path: dir, cache: true, strictAsyncOrder: true });
    roots = db.createDataset('bitmaps');
    segments = db.createDataset('bitmap_segments');
    index = new BitmapIndex(roots, new Map(), { segments });
}
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'segments-')); open(); });
afterEach(async () => { await db.close(); await fs.rm(dir, { recursive: true, force: true }); });

test('a point mutation on a billion IDs writes only its Roaring container', async () => {
    const ids = new roaring.RoaringBitmap32().addRange(1, 1_000_000_001);
    const bitmap = await index.createBitmap(key, ids);
    const rootWrite = jest.spyOn(roots, 'putSync');
    const write = jest.spyOn(segments, 'putSync');
    jest.spyOn(bitmap, 'serialize').mockImplementation(() => { throw Error('full serialization'); });
    jest.spyOn(bitmap, 'toArray').mockImplementation(() => { throw Error('expanded'); });
    await index.untickMany([key], [65536, 65537]);
    expect(rootWrite).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toEqual([key, 1]);
    expect(write.mock.calls[0][1].length).toBeLessThanOrEqual(8208);
    await db.close();
    open();
    ids.removeMany([65536, 65537]);
    expect((await index.getBitmap(key)).isEqual(ids)).toBe(true);
});

test('promotion, segment removal, union, subtraction, rename and deletion', async () => {
    const ids = new roaring.RoaringBitmap32().addRange(1, 65536);
    await index.createBitmap(key, ids);
    expect(segments.getCount()).toBe(0);
    await index.tickMany([key], [65536, 0xffffffff]);
    expect(segments.getCount()).toBe(3);
    await index.untick(key, 65536);
    expect(segments.getCount()).toBe(2);
    await index.createBitmap('tag/source', [2, 131072]);
    await index.applyToMany('tag/source', [key]);
    await index.subtractFromMany('tag/source', [key]);
    await index.renameBitmap(key, 'tag/next');
    expect(await index.listBitmaps()).toEqual(['tag/next', 'tag/source']);
    index.cache.clear();
    ids.remove(2);
    ids.add(0xffffffff);
    expect((await index.getBitmap('tag/next')).isEqual(ids)).toBe(true);
    await index.deleteBitmap('tag/next');
    expect(segments.getCount()).toBe(0);
});

test('rollback restores live references and missing segments fail closed', async () => {
    const live = await index.createBitmap(key, new roaring.RoaringBitmap32().addRange(1, 100000));
    expect(() => db.transactionSync(() => {
        live.add(300000);
        index.saveBitmapSync(key, live, [300000]);
        throw Error('abort');
    })).toThrow('abort');
    index.restoreCache();
    expect(live.has(300000)).toBe(false);
    expect(segments.getCount()).toBe(2);
    segments.removeSync([key, 1]);
    index.cache.clear();
    await expect(index.getBitmap(key, true)).rejects.toThrow('Missing bitmap segment');
});

test('a failed multi-segment write rolls back the first segment and permits a retry', async () => {
    const live = await index.createBitmap(key, new roaring.RoaringBitmap32().addRange(1, 100000));
    const put = segments.putSync.bind(segments);
    jest.spyOn(segments, 'putSync').mockImplementationOnce(put).mockImplementationOnce(() => { throw Error('disk full'); });
    await expect(index.untick(key, [2, 70000])).rejects.toThrow('disk full');
    expect(live.size).toBe(99999);
    await index.untick(key, [2, 70000]);
    index.cache.clear();
    expect((await index.getBitmap(key)).size).toBe(99997);
});

test('multiple changes in an async document transaction share the same directory', async () => {
    await index.createBitmap(key, new roaring.RoaringBitmap32().addRange(1, 100000));
    await db.transaction(async () => {
        await index.tick(key, 0xffffffff);
        await index.tick(key, 200000);
        await index.untick(key, 2);
    });
    index.cache.clear();
    const stored = await index.getBitmap(key);
    expect(stored.has(2)).toBe(false);
    expect(stored.has(0xffffffff)).toBe(true);
    expect(stored.has(200000)).toBe(true);
});
