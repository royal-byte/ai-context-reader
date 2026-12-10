import { useEffect, useRef, useState } from 'react';
import type { VocabHighlightEntry } from './db';
import { uiText, type ReaderPreferences } from './preferences';

export type VocabHoverRect = { left: number; top: number; bottom: number; right?: number; width?: number };

type Props = {
  entry: VocabHighlightEntry;
  rect: VocabHoverRect;
  language?: ReaderPreferences['uiLanguage'];
  theme?: ReaderPreferences['theme'];
  t?: (zh: string, en: string) => string;
  onReview: (rating: 'good' | 'again') => void | Promise<unknown>;
  onExplainHere: () => void;
  onClose?: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
};

const CARD_WIDTH = 280;
const CARD_ESTIMATED_HEIGHT = 190;

export function VocabHoverCard({ entry, rect, language = 'zh-CN', theme = 'auto', t: tProp, onReview, onExplainHere, onClose, onMouseEnter, onMouseLeave }: Props) {
  const t = tProp ?? uiText(language);
  const [reviewing, setReviewing] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [error, setError] = useState('');
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    setReviewing(false);
    setReviewed(false);
    setError('');
  }, [entry.termKey, entry.word]);

  useEffect(() => () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
  }, []);

  const review = async () => {
    if (reviewing || reviewed) return;
    setReviewing(true);
    setError('');
    try {
      await onReview('good');
      setReviewed(true);
      if (onClose) {
        if (closeTimer.current) clearTimeout(closeTimer.current);
        closeTimer.current = setTimeout(() => onClose(), 900);
      }
    } catch {
      setError(t('记录失败，请重试。', 'Could not record. Please retry.'));
    } finally {
      setReviewing(false);
    }
  };

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 768;
  const left = Math.max(12, Math.min(rect.left, Math.max(12, viewportWidth - CARD_WIDTH - 12)));
  const belowTop = rect.bottom + 8;
  const top = belowTop + CARD_ESTIMATED_HEIGHT <= viewportHeight - 12
    ? belowTop
    : Math.max(12, rect.top - CARD_ESTIMATED_HEIGHT - 8);
  const translation = entry.translation || entry.definition || '';

  return <aside
    className="acr-hover-card"
    data-theme={theme}
    style={{ left, top }}
    role="dialog"
    aria-label={entry.word}
    lang={language}
    onMouseEnter={onMouseEnter}
    onMouseLeave={onMouseLeave}
  >
    <div className="acr-hover-head">
      <div className="acr-hover-title">
        <span className="acr-hover-word" lang="en">{entry.word}</span>
        {entry.partOfSpeech && <span className="acr-hover-pos">{entry.partOfSpeech}</span>}
        {entry.phonetic && <span className="acr-hover-phonetic" lang="en">{entry.phonetic}</span>}
      </div>
      <span className={`acr-hover-status${entry.status === 'reviewing' ? ' is-reviewing' : ' is-new'}`}>
        {entry.status === 'reviewing' ? t('复习中', 'Reviewing') : t('新词', 'New')}
      </span>
    </div>
    {translation && <p className="acr-hover-translation">{translation}</p>}
    {entry.note && <p className="acr-hover-note">{entry.note}</p>}
    {entry.sourceSentence && <p className="acr-hover-source" lang="en">{entry.sourceSentence}</p>}
    {error && <p className="acr-hover-error" role="alert">{error}</p>}
    {reviewed && <p className="acr-hover-feedback" role="status">{t('已记入复习 ✓', 'Recorded ✓')}</p>}
    <div className="acr-hover-actions">
      <button type="button" className="acr-hover-review" onClick={() => { void review(); }} disabled={reviewing || reviewed}>
        {reviewed ? t('已记入复习 ✓', 'Recorded ✓') : t('我认出了 ✓', 'I knew it ✓')}
      </button>
      <button type="button" className="acr-hover-explain" onClick={onExplainHere} disabled={reviewing}>
        {t('查当前语境', 'Explain here')}
      </button>
    </div>
  </aside>;
}
