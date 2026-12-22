"""Get a model's files onto disk, checked: download, verify, extract, convert, stamp.

Layout:  <MODEL_DIR>/<model id>/<files>  and  .ok.json (the stamp).  A lock file per model keeps two
containers that share one volume from downloading the same model twice.
"""
from __future__ import annotations

import bz2  # noqa: F401  (tarfile uses it; imported so a missing module fails early)
import fcntl
import hashlib
import json
import logging
import os
import shutil
import sys
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager
from pathlib import Path
from typing import Callable, Optional

from .config import Config
from .types import EngineState, FileSpec, ModelError, ModelSpec

log = logging.getLogger("echo.fetch")
STAMP = ".ok.json"
TRANSFORM_VERSION = 2   # bump when tools/split_decoder_joint.py changes its output, so old conversions are redone
CHUNK = 1 << 20
Opener = Callable[[str, dict], "object"]   # (url, headers) -> response with .read(n), .status, .close()


# ---------- http ----------
class _KeepAuthOnlyOnSameHost(urllib.request.HTTPRedirectHandler):
    """Hugging Face redirects to a signed CDN address; sending the token there is wrong."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is not None and urllib.parse.urlparse(newurl).netloc != urllib.parse.urlparse(req.full_url).netloc:
            new.headers.pop("Authorization", None)
        return new


def default_opener(url: str, headers: dict):
    req = urllib.request.Request(url, headers={"User-Agent": "mvp-echo-server/0.1", **headers})
    return urllib.request.build_opener(_KeepAuthOnlyOnSameHost).open(req, timeout=60)


def _headers_for(url: str, cfg: Config, extra: Optional[dict] = None) -> dict:
    h = dict(extra or {})
    if cfg.hf_token and urllib.parse.urlparse(url).netloc.endswith("huggingface.co"):
        h["Authorization"] = f"Bearer {cfg.hf_token}"
    return h


# ---------- hashing and download ----------
def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(CHUNK):
            h.update(chunk)
    return h.hexdigest()


def _mb(n: int) -> str:
    return f"{n / 1e6:.0f} MB"


def _check(path: Path, name: str, nbytes: Optional[int], sha: Optional[str], known_sha: Optional[str] = None) -> None:
    size = path.stat().st_size
    if nbytes is not None and size != nbytes:
        raise ModelError(f"{name} has the wrong size: expected {_mb(nbytes)}, got {_mb(size)}. The download is damaged or incomplete.")
    if sha:
        got = known_sha or sha256_file(path)
        if got.lower() != sha.lower():
            raise ModelError(f"{name} failed its checksum (expected {sha[:12]}..., got {got[:12]}...). The file is damaged or has changed upstream; it was not used.")


def download(url: str, dest: Path, nbytes: Optional[int], sha: Optional[str], cfg: Config,
             opener: Opener = default_opener, state: Optional[EngineState] = None,
             retries: int = 3, backoff: float = 2.0) -> None:
    """Download to dest (a temp name), resuming a partial file; verify size and sha256; leave it at dest."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    last: Optional[Exception] = None
    for attempt in range(1, retries + 1):
        try:
            have = dest.stat().st_size if dest.exists() else 0
            if nbytes is not None and have >= nbytes:
                dest.unlink()
                have = 0
            hdr = _headers_for(url, cfg, {"Range": f"bytes={have}-"} if have else None)
            resp = opener(url, hdr)
            try:
                status = getattr(resp, "status", 200)
                h = hashlib.sha256()
                if have and status == 206:
                    with open(dest, "rb") as f:
                        while chunk := f.read(CHUNK):
                            h.update(chunk)
                    mode = "ab"
                else:
                    have, mode = 0, "wb"
                done, shown = have, -1
                with open(dest, mode) as out:
                    while chunk := resp.read(CHUNK):
                        out.write(chunk)
                        h.update(chunk)
                        done += len(chunk)
                        if state and nbytes:
                            pct = done * 100 // nbytes
                            if pct != shown:
                                shown = pct
                                state.set(detail=f"downloading {dest.name.removesuffix('.part')} {pct} percent")
                if nbytes is not None and done < nbytes:   # closed early: read() just returns nothing
                    raise EOFError(f"the connection closed after {done} of {nbytes} bytes")
            finally:
                resp.close()
            _check(dest, dest.name.removesuffix(".part"), nbytes, sha, known_sha=h.hexdigest())
            return
        except ModelError:
            dest.unlink(missing_ok=True)   # a damaged file is never resumed
            raise
        except (OSError, urllib.error.URLError, EOFError) as e:   # network trouble: try again
            last = e
            if isinstance(e, urllib.error.HTTPError) and e.code in (401, 403, 404):
                raise ModelError(f"Cannot download {url}: the server answered {e.code}. "
                                 + ("Set HF_TOKEN if the model is gated." if e.code in (401, 403) else "")) from None
            log.warning("download of %s failed (try %d of %d): %s", dest.name, attempt, retries, e)
            time.sleep(backoff * attempt)
    raise ModelError(f"Cannot download {url} after {retries} tries: {last}")


