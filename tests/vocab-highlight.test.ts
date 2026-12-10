// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { buildVocabLookup, findVocabMatchesInText, highlightDocumentVocab, type VocabHighlightHandle } from '../src/vocab-highlight';
import type { VocabHighlightEntry } from '../src/db';

const undermine: VocabHighlightEntry = {
  termKey: 'term-undermine',
  word: 'undermine',
  forms: ['undermine'],
  translation: '削弱',
  status: 'new'
};

afterEach(() => {
  vi.restoreAllMocks();
  delete (Range.prototype as unknown as Record<string, unknown>).getBoundingClientRect;
  document.body.innerHTML = '';
  document.head.querySelector('#acr-vocab-highlight-style')?.remove();
});

it('builds exact and regular inflection lookup entries', () => {
  const lookup = buildVocabLookup([undermine]);
  expect(lookup.get('undermine')).toBe(undermine);
  expect(lookup.get('undermines')).toBe(undermine);
  expect(lookup.get('undermined')).toBe(undermine);
  expect(lookup.get('undermining')).toBe(undermine);
});

it('prioritizes an exact stored form over another entry inflection', () => {
  const undermined: VocabHighlightEntry = {
    termKey: 'term-undermined',
    word: 'undermined',
    forms: ['undermined'],
    translation: '已被削弱',
    status: 'reviewing'
  };
  const lookup = buildVocabLookup([undermine, undermined]);
  expect(lookup.get('undermined')).toBe(undermined);
  expect(lookup.get('undermines')).toBe(undermine);
});

it('derives y-to-ies and e-dropping inflections only for longer words', () => {
  const carry: VocabHighlightEntry = { termKey: 'term-carry', word: 'carry', forms: ['carry'], translation: '携带', status: 'new' };
  const create: VocabHighlightEntry = { termKey: 'term-create', word: 'create', forms: ['create'], translation: '创造', status: 'new' };
  const go: VocabHighlightEntry = { termKey: 'term-go', word: 'go', forms: ['go'], translation: '去', status: 'new' };
  const lookup = buildVocabLookup([carry, create, go]);
  expect(lookup.get('carries')).toBe(carry);
  expect(lookup.get('creating')).toBe(create);
  expect(lookup.get('created')).toBe(create);
  expect(lookup.get('gos')).toBeUndefined();
});

it('finds whole-word matches without matching substrings inside larger words', () => {
  const lookup = buildVocabLookup([undermine]);
  const text = 'Undermined hopes undermine underminers and xundermine.';
  const matches = findVocabMatchesInText(text, lookup);
  expect(matches.map(({ start, end }) => text.slice(start, end))).toEqual(['Undermined', 'undermine']);
  expect(matches[0]).toMatchObject({ start: 0, end: 10, entry: undermine });
  expect(matches[1]?.start).toBe(text.indexOf(' undermine ') + 1);
});

it('highlights document text while skipping script, code, inputs and editable regions', () => {
  document.body.innerHTML = [
    '<p>Undermine trust.</p>',
    '<script>undermine in script</script>',
    '<code>undermine in code</code>',
    '<pre>undermine in pre</pre>',
    '<input value="undermine">',
    '<div contenteditable="true"><p>undermine in editor</p></div>',
    '<p>It was undermined here.</p>'
  ].join('');

  let handle: VocabHighlightHandle | undefined;
  try {
    handle = highlightDocumentVocab(document, [undermine]);
    expect(handle.count).toBe(2);
    expect(document.head.querySelector('#acr-vocab-highlight-style')?.textContent).toContain('::highlight(acr-vocab)');

    const rangePrototype = Range.prototype as unknown as Record<string, unknown>;
    rangePrototype.getBoundingClientRect = function (this: Range) {
      const text = this.toString().toLowerCase();
      if (text === 'undermined') return { left: 100, top: 10, right: 190, bottom: 30, width: 90, height: 20, x: 100, y: 10, toJSON: () => ({}) } as DOMRect;
      return { left: 10, top: 10, right: 90, bottom: 30, width: 80, height: 20, x: 10, y: 10, toJSON: () => ({}) } as DOMRect;
    };
    expect(handle.findAtPoint(50, 20)?.entry).toBe(undermine);
    expect(handle.findAtPoint(150, 20)?.rect.left).toBe(100);
    expect(handle.findAtPoint(500, 200)).toBeNull();

    handle.dispose();
    expect(document.head.querySelector('#acr-vocab-highlight-style')).toBeNull();
    expect(handle.findAtPoint(50, 20)).toBeNull();
    expect(() => handle!.dispose()).not.toThrow();
  } finally {
    handle?.dispose();
  }
});

it('caps highlighted ranges on huge pages', () => {
  document.body.innerHTML = Array.from({ length: 5_000 }, () => '<p>undermine</p>').join('');
  let handle: VocabHighlightHandle | undefined;
  try {
    handle = highlightDocumentVocab(document, [undermine]);
    expect(handle.count).toBe(400);
  } finally {
    handle?.dispose();
  }
  expect(document.head.querySelector('#acr-vocab-highlight-style')).toBeNull();
});
