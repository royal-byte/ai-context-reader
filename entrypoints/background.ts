import { readerDb, saveItem, getFavoriteStatus, recordQuery, getActiveVocabularyIndex, reviewTerm } from '../src/db';
import { requestExplanation, requestFollowup } from '../src/api';
import { demoExplanation, normalizeFavoriteItem, normalizeFavoriteQuery } from '../src/validation';
import { normalizeApiSettings, SETTINGS_KEY } from '../src/api-settings';
import type { Explanation, SelectionMode } from '../src/types';
import { inferReadingMode, isReadingMode, validateSelection } from '../src/reading';
import { isLikelyEnglish } from '../src/language';
import { loadPreferences, normalizePreferences, PREFERENCES_KEY, siteAllowed } from '../src/preferences';
import { openWorkspace } from '../src/workspace';
import { clearMemoryCache, explanationCacheKey, readCachedExplanation, writeCachedExplanation } from '../src/cache';
import { lookupWord, selectionDictionary } from '../src/dictionary';
import { contextPacketCacheValue, normalizeContextPacket } from '../src/context';

const settings = async () => normalizeApiSettings((await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY]);

const hasHan = (value: string) => /[\u3400-\u9fff]/.test(value);
const stripDictionaryPos = (value: string) => value.replace(/^(?:n|v|vt|vi|adj|adv|pron|prep|conj|art|num|aux|int|interj)\.\s*/i, '');

/** Keep the common definition Chinese for words, using the bundled dictionary as a safety net. */
async function ensureChineseDefinition(explanation: Explanation, mode: string, text: string, language: string) {
  if (language !== 'zh-CN' || hasHan(explanation.definition)) return explanation;
  if (mode === 'word') {
    let entry;
    try {
      entry = selectionDictionary(await lookupWord(text), text, explanation);
      if (!entry && explanation.lemma) entry = selectionDictionary(await lookupWord(explanation.lemma), text, explanation);
    }
    catch { return explanation; }
    if (!entry?.translation) return explanation;
    return {
      ...explanation,
      definition: stripDictionaryPos(entry.translation),
      partOfSpeech: explanation.partOfSpeech || entry.partOfSpeech,
      phonetic: explanation.phonetic || entry.phonetic
    };
  }
  // For phrases/sentences/paragraphs, never show an English definition in Chinese mode.
  return hasHan(explanation.translation) ? { ...explanation, definition: explanation.translation } : explanation;
}

const extensionBase = () => typeof chrome.runtime.getURL === 'function' ? chrome.runtime.getURL('') : '';
const isExtensionPage = (sender: chrome.runtime.MessageSender) => sender.id === chrome.runtime.id && Boolean(extensionBase()) && Boolean(sender.url?.startsWith(extensionBase()));
const isContentPage = (sender: chrome.runtime.MessageSender) => sender.id === chrome.runtime.id && typeof sender.tab?.id === 'number' && /^https?:/i.test(sender.url ?? '');
const fromReader = (sender: chrome.runtime.MessageSender) => isExtensionPage(sender) || isContentPage(sender);
const samePage = (sourceUrl: string, senderUrl?: string) => {
  if (!senderUrl) return false;
  if (sourceUrl === senderUrl) return true;
  try {
    const source = new URL(sourceUrl);
    const sender = new URL(senderUrl);
    return source.origin === sender.origin && source.pathname === sender.pathname && source.search === sender.search;
  } catch { return false; }
};

