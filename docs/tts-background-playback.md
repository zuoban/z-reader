# Mobile background reading

The reader uses one `HTMLAudioElement` for its lifetime. Uncached speech synthesis
streams audio progressively via WebSocket (with pooled idle connections and automatic
REST fallback) into `MediaSource` when supported, while cached audio is served from
client `Cache Storage` or zero-copy disk cache as MP3 blobs. A new chunk replaces the
element's source directly; the source is emptied only when the user stops reading or
leaves the reader. Conventional speeds (`0.75×–2.0×`) synthesize canonically at
`rate="+0%"` and apply pitch-preserving `HTMLAudioElement.playbackRate` locally so
speed changes stay instantaneous and share cache across speeds.

The first chunk is capped at 12 estimated seconds and can end sooner to start
playing without waiting for the next chapter. Stable text slices of at most
6 estimated seconds retain exact source offsets, word CFIs, and the original
sentence range. Later chunks target 90 seconds, with about 180 seconds of future
speech prepared in advance. Estimates include punctuation, Latin word
length/syllables, and the selected speech rate. Buffer planning learns a bounded
correction from decoded audio duration. SSML remains
below the backend's 32 KiB limit. Long sentences are split at word boundaries
when a complete word fits the chunk. Oversized words can still be split, with all
of their source text retained.

The text queue reads detached book sections and stores text plus EPUB CFIs.
Consumed text history is bounded; moving backward beyond that history reloads
the previous sentence by CFI instead of retaining the entire book in memory.
Each chunk starts audio prefetch as soon as its text is ready. Chunks can combine
cached chapters and finish with the text already available when the next chapter
requires a request. A failed chapter read leaves the speech cursor at that chapter.
Playback can finish the available audio and resume after the chapter returns.
Next/previous controls navigate original sentences rather than internal slices;
skipping never waits for unrelated audio prefetch. Numeric body text and ruby
base text are read. Semantic page markers, footnotes and their paragraphs, hidden
content, ruby annotations, scripts, and styles are excluded from speech.
Inline pronunciation overrides are used where they fit in the synthesized chunk.
Search and narration use UTF-16 offsets into the original text, including inline
content excluded from speech. Existing saved offsets remain readable.
Playback and prefetching do not navigate the visible renderer. Highlighting and
scrolling run only while the page is visible. Returning to the foreground aligns
the view with the current spoken location. Voice, rate, and style changes rebuild
the buffer from the current word when available. Highlight mode switches the visual
range without replacing audio, losing playback time, or rebuilding speech.
Progress writes are coalesced over two seconds and flushed on pause, navigation,
visibility changes, settings updates, and teardown.

## Pause and resume

- A natural end also fires a `pause` event. The player distinguishes it using
  the actual element's `ended` state, then continues to the next chunk.
- User pause and lock-screen pause preserve position and disable automatic
  foreground resumption. Lock-screen play is an idempotent resume operation.
  The sleep timer preserves the last spoken location when it stops playback.
- External pauses update application state. Foreground recovery checks the real
  element's paused state, and resumes the same audio position when available.
- Stopping, skipping, or starting another session invalidates older asynchronous
  work so a late synthesis response cannot restart playback.
- Permission failures retain the current chunk and saved session. They are not
  treated as malformed sentences and do not skip book content.

- Timeouts and temporary network/provider errors receive two cancellable retries
  with backoff. Rate-limit delays are honored even when received by prefetch;
  waits longer than one minute are surfaced for manual recovery. Only a provider
  `invalid_ssml` response receives one plain-text fallback. Exhausted retries
  preserve the chunk and expose a recovery action.
- The server queue/endpoint/synthesis budget totals 55 seconds; the client allows
  65 seconds per attempt. Stop remains enabled during initial preparation and
  retry waits. Voice previews and book audio share local audio focus so either
  playback stops the other, including when resumed from Media Session.

Media Session provides system playback controls. Screen Wake Lock keeps the
screen on when available and is reacquired after an automatic release. Neither
API grants a web page permanent background execution.

## Local diagnostics

Diagnostics are off by default. To investigate a device-specific interruption,
enable them in that browser's developer console before reproducing:

```js
localStorage.setItem('z-reader-tts-diagnostics', '1');
```