# ---------- archive ----------
def _norm(name: str) -> str:
    parts = [p for p in name.split("/") if p not in ("", ".")]
    return "/".join(parts)


def extract_archive(archive: Path, spec: ModelSpec, dest_dir: Path) -> None:
    """Take only the listed files, strip the root folder (names may start with './'), write to temp names."""
    a = spec.archive
    assert a is not None
    want = {f: None for f in a.files}
    root = _norm(a.root)
    with tarfile.open(archive, "r:*") as tf:
        for m in tf:
            if not m.isfile():
                continue
            parts = _norm(m.name).split("/")
            if ".." in parts:
                continue
            if root:
                if parts[0] != root:
                    continue
                rel = "/".join(parts[1:])
            else:
                rel = "/".join(parts[a.strip:]) if a.strip else "/".join(parts)
            if rel in want:
                tmp = dest_dir / (rel + ".part")
                tmp.parent.mkdir(parents=True, exist_ok=True)
                src = tf.extractfile(m)
                with open(tmp, "wb") as out:
                    shutil.copyfileobj(src, out, CHUNK)
                want[rel] = tmp
    missing = [k for k, v in want.items() if v is None]
    if missing:
        raise ModelError(f"The archive does not contain {', '.join(missing)}. Expected inside folder '{a.root}'.")
    by_name = {f.name: f for f in spec.files}
    for rel, tmp in want.items():
        f = by_name.get(rel)
        _check(tmp, rel, f.bytes if f else None, f.sha256 if f else None)
        os.replace(tmp, dest_dir / rel)


# ---------- stamp ----------
def _sig(spec: ModelSpec) -> str:
    def fs(files: list[FileSpec]):
        return [[f.name, f.bytes, f.sha256, f.sidecar_of] for f in files]
    a = spec.archive
    blob = json.dumps({"v": 1, "transform_version": TRANSFORM_VERSION if spec.transform else 0, "variant": spec.variant, "transform": spec.transform, "files": fs(spec.files),
                       "source": fs(spec.source_files), "archive": [a.sha256, a.root, a.files] if a else None,
                       "rev": spec.hf_revision}, sort_keys=True)
    return hashlib.sha256(blob.encode()).hexdigest()


def _stamp_ok(spec: ModelSpec, d: Path) -> bool:
    try:
        st = json.loads((d / STAMP).read_text())
    except (OSError, ValueError):
        return False
    if st.get("sig") != _sig(spec):
        return False
    for name, size in (st.get("sizes") or {}).items():   # cheap: sizes only, so 2.5 GB is not re-hashed every boot
        p = d / name
        if not p.is_file() or p.stat().st_size != size:
            return False
    return all((d / f.name).is_file() for f in spec.files)


def _write_stamp(spec: ModelSpec, d: Path) -> None:
    sizes = {f.name: (d / f.name).stat().st_size for f in spec.files}
    tmp = d / (STAMP + ".part")
    tmp.write_text(json.dumps({"id": spec.id, "variant": spec.variant, "sig": _sig(spec), "sizes": sizes,
                               "when": time.strftime("%Y-%m-%d %H:%M:%S")}, indent=1))
    os.replace(tmp, d / STAMP)


@contextmanager
def _lock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


# ---------- transforms ----------
def _run_split(src: Path, out: Path) -> None:
    try:
        from tools.split_decoder_joint import split
    except ImportError:
        sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
        from tools.split_decoder_joint import split
    split(str(src), str(out))


TRANSFORMS: dict[str, Callable[[Path, Path], None]] = {"split-decoder-joint": _run_split}