export default defineBackground(() => {
  // Keep the API key and BYOL settings out of content-script storage access.
  // Content scripts receive only reader preferences through get-preferences.
  try {
    const access = chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
    if (access) void access.catch(() => { /* Older browsers keep the default access level. */ });
  } catch { /* setAccessLevel is unavailable; content scripts still use messaging. */ }
  chrome.action.onClicked.addListener(() => { void openWorkspace().catch(() => { /* The tab API may be unavailable during shutdown. */ }); });

  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[SETTINGS_KEY]) {
      clearMemoryCache();
      void readerDb.explanations.clear().catch(() => { /* Cache is optional. */ });
    }
    if (!changes[PREFERENCES_KEY]) return;
    const preferences = normalizePreferences(changes[PREFERENCES_KEY].newValue);
    void chrome.tabs.query({}).then((tabs) => Promise.all(tabs.map((tab) => tab.id === undefined
      ? undefined
      : chrome.tabs.sendMessage(tab.id, { type: 'preferences-updated', preferences }).catch(() => undefined)))).catch(() => { /* No content script in a tab. */ });
  });

  const pending = new Map<string, AbortController>();

  const runAnalyze = async (message: any, sender: chrome.runtime.MessageSender, onPartial?: (partial: Partial<Explanation>) => void, externalSignal?: AbortSignal) => {
    if (!fromReader(sender)) throw new Error('未授权的消息来源。 / Untrusted sender.');
    validateSelection(message.text);
    const preferences = await loadPreferences();
    if (preferences.englishOnly && !isLikelyEnglish(message.text)) throw new Error('当前设置为仅解释英文内容，可在设置中关闭。 / English selections only is enabled; turn it off in settings to explain other languages.');
    if (isContentPage(sender) && !siteAllowed(sender.url ?? '', preferences)) throw new Error('此站点未启用阅读助手，请检查设置。 / Reader is disabled on this site.');
    const config = await settings();
    const language = message.explanationLanguage === 'en' || message.explanationLanguage === 'zh-CN' ? message.explanationLanguage : preferences.explanationLanguage;
    const expressionPolicy = message.expressionPolicy === 'word' || message.expressionPolicy === 'expression' ? message.expressionPolicy : 'auto';
    const mode: SelectionMode = expressionPolicy === 'word' ? 'word' : language === 'en' ? 'auto' : isReadingMode(message.mode) ? message.mode : inferReadingMode(message.text);
    const packet = normalizeContextPacket(message.packet, message.text, typeof message.context === 'string' ? message.context : '');
    const context = packet.sentence || packet.selection;
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const cacheable = Boolean(config.apiKey.trim());
    const cacheKey = cacheable
      ? await explanationCacheKey({ endpoint: config.endpoint, model: config.model, mode, text: message.text, context: contextPacketCacheValue(packet), language, expressionPolicy })
      : '';
    let cached: Explanation | undefined;
    try { cached = cacheKey ? await readCachedExplanation(cacheKey) : undefined; }
    catch { /* Cache is best effort; a broken cache must not block the reader. */ }
    let explanation: Explanation;
    let cachedHit = false;
    if (cached) {
      explanation = cached;
      cachedHit = true;
    } else {
      const controller = requestId || externalSignal ? new AbortController() : undefined;
      if (requestId && controller) pending.set(requestId, controller);
      const abortExternal = () => controller?.abort();
      if (controller && externalSignal) {
        if (externalSignal.aborted) controller.abort();
        else { try { externalSignal.addEventListener('abort', abortExternal, { once: true }); } catch { /* Signal does not support listeners. */ } }
      }
      try {
        explanation = cacheable
          ? onPartial
            ? await requestExplanation(config, message.text, context, mode, language, controller?.signal, packet, expressionPolicy, onPartial)
            : await requestExplanation(config, message.text, context, mode, language, controller?.signal, packet, expressionPolicy)
          : demoExplanation(message.text, context, inferReadingMode(message.text), language);
      } finally {
        if (controller && externalSignal) { try { externalSignal.removeEventListener('abort', abortExternal); } catch { /* Signal does not support listeners. */ } }
        if (requestId) pending.delete(requestId);
      }
    }
    if (expressionPolicy === 'word') { delete explanation.expression; explanation.mode = 'word'; }
    if (explanation.expression?.confidence === 'high') explanation.mode = 'phrase';
    explanation = await ensureChineseDefinition(explanation, explanation.mode ?? mode, message.text, language);
    explanation.explanationLanguage = language;
    if (!cachedHit && cacheKey) {
      // Memory cache is updated synchronously inside writeCachedExplanation;
      // the IndexedDB write continues in the background and must not delay
      // (or discard) the response.
      void writeCachedExplanation(cacheKey, explanation).catch(() => { /* Cache write failure must not discard a valid explanation. */ });
    }
    let warning: string | undefined;
    // A cache hit is instant, so the preferences loaded at request start
    // are still current. After awaiting the model, re-read preferences so
    // disabling query history mid-request is honored immediately.
    const shouldRecordHistory = cachedHit ? preferences.saveQueryHistory : (await loadPreferences()).saveQueryHistory;
    if (shouldRecordHistory) {
      try {
        const sourceUrl = isContentPage(sender) ? sender.url ?? message.sourceUrl : message.sourceUrl;
        const pageNumber = Number.isSafeInteger(message.pageNumber) && message.pageNumber >= 1 && message.pageNumber <= 1_000_000 ? message.pageNumber : undefined;
        await recordQuery({ text: message.text, sourceUrl, sourceTitle: typeof message.sourceTitle === 'string' ? message.sourceTitle.slice(0, 1_000) : '', pageNumber, createdAt: Date.now() });
        await chrome.storage.local.set({ 'query-history-updated': Date.now() });
      } catch { warning = '解释已取得，但查询历史保存失败，请检查本机存储。 / Explanation ready, but query history could not be saved. Check local storage.'; }
    }
    return { ok: true, explanation: !cacheable && language === 'en' ? undefined : explanation, warning, cached: cachedHit, modelAvailable: cacheable };
  };

  const runFollowup = async (message: any, sender: chrome.runtime.MessageSender, onDelta?: (text: string) => void, externalSignal?: AbortSignal) => {
    if (!fromReader(sender)) throw new Error('未授权的消息来源。 / Untrusted sender.');
    const question = typeof message?.question === 'string' ? message.question.trim() : '';
    if (!question) throw new Error('追问内容不能为空。 / Follow-up question is required.');
    if (question.length > 300) throw new Error('追问过长，请缩短到 300 个字符以内。 / Follow-up question is too long (max 300 characters).');
    const preferences = await loadPreferences();
    if (isContentPage(sender) && !siteAllowed(sender.url ?? '', preferences)) throw new Error('此站点未启用阅读助手，请检查设置。 / Reader is disabled on this site.');
    const config = await settings();
    if (!config.apiKey.trim()) throw new Error('请先填写 API 密钥。 / Configure an API key first.');
    const language = message.language === 'en' || message.language === 'zh-CN' ? message.language : preferences.explanationLanguage;
    const text = (value: unknown, max: number) => typeof value === 'string' ? value.slice(0, max) : '';
    const answer = await requestFollowup(config, {
      selection: text(message.selection, 3_000),
      context: text(message.context, 5_000),
      summary: text(message.summary, 4_000),
      question,
      language
    }, externalSignal, onDelta);
    return { ok: true, answer };
  };

  chrome.runtime.onConnect?.addListener((port) => {
    if (port.name === 'api-keepalive') {
      try { port.onMessage?.addListener?.(() => { /* Receiving a ping resets the worker idle timer. */ }); } catch { /* Port is already gone. */ }
      return;
    }
    if (port.name === 'followup-stream') {
      if (!port.sender || !fromReader(port.sender)) return;
      const followupSender = port.sender;
      let followupConnected = true;
      let followupController: AbortController | undefined;
      try {
        port.onDisconnect?.addListener?.(() => {
          followupConnected = false;
          followupController?.abort();
        });
      } catch { /* Port is already gone. */ }
      try {
        port.onMessage?.addListener?.((message: any) => {
          if (!message || message.type !== 'followup') return;
          followupController = new AbortController();
          const controllerForFollowup = followupController;
          const safePostFollowup = (payload: unknown) => {
            if (!followupConnected) return;
            try { port.postMessage(payload); } catch { followupConnected = false; }
          };
          void (async () => {
            try {
              const result = await runFollowup(message, followupSender, (delta) => safePostFollowup({ type: 'delta', text: delta }), controllerForFollowup.signal);
              safePostFollowup({ type: 'done', ok: true, answer: result.answer });
            } catch (error) {
              safePostFollowup({ type: 'done', ok: false, error: error instanceof Error ? error.message : '发生未知错误。' });
            }
          })();
        });
      } catch { /* Port is already gone. */ }
      return;
    }
    if (port.name !== 'analyze-stream') return;
    if (!port.sender || !fromReader(port.sender)) return;
    const sender = port.sender;
    let connected = true;
    let activeController: AbortController | undefined;
    let activeRequestId = '';
    try {
      port.onDisconnect?.addListener?.(() => {
        connected = false;
        activeController?.abort();
        if (activeRequestId) { pending.get(activeRequestId)?.abort(); pending.delete(activeRequestId); }
      });
    } catch { /* Port is already gone. */ }
    try {
      port.onMessage?.addListener?.((message: any) => {
        if (!message || message.type !== 'analyze') return;
        activeController = new AbortController();
        const controllerForRequest = activeController;
        activeRequestId = typeof message.requestId === 'string' ? message.requestId : '';
        const safePost = (payload: unknown) => {
          if (!connected) return;
          try { port.postMessage(payload); } catch { connected = false; }
        };
        void (async () => {
          try {
            const result = await runAnalyze(message, sender, (partial) => safePost({ type: 'partial', partial }), controllerForRequest.signal);
            safePost({ type: 'done', ...result });
          } catch (error) {
            safePost({ type: 'done', ok: false, error: error instanceof Error ? error.message : '发生未知错误。' });
          }
        })();
      });
    } catch { /* Port is already gone. */ }
  });
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    void (async () => {
      try {
        if (!sender.id || sender.id !== chrome.runtime.id) throw new Error('未授权的消息来源。 / Untrusted sender.');
        if (message.type === 'get-preferences') {
          sendResponse({ ok: true, preferences: await loadPreferences() });
          return;
        }
        if (message.type === 'open-settings') {
          if (!fromReader(sender)) throw new Error('Untrusted sender.');
          await chrome.tabs.create({ url: chrome.runtime.getURL('/options.html') });
          sendResponse({ ok: true });
          return;
        }
        if (message.type === 'cancel') {
          const requestId = typeof message.requestId === 'string' ? message.requestId : '';
          pending.get(requestId)?.abort();
          pending.delete(requestId);
          sendResponse({ ok: true });
          return;
        }
        if (message.type === 'disable-site') {
          if (!isContentPage(sender)) throw new Error('此操作仅允许在网页中使用。 / This action is only available on web pages.');
          const host = new URL(sender.url ?? '').hostname.toLowerCase().replace(/\.$/, '');
          const preferences = await loadPreferences();
          if (!preferences.blockedSites.includes(host)) {
            const next = normalizePreferences({ ...preferences, blockedSites: [...preferences.blockedSites, host] });
            await chrome.storage.local.set({ [PREFERENCES_KEY]: next });
          }
          sendResponse({ ok: true });
          return;
        }
        if (message.type === 'dictionary-preload') {
          if (!fromReader(sender)) throw new Error('未授权的消息来源。 / Untrusted sender.');
          sendResponse({ ok: true, ready: Boolean(await lookupWord('a').catch(() => undefined)) });
          return;
        }
        if (message.type === 'vocabulary-index') {
          if (!fromReader(sender)) throw new Error('未授权的消息来源。 / Untrusted sender.');
          if (isContentPage(sender)) {
            const preferences = await loadPreferences();
            if (!siteAllowed(sender.url ?? '', preferences)) {
              sendResponse({ ok: true, entries: [] });
              return;
            }
          }
          sendResponse({ ok: true, entries: await getActiveVocabularyIndex() });
          return;
        }
        if (message.type === 'in-wild-review') {
          if (!fromReader(sender)) throw new Error('未授权的消息来源。 / Untrusted sender.');
          if (isContentPage(sender)) {
            const preferences = await loadPreferences();
            if (!siteAllowed(sender.url ?? '', preferences)) throw new Error('此站点未启用阅读助手，请检查设置。 / Reader is disabled on this site.');
          }
          const termKey = typeof message.termKey === 'string' ? message.termKey : '';
          if (!termKey.trim() || termKey.length > 200) throw new Error('词条无效。 / Invalid term.');
          if (message.rating !== 'good' && message.rating !== 'again') throw new Error('评分无效。 / Invalid rating.');
          const schedule = await reviewTerm(termKey, message.rating);
          try { await chrome.storage.local.set({ 'library-updated': Date.now() }); } catch { /* Best effort. */ }
          sendResponse({ ok: true, schedule });
          return;
        }
        if (message.type === 'dictionary-lookup') {
          if (!fromReader(sender)) throw new Error('未授权的消息来源。 / Untrusted sender.');
          const word = typeof message.word === 'string' ? message.word.slice(0, 100) : '';
          sendResponse({ ok: true, entry: word ? await lookupWord(word) : undefined });
          return;
        }
        if (message.type === 'test-api') {
          if (!isExtensionPage(sender)) throw new Error('此操作仅允许在扩展页面中使用。 / This action is only available in extension pages.');
          const config = normalizeApiSettings(message.settings ?? await settings());
          await requestExplanation(config, 'resilient', 'A resilient system recovers after failure.', 'word', (await loadPreferences()).explanationLanguage);
          sendResponse({ ok: true });
          return;
        }
        if (message.type === 'analyze') {
          sendResponse(await runAnalyze(message, sender));
          return;
        }
        if (message.type === 'followup') {
          sendResponse(await runFollowup(message, sender));
          return;
        }
        if (message.type === 'favorite-state' || message.type === 'save') {
          if (!fromReader(sender)) throw new Error('未授权的消息来源。 / Untrusted sender.');
          const preferences = await loadPreferences();
          if (isContentPage(sender) && !siteAllowed(sender.url ?? '', preferences)) throw new Error('此站点未启用阅读助手，请检查设置。 / Reader is disabled on this site.');
          if (message.type === 'favorite-state') {
            const query = normalizeFavoriteQuery(message.item);
            if (isContentPage(sender) && !samePage(query.sourceUrl, sender.url)) throw new Error('收藏来源与当前页面不一致。 / The source does not match this page.');
            const status = await getFavoriteStatus(query);
            sendResponse({ ok: true, state: status.state, note: status.note });
            return;
          }
          const item = normalizeFavoriteItem(message.item);
          if (isContentPage(sender) && !samePage(item.sourceUrl, sender.url)) throw new Error('收藏来源与当前页面不一致。 / The source does not match this page.');
          const saved = await saveItem({ ...item, uniqueKey: '', createdAt: Date.now() });
          let warning: string | undefined;
          try { await chrome.storage.local.set({ 'library-updated': Date.now() }); }
          catch { warning = '收藏已保存，列表通知失败，请刷新工作台。 / Saved, but the library notification failed. Refresh the workspace.'; }
          sendResponse({ ok: true, ...saved, warning });
          return;
        }
        throw new Error('未知操作。 / Unknown action.');
      } catch (error) {
        try { sendResponse({ ok: false, error: error instanceof Error ? error.message : '发生未知错误。' }); }
        catch { /* The message channel closed while the request was running. */ }
      }
    })();
    return true;
  });
});
