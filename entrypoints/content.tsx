import { createRoot, type Root } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import { SelectionReader, selectionIntent } from '../src/SelectionReader';
import { ArticleVocabulary, type ArticleLookup, type ArticleSelection } from '../src/ArticleVocabulary';
import { VocabHoverCard } from '../src/VocabHoverCard';
import { highlightDocumentVocab, type VocabHighlightHandle } from '../src/vocab-highlight';
import type { VocabHighlightEntry } from '../src/db';
import type { ReviewSchedule } from '../src/srs';
import { contextForRange, contextPacketForRange, sourcePositionForRange } from '../src/selection';
import { isLikelyEnglish } from '../src/language';
import { cleanSelection, inferReadingMode, MAX_SELECTION_LENGTH, sourceSentence } from '../src/reading';
import type { ContextPacket, Explanation } from '../src/types';
import type { FavoriteState } from '../src/library';
import {
  DEFAULT_PREFERENCES, isEditableTarget, loadPreferences, matchesReaderShortcut, normalizePreferences,
  siteAllowed, uiText, useReaderPreferences, type ReaderPreferences
} from '../src/preferences';
import './content/style.css';

type Selection = { text: string; context: string; packet?: ContextPacket; rect: DOMRect; immediate: boolean; confirmed?: boolean; sourcePosition?: string };
type VocabHoverPayload = { entry: VocabHighlightEntry; rect: DOMRect; text: string; context: string; packet?: ContextPacket; sourcePosition?: string };
function selectionAt(immediate: boolean): Selection | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const text = cleanSelection(selection.toString());
  if (!text) return null;
  const range = selection.getRangeAt(0);
  const ancestor = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE ? range.commonAncestorContainer as Element : range.commonAncestorContainer.parentElement;
  if (isEditableTarget(ancestor ?? null)) return null;
  if (text.length > MAX_SELECTION_LENGTH) return { text, context: '', rect: range.getBoundingClientRect(), immediate: false };
  const { context } = contextForRange(range, text);
  const packet = contextPacketForRange(range, text, 'web');
  return { text, context, packet, rect: range.getBoundingClientRect(), immediate, sourcePosition: sourcePositionForRange(range) };
}

