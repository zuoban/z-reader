import { Check, Underline } from 'lucide-react';
import { t } from '@/locales';
import type { BookmarkMark } from '@/lib/api';
import { annotationStyles } from '@/lib/reader-annotations';

const marks = Object.keys(annotationStyles) as BookmarkMark[];

export function AnnotationMarkPicker({ value, onChange, disabled }: {
  value: BookmarkMark;
  onChange: (value: BookmarkMark) => void;
  disabled: boolean;
}) {
  return (
    <div role="group" aria-label={t('标注样式')} className="flex shrink-0">
      {marks.map((mark) => {
        const { label, color } = annotationStyles[mark];
        const active = mark === value;
        return (
          <button
            type="button"
            key={mark}
            aria-pressed={active}
            aria-label={label}
            title={label}
            disabled={disabled}
            onClick={() => onChange(mark)}
            className="reader-panel-icon focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
          >
            {mark === 'underline' ? (
              <Underline aria-hidden="true" className="size-6 rounded-sm p-0.5"
                style={active ? { color: 'var(--reader-panel-accent)', outline: '2px solid' } : undefined}
              />
            ) : (
              <span
                className="grid size-6 place-items-center rounded-full text-black"
                style={{ backgroundColor: color }}
              >
                {active && <Check aria-hidden="true" className="size-4" strokeWidth={2.25} />}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
