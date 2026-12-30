import { memo, useEffect, useId, useRef, useState } from "react";
import { t } from '@/locales';
import type { CSSProperties } from "react";
import { ActionIcon, Slider, Tabs } from "@mantine/core";
import "@/app/styles/mantine-buttons.css";
import "@mantine/core/styles/Slider.layer.css";
import "@mantine/core/styles/Tabs.layer.css";
import { useUncontrolled } from "@mantine/hooks";
import { Check, Minus, Plus, RotateCcw } from "lucide-react";

import {
  getModernReaderSurface,
  withOpacity,
} from "@/lib/reader-ui";
import { ReaderSheet } from "@/components/reader/ReaderSheet";
import { cn } from "@/lib/utils";
import {
  DEFAULT_READER_THEME,
  FONT_FAMILY_OPTIONS,
  PRESET_STYLES,
  type ReaderTheme,
  type ThemeColors,
} from "@/hooks/useReaderTheme";

const FONT_ORDER: ReaderTheme["fontFamily"][] = [
  "editorial",
  "classic",
  "humanist",
];

const TYPOGRAPHY_PRESETS = [
  {
    id: "compact",
    label: t('紧凑'),
    summary: "15px · 1.55",
    fontSize: 15,
    lineHeight: 1.55,
    paragraphSpacing: 0.95,
  },
  {
    id: "standard",
    label: t('标准'),
    summary: "17px · 1.70",
    fontSize: 17,
    lineHeight: 1.7,
    paragraphSpacing: 1.15,
  },
  {
    id: "relaxed",
    label: t('舒适'),
    summary: "19px · 1.85",
    fontSize: 19,
    lineHeight: 1.85,
    paragraphSpacing: 1.35,
  },
] as const;

const MEASURE_PRESETS = [
  {
    id: "focused",
    label: t('专注'),
    summary: "720px",
    pagePaddingX: 36,
    maxInlineSize: 720,
  },
  {
    id: "balanced",
    label: t('均衡'),
    summary: "960px",
    pagePaddingX: 28,
    maxInlineSize: 960,
  },
  {
    id: "wide",
    label: t('宽幅'),
    summary: "1200px",
    pagePaddingX: 22,
    maxInlineSize: 1200,
  },
] as const;

const PRESETS = [
  {
    key: "light",
    label: t('净白'),
    bg: PRESET_STYLES.light.bg,
    fg: PRESET_STYLES.light.fg,
  },
  {
    key: "sepia",
    label: t('旧书'),
    bg: PRESET_STYLES.sepia.bg,
    fg: PRESET_STYLES.sepia.fg,
  },
  {
    key: "green",
    label: t('苔纸'),
    bg: PRESET_STYLES.green.bg,
    fg: PRESET_STYLES.green.fg,
  },
  {
    key: "dark",
    label: t('夜读'),
    bg: PRESET_STYLES.dark.bg,
    fg: PRESET_STYLES.dark.fg,
  },
] as const satisfies ReadonlyArray<{
  key: ReaderTheme["preset"];
  label: string;
  bg: string;
  fg: string;
}>;

const SETTINGS_SECTIONS = [
  { id: "basic", label: t('基础') },
  { id: "layout", label: t('版面') },
] as const;

type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"];

const SECTION_THEME_KEYS: Record<SettingsSection, ReadonlyArray<keyof ReaderTheme>> = {
  basic: ["preset", "flow", "fontSize", "fontFamily", "lineHeight"],
  layout: [
    "pagePaddingX",
    "pagePaddingY",
    "paragraphSpacing",
    "maxInlineSize",
    "chineseIndent",
    "punctuationSqueeze",
  ],
};

interface ThemeSettingsProps {
  theme: ReaderTheme;
  setTheme: (theme: Partial<ReaderTheme>) => void;
  uiScheme: ThemeColors;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  overlayContainer?: HTMLElement | null;
}

interface SliderFieldProps {
  label: string;
  valueLabel: string;
  minLabel: string;
  maxLabel: string;
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  step: number;
  uiScheme: ThemeColors;
}

function stepNumericValue(
  current: number,
  direction: -1 | 1,
  min: number,
  max: number,
  step: number,
) {
  const decimals = step.toString().split(".")[1]?.length ?? 0;
  const next = Math.min(max, Math.max(min, current + direction * step));
  return Number(next.toFixed(decimals));
}

