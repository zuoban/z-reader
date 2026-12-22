import { useRef } from 'react';
import type { ChangeEvent } from 'react';
import { Loader2, Upload } from 'lucide-react';
import { Button } from '@/components/ui';
import { cn } from '@/lib/utils';

interface FileUploadActionProps {
  accept: string;
  disabled?: boolean;
  /** Accessible name of the button. */
  label: string;
  /** Visible text when it should differ from `label` (e.g. a short "上传"). */
  text?: string;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void;
  statusLabel?: string;
  density?: 'compact' | 'prominent';
  emphasis?: 'primary' | 'secondary';
  /** Show only the icon below the `sm` breakpoint (the accessible name is unchanged). */
  collapseOnMobile?: boolean;
  wrapperClassName?: string;
  buttonClassName?: string;
  multiple?: boolean;
}

export function FileUploadAction({
  accept,
  disabled = false,
  label,
  text,
  onChange,
  statusLabel,
  density = 'prominent',
  emphasis = 'primary',
  collapseOnMobile = false,
  wrapperClassName,
  buttonClassName,
  multiple = false,
}: FileUploadActionProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <div className={cn('relative min-w-0', wrapperClassName)}>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple={multiple}
        onChange={onChange}
        disabled={disabled}
        hidden
      />
      <Button
        variant={emphasis === 'primary' ? 'primary' : 'secondary'}
        size={density === 'compact' ? 'sm' : 'lg'}
        aria-label={label}
        aria-busy={disabled}
        disabled={disabled}
        data-density={density}
        data-collapse={collapseOnMobile || undefined}
        className={cn('shelf-upload-action', buttonClassName)}
        icon={
          disabled ? (
            <Loader2
              aria-hidden="true"
              className="size-4 shrink-0 animate-spin motion-reduce:animate-none"
              strokeWidth={1.75}
            />
          ) : (
            <Upload aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
          )
        }
        onClick={() => inputRef.current?.click()}
      >
        <span className="shelf-upload-action-text truncate tabular-nums">
          {statusLabel ?? text ?? label}
        </span>
      </Button>
      <span className="sr-only" role="status" aria-atomic="true">
        {statusLabel}
      </span>
    </div>
  );
}
