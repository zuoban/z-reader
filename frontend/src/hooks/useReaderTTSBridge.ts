import { useCallback, useEffect, useRef, useState } from "react";
import { prepareReaderOutput } from "@/lib/tts/reader-audio";
import type {
  ReaderTTSBridgeActions,
  ReaderTTSBridgeSummary,
} from "@/components/reader/ReaderTTSRuntime";

const TTS_WARMUP_COOLDOWN_MS = 30_000;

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
  const lastWarmupAtRef = useRef<number | null>(null);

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

  const jumpToTTSLocation = useCallback(
    (cfi: string, options?: { autoPlay?: boolean }) => {
      return actionsRef.current?.jumpToCFI(cfi, options);
    },
    [],
  );

  const prevTtsOpenRef = useRef(ttsOpen);
  useEffect(() => {
    if (prevTtsOpenRef.current && !ttsOpen) {
      actionsRef.current?.restoreCurrentHighlight();
    }
    prevTtsOpenRef.current = ttsOpen;
  }, [ttsOpen]);

  const triggerTTSWarmup = useCallback(() => {
    if (typeof fetch !== "function") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (summaryRef.current?.state === "playing") return;
    const now = Date.now();
    if (
      lastWarmupAtRef.current !== null &&
      now - lastWarmupAtRef.current < TTS_WARMUP_COOLDOWN_MS
    ) {
      return;
    }
    lastWarmupAtRef.current = now;
    void fetch("/api/tts/warmup", {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
    }).catch(() => {});
  }, []);

  const requestTTS = useCallback(() => {
    prepareReaderOutput();
    triggerTTSWarmup();
    setTTSRequested(true);
    onTtsOpenChange(true);
  }, [onTtsOpenChange, triggerTTSWarmup]);

  const handleTTSExpandedChange = useCallback(
    (expanded: boolean) => {
      if (expanded) {
        prepareReaderOutput();
        triggerTTSWarmup();
        setTTSRequested(true);
      }
      onTtsOpenChange(expanded);
    },
    [onTtsOpenChange, triggerTTSWarmup],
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
    jumpToTTSLocation,
  };
}
