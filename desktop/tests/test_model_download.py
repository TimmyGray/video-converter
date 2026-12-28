import hashlib
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from desktop.model_download import ModelIntegrityError, REVISION, download_model, staging_lock, verify_model


class ModelDownloadTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.target = Path(self.tmp.name) / "model"
        self.data = {"a.bin": b"model", "config.json": b"config"}
        self.manifest = {name: (len(data), hashlib.sha256(data).hexdigest()) for name, data in self.data.items()}

    def open(self, url, timeout):
        return io.BytesIO(self.data[url.rsplit("/", 1)[-1]])

    def test_publishes_only_a_complete_verified_snapshot(self):
        observed = []
        download_model(self.target, lambda done, total: observed.append((done, total)), files=self.manifest, opener=self.open)
        self.assertTrue(verify_model(self.target, self.manifest))
        self.assertEqual(observed[-1], (11, 11))
        with patch("desktop.model_download.urlopen", side_effect=AssertionError("unexpected network")):
            self.assertTrue(verify_model(self.target, self.manifest))

    def test_bad_or_truncated_download_leaves_no_model_or_temp(self):
        for bad in (b"wrong", b"x", b"model-too-long"):
            self.data["a.bin"] = bad
            with self.assertRaises(ModelIntegrityError):
                download_model(self.target, files=self.manifest, opener=self.open)
            self.assertFalse(self.target.exists())
            self.assertEqual([p.name for p in (Path(self.tmp.name) / ".videoforge-large-v3-downloads").iterdir()], [".lock"])

    def test_competing_directory_is_not_replaced(self):
        def compete(done, total):
            if done == total:
                self.target.mkdir()
        with self.assertRaises(FileExistsError):
            download_model(self.target, compete, files=self.manifest, opener=self.open)
        self.assertEqual(list(self.target.iterdir()), [])
        self.assertEqual(sorted(p.name for p in Path(self.tmp.name).iterdir()), [".videoforge-large-v3-downloads", "model"])

    def test_abandoned_owned_staging_is_removed_without_touching_unmarked_data(self):
        root = Path(self.tmp.name) / ".videoforge-large-v3-downloads"
        owned = root / "pending-old"
        owned.mkdir(parents=True)
        (owned / ".videoforge-owned").write_text(REVISION)
        (owned / "partial.bin").write_bytes(b"partial")
        other = root / "pending-other"
        other.mkdir()
        (other / "keep").write_text("keep")
        download_model(self.target, files=self.manifest, opener=self.open)
        self.assertFalse(owned.exists())
        self.assertEqual((other / "keep").read_text(), "keep")
        self.assertTrue(verify_model(self.target, self.manifest))

    def test_an_active_download_is_not_cleaned_by_a_competing_process(self):
        root = Path(self.tmp.name)
        with staging_lock(root) as stage:
            active = stage / "pending-active"
            active.mkdir()
            (active / ".videoforge-owned").write_text(REVISION)
            with self.assertRaises((BlockingIOError, OSError)):
                download_model(self.target, files=self.manifest, opener=self.open)
            self.assertTrue(active.exists())

    def test_download_refuses_when_the_disk_reserve_is_unavailable(self):
        with patch("desktop.model_download.shutil.disk_usage") as usage:
            usage.return_value = type("Disk", (), {"free": 100})()
            with self.assertRaises(ModelIntegrityError):
                download_model(self.target, files=self.manifest, opener=self.open)
        self.assertFalse(self.target.exists())

    def test_invalid_existing_directory_is_untouched(self):
        self.target.mkdir()
        (self.target / "a.bin").write_bytes(b"my data")
        with self.assertRaises(ModelIntegrityError):
            download_model(self.target, files=self.manifest, opener=self.open)
        self.assertEqual((self.target / "a.bin").read_bytes(), b"my data")


if __name__ == "__main__":
    unittest.main()
