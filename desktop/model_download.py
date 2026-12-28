"""Download and validate the pinned, local-only Faster Whisper model."""

import ctypes
from contextlib import contextmanager
import errno
import hashlib
import os
from pathlib import Path
import shutil
import tempfile
import sys
from urllib.request import urlopen

REVISION = "edaa852ec7e145841d8ffdb056a99866b5f0a478"
BASE_URL = f"https://huggingface.co/Systran/faster-whisper-large-v3/resolve/{REVISION}/"
# SHA-256 and exact length, obtained from the pinned revision, not a mutable branch.
FILES = {
    "model.bin": (3087284237, "69f74147e3334731bc3a76048724833325d2ec74642fb52620eda87352e3d4f1"),
    "config.json": (2394, "a9306624f5ec14270a014b647e5c316b6e03a662c369758d1b90697a7b0655b9"),
    "tokenizer.json": (2480617, "6d8cbd7cd0d8d5815e478dac67b85a26bbe77c1f5e0c6d76d1ce2abc0e5f21ca"),
    "preprocessor_config.json": (340, "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711"),
    "vocabulary.json": (1068114, "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1"),
}
CHUNK = 1024 * 1024


class ModelIntegrityError(Exception):
    pass


def verify_file(path, size, digest):
    if not path.is_file() or path.is_symlink() or path.stat().st_size != size:
        return False
    checksum = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(CHUNK), b""):
            checksum.update(chunk)
    return checksum.hexdigest() == digest


def verify_model(directory, files=FILES):
    directory = Path(directory)
    return directory.is_dir() and not directory.is_symlink() and all(
        verify_file(directory / name, size, digest) for name, (size, digest) in files.items()
    )


def publish_directory_no_replace(source, target):
    if os.name == "nt":
        os.rename(source, target)
        return
    if sys.platform != "linux":
        raise OSError("Atomic no-replace publication is unavailable on this platform")
    libc = ctypes.CDLL(None, use_errno=True)
    renameat2 = libc.renameat2
    renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    renameat2.restype = ctypes.c_int
    if renameat2(-100, os.fsencode(source), -100, os.fsencode(target), 1) != 0:
        code = ctypes.get_errno()
        if code == errno.EEXIST:
            raise FileExistsError(code, os.strerror(code), str(target))
        raise OSError(code, os.strerror(code), str(target))


@contextmanager
def staging_lock(parent):
    root = parent / ".videoforge-large-v3-downloads"
    root.mkdir(parents=True, exist_ok=True)
    if root.is_symlink():
        raise ModelIntegrityError("Unsafe model staging directory.")
    lock = (root / ".lock").open("a+b")
    try:
        lock.seek(0, os.SEEK_END)
        if lock.tell() == 0:
            lock.write(b"0")
            lock.flush()
        lock.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield root
    finally:
        lock.close()


def clean_abandoned(root):
    for path in root.iterdir():
        marker = path / ".videoforge-owned"
        if (path.name.startswith("pending-") and path.is_dir() and not path.is_symlink()
                and marker.is_file() and not marker.is_symlink()
                and marker.read_text(encoding="utf8") == REVISION):
            shutil.rmtree(path)


def download_model(directory, progress=lambda _done, _total: None, *, files=FILES, opener=urlopen):
    """Publish a model only after every pinned file is complete and validated.

    Call only after explicit user consent. Existing invalid model directories are
    not modified; this avoids deleting data or racing an existing process.
    """
    directory = Path(directory)
    directory.parent.mkdir(parents=True, exist_ok=True)
    with staging_lock(directory.parent) as root:
        clean_abandoned(root)
        if directory.exists():
            if verify_model(directory, files):
                return directory
            raise ModelIntegrityError("Existing model directory failed verification; it was not changed.")
        total = sum(size for size, _ in files.values())
        if shutil.disk_usage(root).free < total + 1024**3:
            raise ModelIntegrityError("Not enough disk space for the model and a 1 GiB reserve.")
        temp = Path(tempfile.mkdtemp(prefix="pending-", dir=root))
        (temp / ".videoforge-owned").write_text(REVISION, encoding="utf8")
        done = 0
        last_space_check = 0
        try:
            for name, (size, digest) in files.items():
                checksum = hashlib.sha256()
                count = 0
                with opener(BASE_URL + name, timeout=60) as response, (temp / name).open("xb") as output:
                    while True:
                        chunk = response.read(CHUNK)
                        if not chunk:
                            break
                        count += len(chunk)
                        if count > size:
                            raise ModelIntegrityError("Downloaded model file exceeded its expected size.")
                        checksum.update(chunk)
                        output.write(chunk)
                        if done + count - last_space_check >= 64 * CHUNK:
                            if shutil.disk_usage(root).free < 512 * CHUNK:
                                raise ModelIntegrityError("Disk space fell below the safe reserve.")
                            last_space_check = done + count
                        progress(done + count, total)
                if count != size or checksum.hexdigest() != digest:
                    raise ModelIntegrityError("Downloaded model file failed integrity verification.")
                done += count
            publish_directory_no_replace(temp, directory)
            (directory / ".videoforge-owned").unlink()
            return directory
        finally:
            if temp.exists():
                shutil.rmtree(temp)
