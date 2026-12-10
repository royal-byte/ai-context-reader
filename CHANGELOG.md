# Changelog

## 0.10.1 — 2026-12-10

- Sync the PDF/EPUB side-panel theme with the Workbench light/night toggle instead of the OS color scheme.
- Add full dark-mode support for the web Article Vocabulary drawer and toggle button, and fix dark-mode text contrast in Ask AI answers.
- Raise Ask AI follow-up output token budget to 1024 (with thinking disabled on non-reasoning providers) to prevent mid-reply truncation.
- Remove redundant sentence translations from word/phrase cards and replace the duplicate examples chip with **Common collocations** (`常见搭配`).

## 0.10.0 — 2026-12-10

- Stream contextual explanations incrementally over SSE through a dedicated background port, with seamless fallback for non-streaming servers and immediate cancellation when the card closes.
- Add Living Vocabulary: subtle dotted-amber highlights for unmastered saved words across web pages via the CSS Custom Highlight API (zero DOM mutation), plus an instant 0 ms hover card with the saved meaning, personal note, source sentence, in-the-wild SM-2 review (我认出了 ✓), and 查当前语境.
- Add 1-click Ask AI follow-ups inside the reading card (英文近义词 / 英文日常例句 quick chips plus a custom question input), anchored to the exact selection.
- Prioritize contextual meaning first on the card, keeping local dictionary standard senses below it; keep selected-form fidelity and bilingual Chinese/English explanation switching.
- Polish the card UI: SVG speaker button with contextual pronunciation, centered `+` save icon, draggable header, smarter popup placement around the selection, collapsible notes, and a refined dark-forest theme (Auto / Light / Dark).
- Add the OpenCode Go provider preset alongside OpenAI, DeepSeek, GLM, OpenRouter and MiniMax; keys stay local, direct BYOK with no backend and no telemetry.
- Validate with 387 automated tests, TypeScript checks and extension ZIP packaging. No database schema upgrade.

## 0.9.3 — 2026-10-25

- Keep the original selected word form in the reading-card title and pronunciation button; show a different lemma as secondary text.
- Look up the selected form first. Only use a model-confirmed lemma fallback with a compatible contextual part of speech; never borrow the lemma's pronunciation for an inflected form.
- Ask both explanation languages for selected-form IPA and contextual lexical headwords. Distinguish lexical adjectives/nouns such as exhausting and building from verb inflections such as went and running.
- Preserve optional derivational baseForm metadata in favorites, backups and CSV exports; show the original form in saved-context details. Base forms never determine favorite grouping. Existing favorites remain unchanged.
- Invalidate previous explanation caches so older lemma-pronunciation results are not reused. No new dependencies or database schema upgrade.
- Validate with 333 automated tests, TypeScript checks and extension ZIP packaging.

## 0.9.2 — 2026-10-25

- Fix document page keys when an explanation or selection prompt is open; editable fields and modified shortcuts remain protected. Covered by a Workbench interaction regression test.
- Reconstruct PDF reading order from text geometry for common single- and double-column layouts; isolate headings and page margins.
- Join dictionary-confirmed words split across lines, preserve real compounds, and complete clearly interrupted sentences from an adjacent page.
- Share coordinate-aware text mapping across double-click, drag selection and keyboard capture; retain selection and viewport center after zoom.
- Save optional PDF quote anchors and highlight the sentence and selected word on return; refuse ambiguous legacy matches.
- Preserve existing favorites and backups without another database schema upgrade. No new dependencies or permissions.
- Validate with 323 tests, TypeScript checks, extension build and ZIP packaging, plus real PDF.js selection, zoom and source-return checks.

## 0.9.0 — 2026-10-25 — included in 0.9.2

- Complete English explanation mode with separate prompts and language-aware validation.
- Add ECDICT English definitions for 19,761/20,000 words; keep the existing four data columns compatible.
- Add shared meaning bridges, transfer collocations, confidence-based expression detection and word-only override.
- Add per-card language switching with cancellation and stale-response protection; cache includes language and expression policy.
- Hide source text/provenance on reading cards and the article drawer; retain saved-context source navigation and export data.
- Add language-separated saved variants, one library entry per canonical term, language filters, detail tabs and responsive comparison.
- Share vocabulary review schedules across language variants. Direct phrase lookup and expression detection share a canonical term.
- Upgrade IndexedDB v5 to v6 transactionally, retaining IDs, notes and review data; historical language defaults to unknown, never inferred from preferences.
- Preserve distinct historical collision records through backup/restore. Export language, bridge and expression fields.