Read `window.__zReaderTTSDiagnostics` after reproducing. The in-memory ring keeps
the most recent 200 events, including visibility, playback state, media pause/end,
source replacement state, `play()` resolution/rejection, and preload outcomes.
First-audio latency, inter-chunk gaps, buffer misses, retry/recovery, buffer
readiness, and duration corrections are also recorded. Metadata is allowlisted
to finite categories, booleans, and numbers.
It is not uploaded and is lost on page reload. Events do not include book text,
SSML, authentication tokens, or audio URLs. Disable it with:

```js
localStorage.removeItem('z-reader-tts-diagnostics');
delete window.__zReaderTTSDiagnostics;
```

## Validation

Unit tests cover native pause/end ordering, single-player prefetching,
interruption recovery, cancellation races, buffer construction, saved-word
resumption, Media Session stability, and wake-lock reacquisition. The dedicated
Playwright suite uses a real browser decoder with generated PCM audio and checks
continuation while page visibility is hidden. It also checks that detached
chapter extraction leaves the current section unchanged, and that restoring an
unavailable chapter lets the reader resume there on the same audio element
without replaying the previous chapter.

For Android device acceptance, test a book longer than 30 minutes with the
configured speech provider:

1. Start reading, lock the screen mid-sentence, and verify several chunk boundaries
   and at least one chapter boundary continue without user interaction.
2. Switch to another app, then return. Verify the view follows the spoken location.
3. Pause and resume using the lock screen and a headset. Explicit pause must remain
   paused when reopening Chrome.
4. Interrupt playback with another audio app or a call. Verify the app does not
   repeatedly force playback while it is hidden and can resume without skipping.
5. Stop during synthesis, change voices, skip forward/backward, and reopen the
   book. Verify there is no stale playback or unexpected jump past failed audio.
6. Repeat with battery saver enabled and with a brief network interruption.

Browser tests cannot reproduce Android's operating-system audio focus or vendor
battery management. A browser process that is killed or a discarded page cannot
continue web playback. When synthesized over WebSocket, word highlighting and
in-chunk next/previous sentence seeking use provider `WordBoundary` and
`SentenceBoundary` timestamps cached alongside the audio (`/api/tts/boundaries`);
REST fallback entries continue to use estimated timing. Saved CFIs remain the
recovery location.

## Upgrade

There is no database migration or new speech-provider configuration. Upgrade the
container image normally, keeping `data/` and `uploads/` volumes. The release
bumps the service-worker cache version so the new frontend receives the matching
Foliate APIs. Reopen/refresh an already open reader after upgrading. Rollback uses
the previous image tag with the same persistent volumes.

## Real-provider measurement

Use `npm run test:tts:provider` only against an isolated deployment with your
speech service enabled. It requires `TTS_BENCH_BASE_URL` and `TTS_BENCH_TOKEN`
(the complete Authorization header value, for example `Bearer <session-token>`).
No destination or token is assumed. Keep credentials in the environment and out
of command history or report files.

The script plays two generic Chinese passages per round on one audio element.
It reports P50 and P95 for first audio, the gap between passages, and both
synthesis requests, plus the number of rounds whose next audio was ready in time.
The output contains aggregate JSON with no text, URLs, credentials, or raw errors.

| Variable | Values |
| --- | --- |
| `TTS_BENCH_SCENARIO` | `short` (default) plays two short passages. `long` pairs a short opening with a longer passage. |
| `TTS_BENCH_CACHE` | `normal` (default) uses the normal cache path. `bypass` sends `refresh_audio` for both requests to measure uncached synthesis. |
| `TTS_BENCH_ROUNDS` | `1`–`30`, default `1`. Use at least 20 rounds for a P95 comparison. Each round makes two requests and waits for the first passage to end. |

Use the same scenario and round count when comparing cache modes. To compare
warm-cache runs, first prime the scenario with one `normal` round. A `bypass`
run measures the refresh path of the application cache. Browser `playing`
measures decoder playback onset. The benchmark exercises the speech endpoint
and browser decoder. The background TTS browser suite covers reader chapter
loading and continuation separately.

The [recorded isolated sample](performance/tts-provider-2026-10-20.json) used one
round of the short scenario through the normal cache path.
