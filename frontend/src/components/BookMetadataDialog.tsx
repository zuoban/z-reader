import { t } from '@/locales';
import type { ChangeEvent, ClipboardEvent, DragEvent, FormEvent, RefObject } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { TextInput } from '@mantine/core';
import { Button } from '@/components/ui/Button';
import { IconButton } from '@/components/ui/IconButton';
import { Field, Input } from '@/components/ui/Input';
import '@mantine/core/styles/Input.layer.css';
import { toast } from '@/lib/toast';
import { ImagePlus, Loader2, RotateCcw, Trash2, X } from 'lucide-react';
import { AppModal } from '@/components/AppModal';
import { api } from '@/lib/api';
import { cn, formatByteSize } from '@/lib/utils';

const MAX_METADATA_RUNES = 500;
const WARN_METADATA_RUNES = 450;
const MAX_COVER_BYTES = 10 * 1024 * 1024;
const COVER_ACCEPT = 'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp';
const ACCEPTED_COVER_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ACCEPTED_COVER_EXTENSIONS = /\.(jpe?g|png|webp)$/i;

interface BookMetadataDialogProps {
  bookId: string;
  currentTitle?: string;
  currentAuthor?: string;
  currentSeries?: string;
  currentSeriesIndex?: number;
  currentTags?: string[];
  currentCoverUrl?: string | null;
  onUpdate: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function countRunes(value: string): number {
  return Array.from(value).length;
}

function validateCoverFile(file: File): string | null {
  if (file.size <= 0) {
    return t('所选封面文件为空');
  }
  if (file.size > MAX_COVER_BYTES) {
    return t('封面图片不能超过 10 MB');
  }
  const normalizedType = file.type.trim().toLowerCase();
  const supported = !normalizedType || normalizedType === 'application/octet-stream'
    ? ACCEPTED_COVER_EXTENSIONS.test(file.name)
    : ACCEPTED_COVER_TYPES.has(normalizedType);
  if (!supported) {
    return t('仅支持 JPG、PNG 或 WebP 格式的封面图片');
  }
  return null;
}

function MetadataTextField({
  id,
  inputRef,
  label,
  value,
  runes,
  placeholder,
  clearLabel,
  disabled,
  invalid,
  describedBy,
  errorMessage,
  errorId,
  onChange,
}: {
  id: string;
  inputRef: RefObject<HTMLInputElement | null>;
  label: string;
  value: string;
  runes: number;
  placeholder: string;
  clearLabel: string;
  disabled: boolean;
  invalid: boolean;
  describedBy?: string;
  errorMessage?: string;
  errorId?: string;
  onChange: (next: string) => void;
}) {
  return (
    <div className="ui-dialog-panel px-4 py-4">
      <div className="mb-2 flex items-center justify-between">
        <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
          {label}
        </label>
        <span
          className={cn(
            'font-mono text-xs tabular-nums transition-colors',
            runes > MAX_METADATA_RUNES
              ? 'font-medium text-destructive'
              : runes >= WARN_METADATA_RUNES
                ? 'font-medium text-primary'
                : 'text-muted-foreground'
          )}
        >
          {runes}/{MAX_METADATA_RUNES}
        </span>
      </div>
      <TextInput
        id={id}
        ref={inputRef}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing && event.key === 'Enter') {
            event.preventDefault();
          }
        }}
        maxLength={MAX_METADATA_RUNES}
        placeholder={placeholder}
        aria-label={label}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        disabled={disabled}
        rightSection={
          value ? (
            <IconButton label={clearLabel} disabled={disabled} onClick={() => {
                onChange('');
                inputRef.current?.focus();
              }} title={clearLabel} icon={<X className="h-3.5 w-3.5" aria-hidden="true" />} />
          ) : null
        }
        rightSectionWidth={40}
        classNames={{
          input: 'ui-input',
        }}
      />
      {errorMessage && errorId && (
        <p id={errorId} role="alert" className="mt-2 text-xs font-medium text-destructive">
          {errorMessage}
        </p>
      )}
    </div>
  );
}

