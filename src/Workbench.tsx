import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type MouseEvent } from 'react';
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url';
import { readerDb, restoreItems, deleteFavoriteContext, deleteFavoriteTerm, clearQueryHistory, deleteReadingDocument, reviewTerm, restoreReview } from './db';
import { MAX_BACKUP_BYTES, MAX_BACKUP_RECORDS, parseBackup, planRestore } from './backup';
import { rememberDocument } from './documents';
import { clampPage, collectionKind, contextKey, libraryGroupKey as favoriteKey, reviewKey, savedLanguage, itemTerm, formatPartOfSpeech, groupFavorites, relatedVocabulary } from './library';
import { stripDefinitionPos } from './dictionary';
import { PdfPage } from './PdfPage';
import { ReaderCard, type ReadingSelection } from './ReaderCard';
import { SavedVariants } from './SavedContext';
import { SelectionReader, selectionIntent, opensImmediately } from './SelectionReader';
import { ReviewPage } from './ReviewPage';
import { EpubPage } from './EpubPage';
import { parseEpub, type ParsedEpub } from './epub';
import { PdfOutline, type PdfOutlineItem } from './PdfOutline';
import type { CollectionKind, LearningStatus, ReaderItem, ReadingDocument, QueryHistory, ContextPacket } from './types';
import { cleanSelection, MAX_SELECTION_LENGTH } from './reading';
import { isEditableTarget, loadPreferences, matchesReaderShortcut, uiText, useReaderPreferences } from './preferences';
import { contextForRange, contextPacketForRange, sourcePositionForRange } from './selection';
import { toAnkiTsv, toCsv } from './export';
import { isLikelyEnglish } from './language';
import { dueReviewQueue, type ReviewRating, type ReviewSnapshot } from './srs';
import { completePdfContext, pdfSelection, restorePdfSelection } from './pdf-text';

// Settings are rarely used; load the form on demand instead of the PDF first paint.
const SettingsForm = lazy(() => import('./SettingsForm').then((module) => ({ default: module.SettingsForm })));
GlobalWorkerOptions.workerSrc = workerUrl;
type View = 'reading' | 'library' | 'history' | 'review';
type Pick = ReadingSelection & { anchor: { left: number; bottom: number }; immediate: boolean; confirmed?: boolean };
const pdfOptions = (data: ArrayBuffer) => ({ data: new Uint8Array(data.slice(0)), cMapUrl: chrome.runtime.getURL('/pdfjs/cmaps/'), cMapPacked: true, standardFontDataUrl: chrome.runtime.getURL('/pdfjs/standard_fonts/'), wasmUrl: chrome.runtime.getURL('/pdfjs/wasm/') });

