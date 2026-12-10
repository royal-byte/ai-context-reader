import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_API_SETTINGS, SETTINGS_KEY } from '../src/api-settings';
import { DEFAULT_PREFERENCES, PREFERENCES_KEY } from '../src/preferences';
import { readerDb, recordQuery, getFavoriteStatus, saveItem, getActiveVocabularyIndex, reviewTerm } from '../src/db';
import { requestExplanation, requestFollowup } from '../src/api';
import { readCachedExplanation, writeCachedExplanation } from '../src/cache';
import { lookupWord } from '../src/dictionary';

vi.mock('../src/api', () => ({ requestExplanation: vi.fn(async () => ({ definition: 'Meaning', translation: 'Translation', explanation: 'Context', examples: [] })), requestFollowup: vi.fn(async () => '简短回答。') }));
vi.mock('../src/db', () => ({ readerDb: {}, saveItem: vi.fn(async () => ({ id: 1, outcome: 'saved' })), getFavoriteStatus: vi.fn(async () => ({ state: 'new' })), recordQuery: vi.fn(async () => {}), getActiveVocabularyIndex: vi.fn(async () => []), reviewTerm: vi.fn(async () => ({ dueAt: 1000, intervalDays: 1, ease: 2.5, reviewCount: 1, lapseCount: 0, lastReviewedAt: 1000, status: 'reviewing' })) }));
vi.mock('../src/cache', () => ({ explanationCacheKey: vi.fn(async () => 'cache-key'), readCachedExplanation: vi.fn(async () => undefined), writeCachedExplanation: vi.fn(async () => {}), clearMemoryCache: vi.fn() }));
vi.mock('../src/dictionary', async (original) => ({ ...await original<typeof import('../src/dictionary')>(), lookupWord: vi.fn(async () => undefined) }));
let listener: (message: unknown, sender: unknown, respond: (response: any) => void) => void;
let preferences = { ...DEFAULT_PREFERENCES };

beforeEach(async () => {
  preferences = { ...DEFAULT_PREFERENCES };
  vi.stubGlobal('defineBackground', (setup: unknown) => setup);
  vi.stubGlobal('chrome', {
    action: { onClicked: { addListener: vi.fn() } },
    runtime: {
      id: 'test-extension',
      getURL: (path = '') => `chrome-extension://test-extension/${path}`,
      onMessage: { addListener: (value: typeof listener) => { listener = value; } }
    },
    storage: {
      local: {
        get: async () => ({ [PREFERENCES_KEY]: preferences, [SETTINGS_KEY]: { ...DEFAULT_API_SETTINGS, apiKey: 'test-only-key' } }),
        set: vi.fn(async () => {}),
        setAccessLevel: vi.fn(async () => {})
      },
      onChanged: { addListener: vi.fn() }
    },
    tabs: { query: vi.fn(async () => []), sendMessage: vi.fn(async () => undefined) }
  });
  const setup = (await import('../entrypoints/background')).default as unknown as () => void;
  setup();
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });
const message = { type: 'analyze', text: 'target', context: 'Private before. This target matters. Private after.', sourceUrl: 'https://example.com/private-path', sourceTitle: 'Private title' };
const send = (value: unknown = message, url = 'https://example.com/private-path') => new Promise<any>((resolve) => { listener(value, { id: 'test-extension', url, tab: { id: 1 } }, resolve); });
const sendAs = (value: unknown, sender: Record<string, unknown>) => new Promise<any>((resolve) => { listener(value, sender, resolve); });

