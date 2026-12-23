import { createAbortController } from '@/lib/config';
import {
  requestTTSAudio,
  requestTTSAudioSource,
  requestTTSChunkSource,
  TTSRequestError,
  type TTSAudioSource,
  type TTSChunkStreamSource,
} from '@/lib/tts-request';
import { TTS_REQUEST_TIMEOUT_MS } from './types';

export class TTSAudioFetcher {
  private activeAbortController: AbortController | null = null;
  private providerRetryNotBefore = 0;
  private providerRetryError: TTSRequestError | null = null;

  abortActive(): void {
    this.activeAbortController?.abort();
    this.activeAbortController = null;
  }

  async fetchActive(ssml: string, refreshAudio: boolean): Promise<Blob> {
    const { controller, timeoutId } = createAbortController(TTS_REQUEST_TIMEOUT_MS);
    this.activeAbortController = controller;
    try {
      return await this.fetchWithController(ssml, controller, refreshAudio);
    } finally {
      clearTimeout(timeoutId);
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    }
  }

  private recordCooldown(error: unknown): void {
    if (error instanceof TTSRequestError && [429, 503].includes(error.status) &&
        error.retryAfterMs > 0) {
      const retryNotBefore = Date.now() + error.retryAfterMs;
      if (retryNotBefore > this.providerRetryNotBefore) {
        this.providerRetryNotBefore = retryNotBefore;
        this.providerRetryError = error;
      }
    }
  }

  async fetchChunkSource(
    ssml: string,
    controller: AbortController,
    refreshAudio = false,
  ): Promise<TTSChunkStreamSource> {
    controller.signal.throwIfAborted();
    const remaining = this.providerRetryNotBefore - Date.now();
    if (this.providerRetryError && remaining > 0) {
      throw new TTSRequestError(
        this.providerRetryError.status,
        this.providerRetryError.code,
        remaining,
      );
    }
    try {
      return await requestTTSChunkSource(ssml, controller.signal, refreshAudio);
    } catch (error) {
      this.recordCooldown(error);
      throw error;
    }
  }

  async fetchActiveSource(ssml: string, refreshAudio: boolean): Promise<{
    source: TTSAudioSource;
    cleanup: () => void;
  }> {
    const { controller, timeoutId } = createAbortController(TTS_REQUEST_TIMEOUT_MS);
    this.activeAbortController = controller;
    const cleanup = () => {
      clearTimeout(timeoutId);
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    };
    try {
      controller.signal.throwIfAborted();
      const remaining = this.providerRetryNotBefore - Date.now();
      if (this.providerRetryError && remaining > 0) {
        throw new TTSRequestError(
          this.providerRetryError.status,
          this.providerRetryError.code,
          remaining,
        );
      }
      const source = await requestTTSAudioSource(ssml, controller.signal, refreshAudio);
      if (source.kind === 'blob') {
        cleanup();
      } else {
        void source.complete.finally(cleanup);
      }
      return { source, cleanup };
    } catch (error) {
      cleanup();
      if (error instanceof TTSRequestError && [429, 503].includes(error.status) &&
          error.retryAfterMs > 0) {
        const retryNotBefore = Date.now() + error.retryAfterMs;
        if (retryNotBefore > this.providerRetryNotBefore) {
          this.providerRetryNotBefore = retryNotBefore;
          this.providerRetryError = error;
        }
      }
      throw error;
    }
  }

  async fetchWithControllerMeta(
    ssml: string,
    controller: AbortController,
    refreshAudio = false,
  ): Promise<{ blob: Blob; boundaryKey?: string; hasBoundaries?: boolean }> {
    controller.signal.throwIfAborted();
    const remaining = this.providerRetryNotBefore - Date.now();
    if (this.providerRetryError && remaining > 0) {
      throw new TTSRequestError(
        this.providerRetryError.status,
        this.providerRetryError.code,
        remaining,
      );
    }

    try {
      const source = await requestTTSAudioSource(ssml, controller.signal, refreshAudio);
      if (source.kind === 'blob') {
        return {
          blob: source.blob,
          boundaryKey: source.boundaryKey,
          hasBoundaries: source.hasBoundaries,
        };
      }
      const blob = await source.complete;
      if (!blob) throw new DOMException('Playback was cancelled', 'AbortError');
      return {
        blob,
        boundaryKey: source.boundaryKey,
        hasBoundaries: source.hasBoundaries,
      };
    } catch (error) {
      if (error instanceof TTSRequestError && [429, 503].includes(error.status) &&
          error.retryAfterMs > 0) {
        const retryNotBefore = Date.now() + error.retryAfterMs;
        if (retryNotBefore > this.providerRetryNotBefore) {
          this.providerRetryNotBefore = retryNotBefore;
          this.providerRetryError = error;
        }
      }
      throw error;
    }
  }

  async fetchWithController(
    ssml: string,
    controller: AbortController,
    refreshAudio = false,
  ): Promise<Blob> {
    controller.signal.throwIfAborted();
    const remaining = this.providerRetryNotBefore - Date.now();
    if (this.providerRetryError && remaining > 0) {
      throw new TTSRequestError(
        this.providerRetryError.status,
        this.providerRetryError.code,
        remaining,
      );
    }

    try {
      return await requestTTSAudio(ssml, controller.signal, refreshAudio);
    } catch (error) {
      // A failed background prefetch must not discard a provider's cooldown.
      // It applies to every following chunk, including a different SSML key.
      if (error instanceof TTSRequestError && [429, 503].includes(error.status) &&
          error.retryAfterMs > 0) {
        const retryNotBefore = Date.now() + error.retryAfterMs;
        if (retryNotBefore > this.providerRetryNotBefore) {
          this.providerRetryNotBefore = retryNotBefore;
          this.providerRetryError = error;
        }
      }
      throw error;
    }
  }
}
