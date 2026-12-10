import { readerDb } from './db';
import type { Explanation, SelectionMode } from './types';

export const CACHE_TTL = 7 * 24 * 60 * 60 * 1_000;
export const CACHE_MAX = 500;
const CACHE_VERSION = 'v7';
const MEMORY_CACHE_MAX = 100;

const memoryCache = new Map<string, { explanation: Explanation; createdAt: number }>();

export function clearMemoryCache() {
  memoryCache.clear();
}

function rememberExplanation(key: string, explanation: Explanation, createdAt = Date.now()) {
  memoryCache.delete(key);
  memoryCache.set(key, { explanation, createdAt });
  while (memoryCache.size > MEMORY_CACHE_MAX) {
    const oldest = memoryCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }
}

export async function explanationCacheKey(input: {
  endpoint: string;
  model: string;
  mode: SelectionMode;
  text: string;
  context: string;
  language: string;
  expressionPolicy?: string;
}) {
  const raw = JSON.stringify([
    CACHE_VERSION,
    input.endpoint,
    input.model,
    input.mode,
    input.text,
    input.context,
    input.language,
    input.expressionPolicy ?? 'auto'
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function readCachedExplanation(key: string) {
  const hit = memoryCache.get(key);
  if (hit) {
    if (Date.now() - hit.createdAt > CACHE_TTL) {
      memoryCache.delete(key);
    } else {
      // Refresh LRU order on hit.
      memoryCache.delete(key);
      memoryCache.set(key, hit);
      return hit.explanation;
    }
  }
  const record = await readerDb.explanations.get(key);
  if (!record) return undefined;
  if (Date.now() - record.createdAt > CACHE_TTL) {
    await readerDb.explanations.delete(key);
    return undefined;
  }
  rememberExplanation(key, record.explanation, record.createdAt);
  return record.explanation;
}

export async function writeCachedExplanation(key: string, explanation: Explanation) {
  // Populate memory first so an unawaited (fire-and-forget) write still
  // serves the next read from memory immediately.
  rememberExplanation(key, explanation);
  await readerDb.transaction('rw', readerDb.explanations, async () => {
    await readerDb.explanations.put({ key, explanation, createdAt: Date.now() });
    const count = await readerDb.explanations.count();
    if (count > CACHE_MAX) {
      const old = await readerDb.explanations.orderBy('createdAt').reverse().offset(CACHE_MAX).primaryKeys();
      if (old.length) await readerDb.explanations.bulkDelete(old);
    }
  });
}
