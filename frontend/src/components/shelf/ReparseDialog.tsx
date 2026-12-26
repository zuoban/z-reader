import { useEffect, useId, useState } from 'react';
import { AppModal } from '@/components/AppModal';
import { Button } from '@/components/ui';
import { subscribeAccessGeneration } from '@/lib/library-access';
import { t } from '@/locales';
import type { ReparseMode } from '@/lib/api';

const choices = [
  { mode: 'missing', label: t('仅补全缺失'), hint: t('保留已有内容，只填补空缺。') },
  { mode: 'auto', label: t('更新自动解析'), hint: t('补全缺失，并更新已确认由系统解析的内容。') },
  { mode: 'force', label: t('强制覆盖'), hint: t('用文件中提取到的非空内容替换现有信息。') },
] as const;

interface ReparseDialogProps {
  titles: string[];
  initialMode?: ReparseMode;
  onClose: () => void;
  onConfirm: (mode: ReparseMode) => void;
}

export function ReparseDialog({ titles, initialMode, onClose, onConfirm }: ReparseDialogProps) {
  const [mode, setMode] = useState<ReparseMode>(initialMode ?? 'missing');
  const group = useId();
  useEffect(() => subscribeAccessGeneration(onClose), [onClose]);

  return (
    <AppModal
      open
      onClose={onClose}
      title={initialMode ? t('重试解析失败的书籍') : t('重新解析元数据')}
      subtitle={t('从 {0} 本书中重新提取书名、作者和封面。', titles.length)}
    >
      <div className="ui-dialog-inset custom-scrollbar min-h-0 overflow-y-auto pb-3 text-sm">
        {titles.length > 2 ? (
          <details>
            <summary className="min-h-11 cursor-pointer wrap-anywhere py-2 leading-6">
              {t('查看《')}{titles[0]}{t('》等')} {titles.length} {t('本书')}
            </summary>
            <ul className="space-y-1 wrap-anywhere text-muted-foreground">
              {titles.map((title, index) => <li key={index}>《{title}》</li>)}
            </ul>
          </details>
        ) : (
          <p className="wrap-anywhere leading-6">
            {titles.map((title) => `《${title}》`).join('、')}
          </p>
        )}
        <fieldset className="mt-3 divide-y divide-border">
          <legend className="sr-only">{t('解析方式')}</legend>
          {choices.map((choice) => (
            <label key={choice.mode} className="flex cursor-pointer items-start gap-3 py-2.5">
              <input
                type="radio"
                name={group}
                value={choice.mode}
                checked={mode === choice.mode}
                data-autofocus={mode === choice.mode || undefined}
                onChange={() => setMode(choice.mode)}
                aria-label={choice.label}
                aria-describedby={`${group}-${choice.mode}`}
                className="mt-0.5 size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-ring"
              />
              <span>
                <span className="block font-medium">{choice.label}</span>
                <span id={`${group}-${choice.mode}`} className="text-xs leading-5 text-muted-foreground">
                  {choice.hint}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      </div>
      <div className="ui-dialog-footer">
        {mode === 'force' && (
          <p role="alert" className="text-sm leading-5 text-destructive">
            {t('手动修改的书名、作者或封面也可能被覆盖，无法撤销。')}
          </p>
        )}
        <div className="ui-dialog-footer-actions">
          <Button onClick={onClose}>{t('取消')}</Button>
          <Button
            variant={mode === 'force' ? 'danger' : 'primary'}
            onClick={() => onConfirm(mode)}
          >
            {mode === 'force' ? t('确认强制覆盖') : t('开始解析')}
          </Button>
        </div>
      </div>
    </AppModal>
  );
}
