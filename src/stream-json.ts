import type { Explanation } from './types';

const STRING_FIELDS = new Set([
  'mode',
  'translation',
  'definition',
  'explanation',
  'bridge',
  'sentenceTranslation',
  'partOfSpeech',
  'phonetic',
  'lemma',
  'usage'
]);

const ARRAY_FIELDS = new Set(['examples', 'transfer', 'structure', 'keyPoints']);

type StringScan = { value: string; next: number; closed: boolean };

function scanString(input: string, start: number): StringScan {
  // input[start] is the opening quote.
  let value = '';
  let i = start + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '"') return { value, next: i + 1, closed: true };
    if (ch === '\\') {
      const esc = input[i + 1];
      if (esc === undefined) break; // trailing backslash: drop it until more arrives
      switch (esc) {
        case 'n': value += '\n'; i += 2; break;
        case 'r': value += '\r'; i += 2; break;
        case 't': value += '\t'; i += 2; break;
        case 'b': value += '\b'; i += 2; break;
        case 'f': value += '\f'; i += 2; break;
        case '"': value += '"'; i += 2; break;
        case '\\': value += '\\'; i += 2; break;
        case '/': value += '/'; i += 2; break;
        case 'u': {
          const hex = input.slice(i + 2, i + 6);
          if (hex.length < 4) { i = input.length; break; } // incomplete escape at end of stream
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            value += String.fromCharCode(Number.parseInt(hex, 16));
            i += 6;
          } else {
            value += 'u';
            i += 2;
          }
          break;
        }
        default: value += esc; i += 2; break;
      }
      continue;
    }
    value += ch;
    i += 1;
  }
  return { value, next: i, closed: false };
}

function skipWhitespace(input: string, i: number): number {
  while (i < input.length && /\s/.test(input[i]!)) i += 1;
  return i;
}

/** Skip a balanced {...} or [...] value starting at i, respecting strings. Returns index just past it (or EOF). */
function skipComposite(input: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '"') {
      i = scanString(input, i).next;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return i;
}

function scanStringArray(input: string, start: number): { values: string[]; next: number; closed: boolean } {
  // input[start] is '['
  const values: string[] = [];
  let i = skipWhitespace(input, start + 1);
  if (input[i] === ']') return { values, next: i + 1, closed: true };
  while (i < input.length) {
    i = skipWhitespace(input, i);
    if (i >= input.length) break;
    if (input[i] === ']') return { values, next: i + 1, closed: true };
    if (input[i] === ',') { i += 1; continue; }
    if (input[i] === '"') {
      const scanned = scanString(input, i);
      if (!scanned.closed) return { values, next: scanned.next, closed: false };
      values.push(scanned.value);
      i = skipWhitespace(input, scanned.next);
      if (input[i] === ',') { i += 1; continue; }
      if (input[i] === ']') return { values, next: i + 1, closed: true };
      continue;
    }
    if (input[i] === '{' || input[i] === '[') {
      i = skipComposite(input, i);
      continue;
    }
    // number / literal element: skip to next delimiter
    while (i < input.length && !',]'.includes(input[i]!)) i += 1;
  }
  return { values, next: i, closed: false };
}

/**
 * Extract whatever Explanation fields are available from a possibly-truncated
 * JSON payload (e.g. text accumulated so far from an SSE stream). Never throws.
 */
export function parsePartialExplanation(raw: string): Partial<Explanation> {
  const result: Record<string, unknown> = {};
  try {
    if (typeof raw !== 'string' || !raw) return result as Partial<Explanation>;
    const start = raw.indexOf('{');
    if (start < 0) return result as Partial<Explanation>;
    let i = start + 1;
    while (i < raw.length) {
      i = skipWhitespace(raw, i);
      if (i >= raw.length) break;
      const ch = raw[i]!;
      if (ch === '}') break;
      if (ch === ',') { i += 1; continue; }
      if (ch !== '"') { i += 1; continue; }
      const keyScan = scanString(raw, i);
      if (!keyScan.closed) break;
      const key = keyScan.value;
      i = skipWhitespace(raw, keyScan.next);
      if (raw[i] !== ':') break;
      i = skipWhitespace(raw, i + 1);
      if (i >= raw.length) break;
      const valueCh = raw[i]!;
      if (valueCh === '"') {
        const scanned = scanString(raw, i);
        if (STRING_FIELDS.has(key)) result[key] = scanned.value;
        i = scanned.next;
        if (!scanned.closed) break;
        continue;
      }
      if (valueCh === '[') {
        const scanned = scanStringArray(raw, i);
        if (!scanned.closed) break;
        if (ARRAY_FIELDS.has(key)) result[key] = scanned.values;
        i = scanned.next;
        continue;
      }
      if (valueCh === '{') {
        i = skipComposite(raw, i);
        continue;
      }
      // number / boolean / null: skip to next delimiter
      while (i < raw.length && !',}'.includes(raw[i]!)) i += 1;
    }
  } catch {
    return result as Partial<Explanation>;
  }
  return result as Partial<Explanation>;
}

/**
 * Read an OpenAI-compatible SSE stream, accumulating choices[0].delta.content.
 * Calls onDelta(accumulated) whenever new content arrives.
 */
export async function readSseContent(
  body: ReadableStream<Uint8Array>,
  onDelta: (accumulated: string) => void
): Promise<{ content: string; finishReason?: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let accumulated = '';
  let finishReason: string | undefined;
  let stopped = false;

  const processLine = (rawLine: string) => {
    if (stopped) return;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line || line.startsWith(':')) return;
    if (!line.startsWith('data:')) return;
    let payload = line.slice(5);
    if (payload.startsWith(' ')) payload = payload.slice(1);
    const trimmed = payload.trim();
    if (trimmed === '[DONE]') { stopped = true; return; }
    if (!trimmed) return;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return; }
    const choice = (parsed as { choices?: Array<{ delta?: { content?: unknown }; finish_reason?: unknown }> } | null)?.choices?.[0];
    if (!choice) return;
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta?.content;
    if (typeof delta === 'string' && delta) {
      accumulated += delta;
      onDelta(accumulated);
    }
  };

  const drainLines = (flush: boolean) => {
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      processLine(line);
      if (stopped) { buffer = ''; break; }
    }
    if (flush && buffer && !stopped) {
      const line = buffer;
      buffer = '';
      processLine(line);
    }
  };

  try {
    for (;;) {
      if (stopped) break;
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength) {
        buffer += decoder.decode(value, { stream: true });
        drainLines(false);
      }
    }
    buffer += decoder.decode();
    drainLines(true);
  } finally {
    try { reader.releaseLock(); } catch { /* stream already released */ }
  }
  return { content: accumulated, finishReason };
}
