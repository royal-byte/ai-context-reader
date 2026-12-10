import { describe, expect, it, vi } from 'vitest';
import { parsePartialExplanation, readSseContent } from '../src/stream-json';

const streamFromChunks = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  }
});

const sseEvent = (content: string, finishReason?: string) => `data: ${JSON.stringify({ choices: [{ delta: { content }, ...(finishReason ? { finish_reason: finishReason } : {}) }] })}\n\n`;

describe('parsePartialExplanation', () => {
  it('extracts a Chinese string field mid-token', () => {
    expect(parsePartialExplanation('{"mode":"word","translation":"有韧')).toEqual({ mode: 'word', translation: '有韧' });
  });

  it('decodes escaped quotes and newline escapes while still streaming', () => {
    const raw = '{"explanation":"他说 \\"你好\\"\\n然后离开","translation":"say \\"hi';
    expect(parsePartialExplanation(raw)).toEqual({ explanation: '他说 "你好"\n然后离开', translation: 'say "hi' });
  });

  it('decodes \\uXXXX escapes and drops an incomplete escape at the end', () => {
    expect(parsePartialExplanation('{"translation":"\\u6709\\u97e7\\u6027"}')).toEqual({ translation: '有韧性' });
    expect(parsePartialExplanation('{"translation":"\\u67')).toEqual({ translation: '' });
    expect(parsePartialExplanation('{"translation":"abc\\')).toEqual({ translation: 'abc' });
  });

  it('strips a markdown fence and leading text before the object', () => {
    expect(parsePartialExplanation('```json\n{"mode":"word","translation":"有韧性的')).toEqual({ mode: 'word', translation: '有韧性的' });
    expect(parsePartialExplanation('```\n{"translation":"有韧性的')).toEqual({ translation: '有韧性的' });
    expect(parsePartialExplanation('Here is the result: {"translation":"有韧')).toEqual({ translation: '有韧' });
  });

  it('extracts completed arrays while later fields are still incomplete', () => {
    const raw = '{"mode":"sentence","translation":"这项策略可能削弱盈利能力。","structure":["主语：The strategy","谓语：could undermine"],"explanation":"这里强调逐渐';
    expect(parsePartialExplanation(raw)).toEqual({
      mode: 'sentence',
      translation: '这项策略可能削弱盈利能力。',
      structure: ['主语：The strategy', '谓语：could undermine'],
      explanation: '这里强调逐渐'
    });
    expect(parsePartialExplanation('{"examples":["A resilient system recovers.","Second example."],"translation":"有')).toEqual({
      examples: ['A resilient system recovers.', 'Second example.'],
      translation: '有'
    });
  });

  it('omits arrays whose closing bracket has not arrived yet', () => {
    const result = parsePartialExplanation('{"examples":["One example","Tw');
    expect(result.examples).toBeUndefined();
    expect(result).not.toHaveProperty('examples');
  });

  it('extracts all listed string fields', () => {
    const raw = '{"mode":"phrase","definition":"削弱盈利能力","translation":"新的会话","explanation":"整体解释","bridge":"一般义到语境义","sentenceTranslation":"整句翻译","partOfSpeech":"v.","phonetic":"/x/","lemma":"new session","usage":"用法说明';
    expect(parsePartialExplanation(raw)).toEqual({
      mode: 'phrase',
      definition: '削弱盈利能力',
      translation: '新的会话',
      explanation: '整体解释',
      bridge: '一般义到语境义',
      sentenceTranslation: '整句翻译',
      partOfSpeech: 'v.',
      phonetic: '/x/',
      lemma: 'new session',
      usage: '用法说明'
    });
  });

  it('never throws on truncated or malformed input', () => {
    expect(parsePartialExplanation('')).toEqual({});
    expect(parsePartialExplanation('not json')).toEqual({});
    expect(parsePartialExplanation('{')).toEqual({});
    expect(parsePartialExplanation('{{{')).toEqual({});
    expect(parsePartialExplanation('{"translation":')).toEqual({});
    expect(parsePartialExplanation('{"translation":"abc')).toEqual({ translation: 'abc' });
  });
});

describe('readSseContent', () => {
  it('accumulates delta content across multiple data events and stops at [DONE]', async () => {
    const text = `: keepalive comment\n\n${sseEvent('{"mode":"word",')}${sseEvent('"translation":"有韧性"}', 'stop')}data: [DONE]\n\n${sseEvent('SHOULD NOT APPEAR')}`;
    const onDelta = vi.fn();
    const result = await readSseContent(streamFromChunks([new TextEncoder().encode(text)]), onDelta);
    expect(result).toEqual({ content: '{"mode":"word","translation":"有韧性"}', finishReason: 'stop' });
    expect(onDelta).toHaveBeenCalledTimes(2);
    expect(onDelta.mock.calls[0]![0]).toBe('{"mode":"word",');
    expect(onDelta.mock.calls[1]![0]).toBe('{"mode":"word","translation":"有韧性"}');
  });

  it('handles split multi-byte UTF-8 characters across chunks', async () => {
    const content = '{"mode":"word","translation":"有韧性的"}';
    const text = `${sseEvent(content.slice(0, 20))}${sseEvent(content.slice(20), 'stop')}data: [DONE]\n\n`;
    const bytes = new TextEncoder().encode(text);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.byteLength; i += 3) chunks.push(bytes.slice(i, i + 3));
    const accumulated: string[] = [];
    const result = await readSseContent(streamFromChunks(chunks), (value) => accumulated.push(value));
    expect(result.content).toBe(content);
    expect(result.finishReason).toBe('stop');
    expect(accumulated[accumulated.length - 1]).toBe(content);
    expect(accumulated.join('')).not.toContain('�');
  });

  it('returns an empty content when the stream only contains [DONE]', async () => {
    const onDelta = vi.fn();
    const result = await readSseContent(streamFromChunks([new TextEncoder().encode('data: [DONE]\n\n')]), onDelta);
    expect(result.content).toBe('');
    expect(result.finishReason).toBeUndefined();
    expect(onDelta).not.toHaveBeenCalled();
  });
});
