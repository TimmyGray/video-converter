"""One local Faster Whisper pass. stdin is a JSON header followed by float32 PCM."""

from itertools import groupby
import ctypes
import json
import os
from pathlib import Path
import re
import site
import signal
import subprocess
import sys
import time


def protect_against_parent_death(expected_parent):
    if sys.platform != "linux":
        return
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0:  # PR_SET_PDEATHSIG
        errno = ctypes.get_errno()
        raise OSError(errno, os.strerror(errno))
    # The parent could have died before prctl installed the signal.
    if os.getppid() != expected_parent:
        raise RuntimeError("Faster Whisper parent process has exited")


def load_cuda_libraries():
    # The dynamic loader reads LD_LIBRARY_PATH at process startup. Re-exec the
    # same PID once for the CUDA wheels installed inside this virtualenv.
    dirs = [
        str(folder)
        for root in site.getsitepackages()
        for folder in Path(root).glob("nvidia/*/lib")
    ]
    paths = os.environ.get("LD_LIBRARY_PATH", "").split(os.pathsep)
    if any(folder not in paths for folder in dirs):
        os.environ["LD_LIBRARY_PATH"] = os.pathsep.join(dirs + [p for p in paths if p])
        os.execv(sys.executable, [sys.executable, "-I", "-u", *sys.argv])


def check_memory():
    # CUDA can briefly retain the previous file's allocation after its process exits.
    for attempt in range(5):
        if attempt:
            time.sleep(1)
        free = subprocess.check_output(
            ["nvidia-smi", "-i", "0", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
            text=True, timeout=10,
        )
        if int(free.strip()) >= 4608:
            return
    raise MemoryError("Faster Whisper requires at least 4608 MiB free on GPU 0.")


def has_word_loop(text):
    words = re.findall(r"\w+", text.casefold())
    return any(sum(1 for _ in run) >= 8 for _, run in groupby(words))


def transcribe(request, send):
    send("model-progress", data={"status": "progress", "file": "large-v3", "progress": 0})
    check_memory()
    import numpy as np
    from faster_whisper import WhisperModel

    def read_pcm(samples):
        data = sys.stdin.buffer.read(samples * 4)
        if len(data) != samples * 4:
            raise EOFError("Incomplete audio input")
        return np.frombuffer(data, dtype=np.float32)

    model = WhisperModel(
        sys.argv[1],
        device="cuda",
        device_index=0,
        compute_type="int8_float16",
        cpu_threads=request["numThreads"] or 2,
        num_workers=1,
        local_files_only=True,
    )
    send("model-progress", data={"status": "progress", "file": "large-v3", "progress": 100})
    send("ready")
    language = request["language"]
    if request["probeSamples"]:
        language, _, _ = model.detect_language(
            audio=read_pcm(request["probeSamples"]), language_detection_segments=3
        )
        send("language", language=language)

    rate = request["sampleRate"]
    size = request["segmentSamples"]
    segment = request["firstSegment"]
    for start in range(0, request["samples"], size):
        audio = read_pcm(min(size, request["samples"] - start))
        offset = segment * size / rate
        duration = len(audio) / rate
        send("heartbeat", segment=segment, fraction=0)
        options = dict(
            language=language,
            task="translate" if request["translate"] else "transcribe",
            beam_size=5,
            temperature=0.0,
            condition_on_previous_text=False,
            # Bound looping filler on noisy windows during decoding. Keep the text unedited.
            no_repeat_ngram_size=4,
            vad_filter=True,
        )
        decoded, info = model.transcribe(audio, **options)
        if not language and info.duration_after_vad > 0:
            language = info.language
            send("language", language=language)
        def collect(parts, report_progress):
            chunks = []
            for part in parts:
                begin = min(duration, max(0, part.start))
                end = min(duration, max(begin, part.end))
                if part.text.strip():
                    chunks.append({"text": part.text, "timestamp": [offset + begin, offset + end]})
                if report_progress:
                    send("heartbeat", segment=segment, fraction=end / duration)
            return "".join(chunk["text"] for chunk in chunks).strip(), chunks

        text, chunks = collect(decoded, True)
        if has_word_loop(text):
            # Changing timestamp tokens can hide a repeated phrase from the n-gram limit.
            # Retry this minute once, retaining the original if no better hypothesis emerges.
            retry, _ = model.transcribe(audio, **options, without_timestamps=True)
            alternative, other_chunks = collect(retry, False)
            if alternative and not has_word_loop(alternative):
                text, chunks = alternative, other_chunks
        send("segment", segment=segment, text=text, chunks=chunks)
        segment += 1
    send("done")


def main():
    protect_against_parent_death(int(sys.argv[2]))
    load_cuda_libraries()
    request = json.loads(sys.stdin.buffer.readline())

    def send(kind, **fields):
        print(json.dumps({"id": request["id"], "type": kind, **fields}), flush=True)

    try:
        transcribe(request, send)
    except MemoryError:
        send("error", message="Not enough memory for Faster Whisper. Check for 4608 MiB free on GPU 0.")
    except Exception as error:
        # Never pass decoder output, audio or arbitrary exception contents to the dashboard or ledger.
        reason = type(error).__name__
        send("error", message=f"Faster Whisper failed ({reason}). Check the local model, Python and CUDA libraries.")


if __name__ == "__main__":
    main()
