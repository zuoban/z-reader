import { ReaderSheet } from '@/components/reader/ReaderSheet';
import type { ProgressConflict } from '@/hooks/useProgress';
import type { ThemeColors } from '@/hooks/useReaderTheme';

interface ConflictSheetProps {
  conflict: ProgressConflict;
  onClose: () => void;
  onResolve: (choice: 'local' | 'remote') => boolean;
  uiScheme: ThemeColors;
  overlayContainer?: HTMLElement | null;
  localError: boolean;
}

export function ReaderConflictSheet({
  conflict: { local, remote }, onClose, onResolve, uiScheme, overlayContainer, localError,
}: ConflictSheetProps) {
  const choose = (choice: 'local' | 'remote') => {
    if (onResolve(choice)) onClose();
  };
  const timestamp = remote && Date.parse(remote.updated_at);
  return (
    <ReaderSheet open title="选择阅读进度" closeLabel="稍后处理" onClose={onClose}
      uiScheme={uiScheme} overlayContainer={overlayContainer}>
      <div className="reader-panel-body reader-pad-x custom-scrollbar space-y-4 py-4 text-sm">
        <p className="leading-relaxed">
          {remote?.cfi ? '另一台设备或标签页更新了进度。选择一个位置继续阅读并同步。'
            : '服务器上已无阅读进度。可以重新同步本机位置。'}
        </p>
        <div className="space-y-2 tabular-nums">
          <button type="button" className="reader-panel-action min-h-11 w-full"
            onClick={() => choose('local')}>保留本机位置 · {local.percentage.toFixed(1)}%</button>
          {remote?.cfi && (
            <button type="button" className="reader-panel-secondary min-h-11 w-full"
              onClick={() => choose('remote')}>使用服务器位置 · {remote.percentage.toFixed(1)}%</button>
          )}
        </div>
        {timestamp && Number.isFinite(timestamp) ? (
          <p className="text-xs text-[var(--reader-panel-muted)]">
            服务器更新于 {new Date(timestamp).toLocaleString('zh-CN')}
          </p>
        ) : null}
        {localError && <p role="alert">无法更新本机缓存，请检查浏览器存储权限后重试。</p>}
      </div>
    </ReaderSheet>
  );
}
