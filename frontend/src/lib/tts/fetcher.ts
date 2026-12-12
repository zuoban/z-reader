import { createAbortController } from '@/lib/config';
import { requestTTSAudio, TTSRequestError } from '@/lib/tts-request';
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
