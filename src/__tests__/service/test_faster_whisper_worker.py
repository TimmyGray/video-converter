"""Worker protocol tests. Run with Python's unittest, without a GPU or a model."""

from array import array
from io import BytesIO
from types import SimpleNamespace
import os
import sys
import unittest
from unittest.mock import Mock, patch

from service import faster_whisper_worker as worker


class FasterWhisperWorkerTest(unittest.TestCase):
    def test_detects_loops_despite_punctuation(self):
        self.assertTrue(worker.has_word_loop("Test. " * 8))
        self.assertFalse(worker.has_word_loop("Test. " * 4 + "Other. " + "Test. " * 4))

    @patch.object(worker.time, "sleep")
    @patch.object(worker.subprocess, "check_output")
    def test_waits_briefly_for_previous_job_and_refuses_low_memory(self, query, sleep):
        query.side_effect = ["3900", "4608"]
        worker.check_memory()
        sleep.assert_called_once_with(1)

        query.side_effect = None
        query.return_value = "3500"
        with self.assertRaises(MemoryError):
            worker.check_memory()

    @patch.object(worker, "check_memory")
    def test_segment_offsets_and_short_final_segment(self, check_memory):
        model = Mock()
        model.detect_language.return_value = ("ru", 0.99, [])
        part = SimpleNamespace(text=" test", start=0.1, end=0.9)
        loop = SimpleNamespace(text=" Test." * 12, start=0.1, end=0.9)
        model.transcribe.side_effect = [([part], None), ([loop], None), ([part], None)]
        factory = Mock(return_value=model)
        packages = {
            "faster_whisper": SimpleNamespace(WhisperModel=factory),
            "numpy": SimpleNamespace(frombuffer=lambda data, dtype: array(dtype, data), float32="f"),
        }
        request = dict(
            language=None, numThreads=None, probeSamples=1, firstSegment=2, samples=6,
            sampleRate=4, segmentSamples=4, translate=False,
        )
        events = []
        pcm = BytesIO(array("f", range(7)).tobytes())
        with patch.dict("sys.modules", packages), patch.object(worker.sys, "stdin", SimpleNamespace(buffer=pcm)), \
                patch.object(worker.sys, "argv", ["worker", "/model"]):
            worker.transcribe(request, lambda kind, **event: events.append((kind, event)))

        check_memory.assert_called_once()
        self.assertTrue(factory.call_args.kwargs["local_files_only"])
        self.assertEqual(factory.call_args.kwargs["compute_type"], "int8_float16")
        self.assertEqual([len(call.args[0]) for call in model.transcribe.call_args_list], [4, 2, 2])
        self.assertTrue(model.transcribe.call_args.kwargs["without_timestamps"])
        self.assertEqual(model.transcribe.call_args.kwargs["language"], "ru")
        self.assertEqual(model.transcribe.call_args.kwargs["no_repeat_ngram_size"], 4)
        segments = [event for kind, event in events if kind == "segment"]
        self.assertEqual([s["segment"] for s in segments], [2, 3])
        self.assertEqual(segments[-1]["text"], "test")
        self.assertEqual(segments[-1]["chunks"][0]["timestamp"], [3.1, 3.5])
        self.assertEqual(events[-1], ("done", {}))


class ParentDeathTest(unittest.TestCase):
    @patch.object(worker.os, "getppid", return_value=123)
    @patch.object(worker.ctypes, "CDLL")
    def test_parent_check_and_prctl_failure(self, library, getppid):
        library.return_value.prctl.return_value = 0
        with patch.object(worker.sys, "platform", "linux"):
            worker.protect_against_parent_death(123)
            library.assert_called_once_with(None, use_errno=True)
            library.return_value.prctl.assert_called_with(1, worker.signal.SIGKILL, 0, 0, 0)
            getppid.assert_called_once()
            getppid.return_value = 1
            with self.assertRaises(RuntimeError):
                worker.protect_against_parent_death(123)
            library.return_value.prctl.return_value = -1
            with patch.object(worker.ctypes, "get_errno", return_value=22), self.assertRaises(OSError):
                worker.protect_against_parent_death(123)

    @patch.object(worker.ctypes, "CDLL")
    def test_other_platforms_do_not_call_prctl(self, library):
        with patch.object(worker.sys, "platform", "darwin"):
            worker.protect_against_parent_death(123)
        library.assert_not_called()

    def test_main_protects_before_loading_or_reading(self):
        calls = Mock()
        calls.load.side_effect = RuntimeError("stop before stdin")
        with patch.object(worker.sys, "argv", ["worker", "/model", "123"]), \
                patch.object(worker, "protect_against_parent_death", calls.protect), \
                patch.object(worker, "load_cuda_libraries", calls.load), \
                self.assertRaisesRegex(RuntimeError, "stop before stdin"):
            worker.main()
        self.assertEqual(calls.mock_calls, [unittest.mock.call.protect(123), unittest.mock.call.load()])

    @unittest.skipUnless(sys.platform == "linux" and hasattr(os, "pidfd_open"), "Linux pidfd required")
    def test_stopped_reexecuted_child_dies_with_parent(self):
        import select
        import signal
        import subprocess

        program = """
import os, signal, sys
from service.faster_whisper_worker import protect_against_parent_death
child = os.fork()
if child == 0:
    protect_against_parent_death(os.getppid())
    os.execv(sys.executable, [sys.executable, '-B', '-c',
        'import os, signal; os.kill(os.getpid(), signal.SIGSTOP); signal.pause()'])
_, status = os.waitpid(child, os.WUNTRACED)
if not os.WIFSTOPPED(status):
    sys.exit(1)
print(child, flush=True)
signal.pause()
"""
        parent = subprocess.Popen([sys.executable, "-B", "-c", program], stdout=subprocess.PIPE,
                                  start_new_session=True)
        pidfd = None
        child_exited = False
        try:
            self.assertTrue(select.select([parent.stdout], [], [], 5)[0], "child did not stop")
            child_pid = int(parent.stdout.readline())
            pidfd = os.pidfd_open(child_pid)
            parent.kill()
            parent.wait(timeout=5)
            child_exited = bool(select.select([pidfd], [], [], 5)[0])
            self.assertTrue(child_exited, "child survived parent death")
        finally:
            if not child_exited:
                try:
                    os.killpg(parent.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if parent.poll() is None:
                parent.kill()
            parent.wait(timeout=5)
            if pidfd is not None:
                os.close(pidfd)
            parent.stdout.close()
