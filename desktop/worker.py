"""One local Windows desktop model operation, using a line-delimited JSON protocol."""

import json
import math
import re
from itertools import groupby
import os
from pathlib import Path
import sys

if __package__:
    from .model_download import download_model, verify_model
else:
    from model_download import download_model, verify_model

# The inference process is offline even when unrelated provider tokens exist.
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"

LANGUAGES = {
    "english": "en", "spanish": "es", "french": "fr", "german": "de",
    "italian": "it", "portuguese": "pt", "russian": "ru", "ukrainian": "uk",
    "japanese": "ja", "korean": "ko", "chinese": "zh", "arabic": "ar", "hindi": "hi",
}
SAMPLE_RATE = 16000
_DLL_HANDLES = []


def configure_windows_dlls():
    if os.name != "nt":
        return
    root = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent.parent))
    for component in ("cublas", "cudnn"):
        folder = root / "nvidia" / component / "bin"
        if not folder.is_dir():
            raise RuntimeError("The bundled CUDA libraries are missing.")
        _DLL_HANDLES.append(os.add_dll_directory(str(folder)))


def emit(event, **data):
    print(json.dumps({"type": event, **data}, ensure_ascii=False), flush=True)


def transcribe(request, model_factory=None, decode=None, verify=verify_model):
    source = request.get("source")
    model_dir = request.get("modelDir")
    language = request.get("language")
    translate = request.get("translate", False)
    if not isinstance(source, str) or not Path(source).is_file() or not isinstance(model_dir, str):
        raise ValueError("A valid input file and model directory are required.")
    if language is not None and language not in LANGUAGES:
        raise ValueError("Unsupported transcription language.")
    if type(translate) is not bool:
        raise ValueError("Invalid translation option.")
    trim = request.get("trim")
    if trim is not None:
        if (not isinstance(trim, dict) or type(trim.get("start")) not in (int, float)
                or type(trim.get("end")) not in (int, float)
                or not math.isfinite(trim["start"]) or not math.isfinite(trim["end"])
                or trim["start"] < 0 or trim["end"] <= trim["start"]):
            raise ValueError("Invalid trim range.")
    if not verify(model_dir):
        raise ValueError("The local Large V3 model is missing or failed integrity verification.")
    if model_factory is None or decode is None:
        configure_windows_dlls()
        from faster_whisper import WhisperModel
        from faster_whisper.audio import decode_audio
        model_factory, decode = WhisperModel, decode_audio
    emit("stage", stage="loading")
    model = model_factory(model_dir, device="cuda", device_index=0,
                          compute_type="int8_float16", cpu_threads=2,
                          num_workers=1, local_files_only=True)
    emit("stage", stage="decoding")
    audio = decode(source, sampling_rate=SAMPLE_RATE)
    if trim is not None:
        audio = audio[int(trim["start"] * SAMPLE_RATE):int(trim["end"] * SAMPLE_RATE)]
    if len(audio) == 0:
        raise ValueError("The selected range contains no audio.")
    emit("stage", stage="transcribing")
    duration = len(audio) / SAMPLE_RATE
    chunks = []
    resolved_language = LANGUAGES.get(language)
    window_size = 60 * SAMPLE_RATE
    for begin in range(0, len(audio), window_size):
        window = audio[begin:begin + window_size]
        offset = begin / SAMPLE_RATE
        length = len(window) / SAMPLE_RATE
        options = dict(language=resolved_language, task="translate" if translate else "transcribe",
                       beam_size=5, temperature=0.0, condition_on_previous_text=False,
                       no_repeat_ngram_size=4, vad_filter=True)
        segments, info = model.transcribe(window, **options)
        if resolved_language is None and info.duration_after_vad > 0:
            resolved_language = info.language
        def collect(parts):
            collected = []
            for segment in parts:
                start = min(length, max(0.0, segment.start))
                end = min(length, max(start, segment.end))
                if segment.text.strip():
                    collected.append({"text": segment.text, "timestamp": [offset + start, offset + end]})
            return collected
        candidate = collect(segments)
        def has_loop(parts):
            words = re.findall(r"\w+", "".join(part["text"] for part in parts).casefold())
            return any(sum(1 for _ in run) >= 8 for _, run in groupby(words))
        if has_loop(candidate):
            retry, _ = model.transcribe(window, **options, without_timestamps=True)
            alternative = collect(retry)
            if alternative and not has_loop(alternative):
                candidate = alternative
        for chunk in candidate:
            chunks.append(chunk)
            emit("segment", chunk=chunk, progress=min(100, 100 * chunk["timestamp"][1] / duration))
    emit("done", chunks=chunks, language=resolved_language)



def main():
    # The Rust pipe protocol is UTF-8 regardless of the Windows ANSI code page.
    sys.stdin.reconfigure(encoding="utf-8", errors="strict")
    sys.stdout.reconfigure(encoding="utf-8", errors="strict")
    try:
        request = json.loads(sys.stdin.readline())
        if not isinstance(request, dict):
            raise ValueError("Invalid request.")
        if request.get("action") == "download":
            model_dir = request.get("modelDir")
            if not isinstance(model_dir, str):
                raise ValueError("A model directory is required.")
            download_model(model_dir, lambda done, total: emit("download", done=done, total=total))
            emit("done")
        elif request.get("action") == "transcribe":
            transcribe(request)
        else:
            raise ValueError("Unsupported operation.")
    except Exception as error:
        # Do not expose paths, audio content or provider credentials to the UI.
        action = request.get("action") if isinstance(locals().get("request"), dict) else None
        if action == "download":
            message = "Model download failed. Check internet access, free disk space and model integrity."
        else:
            message = "Local transcription failed. Check the NVIDIA GPU and driver, model files and input audio."
        emit("error", message=message)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