export function BookMetadataDialog({
  bookId,
  currentTitle,
  currentAuthor,
  currentSeries = '',
  currentSeriesIndex,
  currentTags,
  currentCoverUrl,
  onUpdate,
  open,
  onOpenChange,
}: BookMetadataDialogProps) {
  const titleInputRef = useRef<HTMLInputElement>(null);
  const authorInputRef = useRef<HTMLInputElement>(null);
  const coverInputRef = useRef<HTMLInputElement>(null);
  const coverCanvasRef = useRef<HTMLCanvasElement>(null);
  const titleErrorId = useId();
  const coverErrorId = useId();

  const normalizedCurrentTitle = currentTitle?.trim() ?? '';
  const normalizedCurrentAuthor = currentAuthor?.trim() ?? '';
  const initialIndex = currentSeriesIndex?.toString() ?? '';
  const initialTags = currentTags?.join('，') ?? '';

  // Untouched fields follow pending import and reparse results while the dialog is open.
  const [draftTitle, setTitle] = useState<string>();
  const [draftAuthor, setAuthor] = useState<string>();
  const [draftSeries, setSeries] = useState<string>();
  const [draftIndex, setIndexText] = useState<string>();
  const [draftTags, setTagText] = useState<string>();
  const title = draftTitle ?? normalizedCurrentTitle;
  const author = draftAuthor ?? normalizedCurrentAuthor;
  const series = draftSeries ?? currentSeries;
  const indexText = draftIndex ?? initialIndex;
  const tagText = draftTags ?? initialTags;
  const [pendingCoverFile, setPendingCoverFile] = useState<File | null>(null);
  const [coverReady, setCoverReady] = useState(false);
  const [pendingRemoveCover, setPendingRemoveCover] = useState(false);
  const [isDraggingCover, setIsDraggingCover] = useState(false);
  const [coverError, setCoverError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const wasOpenRef = useRef(open);

  const decodingCover = pendingCoverFile !== null && !coverReady;
  const hasExistingCover = Boolean(currentCoverUrl);
  const trimmedTitle = title.trim();
  const trimmedAuthor = author.trim();
  const titleRunes = countRunes(title);
  const authorRunes = countRunes(author);
  const titleChanged = trimmedTitle !== normalizedCurrentTitle;
  const authorChanged = trimmedAuthor !== normalizedCurrentAuthor;
  const seriesName = series.trim();
  const seriesIndex = seriesName && indexText.trim() ? Number(indexText) : null;
  const tags = [...new Set(tagText.split(/[,，、]/u).map((tag) => tag.trim()).filter(Boolean))];
  const seriesChanged = seriesName !== currentSeries;
  const indexChanged = seriesIndex !== (currentSeriesIndex ?? null);
  const tagsChanged = tags.join('，') !== initialTags;
  const seriesError = countRunes(seriesName) > 100 || /\p{Cc}/u.test(seriesName)
    ? t('系列名最多 100 个字符，不能包含控制字符') : undefined;
  const indexError = seriesIndex !== null &&
    (!/^\d+$/.test(indexText.trim()) || seriesIndex < 1 || seriesIndex > 999999)
    ? t('请输入 1 到 999999 的整数') : undefined;
  const tagsError = tags.length > 20 ? t('每本书最多可设置 20 个标签')
    : tags.some((tag) => countRunes(tag) > 50 || /\p{Cc}/u.test(tag))
      ? t('每个标签最多 50 个字符，不能包含控制字符') : undefined;
  const hasCoverChange = pendingCoverFile !== null || pendingRemoveCover;
  const changedFields = [
    titleChanged ? t('书名') : null,
    authorChanged ? t('作者') : null,
    seriesChanged || indexChanged ? t('系列') : null,
    tagsChanged ? t('标签') : null,
    hasCoverChange ? t('封面') : null,
  ].filter((item): item is string => item !== null);
  const hasMetadataChange = titleChanged || authorChanged || seriesChanged || indexChanged || tagsChanged;
  const isUnchanged = !hasMetadataChange && !hasCoverChange;
  const isTitleMissing = trimmedTitle.length === 0;
  const isTitleTooLong = countRunes(trimmedTitle) > MAX_METADATA_RUNES;
  const isAuthorTooLong = countRunes(trimmedAuthor) > MAX_METADATA_RUNES;
  const canSubmit = !saving && !decodingCover && !isUnchanged && !isTitleMissing &&
    !isTitleTooLong && !isAuthorTooLong && !seriesError && !indexError && !tagsError;
  const previewLabel = trimmedTitle ? t('{0} 封面预览', trimmedTitle) : t('封面预览');

  useEffect(() => {
    const canvas = coverCanvasRef.current;
    if (!open || !pendingCoverFile || !canvas) return;
    let cancelled = false;

    async function drawPreview(file: File, target: HTMLCanvasElement) {
      let image: ImageBitmap | undefined;
      try {
        image = await createImageBitmap(file);
        if (cancelled) return;
        // Bound the preview to the displayed size at high pixel density. Upload the original file.
        const scale = Math.min(1, 336 / Math.max(image.width, image.height));
        target.width = Math.max(1, Math.round(image.width * scale));
        target.height = Math.max(1, Math.round(image.height * scale));
        const context = target.getContext('2d');
        if (!context) throw new Error('Canvas unavailable');
        context.drawImage(image, 0, 0, target.width, target.height);
        setCoverReady(true);
      } catch {
        if (cancelled) return;
        setPendingCoverFile(null);
        setCoverError(t('无法预览封面，请选择有效的 JPG、PNG 或 WebP 图片'));
      } finally {
        image?.close();
      }
    }

    void drawPreview(pendingCoverFile, canvas);
    return () => { cancelled = true; };
  }, [open, pendingCoverFile]);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setTitle(undefined);
      setAuthor(undefined);
      setSeries(undefined);
      setIndexText(undefined);
      setTagText(undefined);
      setPendingCoverFile(null);
      setPendingRemoveCover(false);
      setIsDraggingCover(false);
      setCoverError(null);
      setSaving(false);
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  function handleClose() {
    if (saving) return;
    onOpenChange(false);
  }

  function stageCoverFile(file: File) {
    const validationError = validateCoverFile(file);
    if (validationError) {
      setCoverError(validationError);
      return;
    }

    setCoverError(null);
    if (pendingCoverFile === file) return;
    setPendingRemoveCover(false);
    setCoverReady(false);
    setPendingCoverFile(file);
  }

  function handleCoverFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    stageCoverFile(file);
  }

  function handleClearPendingCover() {
    if (saving) return;
    setPendingCoverFile(null);
    setCoverError(null);
  }

  function handleRemoveCover() {
    if (saving) return;
    setPendingRemoveCover(true);
    setCoverError(null);
  }

  function handleRestoreCover() {
    if (saving) return;
    setPendingRemoveCover(false);
    setCoverError(null);
  }

  function handleCoverDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    if (saving) return;
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
    if (!isDraggingCover) {
      setIsDraggingCover(true);
    }
  }

  function handleCoverDragLeave(event: DragEvent<HTMLDivElement>) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setIsDraggingCover(false);
  }

  function handleCoverDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsDraggingCover(false);
    if (saving) return;
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    stageCoverFile(file);
  }

  function handleFormPaste(event: ClipboardEvent<HTMLFormElement>) {
    if (saving) return;
    const items = Array.from(event.clipboardData?.items ?? []);
    const imageItem = items.find((item) => {
      if (item.kind !== 'file') return false;
      const candidate = item.getAsFile();
      return (
        item.type.startsWith('image/') ||
        ACCEPTED_COVER_EXTENSIONS.test(candidate?.name ?? '')
      );
    });
    const imageFile =
      imageItem?.getAsFile() ??
      Array.from(event.clipboardData?.files ?? []).find(
        (file) =>
          file.type.startsWith('image/') || ACCEPTED_COVER_EXTENSIONS.test(file.name)
      );
    if (!imageFile) return;

    event.preventDefault();
    stageCoverFile(imageFile);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || decodingCover || isUnchanged) return;

    if (isTitleMissing) {
      toast.error(t('书名不能为空'));
      titleInputRef.current?.focus();
      return;
    }
    if (isTitleTooLong) {
      toast.error(t('书名不能超过 {0} 个字符', MAX_METADATA_RUNES));
      titleInputRef.current?.focus();
      return;
    }
    if (isAuthorTooLong) {
      toast.error(t('作者不能超过 {0} 个字符', MAX_METADATA_RUNES));
      authorInputRef.current?.focus();
      return;
    }

    if (seriesError || indexError || tagsError) {
      event.currentTarget.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus();
      return;
    }

    const payload: Parameters<typeof api.updateBook>[1] = {};
    if (titleChanged) payload.title = trimmedTitle;
    if (authorChanged) payload.author = trimmedAuthor;
    if (seriesChanged) payload.series = seriesName || null;
    if (indexChanged) payload.series_index = seriesIndex;
    if (tagsChanged) payload.tags = tags;
    const coverToUpload = pendingCoverFile;
    const shouldRemoveCover = !coverToUpload && pendingRemoveCover;

    setSaving(true);
    let metadataSaved = false;
    try {
      if (hasMetadataChange) {
        await api.updateBook(bookId, payload);
        metadataSaved = true;
      }
      if (coverToUpload) {
        await api.uploadCover(bookId, coverToUpload, coverToUpload.name || 'cover.png');
      } else if (shouldRemoveCover) {
        await api.deleteBookCover(bookId);
      }
      if (hasMetadataChange && (coverToUpload || shouldRemoveCover)) {
        toast.success(t('已更新书籍信息与封面'));
      } else if (coverToUpload) {
        toast.success(t('已更新书籍封面'));
      } else if (shouldRemoveCover) {
        toast.success(t('封面已移除'));
      } else {
        toast.success(t('已更新书籍信息'));
      }
      onUpdate();
      onOpenChange(false);
    } catch (err) {
      if (metadataSaved) {
        onUpdate();
      }
      toast.error(
        err instanceof Error
          ? err.message
          : metadataSaved || (!hasMetadataChange && (coverToUpload || shouldRemoveCover))
            ? shouldRemoveCover
              ? t('移除封面失败')
              : t('上传封面失败')
            : t('保存书籍信息失败')
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <AppModal
      open={open}
      onClose={handleClose}
      title={t('编辑书籍信息')}
      closeDisabled={saving}
      contentClassName="max-h-[min(86svh,40rem)]"
    >
      <form
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
        onSubmit={handleSubmit}
        onPaste={handleFormPaste}
        onKeyDown={(event) => {
          if (
            (event.metaKey || event.ctrlKey) &&
            event.key === 'Enter' &&
            !event.nativeEvent.isComposing &&
            canSubmit
          ) {
            event.preventDefault();
            event.currentTarget.requestSubmit();
          }
        }}
      >
          <div className="custom-scrollbar ui-dialog-inset min-h-0 flex-1 space-y-4 overflow-y-auto py-4">
            <div
              data-cover-dropzone="true"
              data-dragging={isDraggingCover ? 'true' : undefined}
              onDragOver={handleCoverDragOver}
              onDragLeave={handleCoverDragLeave}
              onDrop={handleCoverDrop}
              className={cn(
                'ui-dialog-panel px-4 py-4 transition-[border-color,background-color,box-shadow] duration-150',
                isDraggingCover && 'border-primary bg-primary/5 ring-2 ring-primary/20'
              )}
            >
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">{t('封面')}</span>
                {pendingCoverFile ? (
                  <span className="text-xs font-medium text-muted-foreground">
                    {t('待保存')}
                  </span>
                ) : pendingRemoveCover ? (
                  <span className="text-xs font-medium text-destructive">
                    {t('待移除')}
                  </span>
                ) : null}
              </div>
              <div className="flex items-start gap-4">
                <div
                  data-cover-preview="true"
                  className={cn(
                    'relative flex aspect-[5/7] w-16 shrink-0 sm:w-20 items-center justify-center overflow-hidden rounded-lg border border-border bg-secondary/50 shadow-xs transition-colors',
                    isDraggingCover && 'border-primary bg-primary/10 ring-2 ring-primary/20'
                  )}
                >
                  {pendingCoverFile ? (
                    <canvas
                      ref={coverCanvasRef}
                      role="img"
                      aria-label={previewLabel}
                      aria-busy={decodingCover}
                      className={cn('h-full w-full object-cover', decodingCover && 'invisible')}
                    />
                  ) : currentCoverUrl && !pendingRemoveCover ? (
                    <img
                      src={currentCoverUrl}
                      alt={previewLabel}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <ImagePlus
                      className="h-4 w-4 text-muted-foreground/70"
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                  )}
                </div>

                <div className="min-w-0 flex-1 space-y-2">
                  <p className="text-xs leading-5 break-words text-muted-foreground">
                    {pendingCoverFile
                      ? `${pendingCoverFile.name}（${formatByteSize(pendingCoverFile.size)}）`
                      : pendingRemoveCover
                        ? t('保存后将移除当前封面')
                        : isDraggingCover
                          ? t('松开以替换封面图片')
                          : t('支持 JPG、PNG、WebP，可拖拽或粘贴图片，不超过 10 MB')}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      ref={coverInputRef}
                      type="file"
                      accept={COVER_ACCEPT}
                      aria-label={t('选择封面图片')}
                      aria-describedby={coverError ? coverErrorId : undefined}
                      tabIndex={-1}
                      disabled={saving}
                      onChange={handleCoverFileChange}
                      className="hidden"
                    />
                    <Button variant="secondary" size="sm" type="button" disabled={saving} onClick={() => coverInputRef.current?.click()} icon={
                        <ImagePlus className="h-3.5 w-3.5" strokeWidth={1.6} aria-hidden="true" />
                      }>
                      {pendingCoverFile || (hasExistingCover && !pendingRemoveCover) ? t('更换封面') : t('选择封面')}
                    </Button>
                    {pendingCoverFile && (
                      <Button variant="ghost" size="sm" type="button" disabled={saving} onClick={handleClearPendingCover} icon={
                          <RotateCcw className="h-3 w-3" strokeWidth={1.6} aria-hidden="true" />
                        }>
                        {t('取消更换')}
                      </Button>
                    )}
                    {hasExistingCover && !pendingCoverFile && !pendingRemoveCover && (
                      <Button variant="ghost" size="sm" type="button" disabled={saving} onClick={handleRemoveCover} icon={
                          <Trash2 className="h-3 w-3" strokeWidth={1.6} aria-hidden="true" />
                        }>
                        {t('移除封面')}
                      </Button>
                    )}
                    {hasExistingCover && !pendingCoverFile && pendingRemoveCover && (
                      <Button variant="ghost" size="sm" type="button" disabled={saving} onClick={handleRestoreCover} icon={
                          <RotateCcw className="h-3 w-3" strokeWidth={1.6} aria-hidden="true" />
                        }>
                        {t('恢复原封面')}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
              {coverError && (
                <p id={coverErrorId} role="alert" className="mt-2 text-xs font-medium text-destructive">
                  {coverError}
                </p>
              )}
            </div>

            <MetadataTextField
              id={`${titleErrorId}-input`}
              inputRef={titleInputRef}
              label={t('书名')}
              value={title}
              runes={titleRunes}
              placeholder={t('输入书名')}
              clearLabel={t('清空书名')}
              disabled={saving}
              invalid={isTitleMissing || isTitleTooLong}
              describedBy={isTitleMissing ? titleErrorId : undefined}
              errorMessage={isTitleMissing ? t('书名不能为空') : undefined}
              errorId={titleErrorId}
              onChange={setTitle}
            />

            <MetadataTextField
              id={`${titleErrorId}-author`}
              inputRef={authorInputRef}
              label={t('作者')}
              value={author}
              runes={authorRunes}
              placeholder={t('输入作者（留空将显示未知作者）')}
              clearLabel={t('清空作者')}
              disabled={saving}
              invalid={isAuthorTooLong}
              onChange={setAuthor}
            />

            <div className="ui-dialog-panel space-y-3 p-4">
              <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
                <Field label={t('系列')} error={seriesError} className="min-w-0">
                  <Input value={series} disabled={saving} placeholder={t('系列名称')}
                    onChange={(event) => setSeries(event.currentTarget.value)} />
                </Field>
                <Field label={t('系列序号')} error={indexError} className="min-w-0">
                  <Input inputMode="numeric" value={seriesName ? indexText : ''}
                    disabled={saving || !seriesName} placeholder={t('选填')}
                    onChange={(event) => setIndexText(event.currentTarget.value)} />
                </Field>
              </div>
              <Field label={t('标签')} error={tagsError} hint={t('用逗号或顿号分隔，重复标签会自动合并。')}>
                <Input value={tagText} disabled={saving} placeholder={t('例如 科幻，获奖作品')}
                  onChange={(event) => setTagText(event.currentTarget.value)} />
              </Field>
            </div>
          </div>

          <div className="ui-dialog-footer">
            <p
              data-metadata-changes={changedFields.length > 0 ? changedFields.join(',') : undefined}
              className={cn(
                'min-w-0 break-words text-xs leading-5',
                changedFields.length > 0 ? 'font-medium text-primary' : 'text-muted-foreground'
              )}
            >
              {changedFields.length > 0 ? t('待保存：{0}', changedFields.join('、')) : t('未修改内容')}
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <Button variant="ghost" type="button" disabled={saving} onClick={handleClose}>
                {t('取消')}
              </Button>
              <Button variant="primary" type="submit" disabled={!canSubmit} aria-busy={saving || undefined} icon={
                  saving ? (
                    <Loader2
                      className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  ) : undefined
                }>
                {saving ? t('保存中…') : t('保存')}
              </Button>
            </div>
          </div>
        </form>
    </AppModal>
  );
}
