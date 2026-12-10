import type { VocabHighlightEntry } from './db';

export type { VocabHighlightEntry };

export type VocabTextMatch = { start: number; end: number; entry: VocabHighlightEntry };

export type VocabHighlightHandle = {
  count: number;
  findAtPoint(x: number, y: number): { entry: VocabHighlightEntry; rect: DOMRect } | null;
  dispose(): void;
};

const MAX_TEXT_NODES = 4_000;
const MAX_RANGES = 400;
const HIGHLIGHT_NAME = 'acr-vocab';
const STYLE_ID = 'acr-vocab-highlight-style';
const HIGHLIGHT_CSS = '::highlight(acr-vocab) { text-decoration: underline dotted rgba(180, 120, 40, 0.72); text-underline-offset: 3px; text-decoration-thickness: 2px; background-color: rgba(217, 155, 48, 0.10); }';
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'CODE', 'PRE', 'SVG', 'MATH', 'CANVAS']);

function normalizeForm(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function derivedForms(word: string): string[] {
  if (word.length < 4 || !/^[a-z][a-z'-]*$/.test(word)) return [];
  const forms = new Set<string>([`${word}s`, `${word}es`, `${word}ed`, `${word}ing`]);
  if (word.endsWith('y')) forms.add(`${word.slice(0, -1)}ies`);
  if (word.endsWith('e')) {
    forms.add(`${word.slice(0, -1)}ing`);
    forms.add(`${word.slice(0, -1)}ed`);
    forms.add(`${word}d`);
  }
  return [...forms];
}

/**
 * Map every exact saved form first, then add regular inflections. Running
 * exact forms in a separate first pass means a stored form always wins over
 * another entry's derived inflection.
 */
export function buildVocabLookup(entries: VocabHighlightEntry[]): Map<string, VocabHighlightEntry> {
  const lookup = new Map<string, VocabHighlightEntry>();
  for (const entry of entries) {
    for (const form of [entry.word, ...(entry.forms ?? [])]) {
      const normalized = normalizeForm(form);
      if (normalized && !lookup.has(normalized)) lookup.set(normalized, entry);
    }
  }
  for (const entry of entries) {
    const bases = new Set<string>();
    for (const form of [entry.word, ...(entry.forms ?? [])]) {
      const normalized = normalizeForm(form);
      if (normalized) bases.add(normalized);
    }
    for (const base of bases) {
      for (const derived of derivedForms(base)) {
        if (!lookup.has(derived)) lookup.set(derived, entry);
      }
    }
  }
  return lookup;
}

export function findVocabMatchesInText(text: string, lookup: Map<string, VocabHighlightEntry>): VocabTextMatch[] {
  const matches: VocabTextMatch[] = [];
  for (const match of text.matchAll(/[A-Za-z][A-Za-z'-]{1,}/g)) {
    const token = match[0];
    const entry = lookup.get(token.toLowerCase());
    if (entry) matches.push({ start: match.index, end: match.index + token.length, entry });
  }
  return matches;
}

function isSkippedTextNode(node: Text): boolean {
  let element: Element | null = node.parentElement;
  while (element) {
    if (SKIP_TAGS.has(element.tagName)) return true;
    if (element instanceof HTMLElement && element.isContentEditable) return true;
    const contentEditable = element.getAttribute?.('contenteditable');
    if (contentEditable !== null && contentEditable !== undefined && contentEditable.toLowerCase() !== 'false') return true;
    element = element.parentElement;
  }
  return false;
}

type CssHighlightRegistry = {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
};
type HighlightConstructor = new (...ranges: Range[]) => unknown;

function cssHighlightRegistry(): CssHighlightRegistry | undefined {
  const css = (globalThis as { CSS?: { highlights?: CssHighlightRegistry } }).CSS;
  return css?.highlights;
}

function highlightConstructor(): HighlightConstructor | undefined {
  return (globalThis as { Highlight?: HighlightConstructor }).Highlight;
}

/**
 * Highlight saved vocabulary with the CSS Custom Highlight API. Host DOM
 * nodes are never mutated: only Ranges are registered and one style element
 * is added to <head> (removed on dispose). Work is capped so a huge page
 * stays well within a few milliseconds of main-thread time.
 */
export function highlightDocumentVocab(doc: Document, entries: VocabHighlightEntry[]): VocabHighlightHandle {
  const stored: Array<{ range: Range; entry: VocabHighlightEntry }> = [];
  let disposed = false;
  let styleElement: HTMLStyleElement | null = null;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stored.length = 0;
    try { cssHighlightRegistry()?.delete(HIGHLIGHT_NAME); } catch { /* Highlight API unavailable. */ }
    try { styleElement?.remove(); } catch { /* Document already gone. */ }
    styleElement = null;
  };

  if (!doc.body || !entries.length) {
    return { count: 0, findAtPoint: () => null, dispose };
  }

  const lookup = buildVocabLookup(entries);
  if (!lookup.size) return { count: 0, findAtPoint: () => null, dispose };

  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  let visited = 0;
  while (visited < MAX_TEXT_NODES && stored.length < MAX_RANGES) {
    const node = walker.nextNode() as Text | null;
    if (!node) break;
    visited += 1;
    const text = node.data;
    if (!text.trim() || isSkippedTextNode(node)) continue;
    for (const match of findVocabMatchesInText(text, lookup)) {
      if (stored.length >= MAX_RANGES) break;
      const range = doc.createRange();
      range.setStart(node, match.start);
      range.setEnd(node, match.end);
      stored.push({ range, entry: match.entry });
    }
  }

  const ranges = stored.map(({ range }) => range);
  const registry = cssHighlightRegistry();
  const HighlightCtor = highlightConstructor();
  if (registry && typeof registry.set === 'function' && HighlightCtor) {
    try { registry.set(HIGHLIGHT_NAME, new HighlightCtor(...ranges)); } catch { /* Custom Highlight API unavailable. */ }
  }

  const head = doc.head;
  if (head) {
    const existing = doc.getElementById(STYLE_ID) as HTMLStyleElement | null;
    if (existing) {
      styleElement = existing;
    } else {
      styleElement = doc.createElement('style');
      styleElement.id = STYLE_ID;
      styleElement.textContent = HIGHLIGHT_CSS;
      head.append(styleElement);
    }
  }

  return {
    count: stored.length,
    findAtPoint(x: number, y: number) {
      if (disposed) return null;
      for (const { range, entry } of stored) {
        let rect: DOMRect;
        try { rect = range.getBoundingClientRect(); } catch { continue; }
        if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
          return { entry, rect };
        }
      }
      return null;
    },
    dispose
  };
}