function PresetGridSection({
  title,
  items,
}: {
  title: string;
  items: ReadonlyArray<{
    id: string;
    label: string;
    summary: string;
    isActive: boolean;
    onSelect: () => void;
  }>;
}) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">{title}</h3>
      <div className="grid grid-cols-3 gap-2">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={item.onSelect}
            aria-pressed={item.isActive}
            className="reader-settings-option flex min-h-11 flex-col items-center justify-center gap-0.5 border px-2 py-2 text-center"
          >
            <span className="text-sm font-medium">{item.label}</span>
            <span
              className="text-xs tabular-nums"
              style={{ color: "var(--reader-panel-muted)" }}
            >
              {item.summary}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

function SettingChoice({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "reader-settings-option flex min-h-11 flex-1 items-center justify-center gap-2 border px-3 text-sm",
        active && "font-medium",
      )}
      style={active ? undefined : { borderColor: "var(--reader-panel-rule)" }}
    >
      {active && <Check aria-hidden="true" className="size-3.5 shrink-0" />}
      <span>{label}</span>
    </button>
  );
}

function SliderField({
  label,
  valueLabel,
  minLabel,
  maxLabel,
  value,
  onChange,
  min,
  max,
  step,
  uiScheme,
}: SliderFieldProps) {
  const labelId = useId();
  const [draft, setDraft] = useState<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const pendingRef = useRef<number | null>(null);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);
  useEffect(() => () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const displayValue = draft ?? value;

  function handleSliderChange(next: number) {
    setDraft(next);
    pendingRef.current = next;
    if (timerRef.current !== null) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      const latest = pendingRef.current;
      pendingRef.current = null;
      if (latest !== null) onChangeRef.current(latest);
    }, 64);
  }

  function handleSliderChangeEnd(next: number) {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingRef.current = null;
    setDraft(null);
    onChangeRef.current(next);
  }

  function handleStep(direction: -1 | 1) {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingRef.current = null;
    setDraft(null);
    onChange(stepNumericValue(displayValue, direction, min, max, step));
  }

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-3 px-0.5">
        <span id={labelId} className="text-sm font-medium" style={{ color: uiScheme.fg }}>
          {label}
        </span>
        <span
          className="font-mono text-xs tabular-nums"
          style={{ color: uiScheme.mutedText }}
        >
          {valueLabel}
        </span>
      </div>
      <div className="flex items-center gap-3">
        <button
          type="button"
          className="reader-panel-stepper"
          disabled={displayValue <= min}
          onClick={() => handleStep(-1)}
          aria-label={t('减小{0}', label)}
          title={t('减小{0}（最小 {1}）', label, minLabel)}
        >
          <Minus className="size-4" strokeWidth={1.6} aria-hidden="true" />
        </button>
        <Slider
          value={displayValue}
          onChange={handleSliderChange}
          onChangeEnd={handleSliderChangeEnd}
          min={min}
          max={max}
          step={step}
          label={null}
          thumbLabel={label}
          aria-labelledby={labelId}
          size="sm"
          className="flex-1"
          classNames={{
            track: "cursor-pointer",
            thumb: "reader-panel-slider-thumb",
          }}
          styles={{
            track: {
              backgroundColor: withOpacity(uiScheme.cardBorder, 0.9),
            },
            bar: {
              backgroundColor: uiScheme.link,
            },
            thumb: {
              borderColor: uiScheme.link,
              backgroundColor: uiScheme.cardBg,
            },
          }}
        />
        <button
          type="button"
          className="reader-panel-stepper"
          disabled={displayValue >= max}
          onClick={() => handleStep(1)}
          aria-label={t('增大{0}', label)}
          title={t('增大{0}（最大 {1}）', label, maxLabel)}
        >
          <Plus className="size-4" strokeWidth={1.6} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function ReaderPreview({ theme }: { theme: ReaderTheme }) {
  const preset = PRESET_STYLES[theme.preset];
  const presetLabel = PRESETS.find((item) => item.key === theme.preset)?.label ?? theme.preset;
  const fontOption = FONT_FAMILY_OPTIONS[theme.fontFamily];
  const summaryId = useId();

  return (
    <section
      className="relative overflow-hidden rounded-xl border px-3.5 py-2.5 transition-colors duration-200 motion-reduce:transition-none"
      aria-label={t('阅读效果预览')}
      style={{
        background: preset.bg,
        color: preset.fg,
        borderColor: withOpacity(preset.fg, 0.14),
      } as CSSProperties}
    >
      <div
        id={summaryId}
        data-preview-summary="true"
        className="mb-1 flex items-center justify-between gap-2 text-[11px] font-medium tabular-nums opacity-70"
      >
        <span>{t('实时预览')}</span>
        <span>
          {presetLabel} · {fontOption.label} · {theme.fontSize}px / {theme.lineHeight.toFixed(2)}
        </span>
      </div>
      <p
        aria-describedby={summaryId}
        className="max-h-20 overflow-y-auto overscroll-contain text-sm"
        style={{
          fontFamily: fontOption.stack,
          fontSize: `${theme.fontSize}px`,
          lineHeight: theme.lineHeight,
          fontWeight: 400,
          textIndent: theme.chineseIndent ? "2em" : undefined,
          fontVariantEastAsian: theme.punctuationSqueeze ? "proportional-width" : undefined,
        }}
      >
        {t('文字应该安静地留在页面里。')}
      </p>
    </section>
  );
}

