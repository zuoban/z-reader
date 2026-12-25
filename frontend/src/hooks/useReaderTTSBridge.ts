import { useCallback, useEffect, useRef, useState } from "react";
import { prepareReaderOutput } from "@/lib/tts/reader-audio";
import type {
  ReaderTTSBridgeActions,
  ReaderTTSBridgeSummary,
} from "@/components/reader/ReaderTTSRuntime";

interface UseReaderTTSBridgeOptions {
  hideHeader: () => void;
  ttsOpen: boolean;
  onTtsOpenChange: (open: boolean) => void;
}

function isSameSummary(
  a: ReaderTTSBridgeSummary | null,
  b: ReaderTTSBridgeSummary | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.state === b.state &&
    a.preparing === b.preparing &&
    a.resumePromptVisible === b.resumePromptVisible &&
    a.resumePromptMessage === b.resumePromptMessage
  );
}

export function useReaderTTSBridge({
  hideHeader,
  ttsOpen,
  onTtsOpenChange,
}: UseReaderTTSBridgeOptions) {
  const [ttsRequested, setTTSRequested] = useState(false);
  const [summary, setSummary] = useState<ReaderTTSBridgeSummary | null>(null);
  const summaryRef = useRef<ReaderTTSBridgeSummary | null>(null);
  const actionsRef = useRef<ReaderTTSBridgeActions | null>(null);

  const handleSyncSummary = useCallback(
    (next: ReaderTTSBridgeSummary | null) => {
      summaryRef.current = next;
      setSummary((prev) => (isSameSummary(prev, next) ? prev : next));
    },
    [],
  );

  const ttsState = summary?.state ?? "stopped";
  const resumePromptVisible = summary?.resumePromptVisible ?? false;
  const resumePromptMessage = summary?.resumePromptMessage ?? "";

  const stopTTS = useCallback(() => {
    actionsRef.current?.stop();
  }, []);

  const resumeTTS = useCallback(() => {
    return actionsRef.current?.resume();
  }, []);

  const toggleTTSPlayback = useCallback(() => {
    const current = summaryRef.current;
    const actions = actionsRef.current;
    if (!current || !actions || current.preparing) return;
    if (current.state === "playing") actions.pause();
    else if (current.state === "paused") void actions.resume();
  }, []);

  const prevTtsOpenRef = useRef(ttsOpen);
  useEffect(() => {
    if (prevTtsOpenRef.current && !ttsOpen) {
      actionsRef.current?.restoreCurrentHighlight();
    }
    prevTtsOpenRef.current = ttsOpen;
  }, [ttsOpen]);

  const requestTTS = useCallback(() => {
    prepareReaderOutput();
    setTTSRequested(true);
    onTtsOpenChange(true);
  }, [onTtsOpenChange]);

  useEffect(() => {
    if (!ttsRequested) return;
    void fetch('/api/tts/warmup', {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
    }).catch(() => {});
  }, [ttsRequested]);

  const handleTTSExpandedChange = useCallback(
    (expanded: boolean) => {
      if (expanded) {
        setTTSRequested(true);
      }
      onTtsOpenChange(expanded);
    },
    [onTtsOpenChange],
  );

  useEffect(() => {
    if (ttsState === "playing") {
      hideHeader();
    }
  }, [hideHeader, ttsState]);

  return {
    ttsRequested,
    runtimeReady: summary !== null,
    ttsOpen,
    ttsState,
    resumePromptVisible,
    resumePromptMessage,
    requestTTS,
    handleTTSExpandedChange,
    toggleTTSPlayback,
    handleSyncSummary,
    actionsRef,
    stopTTS,
    resumeTTS,
  };
}