export default defineContentScript({ matches: ['http://*/*', 'https://*/*'], cssInjectionMode: 'ui', async main(ctx) {
  let root: Root | undefined;
  let show: ((s: Selection | null) => void) | undefined;
  let uiHost: HTMLElement | undefined;
  let mounting: Promise<void> | undefined;
  let pending: Selection | null = null;
  let preferences: ReaderPreferences = DEFAULT_PREFERENCES;
  let ready = false;
  let attempts = 0;
  let showHover: ((payload: VocabHoverPayload | null) => void) | undefined;
  let pendingVocabHover: VocabHoverPayload | null = null;
  let vocabHighlight: VocabHighlightHandle | undefined;
  let vocabEntries: VocabHighlightEntry[] = [];
  let vocabInvalidated = false;
  let vocabFetchSeq = 0;
  let vocabScheduleTimer: ReturnType<typeof setTimeout> | undefined;
  let vocabHoverTimer: ReturnType<typeof setTimeout> | undefined;
  let vocabDismissTimer: ReturnType<typeof setTimeout> | undefined;
  let vocabThrottleTimer: ReturnType<typeof setTimeout> | undefined;
  let lastVocabCheck = 0;
  let pendingVocabMove: { x: number; y: number } | null = null;
  let vocabCandidate: { entry: VocabHighlightEntry; rect: DOMRect; key: string; x: number; y: number } | null = null;
  let vocabHoverKey: string | null = null;

  const vocabEnabled = () => ready && preferences.highlightSavedWords && siteAllowed(location.href, preferences);
  const clearVocabCandidate = () => {
    if (vocabHoverTimer) { clearTimeout(vocabHoverTimer); vocabHoverTimer = undefined; }
    vocabCandidate = null;
  };
  const hideVocabHover = () => {
    if (vocabDismissTimer) { clearTimeout(vocabDismissTimer); vocabDismissTimer = undefined; }
    vocabHoverKey = null;
    pendingVocabHover = null;
    try { showHover?.(null); } catch { /* UI already gone. */ }
  };
  const dismissVocabHoverSoon = () => {
    if (!vocabHoverKey) return;
    if (vocabDismissTimer) clearTimeout(vocabDismissTimer);
    vocabDismissTimer = setTimeout(() => { vocabDismissTimer = undefined; hideVocabHover(); }, 220);
  };
  const teardownVocabHighlight = () => {
    if (!vocabHighlight) return;
    try { vocabHighlight.dispose(); } catch { /* Already disposed. */ }
    vocabHighlight = undefined;
  };
  const disposeVocabHighlight = () => {
    vocabFetchSeq += 1;
    clearVocabCandidate();
    teardownVocabHighlight();
    vocabEntries = [];
    hideVocabHover();
  };
  const runVocabHighlight = async () => {
    if (vocabInvalidated) return;
    if (!vocabEnabled()) { disposeVocabHighlight(); return; }
    const seq = ++vocabFetchSeq;
    let entries: VocabHighlightEntry[];
    try {
      const response = await chrome.runtime.sendMessage({ type: 'vocabulary-index' });
      if (vocabInvalidated || seq !== vocabFetchSeq || !vocabEnabled()) return;
      entries = Array.isArray(response?.entries) ? response.entries : [];
    } catch { return; }
    if (vocabInvalidated || seq !== vocabFetchSeq || !vocabEnabled()) return;
    vocabEntries = entries;
    teardownVocabHighlight();
    clearVocabCandidate();
    hideVocabHover();
    vocabHighlight = highlightDocumentVocab(document, entries);
  };
  const scheduleVocabHighlight = () => {
    if (vocabScheduleTimer) clearTimeout(vocabScheduleTimer);
    vocabScheduleTimer = setTimeout(() => { vocabScheduleTimer = undefined; void runVocabHighlight(); }, 150);
  };
  const handleVocabMastered = (termKey: string) => {
    vocabEntries = vocabEntries.filter((entry) => entry.termKey !== termKey);
    if (vocabCandidate?.entry.termKey === termKey) clearVocabCandidate();
    if (!vocabEnabled()) { disposeVocabHighlight(); return; }
    teardownVocabHighlight();
    vocabHighlight = highlightDocumentVocab(document, vocabEntries);
  };
  const handleVocabHoverDismissed = () => {
    vocabHoverKey = null;
    pendingVocabHover = null;
    clearVocabCandidate();
    if (vocabDismissTimer) { clearTimeout(vocabDismissTimer); vocabDismissTimer = undefined; }
  };
  const handleVocabHoverEnter = () => {
    if (vocabDismissTimer) { clearTimeout(vocabDismissTimer); vocabDismissTimer = undefined; }
  };
  const handleVocabHoverLeave = () => dismissVocabHoverSoon();
  const registerVocabHoverSetter = (setter: (payload: VocabHoverPayload | null) => void) => {
    showHover = setter;
    if (pendingVocabHover) { const next = pendingVocabHover; pendingVocabHover = null; setter(next); }
  };

  const applyPreferences = (value: unknown) => {
    preferences = normalizePreferences(value); ready = true;
    if (!vocabEnabled()) {
      if (vocabScheduleTimer) { clearTimeout(vocabScheduleTimer); vocabScheduleTimer = undefined; }
      disposeVocabHighlight();
    } else scheduleVocabHighlight();
  };
  const refreshPreferences = () => {
    void loadPreferences().then(applyPreferences).catch(() => {
      if (attempts++ < 2) setTimeout(refreshPreferences, 1_000);
    });
  };
  refreshPreferences();
  chrome.runtime.onMessage.addListener((message) => {
    const data = message as { type?: string; preferences?: unknown } | undefined;
    if (data?.type !== 'preferences-updated') return;
    applyPreferences(data.preferences);
    if (!siteAllowed(location.href, preferences)) show?.(null);
  });

  // Keep the page-side surface light: the React tree, shadow root and card
  // styles are only created after the first eligible selection or shortcut.
  const ensureUi = () => {
    if (mounting) return mounting;
    mounting = (async () => {
      const ui = await createShadowRootUi(ctx, {
        name: 'ai-context-reader', mode: 'closed', position: 'inline', anchor: 'body',
        onMount(container) {
          const mount = document.createElement('div');
          container.append(mount);
          root = createRoot(mount);
          root.render(<ContentApp onReady={(setter, _matcher, vocabSetter) => {
            show = setter;
            registerVocabHoverSetter(vocabSetter);
            if (pending) { const next = pending; pending = null; setter(next); }
          }} onVocabMastered={handleVocabMastered} onVocabHoverDismissed={handleVocabHoverDismissed} onVocabHoverEnter={handleVocabHoverEnter} onVocabHoverLeave={handleVocabHoverLeave} />);
          return root;
        },
        onRemove: () => root?.unmount()
      });
      uiHost = ui.shadowHost;
      await ui.mount();
    })();
    return mounting;
  };

  const open = (selection: Selection | null) => {
    if (!selection) { show?.(null); return; }
    if (!ready || !siteAllowed(location.href, preferences)) return;
    if (preferences.englishOnly && !isLikelyEnglish(selection.text)) return;
    pendingVocabHover = null;
    handleVocabHoverDismissed();
    void ensureUi().then(() => {
      if (show) show(selection); else pending = selection;
    }).catch(() => { /* A page can forbid custom elements; leave the reader inactive. */ });
  };

  const vocabPayloadFor = (candidate: { entry: VocabHighlightEntry; rect: DOMRect; x: number; y: number }): VocabHoverPayload => {
    let text = candidate.entry.word;
    let context = candidate.entry.sourceSentence || candidate.entry.word;
    let packet: ContextPacket | undefined;
    let sourcePosition: string | undefined;
    try {
      const docWithCaret = document as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
        caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node | null; offset: number } | null;
      };
      const pointRange = typeof docWithCaret.caretRangeFromPoint === 'function' ? docWithCaret.caretRangeFromPoint(candidate.x, candidate.y) : null;
      const pointPosition = !pointRange && typeof docWithCaret.caretPositionFromPoint === 'function' ? docWithCaret.caretPositionFromPoint(candidate.x, candidate.y) : null;
      const node = pointRange?.startContainer ?? pointPosition?.offsetNode;
      const offset = pointRange?.startOffset ?? pointPosition?.offset ?? 0;
      if (node?.nodeType === Node.TEXT_NODE) {
        const nodeText = node.textContent ?? '';
        let start = Math.max(0, Math.min(offset, nodeText.length));
        let end = start;
        while (start > 0 && /[A-Za-z'-]/.test(nodeText.charAt(start - 1))) start -= 1;
        while (end < nodeText.length && /[A-Za-z'-]/.test(nodeText.charAt(end))) end += 1;
        if (end > start) {
          text = nodeText.slice(start, end);
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, end);
          context = contextForRange(range, text).context || context;
          packet = contextPacketForRange(range, text, 'web');
          sourcePosition = sourcePositionForRange(range);
        }
      }
    } catch { /* Fall back to the saved entry text and sentence. */ }
    return { entry: candidate.entry, rect: candidate.rect, text, context, packet, sourcePosition };
  };

  const showVocabCandidate = () => {
    const candidate = vocabCandidate;
    if (!candidate || vocabInvalidated || !vocabEnabled()) return;
    clearVocabCandidate();
    const payload = vocabPayloadFor(candidate);
    vocabHoverKey = candidate.key;
    void ensureUi().then(() => {
      if (vocabInvalidated || vocabHoverKey !== candidate.key || !vocabEnabled()) return;
      if (showHover) showHover(payload); else pendingVocabHover = payload;
    }).catch(() => { if (vocabHoverKey === candidate.key) vocabHoverKey = null; });
  };

  const processVocabMove = (x: number, y: number) => {
    if (vocabInvalidated) return;
    if (!vocabEnabled()) { clearVocabCandidate(); hideVocabHover(); return; }
    if (!vocabHighlight || vocabHighlight.count === 0) { clearVocabCandidate(); return; }
    const hit = vocabHighlight.findAtPoint(x, y);
    if (!hit) { clearVocabCandidate(); dismissVocabHoverSoon(); return; }
    if (vocabDismissTimer) { clearTimeout(vocabDismissTimer); vocabDismissTimer = undefined; }
    const key = `${hit.entry.termKey}|${Math.round(hit.rect.left)}|${Math.round(hit.rect.top)}`;
    if (vocabHoverKey === key) { clearVocabCandidate(); return; }
    if (vocabCandidate?.key === key) {
      vocabCandidate = { ...vocabCandidate, entry: hit.entry, rect: hit.rect, x, y };
      return;
    }
    vocabCandidate = { entry: hit.entry, rect: hit.rect, key, x, y };
    if (vocabHoverTimer) clearTimeout(vocabHoverTimer);
    vocabHoverTimer = setTimeout(showVocabCandidate, 260);
  };

  const onVocabMouseMove = (event: MouseEvent) => {
    if (!event.isTrusted || vocabInvalidated) return;
    if (uiHost && event.composedPath().includes(uiHost)) { handleVocabHoverEnter(); return; }
    if (isEditableTarget(event.target)) { clearVocabCandidate(); dismissVocabHoverSoon(); return; }
    const now = Date.now();
    if (now - lastVocabCheck < 60) {
      pendingVocabMove = { x: event.clientX, y: event.clientY };
      if (!vocabThrottleTimer) {
        vocabThrottleTimer = setTimeout(() => {
          vocabThrottleTimer = undefined;
          const pendingMove = pendingVocabMove;
          pendingVocabMove = null;
          if (pendingMove) { lastVocabCheck = Date.now(); processVocabMove(pendingMove.x, pendingMove.y); }
        }, 60);
      }
      return;
    }
    lastVocabCheck = now;
    processVocabMove(event.clientX, event.clientY);
  };

  const handleVocabNavigation = () => {
    if (vocabScheduleTimer) { clearTimeout(vocabScheduleTimer); vocabScheduleTimer = undefined; }
    disposeVocabHighlight();
    if (vocabEnabled()) scheduleVocabHighlight();
  };

  ctx.onInvalidated(() => {
    vocabInvalidated = true;
    if (vocabScheduleTimer) { clearTimeout(vocabScheduleTimer); vocabScheduleTimer = undefined; }
    if (vocabThrottleTimer) { clearTimeout(vocabThrottleTimer); vocabThrottleTimer = undefined; }
    pendingVocabMove = null;
    disposeVocabHighlight();
  });
  ctx.addEventListener(window, 'popstate', handleVocabNavigation);
  ctx.addEventListener(window, 'hashchange', handleVocabNavigation);

  const capture = (event: MouseEvent) => {
    if (!event.isTrusted) return;
    if (uiHost && event.composedPath().includes(uiHost)) return;
    if (isEditableTarget(event.target)) return;
    if (!ready || !siteAllowed(location.href, preferences)) return;
    const intent = selectionIntent(event);
    if (!intent) return;
    const selected = selectionAt(intent === 'explain');
    if (selected && (!preferences.englishOnly || isLikelyEnglish(selected.text))) open(selected);
  };
  ctx.addEventListener(document, 'dblclick', capture);
  ctx.addEventListener(document, 'mouseup', capture);
  ctx.addEventListener(document, 'mousemove', onVocabMouseMove);
  ctx.addEventListener(document, 'keydown', (event) => {
    if (!event.isTrusted || (uiHost && event.composedPath().includes(uiHost)) || isEditableTarget(event.target)) return;
    if (!ready || !siteAllowed(location.href, preferences) || !matchesReaderShortcut(event, preferences.shortcut)) return;
    const selected = selectionAt(false);
    if (selected && (!preferences.englishOnly || isLikelyEnglish(selected.text))) { event.preventDefault(); open({ ...selected, confirmed: true }); }
  });
}});

function ContentApp({ onReady, onVocabMastered, onVocabHoverDismissed, onVocabHoverEnter, onVocabHoverLeave }: {
  onReady: (setter: (s: Selection | null) => void, matcher: (event: KeyboardEvent) => boolean, vocabSetter: (payload: VocabHoverPayload | null) => void) => void;
  onVocabMastered?: (termKey: string) => void;
  onVocabHoverDismissed?: () => void;
  onVocabHoverEnter?: () => void;
  onVocabHoverLeave?: () => void;
}) {
  const [current, setCurrent] = useState<Selection | null>(null);
  const [queued, setQueued] = useState<Selection | null>(null);
  const [vocabHover, setVocabHover] = useState<VocabHoverPayload | null>(null);
  const currentRef = useRef<Selection | null>(null);
  const [lookups, setLookups] = useState<ArticleLookup[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { preferences, ready } = useReaderPreferences();
  const t = uiText(preferences.uiLanguage);
  useEffect(() => { void chrome.runtime.sendMessage({ type: 'dictionary-preload' }).catch(() => { /* Optional dictionary. */ }); }, []);
  const track = (value: Selection) => {
    const text = value.text.trim();
    if (!text) return;
    const mode = inferReadingMode(text);
    if (mode === 'sentence' || mode === 'paragraph') return;
    const articleSelection: ArticleSelection = {
      text: value.text,
      context: value.context,
      packet: value.packet,
      sourceUrl: location.href,
      sourceTitle: document.title,
      rect: value.rect,
      immediate: value.immediate,
      confirmed: value.confirmed
      ,sourcePosition: value.sourcePosition
    };
    setLookups((previous) => {
      const existing = previous.find((entry) => entry.text === text);
      if (existing) return previous.map((entry) => entry.text === text ? { ...entry, selection: articleSelection, createdAt: Date.now() } : entry);
      const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${text}`;
      return [{ id, text, selection: articleSelection, createdAt: Date.now() }, ...previous].slice(0, 100);
    });
  };
  const updateLookup = (text: string, patch: Partial<ArticleLookup>) => {
    setLookups((previous) => previous.map((entry) => entry.text === text ? { ...entry, ...patch } : entry));
  };
  useEffect(() => { currentRef.current = current; }, [current]);
  useEffect(() => {
    if (ready && !siteAllowed(location.href, preferences)) { setCurrent(null); setQueued(null); setVocabHover(null); }
    onReady(
      (value) => {
        if (value === null) { currentRef.current = null; setCurrent(null); setQueued(null); setVocabHover(null); onVocabHoverDismissed?.(); }
        else if (ready && siteAllowed(location.href, preferences)) { currentRef.current = value; setVocabHover(null); onVocabHoverDismissed?.(); setCurrent(value); }
        else setQueued(value);
      },
      (event) => matchesReaderShortcut(event, preferences.shortcut),
      (value) => {
        if (value === null) setVocabHover(null);
        else if (!currentRef.current) setVocabHover(value);
      }
    );
  }, [onReady, onVocabHoverDismissed, preferences, ready]);
  useEffect(() => {
    if (!ready || !queued) return;
    if (siteAllowed(location.href, preferences)) setCurrent(queued);
    setQueued(null);
  }, [ready, queued, preferences]);
  useEffect(() => {
    const close = () => { currentRef.current = null; setCurrent(null); setVocabHover(null); onVocabHoverDismissed?.(); setDrawerOpen(false); setLookups([]); };
    window.addEventListener('popstate', close);
    window.addEventListener('hashchange', close);
    return () => { window.removeEventListener('popstate', close); window.removeEventListener('hashchange', close); };
  }, [onVocabHoverDismissed]);
  const resultForCurrent = (result: Explanation) => {
    if (!current) return;
    track(current);
    updateLookup(current.text.trim(), { translation: result.translation, result });
  };
  const stateForCurrent = (state: FavoriteState, note?: string) => {
    if (!current) return;
    track(current);
    updateLookup(current.text.trim(), { saved: state === 'duplicate', ...(note !== undefined ? { note } : {}) });
  };
  const savedForCurrent = (note?: string) => {
    if (!current) return;
    track(current);
    updateLookup(current.text.trim(), { saved: true, note });
  };
  const saveLookupNote = async (entry: ArticleLookup, note: string) => {
    if (!entry.result) return;
    const response = await chrome.runtime.sendMessage({
      type: 'save',
      item: {
        ...entry.result,
        selectedText: entry.text,
        context: entry.selection.context,
        sourceSentence: sourceSentence(entry.text, entry.selection.context),
        sourceUrl: entry.selection.sourceUrl,
        sourceTitle: entry.selection.sourceTitle,
        sourcePosition: entry.selection.sourcePosition,
        note: note.trim()
      }
    });
    if (!response?.ok) throw new Error(response?.error ?? 'Could not save note.');
    updateLookup(entry.text, { note: note.trim(), saved: true });
  };
  const reviewVocabHover = async (rating: 'good' | 'again') => {
    const hover = vocabHover;
    if (!hover) return undefined;
    const response = await chrome.runtime.sendMessage({ type: 'in-wild-review', termKey: hover.entry.termKey, rating });
    if (!response?.ok) throw new Error(response?.error ?? t('记录失败，请重试。', 'Could not record. Please retry.'));
    const schedule = response.schedule as ReviewSchedule | undefined;
    if (schedule?.status === 'mastered') onVocabMastered?.(hover.entry.termKey);
    else if (schedule?.status === 'reviewing') {
      setVocabHover((previous) => previous && previous.entry.termKey === hover.entry.termKey
        ? { ...previous, entry: { ...previous.entry, status: 'reviewing' } }
        : previous);
    }
    return schedule;
  };
  const explainVocabHere = () => {
    const hover = vocabHover;
    if (!hover) return;
    if (preferences.englishOnly && !isLikelyEnglish(hover.text)) return;
    setVocabHover(null);
    onVocabHoverDismissed?.();
    const selection: Selection = {
      text: hover.text,
      context: hover.context,
      packet: hover.packet,
      rect: hover.rect,
      immediate: false,
      confirmed: true,
      sourcePosition: hover.sourcePosition
    };
    currentRef.current = selection;
    setCurrent(selection);
  };
  return <>
    {vocabHover && !current && <VocabHoverCard key={`${vocabHover.entry.termKey}:${vocabHover.text}`} entry={vocabHover.entry} rect={vocabHover.rect} language={preferences.uiLanguage} theme={preferences.theme} onReview={reviewVocabHover} onExplainHere={explainVocabHere} onClose={() => { setVocabHover(null); onVocabHoverDismissed?.(); }} onMouseEnter={onVocabHoverEnter} onMouseLeave={onVocabHoverLeave} />}
    {current && <SelectionReader key={`${current.text}\n${current.sourcePosition}\n${current.context}\n${current.immediate}\n${current.confirmed}`} selection={{ text: current.text, context: current.context, packet: current.packet, sourceUrl: location.href, sourceTitle: document.title, sourcePosition: current.sourcePosition }} anchor={current.rect} immediate={current.immediate} confirmed={current.confirmed} preferences={preferences} close={() => setCurrent(null)} onResult={resultForCurrent} onState={stateForCurrent} onSaved={savedForCurrent} />}
    {lookups.length > 0 && <ArticleVocabulary entries={lookups} open={drawerOpen} t={t} theme={preferences.theme} onClose={() => setDrawerOpen(false)} onToggle={() => setDrawerOpen(true)} onNote={saveLookupNote} />}
  </>;
}
