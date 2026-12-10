import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { dismissCardOnOutsidePress } from './card-dismiss';
import { inferReadingMode, minimalContext, sourceSentence } from './reading';
import { DEFAULT_PREFERENCES, isEditableTarget, uiText, type ReaderPreferences } from './preferences';
import type { Explanation, ReaderItem, ContextPacket, ExplanationLanguage, PdfAnchor } from './types';
import { formatPartOfSpeech, type FavoriteState } from './library';
import { keepServiceWorkerAlive } from './keepalive';
import { speakEnglish } from './speech';
import { normalizeDictionaryGloss, normalizeDictionaryWord, selectionDictionary, stripDictionaryPos, type DictionaryEntry, type DictionarySense } from './dictionary';

type SenseGroup = { pos: string; definitions: DictionarySense[] };
const posKey = (value: string) => value.toLowerCase().replace(/\.$/, '').replace(/^(vt|vi)$/, 'v').replace(/^a$/, 'adj');

function groupSenses(senses: DictionarySense[], contextPos?: string): SenseGroup[] {
  const groups = new Map<string, SenseGroup>();
  for (const sense of senses) {
    const key = sense.pos || '';
    const group = groups.get(key);
    if (group) group.definitions.push(sense);
    else groups.set(key, { pos: key, definitions: [sense] });
  }
  return [...groups.values()].sort((a, b) => {
    const aContext = contextPos && posKey(a.pos) === posKey(contextPos) ? 0 : 1;
    const bContext = contextPos && posKey(b.pos) === posKey(contextPos) ? 0 : 1;
    return aContext - bContext;
  });
}

const formatSenses = (senses: DictionarySense[]) => senses.map((sense) => `${sense.pos ? `${sense.pos} ` : ''}${sense.definition}`).join('；');

function SenseList({ groups }: { groups: SenseGroup[] }) {
  return <div className="acr-sense-list">{groups.map((group) => <div className="acr-sense-row" key={group.pos || 'other'}>{group.pos && <><span className="acr-sense-pos">{formatPartOfSpeech(group.pos)}</span>{' '}</>}<span className="acr-sense-definition">{group.definitions.map((sense) => sense.definition).join('；')}{group.definitions.find((sense) => sense.phonetic)?.phonetic && <span className="acr-sense-phonetic">{group.definitions.find((sense) => sense.phonetic)!.phonetic}</span>}</span></div>)}</div>;
}

export type ReadingSelection = { text: string; context: string; sourceUrl: string; sourceTitle: string; documentId?: string; pageNumber?: number; packet?: ContextPacket; sourcePosition?: string; pdfAnchor?: PdfAnchor };
type Props = { selection: ReadingSelection; close: () => void; anchor?: { left: number; bottom: number; top?: number }; onSaved?: (note?: string) => void; onResult?: (result: Explanation) => void; onState?: (state: FavoriteState, note?: string) => void; preferences?: ReaderPreferences; presentation?: 'popup' | 'panel' | 'inline' };

