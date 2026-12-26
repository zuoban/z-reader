import { useState } from 'react';
import { History } from 'lucide-react';
import { ReaderEmptyState, ReaderSheet, ReaderSheetJumpStatus } from '@/components/reader/ReaderSheet';
import { useReaderSheetJump } from '@/hooks/useReaderSheetJump';
import { locale, t } from '@/locales';
import type { HistoryEntry } from '@/hooks/useReaderHistory';
import type { ThemeColors } from '@/hooks/useReaderTheme';

interface HistorySheetProps {
  entries: HistoryEntry[];
  temporary: boolean;
  currentCFI: string;
  onClose: () => void;
  onClear: () => void;
  onGoTo: (cfi: string, signal: AbortSignal) => Promise<void>;
  uiScheme: ThemeColors;
  overlayContainer?: HTMLElement | null;
}

const formatVisit = new Intl.DateTimeFormat(locale, {
  month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

export function ReaderHistorySheet({
  entries, temporary, currentCFI, onClose, onClear, onGoTo, uiScheme, overlayContainer,
}: HistorySheetProps) {
  const [confirmClear, setConfirmClear] = useState(false);
  const { jump, pending, retry } = useReaderSheetJump(true, onGoTo);
  return (
    <ReaderSheet
      open
      title={t('阅读历史')}
      subtitle={
        <p className="mt-1 text-xs text-[var(--reader-panel-muted)]">
          {temporary ? t('浏览器无法保存，仅在本次阅读中可用') : t('此浏览器中本书最近的 50 个位置')}
        </p>
      }
      closeLabel={t('关闭阅读历史')}
      uiScheme={uiScheme}
      overlayContainer={overlayContainer}
      onClose={onClose}
      headerActions={entries.length > 0 && !confirmClear && (
        <button type="button" className="reader-panel-secondary" disabled={pending}
          onClick={() => setConfirmClear(true)}>{t('清空')}</button>
      )}
      headerExtra={confirmClear ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="grow">{t('清空本书的阅读历史？')}</span>
          <button type="button" className="reader-panel-secondary" onClick={() => setConfirmClear(false)}>
            {t('取消')}
          </button>
          <button type="button" className="reader-panel-secondary text-[var(--reader-panel-danger)]"
            onClick={() => { onClear(); setConfirmClear(false); }}>{t('确认清空')}</button>
        </div>
      ) : <ReaderSheetJumpStatus pending={pending} retry={retry} />}
    >
      <div className="reader-panel-body reader-pad-x custom-scrollbar py-3">
        {!entries.length && (
          <ReaderEmptyState icon={<History className="size-5" aria-hidden="true" />}
            title={t('暂无阅读历史')} description={t('阅读或跳转章节后，可在这里找回之前的位置。')}
            uiScheme={uiScheme} />
        )}
        <ol>
          {entries.map(entry => (
            <li key={entry.cfi}>
              <button
                className="reader-panel-item w-full items-center gap-3 px-3 py-2.5 text-left"
                type="button"
                aria-current={entry.cfi === currentCFI ? 'location' : undefined}
                disabled={pending || confirmClear}
                onClick={() => entry.cfi === currentCFI ? onClose() : void jump(entry.cfi, onClose)}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{entry.chapter || t('正文')}</span>
                  <span className="mt-1 block text-xs text-[var(--reader-panel-muted)]">
                    {formatVisit.format(entry.time)}{entry.cfi === currentCFI ? t(' · 当前位置') : ''}
                  </span>
                </span>
                <span className="text-sm tabular-nums">{entry.percentage.toFixed(1)}%</span>
              </button>
            </li>
          ))}
        </ol>
      </div>
    </ReaderSheet>
  );
}
