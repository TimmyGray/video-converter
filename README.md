# VideoForge – PWA Video Converter

A browser-based video converter built with Next.js, Material UI, and FFmpeg WebAssembly. Convert videos entirely in your browser — no server uploads required.

## Features

- 🎬 Convert between MP4, AVI, MOV, MKV, WEBM, and GIF formats
- 🔒 The browser UI converts video with FFmpeg WASM and can transcribe locally with Whisper. The folder watcher also offers a local GPU mode that ignores provider tokens.
- ☁️ In the browser UI, a Hugging Face token enables online transcription with hosted `whisper-large-v3` for non-translation jobs. If hosted transcription fails, the local engine takes over. Only Hugging Face receives audio. For optional transcript cleanup, the app sends text to Hugging Face first, then to OpenRouter if configured and needed. With only an OpenRouter token, cleanup goes directly to OpenRouter, starting with `qwen/qwen3.8-27b:free`. Without either token, processing stays on-device.
- 📱 Progressive Web App (PWA) with offline support
- 🎨 Dark theme with amber/orange glow aesthetics (Material UI)
- 📦 Drag-and-drop file upload
- �� Real-time conversion progress

## Architecture

```text
src/
├── app/              # Next.js App Router pages and layouts
│   ├── layout.tsx    # Root layout with ThemeRegistry
│   ├── page.tsx      # Main page
│   ├── manifest.ts   # PWA manifest
│   └── globals.css   # Global styles
├── components/       # React UI components
│   ├── ThemeRegistry.tsx      # MUI theme provider
│   ├── Header.tsx             # App header
│   ├── ConverterCard.tsx      # Main conversion card (orchestrator)
│   ├── ConverterCardDynamic.tsx # Client-side dynamic import wrapper
│   ├── FileDropZone.tsx       # Drag-and-drop upload zone
│   ├── FormatSelector.tsx     # Output format chip grid
│   ├── ConversionProgress.tsx # Progress bar/spinner
│   └── FileInfoCard.tsx       # File metadata + status display
├── hooks/            # Custom React hooks
│   ├── useFFmpeg.ts           # FFmpeg WASM loading and transcoding
│   └── useFileConverter.ts    # Full conversion flow orchestration
├── utils/            # Pure utility functions
│   ├── formatUtils.ts         # Video format metadata and validation
│   └── sizeUtils.ts           # File size formatting
└── types/            # TypeScript type definitions
    └── index.ts
```

## Getting Started

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Windows desktop: local Large V3

In the Windows x64 desktop application, choose **Transcription** and use the separate **Local Large V3** panel. Select **Download or verify model** to download the pinned model (about 3.1 GB, plus a 1 GiB free-space reserve) into the app data directory, then choose a local audio or video file and select **Transcribe locally**. Optionally enter start and end times in seconds. Save the result as TXT, SRT or VTT. A compatible NVIDIA GPU and driver are required; the desktop package provides the runtime and CUDA libraries, so no separate Python or Node.js installation is needed. This mode does not use cloud provider tokens and does not fall back to a hosted service. The existing browser/desktop Whisper Small mode remains separate.

## Folder watcher (unattended transcription)

A terminal service that transcribes new videos from a folder into `.txt` files, one at a time.

```bash
cp .env.example .env   # set WATCH_DIR and OUTPUT_DIR (absolute paths, both required)
npm run watch:transcribe
```

- Only videos larger than 5 MiB and smaller than 2 GiB are processed (`.mp4 .mkv .webm .mov .avi .m4v`, top level of the folder). A file is picked up once its size has stopped changing for 10 s.
- Each file is processed once; the record lives in `OUTPUT_DIR/.videoforge-watch-state.json`. Failed and cancelled files are not retried; delete their entry (or re-save the file) to run them again.
- The default `LOCAL_ENGINE=onnx` uses ONNX Whisper Small on CPU and downloads its weights on first use. In this mode `HF_TOKEN` enables hosted transcription with local fallback and transcript cleanup. `OPENROUTER_TOKEN` also enables remote cleanup, even without `HF_TOKEN`. Leave both blank for local Small with no cleanup.
- Only one copy can run at a time. A second start prints the PID, start time and folders of the running one and exits with code 1. The lock is a loopback port (`INSTANCE_PORT`, default 47631) that the system releases when the process dies, so a crash never leaves it stuck. Set `INSTANCE_PORT` if another program uses that port.
- Hotkeys: `space` pause/resume the file being processed, `c` cancel it, `p` pause watching (the running file finishes), `s` start watching, `q` or Ctrl+C quit.
- Pausing a file freezes ffmpeg and the on-device engine at once (Linux and macOS; on Windows only the network steps pause) and holds the next hosted or cleanup request; a request already in flight finishes first. Time spent paused is not counted in the elapsed clock.
- In `onnx` mode, `HF_POLISH_MODELS` and `OPENROUTER_POLISH_MODELS` in `.env` replace the models used for the AI cleanup (comma separated, tried in order, `org/model[:provider]`). Leave them empty for the built-in lists. For each enabled cleanup provider, the Engine line lists the configured models or says `default models` when no override is set.