export function ReaderCard({ selection, close, anchor, onSaved, onResult, onState, preferences = DEFAULT_PREFERENCES, presentation = 'popup' }: Props) {
  const card = useRef<HTMLElement>(null);
  const { text, context, sourceUrl, sourceTitle, documentId, pageNumber, packet, sourcePosition } = selection;
  const requestedMode = inferReadingMode(text);
  const [storedResult, setResult] = useState<Explanation>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<'' | 'saved' | 'context-added' | 'duplicate'>('');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [existing, setExisting] = useState<FavoriteState>('new');
  const [checking, setChecking] = useState(false);
  const [cached, setCached] = useState(false);
  const [local, setLocal] = useState<DictionaryEntry>();
  const [note, setNote] = useState('');
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteStatus, setNoteStatus] = useState<'' | 'saved' | 'cleared'>('');
  const [lastSavedNote, setLastSavedNote] = useState('');
  const [language, setLanguage] = useState<ExplanationLanguage>(preferences.explanationLanguage);
  const [expressionPolicy, setExpressionPolicy] = useState<'auto' | 'word' | 'expression'>('auto');
  const [modelAvailable, setModelAvailable] = useState(true);
  const [expressionSelection, setExpressionSelection] = useState('');
  const [streaming, setStreaming] = useState<Partial<Explanation>>();
  const [followupInput, setFollowupInput] = useState('');
  const [followupAnswer, setFollowupAnswer] = useState('');
  const [followupLoading, setFollowupLoading] = useState(false);
  const [followupError, setFollowupError] = useState('');
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [noteOpen, setNoteOpen] = useState<boolean | null>(null);
  const [followupCopied, setFollowupCopied] = useState(false);
  const requestSeq = useRef(0);
  const fetchedLemma = useRef<string | undefined>(undefined);
  const followupPort = useRef<chrome.runtime.Port | undefined>(undefined);
  const followupSeq = useRef(0);
  const speakTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dragCleanup = useRef<(() => void) | undefined>(undefined);
  const abortFollowup = () => {
    followupSeq.current += 1;
    try { followupPort.current?.disconnect(); } catch { /* Port already gone. */ }
    followupPort.current = undefined;
  };
  const t = uiText(language);
  const result = storedResult?.explanationLanguage && storedResult.explanationLanguage !== language ? undefined : storedResult;
  const expression = expressionPolicy !== 'word' && result?.expression?.confidence === 'high' ? result.expression : undefined;
  const mode = expression ? 'phrase' : result?.mode ?? requestedMode;
  const streamingMode = streaming?.mode && (['word', 'phrase', 'sentence', 'paragraph'] as const).includes(streaming.mode) ? streaming.mode : mode;
  const streamingParagraphText = language === 'en' ? streaming?.translation : streaming?.definition || streaming?.translation;
  const currentLanguage = !result?.explanationLanguage || result.explanationLanguage === language;
  const readyResult = result && currentLanguage && !loading;
  useEffect(() => { setLanguage(preferences.explanationLanguage); }, [preferences.explanationLanguage]);
  const sentence = sourceSentence(text, context);
  const shortSelection = mode === 'word' || mode === 'phrase';
  const dictionary = mode === 'word' ? selectionDictionary(local, text, result) : undefined;
  const localDefinition = dictionary ? stripDictionaryPos(language === 'en' ? dictionary.definitionEn ?? '' : dictionary.translation) : '';
  const dictionarySenses = language === 'en' ? dictionary?.englishSenses : dictionary?.senses;
  const localSenses: DictionarySense[] = dictionarySenses?.length ? dictionarySenses : localDefinition ? [{ pos: dictionary?.partOfSpeech || '', definition: localDefinition }] : [];
  const contextKey = result?.translation ? normalizeDictionaryGloss(result.translation) : '';
  const exactMatch = Boolean(contextKey && result && (
    localSenses.some((sense) => normalizeDictionaryGloss(sense.definition) === contextKey)
    || (!localSenses.length && result.definition && normalizeDictionaryGloss(result.definition) === contextKey)
  ));
  const contextSense = localSenses.find((sense) => result?.partOfSpeech && posKey(sense.pos) === posKey(result.partOfSpeech));
  const standardGroups = localSenses.length ? groupSenses(localSenses, result?.partOfSpeech) : [];
  const visibleGroups = exactMatch
    ? standardGroups.map((group) => ({ ...group, definitions: group.definitions.filter((sense) => normalizeDictionaryGloss(sense.definition) !== contextKey) })).filter((group) => group.definitions.length)
    : standardGroups;
  const standardDefinition = mode === 'word' && localSenses.length ? formatSenses(localSenses) : localDefinition || result?.definition;
  const partOfSpeech = result?.partOfSpeech || (mode === 'word' ? contextSense?.pos || dictionary?.partOfSpeech : undefined);
  const phonetic = result?.phonetic || (mode === 'word' ? contextSense?.phonetic || (!result?.partOfSpeech || contextSense ? dictionary?.phonetic : undefined) : undefined);
  const headword = expression?.text || expressionSelection || text;
  const relatedForm = mode === 'word' ? result?.baseForm || result?.lemma : undefined;
  const formNote = relatedForm && normalizeDictionaryWord(relatedForm) !== normalizeDictionaryWord(text) ? result?.baseForm ? t(`派生自 ${relatedForm}`, `Derived from ${relatedForm}`) : t(`原形 ${relatedForm}`, `Base form ${relatedForm}`) : '';
  useEffect(() => presentation === 'popup' && card.current ? dismissCardOnOutsidePress(card.current, close) : undefined, [close, presentation]);
  useEffect(() => {
    let active = true;
    fetchedLemma.current = undefined;
    if (mode !== 'word') { setLocal(undefined); return; }
    setLocal(undefined);
    void Promise.resolve().then(() => chrome.runtime.sendMessage({ type: 'dictionary-lookup', word: text })).then((response) => {
      if (active && response?.ok && response.entry) setLocal(response.entry);
    }).catch(() => { /* Offline dictionary is optional. */ });
    return () => { active = false; };
  }, [mode, text]);
  useEffect(() => {
    if (mode !== 'word') return;
    const lemma = result?.lemma;
    if (!lemma) return;
    if (normalizeDictionaryWord(lemma) === normalizeDictionaryWord(text)) return;
    if (selectionDictionary(local, text, result)) return;
    if (fetchedLemma.current === lemma) return;
    fetchedLemma.current = lemma;
    let active = true;
    void Promise.resolve().then(() => chrome.runtime.sendMessage({ type: 'dictionary-lookup', word: lemma })).then((response) => {
      if (active && response?.ok && response.entry) setLocal(response.entry);
    }).catch(() => { /* Offline dictionary is optional. */ });
    return () => { active = false; };
  }, [mode, text, result?.lemma, result?.partOfSpeech, local]);
  useEffect(() => {
    let active = true;
    const seq = ++requestSeq.current;
    const controller = new AbortController();
    const requestId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    const stopKeepAlive = keepServiceWorkerAlive();
    setLoading(true); setStreaming(undefined); setResult(undefined); setError(''); setCached(false); setSaved(''); setExisting('new'); setNote(''); setLastSavedNote(''); setNoteStatus(''); setNoteOpen(null); setFollowupCopied(false); setModelAvailable(true); setSaving(false); setNoteSaving(false);
    const payload = { type: 'analyze', text: expressionSelection || text, context: minimalContext(text, context), packet, sourceUrl, sourceTitle, documentId, pageNumber, mode: language === 'en' ? 'auto' : expressionPolicy === 'expression' ? 'phrase' : requestedMode, explanationLanguage: language, expressionPolicy, requestId };
    let port: chrome.runtime.Port | undefined;
    const applyResponse = (response: any) => {
      if (!active || controller.signal.aborted || seq !== requestSeq.current) return;
      if (response?.ok) { setResult(response.explanation ? { ...response.explanation, explanationLanguage: language } : undefined); setModelAvailable(response.modelAvailable !== false); setCached(Boolean(response.cached)); if (response.warning) setError(response.warning); }
      else setError(response?.error ?? t('无法取得解释，请重试。', 'Could not get an explanation. Please retry.'));
    };
    const startViaSendMessage = () => {
      void Promise.resolve().then(() => active ? chrome.runtime.sendMessage(payload) : undefined).then((response) => {
        if (!active || controller.signal.aborted || seq !== requestSeq.current) return;
        applyResponse(response);
      }).catch(() => { if (active) setError(t('扩展连接中断，请重新加载扩展并刷新网页。', 'Extension disconnected. Reload the extension and refresh this page.')); })
        .finally(() => { stopKeepAlive(); if (active) { setLoading(false); setStreaming(undefined); } });
    };
    let usedPort = false;
    let portSettled = false;
    try {
      if (typeof chrome.runtime?.connect === 'function') {
        const maybePort = chrome.runtime.connect({ name: 'analyze-stream' });
        if (maybePort && typeof maybePort.postMessage === 'function' && maybePort.onMessage && typeof maybePort.onMessage.addListener === 'function') {
          port = maybePort;
          usedPort = true;
          port.onMessage.addListener((msg: any) => {
            if (!active || controller.signal.aborted || seq !== requestSeq.current) return;
            if (msg?.type === 'partial') { if (msg.partial) setStreaming(msg.partial); return; }
            if (msg?.type === 'done') {
              portSettled = true;
              applyResponse(msg);
              stopKeepAlive();
              setLoading(false);
              setStreaming(undefined);
            }
          });
          try {
            if (port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
              port.onDisconnect.addListener(() => {
                if (portSettled || !active || controller.signal.aborted || seq !== requestSeq.current) return;
                portSettled = true;
                startViaSendMessage();
              });
            }
          } catch { /* Disconnect fallback is optional. */ }
          port.postMessage(payload);
        } else if (maybePort) {
          try { maybePort.disconnect?.(); } catch { /* Already disconnected. */ }
        }
      }
    } catch {
      usedPort = false;
      portSettled = true;
      try { port?.disconnect(); } catch { /* Already disconnected. */ }
      port = undefined;
    }
    if (!usedPort) startViaSendMessage();
    return () => {
      active = false; controller.abort();
      stopKeepAlive();
      try { port?.disconnect(); } catch { /* Already disconnected. */ }
      try { void chrome.runtime.sendMessage({ type: 'cancel', requestId }).catch(() => { /* The request already finished. */ }); } catch { /* The extension was reloaded. */ }
    };
  }, [text, context, packet, sourceUrl, sourceTitle, documentId, pageNumber, requestedMode, retry, language, expressionPolicy, expressionSelection]);

  useEffect(() => {
    if (result && currentLanguage) onResult?.({ ...result, definition: standardDefinition || result.definition, explanationLanguage: language });
  }, [result, standardDefinition, currentLanguage, language]);

  useEffect(() => {
    if (!result || !currentLanguage) return;
    let active = true;
    setChecking(true);
    void Promise.resolve().then(() => chrome.runtime.sendMessage({ type: 'favorite-state', item: { selectedText: expressionSelection || text, context, sourceUrl, sourceTitle, documentId, pageNumber, sourcePosition, sourceSentence: sentence, ...result, mode, explanationLanguage: language } })).then((response) => {
      if (active && response?.ok) {
        setExisting(response.state);
        onState?.(response.state, response.note);
        if (typeof response.note === 'string') { setNote(response.note); setLastSavedNote(response.note); }
      }
    }).catch(() => { /* Saving rechecks duplicates inside the database transaction. */ })
      .finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, [result, text, context, sourceUrl, sourceTitle, documentId, pageNumber, mode, sentence, language, sourcePosition, expressionSelection]);

  useEffect(() => {
    abortFollowup();
    setFollowupInput('');
    setFollowupAnswer('');
    setFollowupError('');
    setFollowupLoading(false);
    setFollowupCopied(false);
  }, [text, language]);

  useEffect(() => abortFollowup, []);

  useEffect(() => { setDragOffset(null); }, [text]);

  useEffect(() => () => {
    if (speakTimer.current) clearTimeout(speakTimer.current);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    dragCleanup.current?.();
  }, []);

  const itemPayload = (): Omit<ReaderItem, 'uniqueKey' | 'createdAt'> => ({
    ...result!,
    definition: standardDefinition || result!.definition,
    partOfSpeech: partOfSpeech || result!.partOfSpeech,
    phonetic: phonetic || result!.phonetic,
    note: note.trim(),
    explanationLanguage: language,
    mode,
    selectedText: expressionSelection || text,
    context,
    sourceSentence: sentence,
    sourceUrl,
    sourceTitle,
    documentId,
    pageNumber,
    sourcePosition,
    pdfAnchor: selection.pdfAnchor
  });
  const save = async (event?: { isTrusted?: boolean }) => {
    if (event && event.isTrusted === false) return;
    if (!readyResult || saving) return;
    setSaving(true); setError('');
    const seq = requestSeq.current;
    const item = itemPayload();
    try {
      const response = await chrome.runtime.sendMessage({ type: 'save', item });
      if (seq !== requestSeq.current) return;
      if (response?.ok) { setSaved(response.outcome ?? 'saved'); setLastSavedNote(note.trim()); if (response.warning) setError(response.warning); onSaved?.(note.trim()); }
      else setError(response?.error ?? t('收藏失败，请重试。', 'Could not save. Please retry.'));
    } catch { if (seq === requestSeq.current) setError(t('收藏失败，请检查扩展连接后重试。', 'Could not save. Check the extension connection and retry.')); }
    finally { if (seq === requestSeq.current) setSaving(false); }
  };
  const saveNote = async () => {
    if (!readyResult || noteSaving) return;
    const trimmed = note.trim();
    if (trimmed === lastSavedNote) return;
    setNoteSaving(true); setError(''); setNoteStatus('');
    const seq = requestSeq.current;
    try {
      const response = await chrome.runtime.sendMessage({ type: 'save', item: itemPayload() });
      if (seq !== requestSeq.current) return;
      if (response?.ok) {
        setNoteStatus(trimmed ? 'saved' : 'cleared');
        setLastSavedNote(trimmed);
        setSaved(response.outcome ?? 'saved');
        onSaved?.(trimmed);
      } else setError(response?.error ?? t('笔记保存失败，请重试。', 'Could not save the note. Please retry.'));
    } catch { if (seq === requestSeq.current) setError(t('笔记保存失败，请检查扩展连接后重试。', 'Could not save the note. Check the extension connection and retry.')); }
    finally { if (seq === requestSeq.current) setNoteSaving(false); }
  };
  const askFollowup = async (rawQuestion: string) => {
    const question = rawQuestion.trim();
    if (!question || !readyResult || followupLoading) return;
    const payload = {
      type: 'followup',
      selection: expressionSelection || text,
      context: sentence,
      summary: [result?.translation, result?.explanation, result?.definition].filter(Boolean).join(' ').slice(0, 2_000),
      question,
      language
    };
    abortFollowup();
    const seq = followupSeq.current;
    setFollowupLoading(true); setFollowupError(''); setFollowupAnswer(''); setFollowupCopied(false);
    const failureText = t('问 AI 失败，请重试。', 'Could not ask AI. Please retry.');
    const sendViaMessage = async () => {
      try {
        const response = await chrome.runtime.sendMessage(payload);
        if (seq !== followupSeq.current) return;
        if (response?.ok && typeof response.answer === 'string') setFollowupAnswer(response.answer);
        else setFollowupError(typeof response?.error === 'string' ? response.error : failureText);
      } catch { if (seq === followupSeq.current) setFollowupError(failureText); }
      finally { if (seq === followupSeq.current) setFollowupLoading(false); }
    };
    let usedPort = false;
    try {
      if (typeof chrome !== 'undefined' && typeof chrome.runtime?.connect === 'function') {
        const maybePort = chrome.runtime.connect({ name: 'followup-stream' });
        if (maybePort && typeof maybePort.postMessage === 'function' && maybePort.onMessage && typeof maybePort.onMessage.addListener === 'function') {
          const port = maybePort;
          followupPort.current = port;
          usedPort = true;
          let settled = false;
          port.onMessage.addListener((msg: any) => {
            if (settled || seq !== followupSeq.current) return;
            if (msg?.type === 'delta' && typeof msg.text === 'string') { setFollowupAnswer(msg.text); return; }
            if (msg?.type !== 'done') return;
            settled = true;
            if (msg.ok) { if (typeof msg.answer === 'string') setFollowupAnswer(msg.answer); }
            else setFollowupError(typeof msg.error === 'string' ? msg.error : failureText);
            setFollowupLoading(false);
            try { port.disconnect(); } catch { /* Port already gone. */ }
            if (followupPort.current === port) followupPort.current = undefined;
          });
          try {
            port.onDisconnect?.addListener?.(() => {
              if (settled || seq !== followupSeq.current) return;
              settled = true;
              if (followupPort.current === port) followupPort.current = undefined;
              setFollowupLoading(false);
              if (!followupAnswer) setFollowupError(failureText);
            });
          } catch { /* Disconnect handling is optional. */ }
          port.postMessage(payload);
        } else if (maybePort) {
          try { maybePort.disconnect?.(); } catch { /* Already disconnected. */ }
        }
      }
    } catch {
      usedPort = false;
    }
    if (!usedPort) await sendViaMessage();
  };
  const handleSpeak = () => {
    speakEnglish(headword);
    setSpeaking(true);
    if (speakTimer.current) clearTimeout(speakTimer.current);
    speakTimer.current = setTimeout(() => setSpeaking(false), 700);
  };
  const copyFollowupAnswer = () => {
    const write = navigator.clipboard?.writeText(followupAnswer);
    if (!write) return;
    void write.then(() => {
      setFollowupCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setFollowupCopied(false), 1800);
    }).catch(() => { /* Clipboard unavailable. */ });
  };
  const handleCardKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') { close(); return; }
    if (isEditableTarget(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 's' || event.key === 'S') {
      if (readyResult && !saving && !saved && !checking && existing !== 'duplicate') { event.preventDefault(); void save(); }
      return;
    }
    if (event.key === 'a' || event.key === 'A') {
      if (shortSelection && (result || local)) { event.preventDefault(); handleSpeak(); }
    }
  };
  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (presentation !== 'popup') return;
    if (event.button !== 0) return;
    if ((event.target as Element).closest('button, input, textarea, a')) return;
    const element = card.current;
    if (!element) return;
    event.preventDefault();
    const rect = element.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const move = (moveEvent: PointerEvent) => {
      const left = Math.max(12, Math.min(rect.left + moveEvent.clientX - startX, window.innerWidth - rect.width - 12));
      const top = Math.max(12, Math.min(rect.top + moveEvent.clientY - startY, window.innerHeight - 60));
      setDragOffset({ x: left, y: top });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      setIsDragging(false);
      if (dragCleanup.current === up) dragCleanup.current = undefined;
    };
    dragCleanup.current = up;
    setIsDragging(true);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };
  const size = { compact: { width: 320, height: 480 }, medium: { width: 380, height: 560 }, large: { width: 460, height: 640 } }[preferences.popupSize];
  const spaceBelow = anchor ? innerHeight - anchor.bottom - 24 : 0;
  const spaceAbove = anchor ? (anchor.top ?? anchor.bottom) - 24 : 0;
  const placeBelow = spaceBelow >= Math.min(size.height, 260) || spaceBelow >= spaceAbove;
  const position = anchor ? { width: size.width, left: Math.max(12, Math.min(anchor.left, innerWidth - size.width - 24)), ...(placeBelow ? { top: Math.max(12, anchor.bottom + 12), maxHeight: Math.max(180, Math.min(size.height, innerHeight - (anchor.bottom + 12) - 12)) } : { bottom: Math.max(12, innerHeight - (anchor.top ?? anchor.bottom) + 12), maxHeight: Math.max(180, Math.min(size.height, (anchor.top ?? anchor.bottom) - 24)) }) } : { width: size.width, maxHeight: `min(${size.height}px, calc(100dvh - 24px))`, right: 16, bottom: 16 };
  const popupPosition = dragOffset ? { ...position, left: dragOffset.x, top: dragOffset.y, right: 'auto' as const, bottom: 'auto' as const } : position;

  return <aside ref={card} className={`acr-card${presentation === 'panel' ? ' acr-panel' : ''}${isDragging ? ' is-dragging' : ''}`} data-theme={preferences.theme} lang={preferences.uiLanguage} style={presentation === 'popup' ? popupPosition : undefined} role={presentation === 'popup' ? 'dialog' : 'region'} aria-label={t('上下文阅读助手', 'Context reader')} onKeyDown={handleCardKeyDown}>
    <header className="acr-header" onPointerDown={handleHeaderPointerDown}><div><div className="acr-title-row"><h2>{shortSelection ? headword : t('阅读助手', 'Reading assistant')}</h2>{shortSelection && (result || local) && <button type="button" className={`acr-speak${speaking ? ' is-speaking' : ''}`} onClick={handleSpeak} aria-label={t('朗读', 'Read aloud')} title={t('朗读', 'Read aloud')}><svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false"><path d="M2.25 5.5v3h2L7.5 11V3L4.25 5.5h-2Z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /><path d="M9.4 5.35a2.9 2.9 0 0 1 0 3.3M11.05 3.8a5.1 5.1 0 0 1 0 6.4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg></button>}</div>{formNote && <p className="acr-phonetic">{formNote}</p>}{mode === 'word' && phonetic && <p className="acr-phonetic" aria-label={t('美式音标', 'American pronunciation')}><span className="acr-phonetic-label">{t('美', 'US')}</span> <span lang="en-US">{phonetic}</span></p>}{expression && <p className="acr-expression-meta">{expression.type.replaceAll('_', ' ')} · {t('选中', 'selected')} “{expression.selectedText}”</p>}</div><div className="acr-language" role="group" aria-label="解释语言 / Explanation language">{(['zh-CN', 'en'] as const).map((value) => <button key={value} aria-pressed={language === value} onClick={() => setLanguage(value)}>{value === 'en' ? 'EN' : '中'}</button>)}</div><button className="acr-close" onClick={close} aria-label={t('关闭', 'Close')}><svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false"><path d="M1.5 1.5 12.5 12.5M12.5 1.5 1.5 12.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg></button></header>
    <div className="acr-body" aria-busy={loading}>
      {result?.register === 'demo' && <p className="acr-demo">{t('演示内容 · 配置 API 后获取真实解释', 'Demo · Connect an API for real explanations')}</p>}
      {cached && !loading && <p className="acr-cache">{t('来自本机缓存 · 未重复请求模型', 'From local cache · no new model request')}</p>}
      {loading && <p className="acr-loading" role="status">{streaming ? t('正在生成…', 'Generating…') : t('正在结合上下文理解…', 'Understanding selection…')}</p>}
      {!loading && !modelAvailable && <section className="acr-model-needed"><p>{localDefinition ? t('连接模型后可查看语境义和改写。', 'Connect a model to see the meaning in this sentence.') : t('连接模型以获取语境解释。', 'English mode needs a model for context and paraphrase.')}</p><button onClick={() => { void chrome.runtime.sendMessage({ type: 'open-settings' }); }}>{t('添加 API 密钥', 'Add API key')}</button>{language === 'en' && <button onClick={() => setLanguage('zh-CN')}>Switch to Chinese</button>}</section>}
      {error && <div className="acr-error" role="alert">{!loading && !result ? <><p>{t('AI 解释暂时不可用，请重试。', 'AI explanation is temporarily unavailable. Please retry.')}</p><details><summary>{t('查看原因', 'Show details')}</summary><p>{error}</p></details><button onClick={() => setRetry((n) => n + 1)}>{t('重试', 'Retry')}</button></> : <p>{error}</p>}</div>}
      {result && !loading && shortSelection && result.translation && <section className="acr-translation acr-context-meaning"><h3>{exactMatch ? t('语境义 / 标准释义', 'In context / Definition') : t('语境义', 'In context')} <span className="acr-ai">AI</span></h3><p>{mode === 'word' && partOfSpeech && <span className="acr-pos">{formatPartOfSpeech(partOfSpeech)} </span>}{result.translation}</p></section>}
      {mode === 'word' && visibleGroups.length > 0 && <section className="acr-standard acr-common"><h3>{t('标准释义', 'Definition')} <span className="acr-source">{t('词典', 'Dictionary')}</span></h3><SenseList groups={visibleGroups} /></section>}
      {result && !loading && mode === 'word' && !localSenses.length && !exactMatch && <section className="acr-standard acr-common"><h3>{t('标准释义', 'Definition')} <span className="acr-source">AI</span></h3><p>{mode === 'word' && partOfSpeech && <span className="acr-pos">{formatPartOfSpeech(partOfSpeech)} </span>}{standardDefinition}</p></section>}
      {result && !loading && mode === 'phrase' && !exactMatch && <section className="acr-standard"><h3>{t('标准释义', 'Definition')}</h3><p>{result.definition}</p></section>}
      {result && !loading && mode === 'sentence' && <section className="acr-standard"><h3>{t('自然翻译', 'In Other Words')}</h3><p>{result.translation}</p></section>}
      {result && !loading && mode === 'paragraph' && <section className="acr-standard"><h3>{t('内容摘要', 'The Short Version')}</h3><p>{language === 'en' ? result.translation : result.definition}</p></section>}
      {loading && streaming && (streamingMode === 'word' || streamingMode === 'phrase') && streaming.translation && <section className="acr-translation acr-context-meaning"><h3>{t('语境义', 'In context')} <span className="acr-ai">AI</span><span className="acr-streaming-dot" aria-hidden="true" /></h3><p>{streaming.translation}</p></section>}
      {loading && streaming && streamingMode === 'sentence' && streaming.translation && <section className="acr-standard"><h3>{t('自然翻译', 'In Other Words')}<span className="acr-streaming-dot" aria-hidden="true" /></h3><p>{streaming.translation}</p></section>}
      {loading && streaming && streamingMode === 'paragraph' && streamingParagraphText && <section className="acr-standard"><h3>{t('内容摘要', 'The Short Version')}<span className="acr-streaming-dot" aria-hidden="true" /></h3><p>{streamingParagraphText}</p></section>}
      {loading && streaming && (streamingMode === 'word' || streamingMode === 'phrase') && streaming.bridge && <section className="acr-bridge"><h3>{t('为什么是这个意思', 'Why This Sense')}</h3><p>{streaming.bridge}</p></section>}
      {loading && streaming && (streamingMode === 'word' || streamingMode === 'phrase') && streaming.explanation && streaming.explanation !== streaming.bridge && <section className="acr-context"><h3>{t('上下文释义', 'Meaning in context')} <span className="acr-ai">AI</span></h3><p>{streaming.explanation}</p></section>}
      {loading && streaming && (streamingMode === 'word' || streamingMode === 'phrase') && streaming.sentenceTranslation && <section className="acr-translation"><h3>{t('整句翻译', 'Sentence translation')}</h3><p>{streaming.sentenceTranslation}</p></section>}
      {!loading && result && <>
        {shortSelection && result.bridge && <section className="acr-bridge"><h3>{t('为什么是这个意思', 'Why This Sense')}</h3><p>{result.bridge}</p></section>}
        {shortSelection && result.transfer?.length ? <section className="acr-transfer"><h3>{t('其他常见搭配', 'Transfer')}</h3><ul>{result.transfer.map((value) => <li key={value}>{value}</li>)}</ul></section> : null}
        {result.explanation && (shortSelection || language === 'zh-CN') && result.explanation !== result.bridge && <section className="acr-context"><h3>{t('上下文释义', 'Meaning in context')} <span className="acr-ai">AI</span></h3><p>{result.explanation}</p></section>}
        {shortSelection && language === 'zh-CN' && result.sentenceTranslation && <section className="acr-translation"><h3>{t('整句翻译', 'Sentence translation')}</h3><p>{result.sentenceTranslation}</p></section>}
        {expression && <button className="acr-expression-override" onClick={() => { setExpressionSelection(''); setExpressionPolicy('word'); }}>{t(`只解释 ${text}`, `Explain "${text}" alone`)}</button>}
        {result.expression?.confidence === 'medium' && expressionPolicy === 'auto' && <button className="acr-expression-override" onClick={() => { setExpressionSelection(result.expression!.text); setExpressionPolicy('expression'); }}>{t(`属于“${result.expression.text}”？解释整个表达`, `Part of “${result.expression.text}”? Explain expression`)}</button>}
        {mode === 'phrase' && result.usage && <details className="acr-details"><summary>{t('用法与搭配', 'Usage and collocations')}</summary><p>{result.usage}</p></details>}
        {language === 'zh-CN' && mode === 'sentence' && result.structure?.length ? <details className="acr-details"><summary>{t('结构解析', 'Sentence structure')}</summary><ul>{result.structure.map((part, index) => <li key={index}>{part}</li>)}</ul></details> : null}
        {language === 'zh-CN' && mode === 'paragraph' && <><details className="acr-details"><summary>{t('关键要点', 'Key points')}</summary><ul>{result.keyPoints?.map((point, index) => <li key={index}>{point}</li>)}</ul></details><details className="acr-details"><summary>{t('展开全文翻译', 'Full translation')}</summary><p>{result.translation}</p></details></>}
        {(language === 'zh-CN' || shortSelection) && result.examples.length > 0 && <details className="acr-details"><summary>{t('例句', 'Examples')}</summary><ul>{result.examples.map((example, index) => <li key={index} lang="en">{example}</li>)}</ul></details>}
      </>}
      {readyResult && modelAvailable && <section className="acr-followup" aria-label={t('问 AI', 'Ask AI')}>
        {shortSelection && <div className="acr-followup-chips">{[
          { label: t('英文近义词', 'English synonyms'), prompt: t(`列出 2-3 个和 "${headword}" 意思相近的常见英文近义词，用简短中文说明它们与 "${headword}" 在语气或场景上的细微差别。`, `List 2-3 common English synonyms for "${headword}" and briefly explain the nuance compared with "${headword}".`) },
          { label: t('英文日常例句', 'English examples'), prompt: t(`用 "${headword}" 造 2 个地道简短的英文日常例句（每句必须直接用到 "${headword}" 本身），并附简洁中文翻译。`, `Give 2 natural, everyday English example sentences that directly use "${headword}".`) }
        ].map((chip) => <button key={chip.label} type="button" className="acr-followup-chip" disabled={followupLoading} onClick={() => { void askFollowup(chip.prompt); }}>{chip.label}</button>)}</div>}
        <div className="acr-followup-row"><input value={followupInput} maxLength={200} onChange={(event) => setFollowupInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void askFollowup(followupInput); } }} placeholder={t('还有疑问？直接问 AI…', 'Still unsure? Ask AI…')} aria-label={t('还有疑问？直接问 AI…', 'Still unsure? Ask AI…')} /><button type="button" className="acr-followup-send" disabled={followupLoading || !followupInput.trim()} onClick={() => { void askFollowup(followupInput); }}>{t('问一下', 'Ask')}</button></div>
        {followupLoading && <p className="acr-followup-status" role="status">{t('正在思考…', 'Thinking…')}</p>}
        {followupError && <p className="acr-followup-error" role="alert">{followupError}</p>}
        {followupAnswer && <div className="acr-followup-answer-bar"><p className="acr-followup-answer">{followupAnswer}</p>{!followupLoading && <button type="button" className="acr-followup-copy" onClick={copyFollowupAnswer}>{followupCopied ? t('已复制', 'Copied') : t('复制', 'Copy')}</button>}</div>}
      </section>}
      {result && !loading && <details className="acr-note-editor" open={noteOpen ?? Boolean(note)} onToggle={(event) => { const details = event.currentTarget; setNoteOpen(details.open); if (details.open) details.querySelector('textarea')?.focus(); }}>
        <summary>{t('我的笔记', 'My note')}{note && <span className="acr-note-mark">{t('已记录', 'Saved')}</span>}</summary>
        <textarea value={note} maxLength={2000} onChange={(event) => { setNote(event.target.value); setNoteStatus(''); }} onBlur={() => { void saveNote(); }} placeholder={t('我的例句：...', 'My example: …')} aria-label={t('我的笔记', 'My note')} />
        <div className="acr-note-actions"><span>{noteStatus === 'saved' ? t('笔记已保存', 'Note saved') : noteStatus === 'cleared' ? t('笔记已清空', 'Note cleared') : `${note.length} / 2000`}</span><span className="acr-note-auto">{noteSaving ? t('自动保存中…', 'Saving…') : t('输入后自动保存', 'Auto-saved')}</span></div>
      </details>}
    </div>
    <footer className="acr-footer"><p className="acr-save-status" role="status">{saved === 'context-added' ? t('✓ 本次语境已保存', '✓ Context saved') : saved === 'duplicate' || existing === 'duplicate' ? t('此语境已保存', 'This context is already saved') : !saved && existing === 'context' ? t('已收藏，可新增本次语境', 'Already saved. Add this context.') : ''}</p><button className="acr-save" onClick={save} disabled={loading || !result || saving || checking || Boolean(saved) || existing === 'duplicate'}>{saving ? t('正在保存…', 'Saving…') : saved || existing === 'duplicate' ? saved === 'context-added' ? t('✓ 已保存本次语境', '✓ Context saved') : saved === 'duplicate' || existing === 'duplicate' ? t('✓ 此语境已保存', '✓ Context already saved') : shortSelection ? t('✓ 已保存到生词库', '✓ Saved to vocabulary') : t('✓ 已保存为摘录', '✓ Saved as excerpt') : <><span className="acr-save-icon" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M6 2.25v7.5M2.25 6h7.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg></span>{existing === 'context' ? t('保存本次语境', 'Save this context') : shortSelection ? t('保存到生词库', 'Save to vocabulary') : t('保存为摘录', 'Save as excerpt')}</>}</button>{/^https?:/.test(sourceUrl) && <button className="acr-site-off" onClick={(event) => { if (!event.isTrusted) return; if (!window.confirm(t('在此站点停用阅读助手？可在设置中重新启用。', 'Disable the reader on this site? You can re-enable it in settings.'))) return; void chrome.runtime.sendMessage({ type: 'disable-site' }).then(() => close()).catch(() => setError(t('停用失败，请重试。', 'Could not disable this site. Please retry.'))); }}>{t('在此站点停用', 'Disable on this site')}</button>}</footer>
  </aside>;
}
