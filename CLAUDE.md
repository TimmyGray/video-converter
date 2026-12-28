# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Project overview

VideoForge is a **client-side-first** video toolkit (Next.js 16 App Router, React 19, MUI 9). The browser UI processes media via WebAssembly and can optionally send audio or transcript text to configured providers (see below). The UI ships as a Next.js standalone server, a static-export desktop web bundle, and a Tauri desktop app. The separate folder watcher (`npm run watch:transcribe`, [service/main.ts](service/main.ts)) defaults to ONNX Whisper Small on CPU for local transcription. With `LOCAL_ENGINE=faster-whisper`, it uses a local CUDA worker and ignores both provider tokens.

## Commands

```bash
npm run dev                 # Dev server (runs prepare:assets first via predev)
npm test                    # Jest (jsdom)
npm test -- formatUtils     # Single test file by name fragment
npm test -- -t "crop"       # Single test by name pattern
npm run lint                # ESLint (eslint-config-next)
npm run build               # Standalone build (default output mode)
npm run build:desktop:web   # Static export build (NEXT_OUTPUT_MODE=export -> ./out)
npm run tauri:dev           # Tauri desktop dev
npm run tauri:build         # Tauri desktop bundle
npm run release:build       # Standalone build + create-release bundle
```

`predev`/`build` run `prepare:assets`, which copies FFmpeg core (`prepare:ffmpeg-assets`) and ONNX Runtime WASM (`prepare:onnx-assets`) from `node_modules` into `public/`. **If FFmpeg or transcription fails to load after a dependency change, re-run `npm run prepare:assets` and rebuild** — the assets must be served same-origin (see below).

Before merging build/runtime changes, the project convention (`.github/instructions/build-modes-and-runtime-guards.instructions.md`) is to run: `npm run lint`, `npm test`, `npm run build`, `npm run build:desktop:web`, and `npm run tauri:build` when desktop packaging is touched.

## Architecture

### Conversion flow (the core)

`ConverterCard` (UI orchestrator) → `useFileConverter` (state machine) → `useFFmpeg` / `useTranscriber` (engines).

- **[useFileConverter.ts](src/hooks/useFileConverter.ts)** owns the single `ConversionJob` state object and drives one of three `ConversionMode`s: `video`, `audio-extraction` (→ mp3), `transcription` (→ txt/srt/vtt). It remembers the last-used format per mode (`lastVideoFormatRef` / `lastTranscriptFormatRef`) so switching modes restores a sensible format, and revokes stale blob object URLs on mode/format switch and reset. Output format determines everything downstream.
- **[useFFmpeg.ts](src/hooks/useFFmpeg.ts)** loads FFmpeg WASM with a **4-tier fallback ladder**: local multithreaded → local single-threaded → CDN multithreaded → CDN single-threaded. Multithreaded requires COOP/COEP headers (set in `next.config.ts` for standalone; provided by the desktop shell otherwise). `transcode` and `extractPcmWav` write the input to FFmpeg's virtual FS, run command attempts, then read/blob/clean up.
- **[ffmpegCommandPlanner.ts](src/hooks/ffmpegCommandPlanner.ts)** is a pure module returning arrays of FFmpeg arg-vectors. `getCommandAttempts` returns **ordered fallbacks tried until exit code 0** (e.g. webm: stream-copy if applicable → tuned libvpx → plain libvpx → bare remux). `getWavNormalizeCommand` produces the deterministic 16 kHz mono PCM WAV that Whisper consumes. Keep this module free of React/side effects — it's unit-tested in isolation.
- **Transcription pipeline**: FFmpeg normalizes to 16 kHz WAV (0–15% of progress bar) → `decodeWavToPcm16k` ([audioUtils.ts](src/utils/audioUtils.ts)) → Whisper runs in a **Web Worker** ([whisper.worker.ts](src/workers/whisper.worker.ts), model download 15–80%, inference 80–100%) → transcript serialized to txt/srt/vtt ([subtitleUtils.ts](src/utils/subtitleUtils.ts)). `useTranscriber` is a thin hook over [localTranscriptionSession.ts](src/utils/localTranscriptionSession.ts), a pure main-thread **supervisor**: the worker reports per segment (`segment` / `segment-skipped` / throttled `heartbeat`), and a watchdog (3 min without a message after load, 10 min during load) terminates a hung worker, skips that segment and restarts a fresh worker from the next one (single ONNX thread after 2 stalls in a row, gives up after 4). Skipped stretches surface as the non-blocking `localTranscriptionNotice`. Segment geometry (60s segments, 30s windows, token caps) lives in [transcriptionSegments.ts](src/utils/transcriptionSegments.ts) and is shared by both engines. Both paths stream partial text per 60s segment via `onPartialText`.
- **Optional hosted transcription** ([hfTranscribe.ts](src/utils/hfTranscribe.ts)): when a user-supplied HF token ([hfToken.ts](src/utils/hfToken.ts), localStorage) is set, the browser is online, and `translate` is off, `useFileConverter` POSTs 60s audio slices to HF's hosted `whisper-large-v3` instead of the local worker. **This is the one path that uploads audio off-device** — token stays in localStorage, sent browser→HF directly (no server proxy, so it works in all three runtimes). Any hosted failure (offline/CORS/HTTP/parse) falls back to the local worker via try/catch and surfaces a non-blocking warning notice, so the offline guarantee holds whenever no token is set. Segments the hosted engine already finished are kept (`onCheckpoint`) and the local run resumes at the next segment boundary (`startSegment`).
- **Optional AI transcript polish** ([hfPolish.ts](src/utils/hfPolish.ts)): with a token set (any transcription engine), the finished plain text is sent browser→HF chat completions in ≤3500-char sentence blocks for correction, over a **model fallback ladder** (`POLISH_MODELS`: `swiss-ai/Apertus-8B-Instruct-2509:publicai` → `speakleash/Bielik-11B-v3.0-Instruct:publicai`, pinned once one answers). Apertus is first because Bielik requires accepting an additional model-access condition; the explicit `publicai` provider selection targets Public AI's currently free public-access utility instead of consuming the paid-provider route; pricing and availability may change. 402/403 advance to the next configured candidate (403 can mean the selected model is gated), while 401/429 abort it — **the second token-gated upload path (transcript text)**. The ladder exists because HF routes to third parties and a model can be unavailable to an account (provider down); the router can answer 503, and **its 503 path omits CORS headers**, so the browser reports an opaque `TypeError: Failed to fetch` with no status. Treat a status-less polish failure as "try the next model", not "offline". Per-block sanity guardrails (length ratio, `finish_reason`) keep raw text on suspicious output; any failure keeps the raw transcript + shows a notice. Polish touches only the panel/`txt` output — `srt`/`vtt` chunks stay raw.

