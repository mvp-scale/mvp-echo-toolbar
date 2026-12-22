"""Turn MODEL (a registry id) into a ModelSpec: which files, where from, which engine.

Port of the toolbar's source rules (model-store.js sourceFor): a variant `archive` wins; else the row's
pinned Hugging Face revision (`parts` are ignored for Hugging Face); else the server overlay; else refuse
with the row's own reason. The registry file is read at run time and never copied.
"""
from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any, Optional

from .config import Config
from .types import ArchiveSpec, FileSpec, ModelError, ModelSpec, RecordedLimits

HF_ROOT = "https://huggingface.co"
_NOT_READY = ("unavailable", "retired")


def _load_json(path: str, what: str, required: bool) -> dict:
    p = Path(path)
    if not p.exists():
        if required:
            raise ModelError(f"The {what} file was not found at {path}. Set REGISTRY_PATH to the toolbar's model-registry.json.")
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise ModelError(f"The {what} file {path} cannot be read: {e}") from None


def hf_url(repo: str, revision: str, name: str) -> str:
    from urllib.parse import quote
    return f"{HF_ROOT}/{repo}/resolve/{revision}/{quote(name)}"


def _file(d: dict, url: Optional[str] = None) -> FileSpec:
    return FileSpec(name=d["name"], bytes=d.get("bytes"), sha256=d.get("sha256"), arg=d.get("arg"),
                    sidecar_of=d.get("sidecarOf"), url=url)


def _archive(d: dict) -> ArchiveSpec:
    return ArchiveSpec(url=d["url"], bytes=int(d["bytes"]), sha256=d["sha256"], format=d.get("format", "tar.bz2"),
                       strip=int(d.get("strip", 1)), root=d.get("root", ""), files=list(d.get("files", [])))


def _limits(defaults: dict, row: dict, extra: Optional[dict]) -> RecordedLimits:
    merged: dict[str, Any] = {**(defaults or {}), **(row.get("recorded") or {}), **(extra or {})}
    return RecordedLimits(single_pass_max_s=float(merged.get("singlePassMaxS", 90)),
                          chunk_s=float(merged.get("chunkS", 30)),
                          context_s=float(merged.get("contextS", 2)),
                          batch=int(merged.get("batch", 1)))


def _refuse(row: dict, why: str) -> ModelError:
    reason = row.get("statusReason") or row.get("blockerSource") or ""
    return ModelError(f"{row.get('id')}: {why}" + (f" Registry says: {reason}" if reason else ""))


def available_ids(registry: dict, overlay: dict) -> list[str]:
    ids = [m["id"] for m in registry.get("models", [])]
    return sorted(set(ids) | set((overlay.get("aliases") or {}).keys()))


def resolve(cfg: Config) -> ModelSpec:
    reg = _load_json(cfg.registry_path, "model registry", required=True)
    ov = _load_json(cfg.overlay_path, "server overlay", required=False)
    rows = {m["id"]: m for m in reg.get("models", [])}
    target = (ov.get("aliases") or {}).get(cfg.model, cfg.model)
    row = rows.get(target)
    if row is None:
        raise ModelError(f"Unknown model '{cfg.model}'. Known ids: {', '.join(available_ids(reg, ov))}")
    ovm = (ov.get("models") or {}).get(target) or {}

    if row.get("status") in _NOT_READY and not ovm:
        raise _refuse(row, f"this model is {row['status']} and the server has no way to load it.")

    variant = cfg.variant or ovm.get("defaultVariant") or row.get("defaultVariant")
    row_variants = row.get("variants") or {}
    ov_variants = ovm.get("variants") or {}
    if not variant:
        raise _refuse(row, "no variant to load (set VARIANT).")
    rv, ovv = row_variants.get(variant), ov_variants.get(variant)
    if rv is None and ovv is None:
        have = sorted(set(row_variants) | set(ov_variants))
        raise ModelError(f"{target}: variant '{variant}' does not exist. Available: {', '.join(have) or 'none'}")

    up = row.get("upstream") or {}
    spec = ModelSpec(
        id=cfg.model if cfg.model in rows else target,
        row_id=target,
        label=row.get("short") or row.get("label") or target,
        engine=ovm.get("engine") or row.get("loader") or "",
        variant=variant,
        files=[],
        model_type=ovm.get("modelType") or (row.get("loaderOptions") or {}).get("modelType"),
        limits=_limits(reg.get("recordedDefaults"), row, ovm.get("recorded")),
        language=(row.get("languages") or ["en"])[0],
        registry_wer=((row.get("evidence") or {}).get("wer")),
    )
    # the id the operator typed may be an alias; the folder and /v1/models use the canonical local id
    spec.id = target

    rfiles = (rv or {}).get("files") or []
    if rv and rv.get("archive"):                                     # 1. variant archive wins
        spec.archive = _archive(rv["archive"])
        spec.files = [_file(f) for f in rfiles]
    elif rv and up.get("repo") and up.get("revision") and not (ovv or {}).get("transform"):  # 2. pinned HF revision
        spec.hf_repo, spec.hf_revision = up["repo"], up["revision"]
        spec.files = [_file(f, hf_url(up["repo"], up["revision"], f.get("upstream") or f["name"])) for f in rfiles]
    elif ovv:                                                         # 3. overlay
        if ovv.get("archive"):
            spec.archive = _archive(ovv["archive"])
            spec.files = [_file(f) for f in (ovv.get("files") or rfiles)]
        elif ovv.get("transform"):
            src_row = rows.get(ovm.get("sourceRow", target))
            if src_row is None:
                raise ModelError(f"{target}: overlay names source row '{ovm.get('sourceRow')}' which is not in the registry")
            sup = src_row.get("upstream") or {}
            if not (sup.get("repo") and sup.get("revision")):
                raise _refuse(src_row, "the source row has no pinned Hugging Face revision.")
            sv = (src_row.get("variants") or {}).get(ovv.get("sourceVariant", variant))
            if sv is None:
                raise ModelError(f"{target}: source variant '{ovv.get('sourceVariant')}' is not in row {src_row['id']}")
            spec.transform = ovv["transform"]
            spec.hf_repo, spec.hf_revision = sup["repo"], sup["revision"]
            spec.source_files = [_file(f, hf_url(sup["repo"], sup["revision"], f.get("upstream") or f["name"]))
                                 for f in sv["files"]]
            spec.files = [_file(f) for f in ovv["files"]]
            spec.label = src_row.get("short") or spec.label
        else:
            raise _refuse(row, "the overlay entry has no archive or transform.")
    else:                                                             # 4. refuse
        raise _refuse(row, "no download source (no archive, no pinned Hugging Face revision, no overlay).")
    if not spec.files:
        raise _refuse(row, "the row lists no files.")
    return spec