it('restricts local storage to trusted extension contexts', () => {
  expect(chrome.storage.local.setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
});

it('serves a fresh local cache without calling the model', async () => {
  vi.mocked(readCachedExplanation).mockResolvedValueOnce({ definition: 'Cached', translation: '缓存', explanation: '缓存解释', examples: [] });
  const result = await send();
  expect(result.cached).toBe(true);
  expect(result.explanation.definition).toBe('Cached');
  expect(requestExplanation).not.toHaveBeenCalled();
  expect(writeCachedExplanation).not.toHaveBeenCalled();
});

it('adds the current page host to the blocked site list', async () => {
  const response = await send({ type: 'disable-site' });
  expect(response.ok).toBe(true);
  expect(chrome.storage.local.set).toHaveBeenCalledWith({
    [PREFERENCES_KEY]: expect.objectContaining({ blockedSites: ['example.com'] })
  });
});

it('does not send non-English selections while english-only is enabled', async () => {
  const result = await send({ ...message, text: '这是一段中文内容。', context: '这是一段中文内容。' });
  expect(result.ok).toBe(false);
  expect(result.error).toContain('英文');
  expect(requestExplanation).not.toHaveBeenCalled();
});

it('can explain non-English selections when the language gate is disabled', async () => {
  preferences = { ...preferences, englishOnly: false };
  const result = await send({ ...message, text: '这是一段中文内容。', context: '这是一段中文内容。' });
  expect(result.ok).toBe(true);
  expect(requestExplanation).toHaveBeenCalledOnce();
});

it('uses the local Chinese gloss when a word definition comes back in English', async () => {
  vi.mocked(lookupWord).mockResolvedValueOnce({ word: 'target', phonetic: '/ˈtɑːrɡɪt/', translation: 'n. 目标；靶子', partOfSpeech: 'n.' });
  vi.mocked(requestExplanation).mockResolvedValueOnce({ definition: 'an object aimed at', translation: '目标', explanation: 'Context', examples: [] });
  const result = await send();
  expect(result.ok).toBe(true);
  expect(result.explanation.definition).toBe('目标；靶子');
  expect(result.explanation.partOfSpeech).toBe('n.');
  expect(result.explanation.phonetic).toBe('/ˈtɑːrɡɪt/');
});

it('uses the Chinese translation when a phrase definition comes back in English', async () => {
  vi.mocked(requestExplanation).mockResolvedValueOnce({ definition: 'a new period of activity', translation: '新的会话', explanation: 'Context', examples: [] });
  const result = await send({ ...message, text: 'new session', context: 'A new session starts here.' });
  expect(result.ok).toBe(true);
  expect(result.explanation.definition).toBe('新的会话');
});

it('defaults to no query log and strips unrelated context and source metadata from model calls', async () => {
  expect((await send()).ok).toBe(true);
  expect(requestExplanation).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'test-only-key' }), 'target', 'This target matters.', 'word', 'zh-CN', undefined, expect.objectContaining({ selection: 'target', sentence: 'This target matters.' }), 'auto');
  expect(recordQuery).not.toHaveBeenCalled();
});

it('enforces actual sender site before any model request, even if the claimed source is allowed', async () => {
  preferences = { ...preferences, siteMode: 'allowlist', allowedSites: ['example.com'] };
  expect((await send(message, 'https://blocked.example.org')).ok).toBe(false);
  expect(requestExplanation).not.toHaveBeenCalled();
});

it('rejects an oversized request without sending or logging it', async () => {
  expect((await send({ ...message, text: 'x'.repeat(3001) })).error).toContain('3000');
  expect(requestExplanation).not.toHaveBeenCalled();
  expect(recordQuery).not.toHaveBeenCalled();
});

it('only logs successful explicit queries when enabled, keeping source information local', async () => {
  preferences = { ...preferences, saveQueryHistory: true, explanationLanguage: 'en' };
  expect((await send()).ok).toBe(true);
  expect(recordQuery).toHaveBeenCalledWith({ text: message.text, sourceUrl: message.sourceUrl, sourceTitle: message.sourceTitle, pageNumber: undefined, createdAt: expect.any(Number) });
  expect(requestExplanation).toHaveBeenCalledWith(expect.any(Object), 'target', 'This target matters.', 'auto', 'en', undefined, expect.objectContaining({ selection: 'target', sentence: 'This target matters.' }), 'auto');
});

it('never logs a failed model request', async () => {
  preferences = { ...preferences, saveQueryHistory: true };
  vi.mocked(requestExplanation).mockRejectedValueOnce(new Error('offline'));
  expect((await send()).ok).toBe(false);
  expect(recordQuery).not.toHaveBeenCalled();
  expect(readerDb).toBeDefined();
});

it('honors disabling history while a model request is still running', async () => {
  preferences = { ...preferences, saveQueryHistory: true };
  let finish!: (value: Awaited<ReturnType<typeof requestExplanation>>) => void;
  vi.mocked(requestExplanation).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const pending = send();
  await vi.waitFor(() => expect(finish).toBeDefined());
  preferences = { ...preferences, saveQueryHistory: false };
  finish({ definition: 'Meaning', translation: 'Translation', explanation: 'Context', examples: [] });
  expect((await pending).ok).toBe(true);
  expect(recordQuery).not.toHaveBeenCalled();
});

it('keeps the explanation and reports history persistence failure', async () => {
  preferences = { ...preferences, saveQueryHistory: true };
  vi.mocked(recordQuery).mockRejectedValueOnce(new Error('storage full'));
  const result = await send();
  expect(result.ok).toBe(true);
  expect(result.explanation).toBeDefined();
  expect(result.warning).toContain('查询历史保存失败');
});