### Local Faster Whisper Large V3 on NVIDIA

The folder watcher can run one local GPU job at a time on Linux. It uses CUDA device 0, CTranslate2 `int8_float16`, a single worker, up to two CPU inference threads and the bundled Silero voice activity detector. The watcher checks for at least 4608 MiB free via `nvidia-smi` before loading the model. The Python child exits after each file to release GPU memory. The browser engine and this separate Linux watcher are independent of the Windows desktop Large V3 mode.

Run the following once from the repository root with Python 3.12, `uv` and an NVIDIA driver compatible with CUDA 12. This setup downloads the packages and [Systran model](https://huggingface.co/Systran/faster-whisper-large-v3) into an ignored directory. The command uses mode `0700` for a new directory. Check permissions separately if it already exists.

```bash
mkdir -p -m 700 .local-whisper
uv venv --python 3.12 .local-whisper/venv
uv pip install --python .local-whisper/venv/bin/python --only-binary=:all: -r service/requirements-faster-whisper.txt
HF_HUB_DISABLE_IMPLICIT_TOKEN=1 .local-whisper/venv/bin/hf download Systran/faster-whisper-large-v3 \
  config.json preprocessor_config.json tokenizer.json vocabulary.json model.bin \
  --revision edaa852ec7e145841d8ffdb056a99866b5f0a478 --local-dir .local-whisper/large-v3
echo "69f74147e3334731bc3a76048724833325d2ec74642fb52620eda87352e3d4f1  .local-whisper/large-v3/model.bin" | sha256sum --check
```

Once the current watcher is idle and stopped, launch it with these overrides or set the corresponding absolute paths in `.env`.

```bash
LOCAL_ENGINE=faster-whisper \
FASTER_WHISPER_PYTHON="$PWD/.local-whisper/venv/bin/python" \
FASTER_WHISPER_MODEL_DIR="$PWD/.local-whisper/large-v3" \
npm run watch:transcribe
```

This mode ignores both provider tokens and disables hosted transcription and all cleanup. It only opens local weights. Missing paths fail startup. GPU or decoder failures are reported through the usual failed-file ledger and never trigger a cloud request. The watcher retains its 60-second segment progress, pause, cancel, stall recovery and atomic TXT output.

If a word repeats eight or more times in a row within a segment, the worker decodes that minute once more without timestamp tokens. It uses the second reading only if it contains text and the repetition is gone. That minute can have coarser chunk timestamps. To return to the previous engine, set `LOCAL_ENGINE=onnx` on the next launch. Existing ledger entries still apply.

## Testing

```bash
npm test
python3 -B -m unittest discover -s src/__tests__/service -p 'test_faster_whisper_worker.py'
```

## Building

```bash
npm run build
npm start
```

## Docker

This repository includes a production multi-stage Dockerfile based on Next.js standalone output.

Build the image:

```bash
docker build -t videoforge .
```

Run the container:

```bash
docker run --rm -p 3000:3000 videoforge
```

Then open [http://localhost:3000](http://localhost:3000).

Optional runtime environment variables:

- `PORT` (default `3000`)
- `HOSTNAME` (default `0.0.0.0`)

Example:

```bash
docker run --rm -p 8080:8080 -e PORT=8080 videoforge
```

Notes:

- FFmpeg core assets are prepared during `npm run build`, so the container image includes local FFmpeg WASM assets.
- GUI-based desktop native save dialogs are not available in typical container/server deployments. In Docker deployments, use browser download behavior or a browser that supports the File System Access API.

## Release Bundle (one-click browser start)

Create a distributable folder that can be shared as a release artifact:

```bash
npm run release:build
```

This generates:

- `release/video-forge/start.cmd` (Windows)
- `release/video-forge/start.sh` (macOS/Linux)

End users can run one of these files to start the app and open it in a browser automatically.
On macOS/Linux, make `start.sh` executable once before first launch (`chmod +x start.sh`).

## Desktop Installers (Tauri)

Build desktop installers from this repo (no Node.js install required on end-user machines):

```bash
npm run tauri:build
```

Generated installers are placed under `src-tauri/target/release/bundle/`:

- Windows: `.msi` / setup `.exe`
- macOS: `.dmg`
- Linux: `.AppImage` / `.deb`

## GitHub Release Automation

A GitHub Actions workflow publishes:

- Browser bundle archives (`.zip` and `.tar.gz`) from `release/video-forge`
- Desktop installer artifacts built with Tauri for Windows, macOS, and Linux

### Automatic release on tag push

```bash
git tag v1.0.0
git push origin v1.0.0
```

### Manual release from Actions tab

Run the **Release** workflow and provide `tag_name` (for example `v1.0.0`).

## Run production build and open browser automatically

```bash
npm run build
npm run start:browser
```

## Technology Stack

- **Next.js 16** – App Router, TypeScript, Turbopack
- **Material UI v6** – Component library with custom dark theme
- **@ffmpeg/ffmpeg** – FFmpeg compiled to WebAssembly
- **Jest + React Testing Library** – Unit and component tests

## PWA

The app includes a web manifest and Cross-Origin isolation headers required for SharedArrayBuffer (FFmpeg WASM threading).
