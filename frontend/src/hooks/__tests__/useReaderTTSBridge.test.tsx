import { useCallback, useEffect, useRef, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@/test/render';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { TTSControls } from '@/components/TTSControls';
import { ReaderTTSControlTrigger } from '@/components/reader/ReaderTTSControlTrigger';
import {
  ReaderTTSRuntime,
  type ReaderTTSBridgeSummary,
} from '@/components/reader/ReaderTTSRuntime';
import { useReaderControls } from '@/hooks/useReaderControls';
import { useReaderSheets } from '@/hooks/useReaderSheets';
import { useReaderTTSBridge } from '@/hooks/useReaderTTSBridge';
import { PRESET_STYLES } from '@/hooks/useReaderTheme';
import type { ReaderViewHandle } from '@/lib/types';

const uiScheme = PRESET_STYLES.light;

const DEFAULT_SUMMARY: ReaderTTSBridgeSummary = {
  state: 'stopped',
  preparing: false,
  resumePromptVisible: false,
  resumePromptMessage: '',
};

function MockTTSRuntime({
  actionsRef,
  onSyncSummary,
  restoreCurrentHighlight,
}: {
  actionsRef: React.RefObject<import('@/components/reader/ReaderTTSRuntime').ReaderTTSBridgeActions | null>;
  onSyncSummary: (summary: ReaderTTSBridgeSummary | null) => void;
  restoreCurrentHighlight: () => void;
}) {
  useEffect(() => {
    actionsRef.current = {
      stop: vi.fn(),
      resume: vi.fn(async () => {}),
      pause: vi.fn(),
      restoreCurrentHighlight,
    };
    onSyncSummary(DEFAULT_SUMMARY);
    return () => {
      actionsRef.current = null;
      onSyncSummary(null);
    };
  }, [actionsRef, onSyncSummary, restoreCurrentHighlight]);

  return null;
}

function ReaderTTSIntegrationHarness({
  onNext,
  restoreCurrentHighlight,
}: {
  onNext: () => void;
  restoreCurrentHighlight: () => void;
}) {
  const pageRef = useRef<HTMLDivElement>(null);
  const [showStatusBarSlot, setShowStatusBarSlot] = useState(true);
  const [mockRuntimeMounted, setMockRuntimeMounted] = useState(false);
  const sheets = useReaderSheets();
  const tts = useReaderTTSBridge({
    hideHeader: vi.fn(),
    ttsOpen: sheets.ttsOpen,
    onTtsOpenChange: sheets.setTtsOpen,
  });

  useReaderControls({
    pageRef,
    onPrev: vi.fn(),
    onNext,
    onBack: vi.fn(),
    overlayOpen: sheets.hasSheetOpen,
    shortcutsOpen: sheets.shortcutsOpen,
    onToggleShortcuts: sheets.handleToggleShortcuts,
    onCloseShortcuts: sheets.handleCloseShortcuts,
    onOpenSearch: sheets.openSearch,
    onOpenTOC: () => sheets.setTocOpen(true),
  });

  return (
    <div ref={pageRef} data-testid="reader-root">
      <div data-testid="state-summary">
        {JSON.stringify({
          ttsOpen: sheets.ttsOpen,
          showSearch: sheets.showSearch,
          tocOpen: sheets.tocOpen,
          hasSheetOpen: sheets.hasSheetOpen,
        })}
      </div>

      {mockRuntimeMounted && (
        <MockTTSRuntime
          actionsRef={tts.actionsRef}
          onSyncSummary={tts.handleSyncSummary}
          restoreCurrentHighlight={restoreCurrentHighlight}
        />
      )}

      <button type="button" onClick={() => setMockRuntimeMounted(true)}>
        mount-runtime
      </button>
      <button type="button" onClick={sheets.closeSearch}>
        close-search
      </button>
      <button type="button" onClick={() => sheets.setTocOpen(true)}>
        open-toc
      </button>
      <button type="button" onClick={() => sheets.setTocOpen(false)}>
        close-toc
      </button>
      <button type="button" onClick={() => setShowStatusBarSlot((v) => !v)}>
        toggle-status-bar
      </button>

      <div data-testid="slot-desktop">
        <ReaderTTSControlTrigger
          slot="desktop-toolbar"
          expanded={tts.ttsOpen}
          state={tts.ttsState}
          uiScheme={uiScheme}
          onClick={tts.requestTTS}
        />
      </div>
      <div data-testid="slot-mobile">
        <ReaderTTSControlTrigger
          slot="mobile-menu"
          expanded={tts.ttsOpen}
          state={tts.ttsState}
          uiScheme={uiScheme}
          onClick={tts.requestTTS}
        />
      </div>
      {showStatusBarSlot && (
        <div data-testid="slot-status-bar">
          <ReaderTTSControlTrigger
            slot="status-bar"
            expanded={tts.ttsOpen}
            state={tts.ttsState}
            uiScheme={uiScheme}
            onClick={tts.requestTTS}
          />
        </div>
      )}

      {tts.ttsRequested && tts.runtimeReady && (
        <TTSControls
          expanded={tts.ttsOpen}
          onExpandedChange={tts.handleTTSExpandedChange}
          state={tts.ttsState}
          settings={{ rate: 1, voiceName: '', highlightMode: 'sentence' }}
          voices={[]}
          onStart={vi.fn(async () => false)}
          onStop={tts.stopTTS}
          onNext={vi.fn(async () => {})}
          onPrev={vi.fn(async () => {})}
          onUpdateSettings={vi.fn()}
          uiScheme={uiScheme}
          resumePromptVisible={tts.resumePromptVisible}
          resumePromptMessage={tts.resumePromptMessage}
          ttsStatus={{ headline: '准备朗读', detail: '选择开始', tone: 'idle' }}
          sleepTimer={{ mode: 'off', label: '关闭' }}
          onSleepTimerMinutes={vi.fn()}
          onClearSleepTimer={vi.fn()}
          onResume={tts.resumeTTS}
        />
      )}
    </div>
  );
}

describe('useReaderTTSBridge + useReaderSheets coordination', () => {
  beforeAll(() => {
    Object.defineProperty(window, 'matchMedia', {
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
      writable: true,
    });
  });

  function readSummary() {
    return JSON.parse(screen.getByTestId('state-summary').textContent ?? '{}') as {
      ttsOpen: boolean;
      showSearch: boolean;
      tocOpen: boolean;
      hasSheetOpen: boolean;
    };
  }

  it('opens the TTS drawer, closes TTS when Search opens via Cmd/Ctrl+F, and restores keyboard shortcuts afterwards', async () => {
    const onNext = vi.fn();
    const restoreCurrentHighlight = vi.fn();

    render(
      <ReaderTTSIntegrationHarness
        onNext={onNext}
        restoreCurrentHighlight={restoreCurrentHighlight}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'mount-runtime' }));

    const desktopTrigger = screen
      .getByTestId('slot-desktop')
      .querySelector('button[data-reader-tts-trigger="true"]') as HTMLButtonElement;
    fireEvent.click(desktopTrigger);

    await waitFor(() => {
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
    });
    expect(readSummary()).toMatchObject({
      ttsOpen: true,
      showSearch: false,
      hasSheetOpen: true,
    });

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(onNext).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(readSummary()).toMatchObject({
      ttsOpen: false,
      showSearch: true,
      hasSheetOpen: true,
    });
    expect(restoreCurrentHighlight).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'close-search' }));
    expect(readSummary()).toMatchObject({
      ttsOpen: false,
      showSearch: false,
      hasSheetOpen: false,
    });

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('keeps the TTS dialog open when a status-bar trigger unmounts and restores shortcuts on close', async () => {
    const onNext = vi.fn();
    const restoreCurrentHighlight = vi.fn();

    render(
      <ReaderTTSIntegrationHarness
        onNext={onNext}
        restoreCurrentHighlight={restoreCurrentHighlight}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'mount-runtime' }));

    const statusTrigger = screen
      .getByTestId('slot-status-bar')
      .querySelector('button[data-reader-tts-trigger="true"]') as HTMLButtonElement;
    fireEvent.click(statusTrigger);

    await waitFor(() => {
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
    });
    expect(readSummary()).toMatchObject({
      ttsOpen: true,
      hasSheetOpen: true,
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'toggle-status-bar' }));
    });

    // Trigger unmount no longer closes the page-level TTS drawer unexpectedly
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(readSummary()).toMatchObject({
      ttsOpen: true,
      hasSheetOpen: true,
    });

    fireEvent.click(screen.getByRole('button', { name: '关闭朗读控制' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(readSummary()).toMatchObject({
      ttsOpen: false,
      hasSheetOpen: false,
    });
    expect(restoreCurrentHighlight).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('mounts the real ReaderTTSRuntime without entering an infinite sync loop or rerendering parent on internal status changes', async () => {
    const syncSpy = vi.fn();
    const onParentRender = vi.fn();
    const hideHeader = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('[]', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    function RealRuntimeHarness() {
      const [overlayContainer, setOverlayContainer] = useState<HTMLDivElement | null>(null);
      const viewRef = useRef<ReaderViewHandle | null>(null);
      const [ttsOpen, setTtsOpen] = useState(false);
      const bridge = useReaderTTSBridge({
        hideHeader,
        ttsOpen,
        onTtsOpenChange: setTtsOpen,
      });
      useEffect(() => {
        onParentRender();
      });
      const { handleSyncSummary } = bridge;
      const handleSync = useCallback(
        (summary: ReaderTTSBridgeSummary | null) => {
          syncSpy(summary);
          handleSyncSummary(summary);
        },
        [handleSyncSummary],
      );

      return (
        <div ref={setOverlayContainer}>
          {bridge.ttsRequested && (
            <ReaderTTSRuntime
              viewRef={viewRef}
              bookId="book-1"
              expanded={bridge.ttsOpen}
              onExpandedChange={bridge.handleTTSExpandedChange}
              uiScheme={uiScheme}
              overlayContainer={overlayContainer}
              onSyncSummary={handleSync}
              actionsRef={bridge.actionsRef}
            />
          )}
          <button type="button" onClick={bridge.requestTTS}>
            open-real-tts
          </button>
          <span data-testid="runtime-ready">{String(bridge.runtimeReady)}</span>
        </div>
      );
    }

    try {
      render(<RealRuntimeHarness />);
      expect(screen.getByTestId('runtime-ready')).toHaveTextContent('false');

      fireEvent.click(screen.getByRole('button', { name: 'open-real-tts' }));

      await waitFor(() => {
        expect(screen.getByTestId('runtime-ready')).toHaveTextContent('true');
      });
      expect(screen.getByTitle('开始')).toBeVisible();
      expect(syncSpy.mock.calls.length).toBeLessThanOrEqual(3);

      const settledSyncCount = syncSpy.mock.calls.length;
      const settledParentRenderCount = onParentRender.mock.calls.length;

      // Updating sleep timer / settings changes ReaderTTSRuntime state without syncing or re-rendering the parent.
      fireEvent.click(screen.getByRole('button', { name: '15分' }));
      expect(screen.getByRole('button', { name: '15分' })).toHaveAttribute('aria-pressed', 'true');
      expect(syncSpy).toHaveBeenCalledTimes(settledSyncCount);
      expect(onParentRender).toHaveBeenCalledTimes(settledParentRenderCount);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('exercises stopTTS, resumeTTS, toggleTTSPlayback, and expanded state helpers', async () => {
    const hideHeader = vi.fn();
    const onTtsOpenChange = vi.fn();
    const stop = vi.fn();
    const resume = vi.fn(async () => {});
    const pause = vi.fn();

    function HelperActions({
      actionsRef,
    }: {
      actionsRef: React.RefObject<import('@/components/reader/ReaderTTSRuntime').ReaderTTSBridgeActions | null>;
    }) {
      useEffect(() => {
        actionsRef.current = { stop, resume, pause, restoreCurrentHighlight: vi.fn() };
      }, [actionsRef]);
      return null;
    }

    function HelperHarness() {
      const bridge = useReaderTTSBridge({ hideHeader, ttsOpen: false, onTtsOpenChange });
      return (
        <div>
          <HelperActions actionsRef={bridge.actionsRef} />
          <button type="button" onClick={bridge.stopTTS}>stop</button>
          <button type="button" onClick={bridge.resumeTTS}>resume</button>
          <button type="button" onClick={bridge.toggleTTSPlayback}>toggle</button>
          <button type="button" onClick={() => bridge.handleTTSExpandedChange(true)}>expand</button>
          <button type="button" onClick={() => bridge.handleSyncSummary({ ...DEFAULT_SUMMARY, state: 'playing' })}>play</button>
          <button type="button" onClick={() => bridge.handleSyncSummary({ ...DEFAULT_SUMMARY, state: 'paused' })}>pause-state</button>
        </div>
      );
    }

    render(<HelperHarness />);
    fireEvent.click(screen.getByRole('button', { name: 'expand' }));
    expect(onTtsOpenChange).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: 'stop' }));
    expect(stop).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'resume' }));
    expect(resume).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'play' }));
    expect(hideHeader).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    expect(pause).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'pause-state' }));
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    expect(resume).toHaveBeenCalledTimes(2);
  });
});