export function Workbench() {
  const [view, setView] = useState<View>('reading');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const [navOpen, setNavOpen] = useState(true);
  const [sideOpen, setSideOpen] = useState(true);
  const [items, setItems] = useState<ReaderItem[]>([]);
  const [history, setHistory] = useState<ReadingDocument[]>([]);
  const [document, setDocument] = useState<ReadingDocument>();
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [epub, setEpub] = useState<ParsedEpub>();
  const [outline, setOutline] = useState<PdfOutlineItem[]>([]);
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState('fit');
  const [width, setWidth] = useState(900);
  const [height, setHeight] = useState(700);
  const [night, setNight] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [pick, setPick] = useState<Pick>();
  const [kind, setKind] = useState<CollectionKind>('vocabulary');
  const [scope, setScope] = useState('document');
  const [status, setStatus] = useState('all');
  const [query, setQuery] = useState('');
  const { preferences, ready } = useReaderPreferences();
  const [queries, setQueries] = useState<QueryHistory[]>([]);
  const [explaining, setExplaining] = useState<ReadingSelection>();
  const [sideTab, setSideTab] = useState<'explanation' | 'library'>('library');
  const [relatedFor, setRelatedFor] = useState<string>();
  const [pendingRestore, setPendingRestore] = useState<{ name: string; items: ReaderItem[] }>();
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [sort, setSort] = useState<'recent' | 'alpha' | 'status'>('recent');
  const [reviewSession, setReviewSession] = useState(0);
  const [languageFilter, setLanguageFilter] = useState('all');
  const [sourceFocus, setSourceFocus] = useState<{ item: ReaderItem; token: number }>();
  const captureSerial = useRef(0);
  useEffect(() => { captureSerial.current++; }, [pdf, page, view]);
  const t = uiText(preferences.uiLanguage);
  const statusLabels: Record<LearningStatus, string> = { new: t('新词', 'New'), reviewing: t('复习', 'Review'), mastered: t('已掌握', 'Mastered') };
  const input = useRef<HTMLInputElement>(null);
  const backupInput = useRef<HTMLInputElement>(null);
  const backupButton = useRef<HTMLButtonElement>(null);
  const restorePreview = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const openSerial = useRef(0);
  const epubUrls = useRef<string[]>([]);
  const pageCount = pdf?.numPages ?? epub?.chapters.length ?? 1;
  const chapter = epub?.chapters[clampPage(page, epub.chapters.length) - 1];
  const epubFont = Math.max(70, Math.min(180, Number(zoom) || 100));
  const fitPageMode = Boolean(pdf && document && zoom === 'page');
  const refreshLibrary = async () => setItems(await readerDb.items.orderBy('createdAt').reverse().toArray());
  const refreshHistory = async () => { setHistory(await readerDb.documents.orderBy('lastOpenedAt').reverse().toArray()); setQueries(await readerDb.queries.orderBy('createdAt').reverse().limit(200).toArray()); };

  const clearEpub = () => {
    for (const url of epubUrls.current) URL.revokeObjectURL(url);
    epubUrls.current = [];
  };
  const showPdfDocument = async (metadata: ReadingDocument, data: ArrayBuffer, serial: number) => {
    const loaded = await getDocument(pdfOptions(data)).promise;
    if (serial !== openSerial.current) { await loaded.loadingTask.destroy(); return; }
    clearEpub();
    setPick(undefined); setExplaining(undefined); setEpub(undefined); setPdf(loaded); setDocument(metadata);
    setPage(clampPage(metadata.currentPage, loaded.numPages)); setZoom(metadata.zoom); setView('reading');
    try { if (serial === openSerial.current) setOutline(((await loaded.getOutline()) as PdfOutlineItem[] | null) ?? []); }
    catch { if (serial === openSerial.current) setOutline([]); }
  };
  const showEpubDocument = (metadata: ReadingDocument, parsed: ParsedEpub, serial: number) => {
    if (serial !== openSerial.current) { for (const url of parsed.imageUrls) URL.revokeObjectURL(url); return; }
    clearEpub();
    setPick(undefined); setExplaining(undefined); setPdf(undefined); setOutline([]); setEpub(parsed); setDocument(metadata);
    setPage(clampPage(metadata.currentPage, parsed.chapters.length));
    setZoom(metadata.zoom === 'fit' ? '100' : metadata.zoom);
    setView('reading');
    epubUrls.current = parsed.imageUrls;
  };
  const reopen = async (metadata: ReadingDocument) => {
    const serial = ++openSerial.current;
    setBusy(true); setNotice('');
    try {
      const file = await readerDb.files.get(metadata.id);
      if (!file) throw new Error(t("本机文件已不可用，请重新选择此文档。", "This local file is unavailable. Please select the document again."));
      if (metadata.kind === 'epub') {
        showEpubDocument(metadata, await parseEpub(file.data, Math.max(0, metadata.currentPage - 1)), serial);
      } else {
        await showPdfDocument(metadata, file.data, serial);
      }
      if (serial === openSerial.current && (await loadPreferences()).saveReadingProgress) {
        await readerDb.documents.update(metadata.id, { lastOpenedAt: Date.now() }); await refreshHistory();
      }
    } catch (error) { if (serial === openSerial.current) setNotice(error instanceof Error ? error.message : t("无法恢复文档，请重新打开文件。", "Could not restore the document. Please reopen it.")); }
    finally { if (serial === openSerial.current) setBusy(false); }
  };
  const loadFile = async (file?: File) => {
    if (!file) return;
    const serial = ++openSerial.current;
    setBusy(true); setNotice('');
    try {
      if (file.size > 100 * 1024 * 1024) throw new Error(t("首版支持 100 MB 以内的 PDF/EPUB，请选择较小的文件。", "Choose a PDF/EPUB no larger than 100 MB."));
      const data = await file.arrayBuffer();
      const saveProgress = (await loadPreferences()).saveReadingProgress;
      const isEpub = /\.epub$/i.test(file.name) || file.type === 'application/epub+zip';
      if (isEpub) {
        const parsed = await parseEpub(data);
        if (serial !== openSerial.current) { for (const url of parsed.imageUrls) URL.revokeObjectURL(url); return; }
        try {
          const metadata = await rememberDocument(data, file.name, parsed.chapters.length, saveProgress, 'epub');
          if (serial !== openSerial.current) { for (const url of parsed.imageUrls) URL.revokeObjectURL(url); return; }
          showEpubDocument(metadata, parsed, serial);
          await refreshHistory();
        } catch (error) { for (const url of parsed.imageUrls) URL.revokeObjectURL(url); throw error; }
        return;
      }
      const loaded = await getDocument(pdfOptions(data)).promise;
      if (serial !== openSerial.current) { await loaded.loadingTask.destroy(); return; }
      try {
        const metadata = await rememberDocument(data, file.name, loaded.numPages, saveProgress, 'pdf');
        if (serial !== openSerial.current) { await loaded.loadingTask.destroy(); return; }
        setPick(undefined); setExplaining(undefined); clearEpub(); setEpub(undefined); setPdf(loaded); setDocument(metadata);
        setPage(clampPage(metadata.currentPage, loaded.numPages)); setZoom(metadata.zoom); setView('reading');
        try { if (serial === openSerial.current) setOutline(((await loaded.getOutline()) as PdfOutlineItem[] | null) ?? []); } catch { if (serial === openSerial.current) setOutline([]); }
        await refreshHistory();
      } catch (error) { await loaded.loadingTask.destroy(); throw error; }
    } catch (error) {
      if (serial === openSerial.current) setNotice(error instanceof Error && error.name === 'PasswordException' ? t("此 PDF 有密码保护，请先解除保护再打开。", "Remove this PDF’s password protection before opening it.") : error instanceof Error && error.name === 'QuotaExceededError' ? t("本机存储空间不足，文件未保存。已有文档和收藏不受影响。", "Local storage is full. The file was not saved; existing files and favorites are unaffected.") : error instanceof Error ? `无法打开文档：${error.message}` : t("无法打开此文档。", "Could not open this document."));
    } finally { if (serial === openSerial.current) setBusy(false); }
  };

  useEffect(() => {
    let active = true;
    void refreshLibrary().catch(() => setNotice(t("读取收藏失败，请重新加载工作台。", "Could not load favorites. Please reload.")));
    void readerDb.documents.orderBy('lastOpenedAt').reverse().toArray().then((documents) => {
      if (!active) return;
      setHistory(documents);
      void loadPreferences().then((reader) => { if (active && reader.saveReadingProgress && documents[0] && openSerial.current === 0) void reopen(documents[0]); }).catch(() => setNotice(t('读取阅读设置失败，已暂停自动恢复。', 'Preferences could not load; automatic resume is paused.')));
    }).catch(() => setNotice(t("读取阅读历史失败，请重新加载工作台。", "Could not load reading history. Please reload.")));
    void readerDb.queries.orderBy('createdAt').reverse().limit(200).toArray().then((records) => { if (active) setQueries(records); }).catch(() => setNotice(t('读取查询历史失败，请重新加载。', 'Could not load query history. Please reload.')));
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes['library-updated']) void refreshLibrary().catch(() => setNotice(t("更新收藏失败，请刷新工作台。", "Could not refresh favorites. Please reload.")));
      if (area === 'local' && changes['query-history-updated']) void refreshHistory().catch(() => setNotice(t('更新历史失败，请刷新。', 'Could not refresh history. Please reload.')));
    };
    chrome.storage.onChanged.addListener(changed);
    return () => { active = false; openSerial.current++; chrome.storage.onChanged.removeListener(changed); };
  }, []);
  useEffect(() => () => { void pdf?.loadingTask.destroy(); }, [pdf]);
  useEffect(() => () => { for (const url of epubUrls.current) URL.revokeObjectURL(url); }, []);
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      if (entry.contentRect.width > 0) setWidth(entry.contentRect.width);
      if (entry.contentRect.height > 0) setHeight(entry.contentRect.height);
    });
    observer.observe(element); return () => observer.disconnect();
  }, [view, pdf, epub]);
  useEffect(() => {
    if (!document || !ready || !preferences.saveReadingProgress) return;
    let active = true;
    // Page turns used to re-read every document and 200 queries. Debounce the
    // write and update the visible history in place instead.
    const timer = setTimeout(() => {
      void readerDb.documents.update(document.id, { currentPage: page, zoom }).then(() => {
        if (!active) return;
        setHistory((current) => current.map((entry) => entry.id === document.id ? { ...entry, currentPage: page, zoom } : entry));
      }).catch(() => { if (active) setNotice(t("阅读进度保存失败，请检查本机存储。", "Could not save progress. Check local storage.")); });
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [document, page, zoom, ready, preferences.saveReadingProgress]);
  useEffect(() => { setPick(undefined); setExplaining(undefined); }, [document, page]);

  // Lazily sanitize the visible EPUB chapter, then prefetch the next one.
  useEffect(() => {
    if (!epub || typeof epub.loadChapter !== 'function') return;
    let active = true;
    const index = clampPage(page, epub.chapters.length) - 1;
    const current = epub.chapters[index];
    if (!current) return;
    const ensureLoaded = (chapterIndex: number) => {
      void epub.loadChapter(chapterIndex).then((loaded) => {
        if (!active) return;
        setEpub((previous) => {
          if (!previous || previous.loadChapter !== epub.loadChapter || previous.chapters[chapterIndex]?.loaded) return previous;
          const nextChapters = [...previous.chapters];
          if (loaded && nextChapters[chapterIndex]) nextChapters[chapterIndex] = loaded;
          return { ...previous, chapters: nextChapters };
        });
      }).catch(() => { /* Prefetch / lazy-load failures leave the placeholder chapter. */ });
    };
    if (!current.loaded) ensureLoaded(index);
    else if (index + 1 < epub.chapters.length && !epub.chapters[index + 1]?.loaded) ensureLoaded(index + 1);
    return () => { active = false; };
  }, [epub, page]);

  useEffect(() => { setPick(undefined); setExplaining(undefined); }, [preferences]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!ready || settingsOpen || view !== 'reading' || isEditableTarget(event.target) || !matchesReaderShortcut(event, preferences.shortcut)) return;
      if (capture(undefined, true)) event.preventDefault();
    };
    window.document.addEventListener('keydown', keydown);
    return () => window.document.removeEventListener('keydown', keydown);
  }, [ready, settingsOpen, view, preferences, document, page]);
  useEffect(() => {
    if (!ready || settingsOpen || view !== 'reading' || !document || pageCount <= 1) return;
    const keydown = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target) || event.altKey || event.ctrlKey || event.metaKey) return;
      let next: number | undefined;
      if (event.key === 'ArrowRight' || event.key === 'PageDown') next = page + 1;
      else if (event.key === 'ArrowLeft' || event.key === 'PageUp') next = page - 1;
      else if (event.key === 'Home') next = 1;
      else if (event.key === 'End') next = pageCount;
      if (next === undefined) return;
      event.preventDefault();
      setPage(clampPage(next, pageCount));
    };
    window.document.addEventListener('keydown', keydown);
    return () => window.document.removeEventListener('keydown', keydown);
  }, [ready, settingsOpen, view, document, page, pageCount]);

  const explain = (selection: ReadingSelection) => {
    setPick(undefined); setExplaining(selection); setSideTab('explanation'); setSideOpen(true);
  };

  const capture = (event?: MouseEvent, confirmed = false) => {
    const intent = event ? selectionIntent(event) : 'offer';
    if (!document || !ready || !intent) return false;
    const selected = window.getSelection();
    if (!selected?.rangeCount || selected.isCollapsed) return false;
    const range = selected.getRangeAt(0);
    const paper = viewport.current?.querySelector('.pdf-paper, .epub-paper');
    if (!paper?.contains(range.startContainer) || !paper.contains(range.endContainer)) return false;
    const text = cleanSelection(selected.toString());
    if (!text) return false;
    if (pdf && document.kind !== 'epub') {
      const captured = pdfSelection(paper as HTMLElement, range, intent === 'explain');
      if (!captured) return false;
      if (preferences.englishOnly && !isLikelyEnglish(captured.text)) return false;
      const serial = ++captureSerial.current;
      const original = range.cloneRange();
      setSourceFocus(undefined);
      void completePdfContext(pdf, page, captured).then((result) => {
        if (serial !== captureSerial.current || !paper.contains(original.startContainer) || !paper.contains(original.endContainer)) return;
        const current = window.getSelection();
        if (!current?.rangeCount || current.isCollapsed) return;
        const currentRange = current.getRangeAt(0);
        if (currentRange.startContainer !== original.startContainer || currentRange.startOffset !== original.startOffset || currentRange.endContainer !== original.endContainer || currentRange.endOffset !== original.endOffset) return;
        if (intent === 'explain') restorePdfSelection(paper as HTMLElement, result.pdfAnchor);
        const rect = original.getBoundingClientRect();
        const selection: Pick = { text: result.text, context: result.context, packet: result.packet, pdfAnchor: result.pdfAnchor, sourcePosition: result.sourcePosition, sourceTitle: document.name, sourceUrl: `local-pdf:${document.id}`, documentId: document.id, pageNumber: page, anchor: { left: rect.left, bottom: rect.bottom }, immediate: intent === 'explain', confirmed };
        if (opensImmediately(selection.text, selection.immediate, confirmed, preferences)) explain(selection);
        else setPick(selection);
      }).catch(() => { if (serial === captureSerial.current) setNotice(t('选区无法可靠读取，请重新选择文字。', 'Could not reliably read this selection. Please select it again.')); });
      return true;
    }
    if (preferences.englishOnly && !isLikelyEnglish(text)) return false;
    let context = '';
    let sourcePosition = sourcePositionForRange(range);
    let packet: ContextPacket | undefined;
    if (text.length <= MAX_SELECTION_LENGTH) {
      if (document.kind === 'epub') {
        packet = contextPacketForRange(range, text, 'epub', epub?.chapters[page - 1]?.title);
        context = packet.sentence || contextForRange(range, text).context;
      }
    }
    const rect = range.getBoundingClientRect();
    const selection = { text, context, packet, sourcePosition, sourceTitle: document.name, sourceUrl: `local-pdf:${document.id}`, documentId: document.id, pageNumber: page, anchor: { left: rect.left, bottom: rect.bottom }, immediate: intent === 'explain', confirmed };
    if (opensImmediately(text, selection.immediate, confirmed, preferences)) explain(selection);
    else setPick(selection);
    return true;
  };
  const jumpToOutline = async (dest: PdfOutlineItem['dest']) => {
    if (!pdf || !dest) return;
    try {
      const resolved = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
      if (!Array.isArray(resolved)) return;
      const pageIndex = await pdf.getPageIndex(resolved[0] as never);
      setPage(clampPage(pageIndex + 1, pdf.numPages));
    } catch { setNotice(t('无法跳转到该目录项。', 'Could not jump to that outline item.')); }
  };
  const updateStatus = async (item: ReaderItem, value: LearningStatus) => {
    if (!item.id) return;
    try {
      await readerDb.transaction('rw', readerDb.items, async () => {
        await readerDb.items.where('termKey').equals(reviewKey(item)).modify((record) => { record.status = value; });
      });
      await refreshLibrary();
    }
    catch { setNotice(t("学习状态保存失败，请重试。", "Could not save learning status. Please retry.")); }
  };
  const rateReview = async (item: ReaderItem, rating: ReviewRating) => {
    try {
      const schedule = await reviewTerm(reviewKey(item), rating);
      await refreshLibrary();
      return schedule;
    } catch (error) {
      setNotice(t('复习进度保存失败，请重试。', 'Could not save review progress. Please retry.'));
      throw error;
    }
  };
  const undoReview = async (item: ReaderItem, snapshot: ReviewSnapshot) => {
    try {
      await restoreReview(reviewKey(item), snapshot);
      await refreshLibrary();
    } catch (error) {
      setNotice(t('撤销失败，请重试。', 'Could not undo. Please retry.'));
      throw error;
    }
  };
  const returnToSource = async (item: ReaderItem) => {
    if (item.documentId === document?.id && (pdf || epub)) {
      if (pdf) setSourceFocus({ item, token: performance.now() });
      setExplaining(undefined);
      setPage(clampPage(item.pageNumber ?? 1, pageCount)); setView('reading'); setPick(undefined); return;
    }
    if (item.documentId) {
      const metadata = await readerDb.documents.get(item.documentId);
      if (metadata) { await reopen({ ...metadata, currentPage: item.pageNumber ?? 1 }); if (metadata.kind !== 'epub') setSourceFocus({ item, token: performance.now() }); }
      else setNotice(t("找不到原文文档，请重新打开该文件。", "Original document not found. Please reopen it."));
    } else if (/^https?:\/\//.test(item.sourceUrl)) await chrome.tabs.create({ url: item.sourceUrl });
    else setNotice(t("这是一条旧的本地记录，请从阅读历史重新打开原文。", "This is an older local record. Reopen the original from history."));
  };
  const openSource = (item: ReaderItem) => {
    void returnToSource(item).catch(() => setNotice(t("打开原文失败，请重试。", "Could not open the source. Please retry.")));
  };
  const removeContext = async (item: ReaderItem) => {
    if (!item.id || !window.confirm(t('删除这条语境？此操作不可撤销。', 'Delete this context? This cannot be undone.'))) return;
    try {
      await deleteFavoriteContext(item.id);
      await refreshLibrary();
      await chrome.storage.local.set({ 'library-updated': Date.now() });
      setNotice(t('已删除这条语境。', 'Context deleted.'));
    } catch { setNotice(t('删除失败，请重试。', 'Could not delete. Please retry.')); }
  };
  const removeTerm = async (item: ReaderItem) => {
    const message = collectionKind(item) === 'vocabulary'
      ? t('删除整个词条及其所有语境？此操作不可撤销。', 'Delete this word and all its contexts? This cannot be undone.')
      : t('删除整组摘录？此操作不可撤销。', 'Delete this group of excerpts? This cannot be undone.');
    if (!window.confirm(message)) return;
    try {
      if (collectionKind(item) === 'excerpt') {
        await readerDb.transaction('rw', readerDb.items, async () => {
          const ids = items.filter((record) => favoriteKey(record) === favoriteKey(item)).flatMap((record) => record.id === undefined ? [] : [record.id]);
          await readerDb.items.bulkDelete(ids);
        });
      } else await deleteFavoriteTerm(reviewKey(item));
      setRelatedFor(undefined);
      await refreshLibrary();
      await chrome.storage.local.set({ 'library-updated': Date.now() });
      setNotice(t('已删除该词条。', 'Entry deleted.'));
    } catch { setNotice(t('删除失败，请重试。', 'Could not delete. Please retry.')); }
  };
  const removeQueryHistory = async () => {
    if (!window.confirm(t('清空全部查询历史？收藏不会受影响。', 'Clear all query history? Favorites are unaffected.'))) return;
    try {
      await clearQueryHistory();
      setQueries([]);
      await chrome.storage.local.set({ 'query-history-updated': Date.now() });
      setNotice(t('查询历史已清空。', 'Query history cleared.'));
    } catch { setNotice(t('清空失败，请重试。', 'Could not clear history. Please retry.')); }
  };
  const removeDocument = async (entry: ReadingDocument) => {
    if (!window.confirm(t(`删除《${entry.name}》的本机文件？收藏不会受影响。`, `Delete the local file “${entry.name}”? Favorites are unaffected.`))) return;
    try {
      await deleteReadingDocument(entry.id);
      if (document?.id === entry.id) { setPdf(undefined); setDocument(undefined); setPage(1); }
      await refreshHistory();
      setNotice(t('PDF 文件已删除。', 'PDF file deleted.'));
    } catch { setNotice(t('删除失败，请重试。', 'Could not delete. Please retry.')); }
  };
  const scopedRecords = useMemo(() => items.filter((item) => view === 'library' || scope === 'all' || !document || item.documentId === document.id), [items, view, scope, document]);
  const reviewData = useMemo(() => dueReviewQueue(items, Date.now(), preferences.reviewNewPerDay, preferences.reviewDuePerDay, preferences.explanationLanguage), [items, preferences.reviewNewPerDay, preferences.reviewDuePerDay, preferences.explanationLanguage]);
  const scopedItems = useMemo(() => groupFavorites(scopedRecords.filter((item) => languageFilter === 'all' || savedLanguage(item) === languageFilter), preferences.explanationLanguage), [scopedRecords, languageFilter, preferences.explanationLanguage]);
  const relatedItem = useMemo(() => scopedItems.find((item) => favoriteKey(item) === relatedFor), [scopedItems, relatedFor]);
  const related = useMemo(() => relatedItem ? relatedVocabulary(relatedItem, scopedRecords) : [], [relatedItem, scopedRecords]);
  const revealRelated = (item: ReaderItem) => {
    setQuery(''); setStatus('all');
    requestAnimationFrame(() => {
      const accordion = [...window.document.querySelectorAll<HTMLDetailsElement>('.collection-accordion')].find((element) => element.dataset.termKey === favoriteKey(item));
      if (accordion) { accordion.open = true; accordion.querySelector<HTMLElement>('summary')?.focus(); accordion.scrollIntoView({ block: 'nearest' }); }
    });
  };
  const vocabularyCounts = useMemo(() => scopedItems.reduce((counts, item) => {
    if (collectionKind(item) === 'vocabulary') { counts.all++; counts[item.status ?? 'new']++; }
    return counts;
  }, { all: 0, new: 0, reviewing: 0, mastered: 0 }), [scopedItems]);
  const filtered = useMemo(() => {
    const list = scopedItems.filter((item) => collectionKind(item) === kind)
      .filter((item) => status === 'all' || kind === 'excerpt' || (item.status ?? 'new') === status)
      .filter((item) => item.contexts.some((context) => `${context.selectedText} ${context.lemma ?? ''} ${context.definition} ${context.translation} ${context.explanation} ${context.sourceSentence ?? ''} ${context.sourceTitle ?? ''} ${context.note ?? ''}`.toLowerCase().includes(query.trim().toLowerCase())));
    const statusOrder = { new: 0, reviewing: 1, mastered: 2 } as const;
    return list.sort((a, b) => {
      if (sort === 'alpha') return (a.lemma || a.selectedText).localeCompare(b.lemma || b.selectedText, preferences.uiLanguage);
      if (sort === 'status') return statusOrder[a.status ?? 'new'] - statusOrder[b.status ?? 'new'] || b.createdAt - a.createdAt;
      return b.createdAt - a.createdAt;
    });
  }, [scopedItems, kind, status, query, sort, preferences.uiLanguage]);
  const hasFilter = Boolean(query.trim()) || languageFilter !== 'all' || (kind === 'vocabulary' && status !== 'all');
  const downloadItems = (records: ReaderItem[], filename: string) => {
    try {
      const blob = new Blob([JSON.stringify(records.map((item) => ({ ...item, kind: collectionKind(item), partOfSpeech: formatPartOfSpeech(item.partOfSpeech) || undefined })), null, 2)], { type: 'application/json' });
      if (records.length > MAX_BACKUP_RECORDS || blob.size > MAX_BACKUP_BYTES) throw new Error(t('单个备份最多 20 MB、10000 条语境，请按类别或搜索分批导出。', 'A backup supports up to 20 MB and 10000 contexts. Export smaller filtered batches.'));
      const url = URL.createObjectURL(blob);
      const link = window.document.createElement('a'); link.href = url; link.download = filename; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { setNotice(error instanceof Error ? error.message : t('备份下载失败，请重试。', 'Backup download failed. Please retry.')); }
  };
  const downloadText = (text: string, filename: string, type: string, count: number) => {
    try {
      const blob = new Blob([text], { type });
      if (count > MAX_BACKUP_RECORDS || blob.size > MAX_BACKUP_BYTES) throw new Error(t('单个导出最多 20 MB、10000 条语境，请按类别或搜索分批导出。', 'An export supports up to 20 MB and 10000 contexts. Export smaller filtered batches.'));
      const url = URL.createObjectURL(blob);
      const link = window.document.createElement('a'); link.href = url; link.download = filename; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { setNotice(error instanceof Error ? error.message : t('导出失败，请重试。', 'Export failed. Please retry.')); }
  };
  const exportItems = (format: 'json' | 'csv' | 'anki') => {
    const records = filtered.flatMap((item) => item.contexts);
    if (format === 'json') downloadItems(records, `context-reader-${kind}.json`);
    else if (format === 'csv') downloadText(toCsv(records), `context-reader-${kind}.csv`, 'text/csv;charset=utf-8', records.length);
    else downloadText(toAnkiTsv(records), `context-reader-${kind}-anki.txt`, 'text/tab-separated-values;charset=utf-8', records.length);
  };
  const chooseBackup = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]; event.target.value = '';
    if (!file || restoreBusy) return;
    setRestoreBusy(true); setNotice(''); setPendingRestore(undefined);
    try {
      if (file.size > MAX_BACKUP_BYTES) throw new Error(t('备份文件不能超过 20 MB。', 'Backup must be at most 20 MB.'));
      const records = parseBackup(await file.text());
      if (!records.length) setNotice(t('备份中没有收藏，无需恢复。', 'This backup is empty. Nothing to restore.'));
      else { setPendingRestore({ name: file.name, items: records }); requestAnimationFrame(() => restorePreview.current?.focus()); }
    } catch (error) { setNotice(error instanceof Error ? error.message : t('无法读取备份，现有收藏未修改。', 'Could not read the backup. Existing favorites are unchanged.')); }
    finally { setRestoreBusy(false); }
  };
  const cancelRestore = () => { setPendingRestore(undefined); backupButton.current?.focus(); };
  const confirmRestore = async () => {
    if (!pendingRestore || restoreBusy) return;
    setRestoreBusy(true); setNotice('');
    try {
      const result = await restoreItems(pendingRestore.items);
      setPendingRestore(undefined); setQuery(''); setStatus('all');
      let warning = '';
      try { await refreshLibrary(); await chrome.storage.local.set({ 'library-updated': Date.now() }); }
      catch { warning = t(' 列表更新失败，请刷新工作台；已恢复内容不会丢失。', ' Refresh the workspace to update the list; restored data is safe.'); }
      setNotice(t(`恢复完成：新增 ${result.added} 条语境，跳过 ${result.skipped} 条重复内容。`, `Restore complete: ${result.added} contexts added, ${result.skipped} duplicates skipped.`) + warning);
      backupButton.current?.focus();
    } catch { setNotice(t('恢复失败，备份内容未写入，现有收藏不受影响。请检查本机存储空间后重试。', 'Restore failed. No backup records were written; existing favorites are unchanged. Check local storage and retry.')); }
    finally { setRestoreBusy(false); }
  };
  const restorePlan = pendingRestore ? planRestore(items, pendingRestore.items) : undefined;
  const chooseFile = (event: ChangeEvent<HTMLInputElement>) => { void loadFile(event.target.files?.[0]); event.target.value = ''; };
  const drop = (event: DragEvent) => { event.preventDefault(); void loadFile(event.dataTransfer.files[0]); };
  const go = (next: View) => { setSettingsOpen(false); setPick(undefined); setExplaining(undefined); setSideTab('library'); setPendingRestore(undefined); setView(next); setQuery(''); setStatus('all'); };
  const returnFromSettings = () => { setSettingsOpen(false); settingsButton.current?.focus(); };

  const collection = <>
    <div className="collection-controls"><div className="collection-tools">
    <div className="collection-tabs" role="group" aria-label={t("收藏类别", "Collection type")}><button aria-pressed={kind === 'vocabulary'} onClick={() => { setKind('vocabulary'); setStatus('all'); }}>{t('生词库', 'Vocabulary')} <span>{vocabularyCounts.all}</span></button><button aria-pressed={kind === 'excerpt'} onClick={() => { setKind('excerpt'); setStatus('all'); }}>{t('摘录', 'Excerpts')} <span>{scopedItems.filter((item) => collectionKind(item) === 'excerpt').length}</span></button></div>
    {view === 'reading' && <select className="scope-select" aria-label={t("收藏范围", "Collection scope")} value={document ? scope : 'all'} onChange={(event) => setScope(event.target.value)}><option value="document" disabled={!document}>{t('当前文档', 'This document')}</option><option value="all">{t('全部收藏', 'All favorites')}</option></select>}
    <input className="library-search" aria-label={t("搜索收藏", "Search favorites")} placeholder={t("搜索词条或释义", "Search words or meanings")} value={query} onChange={(event) => setQuery(event.target.value)} />
    <select aria-label={t('解释语言筛选', 'Filter explanation language')} value={languageFilter} onChange={(event) => setLanguageFilter(event.target.value)}><option value="all">{t('全部语言', 'All languages')}</option><option value="zh-CN">中文</option><option value="en">English</option></select>
    <select className="sort-select" aria-label={t("排序", "Sort")} value={sort} onChange={(event) => setSort(event.target.value as 'recent' | 'alpha' | 'status')}><option value="recent">{t('最近', 'Recent')}</option><option value="alpha">{t('字母', 'A–Z')}</option><option value="status">{t('学习状态', 'Status')}</option></select>
    </div>
    {kind === 'vocabulary' && <div className="status-tabs" aria-label={t("学习状态筛选", "Learning status")}>{(['all', 'new', 'reviewing', 'mastered'] as const).map((value) => <button key={value} aria-pressed={status === value} onClick={() => setStatus(value)}>{value === 'all' ? t("全部", "All") : statusLabels[value]} <span>{vocabularyCounts[value]}</span></button>)}</div>}
    </div>
    <div className={`collection-list ${kind}-list`}>{filtered.length ? filtered.map((item) => <article className="collection-item" key={item.id}>
      <details className="collection-accordion" name="reader-collection" data-term-key={favoriteKey(item)} onToggle={(event) => { if (event.target !== event.currentTarget) return; const key = favoriteKey(item); if (event.currentTarget.open) setRelatedFor(key); else setRelatedFor((current) => current === key ? undefined : current); }}>
        <summary className="item-summary">{kind === 'vocabulary' && <span className={`item-dot ${item.status ?? 'new'}`} aria-hidden="true" />}<span className="item-copy"><span className={kind === 'vocabulary' ? 'item-word' : 'item-excerpt'}>{kind === 'vocabulary' ? itemTerm(item) : item.selectedText}</span>{kind === 'vocabulary' && item.phonetic && <span className="item-phonetic">{item.phonetic}</span>}<span className="item-definition">{item.partOfSpeech && kind === 'vocabulary' ? `${formatPartOfSpeech(item.partOfSpeech)} ` : ''}{kind === 'excerpt' ? item.translation || item.definition : stripDefinitionPos(item.definition)}</span>{kind === 'vocabulary' && <span className={`status-badge ${item.status ?? 'new'}`}>{statusLabels[item.status ?? 'new']}</span>}</span><span className="language-badges">{[...new Set(item.contexts.map(savedLanguage))].filter((value) => value !== 'unknown').map((value) => <span key={value}>{value === 'en' ? 'EN' : '中'}</span>)}</span><span className="item-chevron" aria-hidden="true">⌄</span></summary>
        <div className="inline-detail">
          {kind === 'vocabulary' && relatedFor === favoriteKey(item) && <section className="related-vocabulary" aria-label={t('相关词汇', 'Related vocabulary')}><h3>{t('与你的阅读有关', 'Connected by your reading')}</h3><p className="related-caption">{t('仅依据已收藏语境，不代表通用搭配或同一专业主题。', 'Based on saved contexts, not general collocations or a shared specialist topic.')}</p>{related.length ? <ul>{related.slice(0, 5).map((entry) => <li key={favoriteKey(entry.item)}><div className="related-heading"><button className="related-word" onClick={() => revealRelated(entry.item)} aria-label={`${t('查看词条', 'View word')} ${entry.label}`}>{entry.label}</button><span className={entry.shared.length ? 'relation-shared' : 'relation-source'}>{entry.shared.length ? t(`共同原句 ${entry.shared.length}`, `${entry.shared.length} shared sentences`) : t('同一来源', 'Same source')}</span></div><p className="related-definition">{formatPartOfSpeech(entry.item.partOfSpeech)} {stripDefinitionPos(entry.item.definition)}</p><details className="related-evidence"><summary>{t('查看依据', 'Show evidence')}{entry.shared.length > 3 ? t('（展示前 3 条）', ' (first 3)') : ''}</summary>{!entry.shared.length && <p className="related-caption">{t('仅来自同一文章或 PDF，不表示在同一句出现。以下为两个词各自的收藏原句。', 'Saved from the same article or PDF, not necessarily the same sentence. The words’ saved sentences are shown below.')}</p>}{(entry.shared.length ? entry.shared.slice(0, 3) : entry.sourceExample).map((evidence, index) => <div className="relation-proof" key={`${contextKey(evidence)}-${index}`}><blockquote>{evidence.sourceSentence || evidence.context}</blockquote><p className="item-source">{evidence.sourceTitle || t('未命名来源', 'Untitled source')}{evidence.pageNumber ? ` · ${t('页码', 'Page')} ${evidence.pageNumber}` : ''}</p><button className="relation-source-link" onClick={() => { void returnToSource(evidence).catch(() => setNotice(t('打开原文失败，请重试。', 'Could not open the source. Please retry.'))); }}>{t('回到原文 ↗', 'Open source ↗')}</button></div>)}</details></li>)}</ul> : <p className="related-empty">{t('暂未找到有依据的相关词。收藏更多词语与原句后，再来看看。', 'No evidence-backed connections yet. Save more words and sentences, then check again.')}</p>}{related.length > 5 && <p className="related-caption">{t('先展示关联最强的 5 个词条。', 'Showing the 5 strongest connections.')}</p>}</section>}
          <div className="language-badges">{[...new Set(item.contexts.map(savedLanguage))].filter((language) => language !== 'unknown').map((language) => <span key={language}>{language === 'en' ? 'EN' : '中'}</span>)}</div>
          {item.contexts.length > 1 && <p className="context-count">{t('已保存语境', 'Saved contexts')} · {new Set(item.contexts.map(contextKey)).size}</p>}<SavedVariants contexts={item.contexts} kind={kind} t={t} preferredLanguage={preferences.explanationLanguage} onReturn={openSource} onDelete={(entry) => { void removeContext(entry); }} /><div className="detail-actions"><button onClick={(event) => { const accordion = event.currentTarget.closest('details'); if (accordion) { accordion.open = false; accordion.querySelector('summary')?.focus(); } }}>{t('收起', 'Collapse')}</button><button className="quiet-danger" onClick={() => { void removeTerm(item); }}>{kind === 'vocabulary' ? t('删除整个词条', 'Delete this word') : t('删除整组摘录', 'Delete this group')}</button></div></div>
      </details>
      {kind === 'vocabulary' && <><button className="item-more" aria-label={`${item.lemma || item.selectedText} ${t('的更多操作', 'actions')}`} popoverTarget={`item-menu-${view}-${item.id}`} onClick={(event) => { const menu = event.currentTarget.nextElementSibling as HTMLElement; const rect = event.currentTarget.getBoundingClientRect(); menu.style.left = `${Math.max(12, Math.min(rect.right - 208, window.innerWidth - 220))}px`; menu.style.top = `${Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - 236))}px`; }}>···</button><div id={`item-menu-${view}-${item.id}`} className="item-menu" popover="auto" role="group" aria-label={`${item.lemma || item.selectedText} ${t('的学习状态', 'learning status')}`}><p>{t('学习状态 · 手动管理', 'Learning status · Manual')}</p>{(Object.entries(statusLabels) as [LearningStatus, string][]).map(([value, label]) => <button key={value} aria-pressed={(item.status ?? 'new') === value} onClick={(event) => { event.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover(); void updateStatus(item, value); }}>{t('标记为', 'Mark as ')}{label}</button>)}</div></>}
    </article>) : <div className="collection-empty"><span aria-hidden="true">{kind === 'vocabulary' ? 'Aa' : '❝'}</span><h3>{hasFilter ? t("没有匹配的收藏", "No matching favorites") : kind === 'vocabulary' ? t("还没有收藏的词语", "No vocabulary yet") : t("还没有收藏的摘录", "No excerpts yet")}</h3><p>{hasFilter ? t("试试其他关键词，或清除筛选查看全部。", "Try other keywords or clear the filters.") : kind === 'vocabulary' ? t("阅读时选中单词或短语，理解后加入收藏。", "Select a word or phrase while reading, then save it.") : t("阅读时选中句子或段落，把值得重读的话留在这里。", "Save sentences and paragraphs worth reading again.")}</p>{hasFilter ? <button className="empty-action" onClick={() => { setQuery(''); setStatus('all'); }}>{t('清除筛选', 'Clear filters')}</button> : view === 'library' && <button className="empty-action" onClick={() => go('reading')}>{t('去阅读', 'Go read')}</button>}</div>}</div>
    {(view === 'reading' || view === 'library') && filtered.length > 0 && <details className="export-menu"><summary>{t('导出当前列表', 'Export list')} · {filtered.length}</summary><div className="export-menu-items"><button onClick={() => exportItems('json')}>JSON</button><button onClick={() => exportItems('csv')}>CSV</button><button onClick={() => exportItems('anki')}>{t('Anki', 'Anki')}</button></div></details>}
  </>;

  return <div lang={preferences.uiLanguage} data-view={settingsOpen ? 'settings' : view} className={`workbench ${navOpen ? '' : 'nav-collapsed'} ${sideOpen ? '' : 'side-collapsed'} ${view === 'reading' && !settingsOpen ? '' : 'no-sidebar'}`}>
    <input ref={input} type="file" accept="application/pdf,.pdf,application/epub+zip,.epub" onChange={chooseFile} hidden />
    <input ref={backupInput} type="file" accept="application/json,.json" aria-label={t('选择收藏备份文件', 'Choose collection backup')} onChange={(event) => { void chooseBackup(event); }} disabled={restoreBusy} hidden />
    <aside className="navigation"><button className="brand" aria-label={t("返回阅读", "Back to reading")} onClick={() => go('reading')}><span className="brand-mark" aria-hidden="true">◧</span><span className="brand-label">AI Context Reader<small>AI READING WORKSPACE</small></span></button><nav aria-label={t("主导航", "Main navigation")}><button aria-label={t("阅读", "Reading")} aria-current={!settingsOpen && view === 'reading' ? 'page' : undefined} onClick={() => go('reading')}><span aria-hidden="true">▤</span><span className="nav-label">{t('阅读', 'Reading')}</span></button><button aria-label={t("我的收藏", "My favorites")} aria-current={!settingsOpen && view === 'library' ? 'page' : undefined} onClick={() => go('library')}><span aria-hidden="true">▣</span><span className="nav-label">{t('我的收藏', 'My favorites')}</span></button><button aria-label={t("阅读历史", "History")} aria-current={!settingsOpen && view === 'history' ? 'page' : undefined} onClick={() => go('history')}><span aria-hidden="true">◷</span><span className="nav-label">{t('阅读历史', 'History')}</span></button><button aria-label={t("复习", "Review")} aria-current={!settingsOpen && view === 'review' ? 'page' : undefined} onClick={() => go('review')}><span aria-hidden="true">↻</span><span className="nav-label">{t('复习', 'Review')}</span>{reviewData.due.length > 0 && <span className="nav-count">{reviewData.due.length}</span>}</button><button ref={settingsButton} aria-label={t("设置", "Settings")} aria-current={settingsOpen ? 'page' : undefined} onClick={() => { setPick(undefined); setNotice(''); setSettingsOpen(true); }}><span aria-hidden="true">⚙</span><span className="nav-label">{t('设置', 'Settings')}</span></button></nav><div className="nav-bottom"><p>{t('理解一个词，读懂更大的世界。', 'Understand a word. Discover a wider world.')}</p><span>{t('文件与收藏保存在本机', 'Files and favorites stay local')}</span></div><button className="nav-collapse" aria-label={navOpen ? t("收起导航", "Collapse navigation") : t("展开导航", "Expand navigation")} onClick={() => setNavOpen(!navOpen)}>{navOpen ? '‹' : '›'}</button></aside>
    <main className="workspace-main">
      <header className="workspace-toolbar"><div className="toolbar-inner"><div><h1 title={!settingsOpen && view === 'reading' ? document?.name : undefined}>{settingsOpen ? t("设置", "Settings") : view === 'library' ? kind === 'vocabulary' ? t("我的生词库", "My vocabulary") : t("我的摘录", "My excerpts") : view === 'history' ? t("阅读历史", "History") : view === 'review' ? t("复习", "Review") : document?.name ?? t("阅读，从这里开始", "Start reading here")}</h1>{!settingsOpen && view === 'library' && <p className="toolbar-subtitle">{t('点击卡片展开，回看当时的理解。', 'Expand a card to revisit its context.')}</p>}</div>{!settingsOpen && <div className="toolbar-actions">{view === 'reading' && <><button onClick={() => input.current?.click()} disabled={busy}>{t('＋ 打开文档', '＋ Open document')}</button><button aria-label={sideOpen ? t("收起收藏栏", "Hide library") : t("展开收藏栏", "Show library")} onClick={() => setSideOpen(!sideOpen)}>☷</button></>}{view === 'library' && <><button ref={backupButton} popoverTarget="backup-menu" disabled={restoreBusy} onClick={(event) => { const menu = window.document.getElementById('backup-menu')!; const rect = event.currentTarget.getBoundingClientRect(); menu.style.left = `${Math.max(12, Math.min(rect.right - 280, innerWidth - 292))}px`; menu.style.top = `${Math.max(12, Math.min(rect.bottom + 8, innerHeight - 220))}px`; }}>{t('备份与恢复', 'Backup and restore')}</button><div className="item-menu backup-menu" id="backup-menu" popover="auto" role="group" aria-label={t('备份与恢复菜单', 'Backup and restore menu')}><button disabled={!items.length || restoreBusy} onClick={(event) => { event.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover(); downloadItems(items, `ai-context-reader-backup-${new Date().toISOString().slice(0, 10)}.json`); }}>{t('备份全部收藏', 'Back up all favorites')}</button><button disabled={restoreBusy} onClick={(event) => { event.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover(); backupInput.current?.click(); }}>{t('恢复备份…', 'Restore backup…')}</button><p>{t('仅收藏与原句，不含 API Key 或 PDF 文件。', 'Favorites and sentences only; no API keys or PDF files.')}</p></div></>}{view === 'library' && scopedItems.some((item) => collectionKind(item) === kind) && <button onClick={() => exportItems('json')} disabled={!filtered.length}>{t('导出当前列表', 'Export list')} · {filtered.length}</button>}</div>}</div></header>
      {notice && <div className="workspace-notice" role="alert"><span>{notice}</span><button aria-label={t("关闭提示", "Dismiss notice")} onClick={() => setNotice('')}>×</button></div>}
      <div className="workspace-content" hidden={settingsOpen}>
      {busy && <div className="workspace-busy" role="status">{t('正在打开文档…', 'Opening document…')}</div>}
      {view === 'reading' && <>
        {pdf && document && <div className="pdf-toolbar"><div className="page-control"><button aria-label={t("上一页", "Previous page")} disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>‹</button><form onSubmit={(event) => { event.preventDefault(); const data = new FormData(event.currentTarget); setPage(clampPage(Number(data.get('page')), pdf.numPages)); }}><input key={page} name="page" aria-label={t("页码", "Page")} type="number" min="1" max={pdf.numPages} defaultValue={page} onBlur={(event) => setPage(clampPage(Number(event.target.value), pdf.numPages))} /><span>/ {pdf.numPages}</span></form><button aria-label={t("下一页", "Next page")} disabled={page >= pdf.numPages} onClick={() => setPage((value) => value + 1)}>›</button></div><select aria-label={t("缩放", "Zoom")} value={zoom} onChange={(event) => setZoom(event.target.value)}><option value="fit">{t('适应宽度', 'Fit width')}</option><option value="page">{t('适合页面', 'Fit page')}</option>{['0.75', '1', '1.25', '1.5', '2'].map((value) => <option key={value} value={value}>{Number(value) * 100}%</option>)}</select><PdfOutline items={outline} onJump={jumpToOutline} t={t} /><button className={`night-toggle${night ? ' active' : ''}`} aria-pressed={night} aria-label={t('夜间模式', 'Night mode')} onClick={() => setNight(!night)}>☾</button><span className="local-note">{t('本地 PDF · ←/→ 翻页 · 双击单词或拖选文字', 'Local PDF · ←/→ pages · Double-click a word or select text')}</span></div>}
        {epub && document && <div className="pdf-toolbar epub-toolbar"><div className="page-control"><button aria-label={t("上一章", "Previous chapter")} disabled={page <= 1} onClick={() => setPage((value) => clampPage(value - 1, pageCount))}>‹</button><select aria-label={t("章节", "Chapter")} value={page} onChange={(event) => setPage(Number(event.target.value))}>{epub.chapters.map((entry, index) => <option key={entry.id} value={index + 1}>{index + 1}. {entry.title}</option>)}</select><button aria-label={t("下一章", "Next chapter")} disabled={page >= pageCount} onClick={() => setPage((value) => clampPage(value + 1, pageCount))}>›</button></div><div className="epub-font-controls"><button aria-label={t("缩小字号", "Decrease font size")} onClick={() => setZoom(String(Math.max(70, epubFont - 10)))}>A−</button><span>{epubFont}%</span><button aria-label={t("放大字号", "Increase font size")} onClick={() => setZoom(String(Math.min(180, epubFont + 10)))}>A＋</button></div><button className={`night-toggle${night ? ' active' : ''}`} aria-pressed={night} aria-label={t('夜间模式', 'Night mode')} onClick={() => setNight(!night)}>☾</button><span className="local-note">{t('本地 EPUB · ←/→ 章节 · 双击或拖选文字', 'Local EPUB · ←/→ chapters · Select text')}</span></div>}
        <div className={`reading-viewport${night ? ' night' : ''}${fitPageMode ? ' fit-page' : ''}`} ref={viewport} onDragOver={(event) => event.preventDefault()} onDrop={drop}>
          {pdf && document ? <PdfPage active={!settingsOpen} pdf={pdf} pageNumber={page} width={width} height={height} zoom={zoom} onSelect={capture} onError={setNotice} language={preferences.uiLanguage} highlight={sourceFocus?.item.documentId === document.id && (sourceFocus.item.pageNumber ?? 1) === page ? sourceFocus : undefined} onLocated={(found) => setNotice(found ? t('已定位并高亮原句。', 'Original sentence located and highlighted.') : t('已返回原页，但无法唯一定位原句。', 'Returned to the page, but the original sentence could not be located uniquely.'))} /> : chapter && document ? <EpubPage chapter={chapter} fontSize={epubFont} onSelect={capture} /> : <div className="reading-empty"><span className="empty-book" aria-hidden="true">▤</span><p className="empty-eyebrow">READ. UNDERSTAND. REMEMBER.</p><h2>{t('把阅读，变成理解。', 'Read for understanding.')}</h2><p>{t('打开一份 PDF 或 EPUB，选中不懂的词。释义联系上下文，值得记住的内容留在身边。', 'Open a PDF or EPUB and select unfamiliar words. Understand them in context and save what matters.')}</p><button className="primary-button" onClick={() => input.current?.click()} disabled={busy}>{t('选择本地文档', 'Choose local document')}</button><span className="drop-hint">{t('也可以把文件拖到这里 · 支持 PDF 与 EPUB', 'Or drop a file here · PDF and EPUB supported')}</span><div className="onboarding-steps"><p>{t('第一次使用？三步开始', 'First time? Three steps')}</p><ol><li>{t('配置 AI 服务商与密钥', 'Connect an AI provider')}</li><li>{t('打开 PDF/EPUB，或在任意网页选中文字', 'Open a PDF/EPUB, or select text on any page')}</li><li>{t('保存生词或摘录，随时回看', 'Save words or excerpts to revisit')}</li></ol><button className="onboarding-cta" onClick={() => setSettingsOpen(true)}>{t('配置 AI 模型', 'Configure AI')}</button></div>{history[0] && <button className="continue-button" onClick={() => { void reopen(history[0]!); }}>{t('继续阅读：', 'Continue: ')}{history[0].name} · {history[0].kind === 'epub' ? t('章节', 'Chapter') : t('页码', 'Page')} {history[0].currentPage} →</button>}</div>}
        </div>
      </>}
      {view === 'review' && <ReviewPage key={reviewSession} due={reviewData.due} dueCount={reviewData.dueCount} dueTotal={reviewData.dueTotal} newCount={reviewData.newCount} newTotal={reviewData.freshTotal} language={preferences.uiLanguage} t={t} onRate={rateReview} onUndo={undoReview} onOpen={openSource} onGoLibrary={() => go('library')} onRestart={() => setReviewSession((value) => value + 1)} />}
      {view === 'library' && <section className="library-page">{pendingRestore && restorePlan && <section className="restore-preview" ref={restorePreview} tabIndex={-1} aria-labelledby="restore-heading" onKeyDown={(event) => { if (event.key === 'Escape' && !restoreBusy) cancelRestore(); }}><h2 id="restore-heading">{t('恢复备份预览', 'Restore preview')}</h2><p className="restore-filename">{pendingRestore.name}</p><p>{t(`备份包含 ${pendingRestore.items.length} 条语境，预计新增 ${restorePlan.additions.length} 条、跳过 ${restorePlan.skipped} 条重复内容。`, `The backup contains ${pendingRestore.items.length} contexts: ${restorePlan.additions.length} expected additions, ${restorePlan.skipped} duplicates.`)}</p><p>{t('只合并新增语境，不覆盖已有收藏和学习状态。不恢复 API Key、阅读设置或原 PDF 文件；本机缺少的 PDF 需要重新打开。', 'Adds new contexts without replacing favorites or learning states. API keys, settings and PDF files are not restored. Reopen missing PDFs locally.')}</p><div className="restore-actions"><button className="primary-button" disabled={restoreBusy} onClick={() => { void confirmRestore(); }}>{restoreBusy ? t('正在恢复…', 'Restoring…') : t('确认恢复', 'Confirm restore')}</button><button disabled={restoreBusy} onClick={cancelRestore}>{t('取消，不恢复', 'Cancel restore')}</button></div></section>}{collection}</section>}
      {view === 'history' && <section className="history-page"><p className="page-intro">{t('你的文件和历史只留在这台设备上。关闭历史不会删除已有记录或收藏。', 'Files and history stay on this device. Turning history off does not delete existing records or favorites.')}</p><h2>{t('本地文档', 'Local documents')}</h2><p className="page-intro">{preferences.saveReadingProgress ? t('正在保存阅读进度。', 'Reading progress is enabled.') : t('阅读进度保存已关闭；新打开文件只在当前页面保留。', 'Progress saving is off. Newly opened files stay in this tab only.')}</p>{history.length ? history.map((entry) => <div className="history-row" key={entry.id}><button className="history-item" onClick={() => { void reopen(entry); }}><span className="history-icon" aria-hidden="true">▤</span><div><h2>{entry.name}</h2><p>{entry.kind === 'epub' ? t('章节', 'Chapter') : t('页码', 'Page')} {entry.currentPage} / {entry.pageCount} · {new Date(entry.lastOpenedAt).toLocaleDateString(preferences.uiLanguage)}</p></div><span>{t('继续阅读 →', 'Continue reading →')}</span></button><button className="history-delete" onClick={() => { void removeDocument(entry); }}>{t('删除', 'Delete')}</button></div>) : <div className="history-empty">{t('还没有已保存的文档阅读记录。', 'No saved document history yet.')}</div>}<div className="section-heading"><h2>{t('查询历史', 'Query history')}</h2>{queries.length > 0 && <button className="quiet-danger" onClick={() => { void removeQueryHistory(); }}>{t('清空查询历史', 'Clear history')}</button>}</div><p className="page-intro">{preferences.saveQueryHistory ? t('仅记录成功查询，最多保留最近 200 条。', 'Only successful queries are saved, up to 200 recent entries.') : t('查询历史保存已关闭。主动收藏不受影响。', 'Query history is off. Favorites are unaffected.')}</p>{queries.length ? queries.map((entry) => <article className="history-item" key={entry.id}><div><h2>{entry.text}</h2><p>{entry.sourceTitle}{entry.pageNumber ? ` · ${t('页码', 'Page')} ${entry.pageNumber}` : ''} · {new Date(entry.createdAt).toLocaleString(preferences.uiLanguage)}</p><p>{entry.sourceUrl}</p></div></article>) : <div className="history-empty">{t('没有查询历史。', 'No query history.')}</div>}</section>}
      </div>
      {settingsOpen && <div className="settings-page"><Suspense fallback={<p className="settings-loading" role="status">{t('正在加载设置…', 'Loading settings…')}</p>}><SettingsForm onSaved={(savedPreferences) => { returnFromSettings(); setNotice(uiText(savedPreferences.uiLanguage)('设置已保存，后续取词将使用新设置。', 'Settings saved. New queries will use these preferences.')); }} onCancel={returnFromSettings} /></Suspense></div>}
    </main>
    {view === 'reading' && <aside className="collection-sidebar" hidden={settingsOpen || !sideOpen}><div className="reader-side-tabs" role="group" aria-label={t('阅读侧栏', 'Reading sidebar')}><button aria-pressed={sideTab === 'explanation'} onClick={() => setSideTab('explanation')}>{t('解释', 'Explanation')}</button><button aria-pressed={sideTab === 'library'} onClick={() => setSideTab('library')}>{t('生词库', 'Library')}</button></div><div className="explanation-panel" hidden={sideTab !== 'explanation'}>{explaining ? <ReaderCard key={JSON.stringify(explaining)} presentation="panel" selection={explaining} preferences={{ ...preferences, theme: night ? 'dark' : 'light' }} close={() => { setExplaining(undefined); setSideTab('library'); }} onSaved={() => { void refreshLibrary().catch(() => setNotice(t('更新收藏列表失败，请刷新。', 'Could not refresh the library. Please reload.'))); }} /> : <div className="explanation-empty"><span aria-hidden="true">Aa</span><h2>{t('在原文中选词，理解它。', 'Select text to understand it.')}</h2><p>{t('双击单词直接解释；拖选后点击“解释”。仅复制不会发起查询。', 'Double-click a word, or select text and choose Explain. Copying alone sends no query.')}</p></div>}</div><div className="sidebar-library" hidden={sideTab !== 'library'}><header><h2>{kind === 'vocabulary' ? t('我的生词库', 'My vocabulary') : t('我的摘录', 'My excerpts')}</h2><p>{t('点击卡片展开详情', 'Expand a card for details')}</p></header>{collection}</div></aside>}
    {pick && view === 'reading' && <SelectionReader key={`${pick.text}\n${pick.sourcePosition}\n${pick.pageNumber}\n${pick.immediate}\n${pick.confirmed}`} selection={pick} anchor={pick.anchor} immediate={pick.immediate} confirmed={pick.confirmed} preferences={{ ...preferences, theme: night ? 'dark' : 'light' }} close={() => setPick(undefined)} onExplain={() => explain(pick)} />}
  </div>;
}