export const ThemeSettings = memo(function ThemeSettings({
  theme,
  setTheme,
  uiScheme,
  open,
  onOpenChange,
  overlayContainer,
}: ThemeSettingsProps) {
  const [isOpen, setIsOpen] = useUncontrolled({
    value: open,
    defaultValue: false,
    finalValue: false,
    onChange: onOpenChange,
  });
  const resetFeedbackTimeoutRef = useRef<number | null>(null);
  const settingsBodyRef = useRef<HTMLDivElement>(null);
  const [activeTab, setActiveTab] = useState<SettingsSection>("basic");
  const [prevOpen, setPrevOpen] = useState(isOpen);
  if (isOpen !== prevOpen) {
    setPrevOpen(isOpen);
    if (!isOpen && activeTab !== "basic") {
      setActiveTab("basic");
    }
  }
  const [isResetFeedbackVisible, setIsResetFeedbackVisible] = useState(false);
  const basicPanelLabelId = useId();
  const layoutPanelLabelId = useId();
  const surface = getModernReaderSurface(uiScheme);

  useEffect(() => {
    return () => {
      if (resetFeedbackTimeoutRef.current !== null) {
        window.clearTimeout(resetFeedbackTimeoutRef.current);
      }
    };
  }, []);

  function handleResetTheme() {
    setIsResetFeedbackVisible(true);
    if (resetFeedbackTimeoutRef.current !== null) {
      window.clearTimeout(resetFeedbackTimeoutRef.current);
    }
    resetFeedbackTimeoutRef.current = window.setTimeout(() => {
      setIsResetFeedbackVisible(false);
      resetFeedbackTimeoutRef.current = null;
    }, 1500);
    setTheme(DEFAULT_READER_THEME);
  }

  const isDefaultTheme = (
    Object.keys(DEFAULT_READER_THEME) as Array<keyof ReaderTheme>
  ).every((key) => theme[key] === DEFAULT_READER_THEME[key]);

  return (
    <ReaderSheet
      open={isOpen}
      onClose={() => setIsOpen(false)}
      title={t('阅读偏好')}
      titleAddon={
        isResetFeedbackVisible ? (
          <span
            role="status"
            aria-live="polite"
            className="text-xs text-[var(--reader-panel-muted)]"
          >
            {t('已恢复默认')}
          </span>
        ) : !isDefaultTheme ? (
          <span
            data-theme-customized="true"
            className="text-xs text-[var(--reader-panel-muted)]"
          >
            {t('已自定义')}
          </span>
        ) : null
      }
      headerClassName="reader-panel-header [@media(max-height:30rem)]:py-1"
      headerActions={
        <ActionIcon
          type="button"
          variant="subtle"
          size={44}
          radius="md"
          onClick={handleResetTheme}
          disabled={isDefaultTheme}
          title={t('重置阅读偏好')}
          aria-label={t('重置阅读偏好')}
          className="reader-panel-icon"
        >
          <RotateCcw
            className="size-4"
            strokeWidth={1.6}
            aria-hidden="true"
          />
        </ActionIcon>
      }
      closeLabel={t('关闭阅读偏好')}
      uiScheme={uiScheme}
      overlayContainer={overlayContainer}
      size="md"
    >
      <Tabs
        value={activeTab}
        onChange={(value) => {
          if (value === "basic" || value === "layout") {
            setActiveTab(value);
          }
          if (settingsBodyRef.current) settingsBodyRef.current.scrollTop = 0;
        }}
        keepMounted={false}
        className="flex h-[30rem] min-h-0 flex-col overflow-hidden [@media(min-width:48rem)]:h-auto [@media(min-width:48rem)]:flex-1"
        styles={{ list: { "--tabs-list-border-width": "0px" } }}
      >
        <Tabs.List
          grow
          aria-label={t('阅读设置分类')}
          className="mx-4 grid shrink-0 grid-cols-2 border-b border-[var(--reader-panel-rule)] sm:mx-6"
        >
          {SETTINGS_SECTIONS.map((section) => {
            const isSectionCustomized = SECTION_THEME_KEYS[section.id].some(
              (key) => theme[key] !== DEFAULT_READER_THEME[key],
            );
            return (
              <Tabs.Tab
                key={section.id}
                value={section.id}
                className="reader-panel-tab"
              >
                <span className="inline-flex items-center justify-center gap-2">
                  <span>{section.label}</span>
                  {isSectionCustomized && (
                    <span
                      aria-hidden="true"
                      data-tab-customized={section.id}
                      className="size-1.5 rounded-full"
                      style={{ background: uiScheme.link }}
                    />
                  )}
                </span>
              </Tabs.Tab>
            );
          })}
        </Tabs.List>

        <div ref={settingsBodyRef} className="reader-panel-body reader-pad-x custom-scrollbar py-3.5">
          <Tabs.Panel
            value="basic"
            aria-labelledby={basicPanelLabelId}
            className="space-y-3.5"
          >
            <span id={basicPanelLabelId} className="sr-only">{t('基础设置')}</span>
            <section className="space-y-2">
              <h3 className="text-sm font-medium">{t('纸面色调')}</h3>
              <div className="grid grid-cols-4 gap-2">
                {PRESETS.map((preset) => {
                  const isActive = theme.preset === preset.key;

                  return (
                    <button
                      key={preset.key}
                      type="button"
                      onClick={() => setTheme({ preset: preset.key })}
                      aria-pressed={isActive}
                      className="reader-paper-choice relative grid min-h-11 min-w-0 place-items-center rounded-lg border px-1 text-sm font-medium transition-[border-color,box-shadow] duration-150"
                      style={{ backgroundColor: preset.bg, color: preset.fg }}
                    >
                      {preset.label}
                      {isActive && (
                        <Check
                          aria-hidden="true"
                          className="absolute end-1 top-1 size-3"
                          style={{ color: "var(--reader-panel-accent)" }}
                          strokeWidth={2.5}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            </section>

            <section className="space-y-2">
              <h3 className="text-sm font-medium">{t('阅读方式')}</h3>
              <div className="flex gap-2">
                {(["paginated", "scrolled"] as const).map((flow) => (
                  <SettingChoice
                    key={flow}
                    label={flow === "paginated" ? t('翻页模式') : t('滚动模式')}
                    active={theme.flow === flow}
                    onClick={() => setTheme({ flow })}
                  />
                ))}
              </div>
            </section>

            <SliderField
              label={t('字号大小')}
              valueLabel={`${theme.fontSize}px`}
              minLabel="12"
              maxLabel="32"
              value={theme.fontSize}
              onChange={(value) => setTheme({ fontSize: value })}
              min={12}
              max={32}
              step={1}
              uiScheme={uiScheme}
            />

            <SliderField
              label={t('行间距')}
              valueLabel={theme.lineHeight.toFixed(2)}
              minLabel="1.2"
              maxLabel="2.2"
              value={theme.lineHeight}
              onChange={(value) => setTheme({ lineHeight: value })}
              min={1.2}
              max={2.2}
              step={0.05}
              uiScheme={uiScheme}
            />

            <section className="space-y-2">
              <h3 className="text-sm font-medium">{t('字型选择')}</h3>
              <div
                className="divide-y overflow-hidden rounded-[var(--radius-control)] border"
                style={{ borderColor: surface.hairline }}
              >
                {FONT_ORDER.map((key) => {
                  const option = FONT_FAMILY_OPTIONS[key];
                  const isActive = theme.fontFamily === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setTheme({ fontFamily: key })}
                      aria-pressed={isActive}
                      className="reader-settings-row flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left"
                      style={{ borderColor: surface.hairline }}
                    >
                      <span className="min-w-0 flex-1">
                        <span
                          className={cn("block text-sm sm:text-[15px]", isActive && "font-medium")}
                          style={{
                            fontFamily: option.stack,
                            color: isActive ? uiScheme.link : surface.fg,
                          }}
                        >
                          {option.label}
                        </span>
                        <span className="block text-xs" style={{ color: surface.muted }}>
                          {option.description}
                        </span>
                      </span>
                      {isActive && <Check aria-hidden="true" className="size-4 shrink-0" style={{ color: uiScheme.link }} />}
                    </button>
                  );
                })}
              </div>
            </section>
          </Tabs.Panel>

          <Tabs.Panel
            value="layout"
            aria-labelledby={layoutPanelLabelId}
            className="space-y-5"
          >
            <span id={layoutPanelLabelId} className="sr-only">{t('版面设置')}</span>
            <PresetGridSection
              title={t('快捷版式')}
              items={TYPOGRAPHY_PRESETS.map((preset) => ({
                id: preset.id,
                label: preset.label,
                summary: preset.summary,
                isActive:
                  Math.abs(theme.fontSize - preset.fontSize) < 0.01 &&
                  Math.abs(theme.lineHeight - preset.lineHeight) < 0.01 &&
                  Math.abs(theme.paragraphSpacing - preset.paragraphSpacing) < 0.01,
                onSelect: () =>
                  setTheme({
                    fontSize: preset.fontSize,
                    lineHeight: preset.lineHeight,
                    paragraphSpacing: preset.paragraphSpacing,
                  }),
              }))}
            />

            <PresetGridSection
              title={t('版心宽度')}
              items={MEASURE_PRESETS.map((preset) => ({
                id: preset.id,
                label: preset.label,
                summary: preset.summary,
                isActive:
                  theme.maxInlineSize === preset.maxInlineSize &&
                  theme.pagePaddingX === preset.pagePaddingX,
                onSelect: () =>
                  setTheme({
                    pagePaddingX: preset.pagePaddingX,
                    maxInlineSize: preset.maxInlineSize,
                  }),
              }))}
            />

            <SliderField
              label={t('左右页边距')}
              valueLabel={`${theme.pagePaddingX}px`}
              minLabel="8"
              maxLabel="56"
              value={theme.pagePaddingX}
              onChange={(value) => setTheme({ pagePaddingX: value })}
              min={8}
              max={56}
              step={2}
              uiScheme={uiScheme}
            />

            <SliderField
              label={t('上下页边距')}
              valueLabel={`${theme.pagePaddingY}px`}
              minLabel="8"
              maxLabel="48"
              value={theme.pagePaddingY}
              onChange={(value) => setTheme({ pagePaddingY: value })}
              min={8}
              max={48}
              step={2}
              uiScheme={uiScheme}
            />

            <SliderField
              label={t('段落间距')}
              valueLabel={`${theme.paragraphSpacing.toFixed(2)}em`}
              minLabel="0.6"
              maxLabel="2.2"
              value={theme.paragraphSpacing}
              onChange={(value) => setTheme({ paragraphSpacing: value })}
              min={0.6}
              max={2.2}
              step={0.05}
              uiScheme={uiScheme}
            />

            <SliderField
              label={t('最大行宽')}
              valueLabel={`${theme.maxInlineSize}px`}
              minLabel="520"
              maxLabel="1400"
              value={theme.maxInlineSize}
              onChange={(value) => setTheme({ maxInlineSize: value })}
              min={520}
              max={1400}
              step={20}
              uiScheme={uiScheme}
            />

            <div
              className="space-y-2.5 border-t pt-4"
              style={{ borderColor: surface.hairline }}
            >
              <span className="block pl-0.5 text-sm font-medium" style={{ color: surface.fg }}>
                {t('中文排版')}
              </span>
              <div className="grid grid-cols-2 gap-2.5">
                <SettingChoice
                  label={t('首行缩进')}
                  active={theme.chineseIndent}
                  onClick={() => setTheme({ chineseIndent: !theme.chineseIndent })}
                />
                <SettingChoice
                  label={t('标点挤压')}
                  active={theme.punctuationSqueeze}
                  onClick={() => setTheme({ punctuationSqueeze: !theme.punctuationSqueeze })}
                />
              </div>
            </div>
          </Tabs.Panel>
        </div>

        <div className="reader-pad-x shrink-0 border-t border-[var(--reader-panel-rule)] py-3">
          <ReaderPreview theme={theme} />
        </div>
      </Tabs>
    </ReaderSheet>
  );
}, (prev, next) => prev.open === false && next.open === false);