### Whisper worker specifics

Uses `@huggingface/transformers` with model `onnx-community/whisper-small`. Has its own **device fallback ladder**: WebGPU (q4) → WASM q8 with graph optimization *disabled* → WASM fp32. The disabled-optimization and same-origin ONNX path (`/ort/`, populated by `prepare-onnx-assets.mjs`) both work around bugs/CORS in onnxruntime-web — transformers.js pins a dev prerelease, which `package.json` `overrides` replaces with the stable `1.26.0` of the same line; read the long comments in the worker before touching device/dtype config. Transcription runs in fixed 60-second windows for real progress reporting and to curb Whisper repetition.

Two transformers.js 4.x traps the worker deliberately avoids (see agent-learnings):
- **Always pass `max_new_tokens`** (`MAX_NEW_TOKENS_PER_WINDOW`). With timestamps and no explicit cap, Whisper's `generate` uses `_generate_with_seek`, which never advances when the last timestamp pair is `<|0.00|>` and hangs forever. A `SegmentStreamer` token budget is a second, in-band guard.
- **Never pass `language: undefined`** — transformers.js then silently forces `<|en|>` and "translates" other languages into hallucinated English. "Auto-detect" runs our own language identification (`detectLanguage`: one decoder step after `<|startoftranscript|>` over the loudest 30s windows) and pins the result for restarted workers.

### Multi-runtime save (`SaveDestinationDialog`)

The "choose destination" save path must preserve **all three** capability routes — regressions here are documented in [agent-learnings.md](agent-learnings.md). Never gate the primary save action on just one:
1. Browser **File System Access API** (`showSaveFilePicker`, Chromium secure contexts).
2. **Tauri** native dialog (`invoke('save_file_with_dialog')`, detected via `__TAURI__`/`__TAURI_INTERNALS__`).
3. Local **Node route** `/api/native-save` (zenity on Linux, osascript on macOS, PowerShell SaveFileDialog on Windows) for the standalone/browser-release variant.

Browser download is always the final fallback.

### Dual build modes

Output mode is switched by `NEXT_OUTPUT_MODE` in [next.config.ts](next.config.ts): `export` (static, for Tauri/`out/`) vs `standalone` (default). COOP/COEP headers are only emitted in standalone mode. **Route segment config (`dynamic`, `runtime`, etc.) must be static literals**, not runtime expressions — export mode requires static analyzability; put environment branching inside handler bodies (see `/api/native-save` and agent-learnings).

## Testing

Jest + ts-jest + jsdom, config in [jest.config.ts](jest.config.ts). `@/` maps to `src/`. Tests live in `src/__tests__/` mirroring the source tree. `@ffmpeg/*` is not transform-ignored so it can be imported in tests. Pointer/drag components that clamp min/max (crop selectors) need test inputs seeded *inside* the movable range — see agent-learnings for prior mistakes.

## Project conventions

- **`agent-learnings.md`** logs concrete past regressions (crop handle substring matching, clamped test values, route segment config, save-capability gating). Skim it before working on crop UI, save flow, or build modes.
- The `@AGENTS.md` note above is a hard rule: this Next.js version has breaking changes vs. training data — check `node_modules/next/dist/docs/` before writing Next-specific code.
- Blob object URLs are manually revoked throughout `useFileConverter`; preserve that lifecycle when adding output-producing paths to avoid leaks.
