import { beforeEach, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const store = new Map<string, { key: string; explanation: unknown; createdAt: number }>();
  const stats = { orderByCalls: 0, getCalls: 0 };
  const readerDb = {
    explanations: {
      get: async (key: string) => { stats.getCalls++; return store.get(key); },
      delete: async (key: string) => { store.delete(key); },
      count: async () => store.size,
      put: async (record: { key: string; explanation: unknown; createdAt: number }) => { store.set(record.key, record); },
      orderBy: (_key: string) => {
        stats.orderByCalls++;
        return { reverse: () => ({ offset: (offset: number) => ({ primaryKeys: async () => [...store.values()].sort((a, b) => b.createdAt - a.createdAt).slice(offset).map((record) => record.key) }) }) };
      },
      bulkDelete: async (keys: string[]) => { for (const key of keys) store.delete(key); }
    },
    transaction: async (...args: unknown[]) => { await (args.at(-1) as () => Promise<unknown>)(); }
  };
  return { store, stats, readerDb };
});

vi.mock('../src/db', () => ({ readerDb: fake.readerDb }));

import { clearMemoryCache, explanationCacheKey, readCachedExplanation, writeCachedExplanation } from '../src/cache';
import type { Explanation } from '../src/types';

const input = {
  endpoint: 'https://api.example.com/v1',
  model: 'model-a',
  mode: 'word' as const,
  text: 'undermine',
  context: 'This could undermine trust.',
  language: 'zh-CN'
};

const explanation: Explanation = { definition: 'Meaning', translation: '翻译', explanation: '解释', examples: [] };

beforeEach(() => {
  fake.store.clear();
  fake.stats.orderByCalls = 0;
  fake.stats.getCalls = 0;
  clearMemoryCache();
});

it('keys explanations by provider, model, mode, text, context and language', async () => {
  const key = await explanationCacheKey(input);
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(await explanationCacheKey(input)).toBe(key);
  expect(await explanationCacheKey({ ...input, model: 'model-b' })).not.toBe(key);
  expect(await explanationCacheKey({ ...input, mode: 'phrase' })).not.toBe(key);
  expect(await explanationCacheKey({ ...input, context: 'Another sentence.' })).not.toBe(key);
  expect(await explanationCacheKey({ ...input, language: 'en' })).not.toBe(key);
});

it('serves writes from the in-memory cache and honors clearMemoryCache()', async () => {
  await writeCachedExplanation('key-1', explanation);
  expect(fake.store.has('key-1')).toBe(true);
  // Below the IndexedDB cap the prune scan is skipped entirely.
  expect(fake.stats.orderByCalls).toBe(0);
  fake.store.delete('key-1');
  await expect(readCachedExplanation('key-1')).resolves.toBe(explanation);
  const getCalls = fake.stats.getCalls;
  clearMemoryCache();
  await expect(readCachedExplanation('key-1')).resolves.toBeUndefined();
  expect(fake.stats.getCalls).toBeGreaterThan(getCalls);
});

it('populates the in-memory cache on an IndexedDB hit', async () => {
  fake.store.set('key-2', { key: 'key-2', explanation, createdAt: Date.now() });
  await expect(readCachedExplanation('key-2')).resolves.toBe(explanation);
  fake.store.delete('key-2');
  await expect(readCachedExplanation('key-2')).resolves.toBe(explanation);
});
