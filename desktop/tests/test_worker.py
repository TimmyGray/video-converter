import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from desktop.worker import emit, main, transcribe


class FakeModel:
    def __init__(self, path, **options):
        self.options = options

    def transcribe(self, audio, **options):
        assert len(audio) == 16000
        assert options["language"] == "ru" and options["vad_filter"] is True
        return iter([SimpleNamespace(start=0.1, end=0.8, text=" Привет")]), SimpleNamespace(language="ru", duration_after_vad=1)


class WorkerTests(unittest.TestCase):
    def test_local_input_trim_and_segment_are_forwarded(self):
        with tempfile.TemporaryDirectory() as root:
            media = Path(root) / "input.wav"
            media.touch()
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                transcribe({"source": str(media), "modelDir": root, "language": "russian",
                            "translate": False, "trim": {"start": 1, "end": 2}},
                           model_factory=FakeModel, decode=lambda *_a, **_kw: [0] * 48000,
                           verify=lambda _path: True)
            events = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertEqual(events[-1]["chunks"], [{"text": " Привет", "timestamp": [0.1, 0.8]}])

    def test_repeated_words_are_retried_once(self):
        class LoopModel:
            def __init__(self, _path, **_options):
                self.calls = 0
            def transcribe(self, _audio, **_options):
                self.calls += 1
                text = "word " * 8 if self.calls == 1 else "clear result"
                return iter([SimpleNamespace(start=0, end=1, text=text)]), SimpleNamespace(language="en", duration_after_vad=1)
        with tempfile.TemporaryDirectory() as root:
            media = Path(root) / "input.wav"
            media.touch()
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                transcribe({"source": str(media), "modelDir": root}, model_factory=LoopModel,
                           decode=lambda *_a, **_kw: [0] * 16000, verify=lambda _p: True)
            events = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertEqual(events[-1]["chunks"][0]["text"], "clear result")

    def test_utf8_pipe_preserves_paths_and_transcripts_on_windows_code_pages(self):
        request = {"action": "transcribe", "source": r"C:\Записи\митинг.mp4",
                   "modelDir": r"C:\Модели\large-v3"}
        transcript = "Привет, мир!"
        raw_request = (json.dumps(request, ensure_ascii=False) + "\n").encode("utf-8")
        for code_page in ("cp1251", "cp1252"):
            with self.subTest(code_page=code_page):
                source = io.TextIOWrapper(io.BytesIO(raw_request), encoding=code_page)
                sink_bytes = io.BytesIO()
                sink = io.TextIOWrapper(sink_bytes, encoding=code_page)
                def fake_transcription(received):
                    self.assertEqual(received, request)
                    emit("done", chunks=[{"text": transcript, "timestamp": [0, 1]}])
                with patch("sys.stdin", source), patch("sys.stdout", sink), patch(
                    "desktop.worker.transcribe", side_effect=fake_transcription
                ) as worker:
                    result = main()
                    worker.assert_called_once_with(request)
                    sink.flush()
                    raw_output = sink_bytes.getvalue()
                self.assertEqual(result, 0)
                self.assertEqual(json.loads(raw_output.decode("utf-8"))["chunks"][0]["text"], transcript)

    def test_invalid_trim_does_not_open_model(self):
        with tempfile.TemporaryDirectory() as root:
            media = Path(root) / "input.wav"
            media.touch()
            with self.assertRaises(ValueError):
                transcribe({"source": str(media), "modelDir": root, "trim": {"start": 2, "end": 1}},
                           model_factory=FakeModel, decode=lambda *_a, **_kw: [], verify=lambda _p: True)


if __name__ == "__main__":
    unittest.main()
