// Keep the reader's single media element available before the lazy TTS runtime loads.
let audio: HTMLAudioElement | undefined;

export function readerAudio() {
  return audio ??= new Audio();
}

export function prepareReaderOutput() {
  if (audio || typeof HTMLMediaElement.prototype.setSinkId !== 'function') return;
  // Resolving the default output can start the browser audio service asynchronously.
  // Never start playback, enumerate devices or change an existing player's route.
  try {
    void readerAudio().setSinkId('').catch(() => {});
  } catch {
    // Embedded browsers can block speaker selection but still allow playback.
  }
}
