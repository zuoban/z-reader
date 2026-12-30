import { t } from '@/locales';
import type { ThemeColors } from "@/hooks/useReaderTheme";
import {
  getModernReaderSurface,
  getReaderPanelThemeVars,
  withOpacity,
} from "@/lib/reader-ui";

interface LoadingCardProps {
  title: string;
  detail: string;
  uiScheme: ThemeColors;
  className?: string;
}

function ReaderLoadingCard({ title, detail, uiScheme, className }: LoadingCardProps) {
  const surface = getModernReaderSurface(uiScheme);
  const panelThemeVars = getReaderPanelThemeVars(uiScheme);

  return (
    <div
      className={`reader-state-card paper-reveal-soft flex min-w-[min(100%,260px)] max-w-sm flex-col items-center gap-4 rounded-2xl px-7 py-7 ${className ?? ""}`}
      style={panelThemeVars}
    >
      <div
        className="flex h-12 w-12 items-center justify-center rounded-xl border"
        style={{
          background: "color-mix(in srgb, var(--reader-panel-hover) 68%, transparent)",
          borderColor: "var(--reader-panel-rule)",
        }}
      >
        <div
          className="h-6 w-6 animate-spin rounded-full border-2 motion-reduce:animate-none"
          style={{
            borderColor: withOpacity(uiScheme.link, 0.18),
            borderTopColor: uiScheme.link,
          }}
        />
      </div>
      <div className="text-center">
        <p className="text-sm font-medium" style={{ color: surface.fg }}>
          {title}
        </p>
        <p className="mt-1 text-xs leading-5" style={{ color: surface.muted }}>
          {detail}
        </p>
      </div>
    </div>
  );
}

interface ReaderAuthLoadingProps {
  uiScheme: ThemeColors;
}

export function ReaderAuthLoading({ uiScheme }: ReaderAuthLoadingProps) {
  return (
    <div
      className="flex h-dvh items-center justify-center pl-[max(1.25rem,env(safe-area-inset-left,0px))] pr-[max(1.25rem,env(safe-area-inset-right,0px))] pt-[max(1.5rem,env(safe-area-inset-top,0px))] pb-[max(1.5rem,env(safe-area-inset-bottom,0px))]"
      style={{ background: uiScheme.bg }}
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label={t('正在验证登录')}
    >
      <ReaderLoadingCard
        title={t('验证登录…')}
        detail={t('登录通过后将立即并行加载书籍')}
        uiScheme={uiScheme}
      />
    </div>
  );
}

interface ReaderLoadingOverlayProps {
  loadingMsg: string;
  loadingDetail?: string;
  readerContentInsetTop: string;
  statusBarReservedSpace: string;
  uiScheme: ThemeColors;
}

export function ReaderLoadingOverlay({
  loadingMsg,
  loadingDetail = t('引擎、书籍与进度并行准备中'),
  readerContentInsetTop,
  statusBarReservedSpace,
  uiScheme,
}: ReaderLoadingOverlayProps) {
  return (
    <div
      className="absolute z-20 flex flex-col items-center justify-center overflow-hidden pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))]"
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label={loadingMsg}
      style={{
        top: readerContentInsetTop,
        right: 0,
        bottom: statusBarReservedSpace,
        left: 0,
        background: withOpacity(uiScheme.bg, 0.94),
      }}
    >
      {/* Page skeleton for perceived readiness */}
      <div
        className="pointer-events-none absolute inset-x-8 top-10 bottom-16 mx-auto max-w-2xl opacity-45 sm:inset-x-16"
        aria-hidden="true"
      >
        <div
          className="mb-6 h-3 w-1/3 rounded-xs"
          style={{ background: withOpacity(uiScheme.fg, 0.08) }}
        />
        {Array.from({ length: 8 }).map((_, i) => (
          <div
            key={i}
            className="mb-3 h-2 rounded-xs"
            style={{
              width: `${72 + ((i * 13) % 28)}%`,
              background: withOpacity(uiScheme.fg, 0.06 + (i % 3) * 0.015),
            }}
          />
        ))}
      </div>

      <ReaderLoadingCard
        title={loadingMsg}
        detail={loadingDetail}
        uiScheme={uiScheme}
        className="relative z-10"
      />
    </div>
  );
}