# ---------- main entry ----------
def _have(d: Path, f: FileSpec, verify_hash: bool = True) -> bool:
    p = d / f.name
    if not p.is_file():
        return False
    if f.bytes is not None and p.stat().st_size != f.bytes:
        return False
    if verify_hash and f.sha256 and sha256_file(p) != f.sha256:
        return False
    return f.bytes is not None or p.stat().st_size > 0


def ensure_model(spec: ModelSpec, cfg: Config, state: Optional[EngineState] = None,
                 opener: Opener = default_opener) -> Path:
    d = Path(cfg.model_dir) / spec.id
    d.mkdir(parents=True, exist_ok=True)
    with _lock(Path(cfg.model_dir) / f".{spec.id}.lock"):
        if _stamp_ok(spec, d):
            spec.model_dir = d
            log.info("model %s: already on disk and verified (stamp).", spec.id)
            return d
        t0 = time.time()
        if state:
            state.set("downloading", detail=f"preparing {spec.id}")
        (d / STAMP).unlink(missing_ok=True)
        if spec.transform:
            _fetch_transformed(spec, cfg, d, opener, state)
        elif spec.archive:
            _fetch_archive(spec, cfg, d, opener, state)
        else:
            _fetch_files(spec, cfg, d, opener, state)
        for f in spec.files:
            if not _have(d, f, verify_hash=False):
                raise ModelError(f"{spec.id}: {f.name} is missing or the wrong size after preparing the model.")
        _write_stamp(spec, d)
        spec.model_dir = d
        log.info("model %s: ready in %d s.", spec.id, int(time.time() - t0))
        return d


def _fetch_archive(spec: ModelSpec, cfg: Config, d: Path, opener: Opener, state) -> None:
    a = spec.archive
    tmp = d / ".tmp"
    tmp.mkdir(exist_ok=True)
    part = tmp / (a.url.rsplit("/", 1)[-1] + ".part")
    try:
        download(a.url, part, a.bytes, a.sha256, cfg, opener, state)
        if state:
            state.set(detail=f"unpacking {spec.id}")
        extract_archive(part, spec, d)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)   # the archive is not kept


def _fetch_files(spec: ModelSpec, cfg: Config, d: Path, opener: Opener, state) -> None:
    for f in spec.files:
        if _have(d, f):
            continue
        if not f.url:
            raise ModelError(f"{spec.id}: no download address for {f.name}.")
        part = d / (f.name + ".part")
        download(f.url, part, f.bytes, f.sha256, cfg, opener, state)
        os.replace(part, d / f.name)


def _fetch_transformed(spec: ModelSpec, cfg: Config, d: Path, opener: Opener, state) -> None:
    fn = TRANSFORMS.get(spec.transform or "")
    if fn is None:
        raise ModelError(f"{spec.id}: unknown conversion '{spec.transform}'.")
    src = d / ".src"
    src.mkdir(exist_ok=True)
    try:
        for f in spec.source_files:
            if _have(src, f):
                continue
            part = src / (f.name + ".part")
            download(f.url, part, f.bytes, f.sha256, cfg, opener, state)
            os.replace(part, src / f.name)
        if state:
            state.set(detail=f"converting {spec.id}")
        out = d / ".out"
        shutil.rmtree(out, ignore_errors=True)
        out.mkdir()
        fn(src, out)
        for p in out.iterdir():
            os.replace(p, d / p.name)
        shutil.rmtree(out, ignore_errors=True)
        for f in spec.files:   # outputs with known hashes (the moved .data file, tokens.txt) are checked in full
            if f.sha256:
                _check(d / f.name, f.name, f.bytes, f.sha256)
    finally:
        shutil.rmtree(src, ignore_errors=True)   # sources are not kept


# ---------- command line ----------
def main(argv: list[str] | None = None) -> int:
    from .registry import resolve
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 1:
        print("usage: python -m echo_server.fetch <MODEL>   (MODEL_DIR, REGISTRY_PATH etc. from the environment)", file=sys.stderr)
        return 2
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    env = dict(os.environ, MODEL=argv[0])
    try:
        cfg = Config.from_env(env)
        spec = resolve(cfg)
        t0 = time.time()
        d = ensure_model(spec, cfg)
    except ModelError as e:
        print(f"fetch failed: {e}", file=sys.stderr)
        return 1
    total = sum(f.stat().st_size for f in d.iterdir() if f.is_file())
    print(f"{spec.id}: ready in {d} ({total / 1e6:.0f} MB on disk, {time.time() - t0:.0f} s, stamp ok)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