it('checks existing vocabulary locally without an AI request', async () => {
  vi.mocked(getFavoriteStatus).mockResolvedValueOnce({ state: 'context' });
  const item = { selectedText: 'target', context: 'This target matters.', sourceUrl: 'https://example.com/private-path', lemma: 'target', mode: 'word' };
  expect(await send({ type: 'favorite-state', item })).toEqual({ ok: true, state: 'context' });
  expect(requestExplanation).not.toHaveBeenCalled(); expect(recordQuery).not.toHaveBeenCalled();
});

it('reports a completed save even if broadcasting the library update fails', async () => {
  vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('storage full'));
  const response = await send({ type: 'save', item: { selectedText: 'target', context: 'This target matters.', sourceUrl: 'https://example.com/private-path', definition: 'Meaning', translation: 'Translation', explanation: 'Context', examples: [] } });
  expect(response).toMatchObject({ ok: true, id: 1, outcome: 'saved' });
  expect(response.warning).toContain('收藏已保存'); expect(saveItem).toHaveBeenCalledOnce();
});

it('rejects messages from another extension id before reading storage', async () => {
  const response = await sendAs(message, { id: 'other-extension', url: 'https://example.com', tab: { id: 1 } });
  expect(response.ok).toBe(false);
  expect(response.error).toContain('未授权');
  expect(requestExplanation).not.toHaveBeenCalled();
});

it('returns preferences to content scripts without exposing the API key', async () => {
  const response = await sendAs({ type: 'get-preferences' }, { id: 'test-extension', url: 'https://example.com', tab: { id: 1 } });
  expect(response.ok).toBe(true);
  expect(response.preferences).toMatchObject({ siteMode: 'all', saveQueryHistory: false });
  expect(JSON.stringify(response.preferences)).not.toContain('test-only-key');
});

it('does not let a content script run connection tests', async () => {
  const response = await sendAs({ type: 'test-api' }, { id: 'test-extension', url: 'https://example.com', tab: { id: 1 } });
  expect(response.ok).toBe(false);
  expect(response.error).toContain('扩展页面');
  expect(requestExplanation).not.toHaveBeenCalled();
});

it('rejects a content-script save whose source does not match its page', async () => {
  const item = { selectedText: 'target', context: 'This target matters.', sourceUrl: 'https://other.example/article', definition: 'Meaning', translation: 'Translation', explanation: 'Context', examples: [] };
  const response = await send({ type: 'save', item });
  expect(response.ok).toBe(false);
  expect(response.error).toContain('来源');
  expect(saveItem).not.toHaveBeenCalled();
});

it('rejects an oversized save payload before writing to the collection', async () => {
  const item = { selectedText: 'target', context: 'x'.repeat(5_001), sourceUrl: 'https://example.com/private-path', definition: 'Meaning', translation: 'Translation', explanation: 'Context', examples: [] };
  const response = await send({ type: 'save', item });
  expect(response.ok).toBe(false);
  expect(response.error).toContain('过长');
  expect(saveItem).not.toHaveBeenCalled();
});

it('acknowledges cancellation even when no request is pending', async () => {
  expect(await send({ type: 'cancel', requestId: 'missing' })).toEqual({ ok: true });
});

it('returns the active vocabulary index to an allowed content page', async () => {
  const entries = [{ termKey: 'term-1', word: 'undermine', forms: ['undermine'], translation: '削弱', status: 'new' as const }];
  vi.mocked(getActiveVocabularyIndex).mockResolvedValueOnce(entries);
  expect(await send({ type: 'vocabulary-index' })).toEqual({ ok: true, entries });
  expect(getActiveVocabularyIndex).toHaveBeenCalledOnce();
});

it('returns no vocabulary entries on a site excluded by preferences', async () => {
  preferences = { ...preferences, siteMode: 'allowlist', allowedSites: ['example.com'] };
  expect(await send({ type: 'vocabulary-index' }, 'https://blocked.example.org/page')).toEqual({ ok: true, entries: [] });
  expect(getActiveVocabularyIndex).not.toHaveBeenCalled();
});

it('returns vocabulary entries to an extension page regardless of the site list', async () => {
  preferences = { ...preferences, siteMode: 'allowlist', allowedSites: [] };
  const entries = [{ termKey: 'term-1', word: 'undermine', forms: ['undermine'], translation: '削弱', status: 'new' as const }];
  vi.mocked(getActiveVocabularyIndex).mockResolvedValueOnce(entries);
  expect(await sendAs({ type: 'vocabulary-index' }, { id: 'test-extension', url: 'chrome-extension://test-extension/popup.html' })).toEqual({ ok: true, entries });
  expect(getActiveVocabularyIndex).toHaveBeenCalledOnce();
});

