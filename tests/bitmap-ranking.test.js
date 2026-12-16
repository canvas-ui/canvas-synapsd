import { expect, test } from '@jest/globals';
import roaring from 'roaring';
import QueryEngine from '../src/query/QueryEngine.js';

test('paged listing and scoped ranking never expand a 20 million ID bitmap', async () => {
    const scope = new roaring.RoaringBitmap32();
    scope.addRange(1, 20_000_001);
    Object.defineProperty(scope, 'toArray', { value() { throw new Error('full bitmap expansion'); } });
    const index = {
        isReady: true,
        async ftsQuery(text, candidates) {
            expect(candidates === scope).toBe(true);
            return { pageIds: [9], totalCount: 1, error: null };
        },
    };
    const engine = new QueryEngine({ getLanceIndex: () => index });
    const page = await engine.rank(scope, null, { idsOnly: true, offset: 1, limit: 2, order: 'desc' });
    expect([...page]).toEqual([19_999_999, 19_999_998]);
    expect(page.totalCount).toBe(20_000_000);
    const ranked = await engine.rank(scope, 'test', { mode: 'fts', idsOnly: true });
    expect([...ranked]).toEqual([9]);
});