it('rejects vocabulary-index requests from untrusted senders', async () => {
  expect((await sendAs({ type: 'vocabulary-index' }, { id: 'test-extension', url: 'https://example.com/page' })).ok).toBe(false);
  expect(getActiveVocabularyIndex).not.toHaveBeenCalled();
});

it('reviews a term in the wild and broadcasts a library update', async () => {
  const schedule = { dueAt: 2000, intervalDays: 1, ease: 2.5, reviewCount: 1, lapseCount: 0, lastReviewedAt: 1000, status: 'reviewing' as const };
  vi.mocked(reviewTerm).mockResolvedValueOnce(schedule);
  expect(await send({ type: 'in-wild-review', termKey: 'term-1', rating: 'good' })).toEqual({ ok: true, schedule });
  expect(reviewTerm).toHaveBeenCalledWith('term-1', 'good');
  expect(chrome.storage.local.set).toHaveBeenCalledWith({ 'library-updated': expect.any(Number) });
});

it('accepts the again rating for in-wild review', async () => {
  expect((await send({ type: 'in-wild-review', termKey: 'term-1', rating: 'again' })).ok).toBe(true);
  expect(reviewTerm).toHaveBeenCalledWith('term-1', 'again');
});

it('rejects invalid in-wild review payloads without reviewing', async () => {
  for (const payload of [
    { type: 'in-wild-review', termKey: '', rating: 'good' },
    { type: 'in-wild-review', termKey: 'x'.repeat(201), rating: 'good' },
    { type: 'in-wild-review', termKey: 'term-1', rating: 'easy' },
    { type: 'in-wild-review', termKey: 'term-1' },
    { type: 'in-wild-review', termKey: 42, rating: 'good' }
  ]) {
    vi.mocked(reviewTerm).mockClear();
    expect((await send(payload)).ok).toBe(false);
    expect(reviewTerm).not.toHaveBeenCalled();
  }
});

it('rejects in-wild review on a site excluded by preferences', async () => {
  preferences = { ...preferences, siteMode: 'allowlist', allowedSites: ['example.com'] };
  const response = await send({ type: 'in-wild-review', termKey: 'term-1', rating: 'good' }, 'https://blocked.example.org/page');
  expect(response.ok).toBe(false);
  expect(response.error).toContain('此站点未启用');
  expect(reviewTerm).not.toHaveBeenCalled();
});

it('rejects in-wild review from untrusted senders', async () => {
  expect((await sendAs({ type: 'in-wild-review', termKey: 'term-1', rating: 'good' }, { id: 'test-extension', url: 'https://example.com/page' })).ok).toBe(false);
  expect(reviewTerm).not.toHaveBeenCalled();
});

const followup = { type: 'followup', selection: 'target', context: 'This target matters.', summary: 'Translation', question: '什么意思？', language: 'zh-CN' };

it('answers a follow-up from an allowed reader page', async () => {
  expect(await send(followup)).toEqual({ ok: true, answer: '简短回答。' });
  expect(requestFollowup).toHaveBeenCalledWith(
    expect.objectContaining({ apiKey: 'test-only-key' }),
    expect.objectContaining({ selection: 'target', context: 'This target matters.', summary: 'Translation', question: '什么意思？', language: 'zh-CN' }),
    undefined,
    undefined
  );
});

it('enforces siteAllowed for follow-ups from content pages', async () => {
  preferences = { ...preferences, siteMode: 'allowlist', allowedSites: ['example.com'] };
  const response = await send(followup, 'https://blocked.example.org/page');
  expect(response.ok).toBe(false);
  expect(response.error).toContain('此站点未启用');
  expect(requestFollowup).not.toHaveBeenCalled();
});

it('rejects follow-ups from untrusted senders', async () => {
  const ownExtensionWrongContext = await sendAs(followup, { id: 'test-extension', url: 'https://example.com/page' });
  expect(ownExtensionWrongContext.ok).toBe(false);
  expect(ownExtensionWrongContext.error).toContain('未授权');
  const otherExtension = await sendAs(followup, { id: 'other-extension', url: 'https://example.com/page', tab: { id: 1 } });
  expect(otherExtension.ok).toBe(false);
  expect(otherExtension.error).toContain('未授权');
  expect(requestFollowup).not.toHaveBeenCalled();
});

it('rejects empty and oversized follow-up questions without calling the model', async () => {
  expect((await send({ ...followup, question: '  ' })).ok).toBe(false);
  const oversized = await send({ ...followup, question: 'x'.repeat(301) });
  expect(oversized.ok).toBe(false);
  expect(oversized.error).toContain('300');
  expect(requestFollowup).not.toHaveBeenCalled();
});
