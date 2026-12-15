#!/usr/bin/env python3
"""Automated privacy & artifact hygiene gate across the entire Self Evolution OSS bundle."""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

BUNDLE_DIR = Path(__file__).resolve().parent.parent

FORBIDDEN_DIR_NAMES = {".git", "__pycache__", "node_modules", ".cache", ".pytest_cache", ".npm"}
FORBIDDEN_FILE_SUFFIXES = (".pyc", ".pyo", ".bak", ".tgz", ".tmp", ".log", ".swp", "~")
FORBIDDEN_EXACT_NAMES = {".env", ".git", ".npmrc", ".DS_Store", "peer-stream.token"}


def _join(*parts: str) -> str:
    return "".join(parts)


# Construct patterns from fragments so this audit script contains zero literal
# host paths, private codenames, internal ports, or personal terms when scanning itself.
PRIVACY_RULES: list[tuple[str, str, str, int]] = [
    ("internal_task", "private_identifier", r"(?<![a-z0-9])w(?:-\d+|\d{2,})(?!\d)", re.I),
    ("account_id", "private_identity", r"\bacct_[A-Za-z0-9_-]{6,}\b", re.I),
    ("npm_token", "credential", r"\bnpm_[A-Za-z0-9]{30,}\b", 0),
    ("local_home_path", "local_path", _join("/", "home", "/") + r"[A-Za-z0-9._-]+", 0),
    ("local_users_path", "local_path", _join("/", "Users", "/") + r"[A-Za-z0-9._-]+", 0),
    ("win_users_path", "local_path", _join("C:\\\\", "Users", "\\\\") + r"[A-Za-z0-9._-]+", re.I),
    ("local_mnt_data", "local_path", _join("/", "mnt", "/") + r"(?:data\d*|ext-[A-Za-z0-9._-]+|[A-Za-z0-9._-]+)", 0),
    (
        "local_prod_tree",
        "local_path",
        r"(?:" + "|".join([
            _join("ti", "na-primary"),
            _join("ti", "na-cortico-production"),
            _join("ti", "na-runtime"),
            _join("ti", "na-workshop"),
        ]) + r")",
        re.I,
    ),
    (
        "private_codenames",
        "private_identifier",
        r"(?:\b(?:" + "|".join([
            _join("ti", "na"),
            _join("wse", "-self"),
            _join("milk", "coo"),
            _join("coo", "panion"),
            _join("coo", "dock"),
            _join("fa", "ble"),
            _join("apk", "-audit"),
            _join("win", "build"),
            _join("star", "post"),
            _join("coo_", "mobile"),
            _join("desktop", "-pet"),
            _join("where-", "on-earth"),
            _join("can", "bot"),
            _join("omni", "-reach"),
        ]) + r")\b|" + "|".join([
            _join("ti", "na[_-]"),
            _join("ti", "nalink"),
            _join("5tb3", "c4a0"),
            _join("gw02", "16"),
            _join("release-p4-", "workspace"),
        ]) + r")",
        re.I,
    ),
    ("private_env_prefix", "private_identifier", r"\b" + _join("TI", "NA_") + r"[A-Z0-9_]+\b", 0),
    ("private_worker_aliases", "private_identifier", r"\b(?:" + _join("ne", "on") + "|" + _join("car", "bon") + r")\b", re.I),
    ("private_chat_terms", "private_identity", "(?:" + "\u54e5\u54e5|\u90e8\u7f72\u8005|\u65b9\u821f" + ")", 0),
    ("internal_ports", "private_port", r"(?<!\d)(?:" + "|".join([
        _join("92", "41"),
        _join("92", "42"),
        _join("92", "55"),
        _join("93", "41"),
        _join("80", "10"),
        _join("80", "11"),
        _join("80", "12"),
        _join("417", "43"),
    ]) + r")(?!\d)", 0),
    ("email_address", "pii_email", r"[A-Za-z0-9._%+-]+" + "@" + r"[A-Za-z0-9.-]+\.[A-Za-z]{2,}", 0),
    ("qq_number", "pii_qq", r"(?:qq|QQ)[\s:=#-]{0,6}[1-9]\d{4,11}\b", 0),
    ("cn_mobile", "pii_phone", r"(?<!\d)1[3-9]\d{9}(?!\d)", 0),
    ("private_ip_10", "private_ip", r"(?<!\d)10\.(?:\d{1,3}\.){2}\d{1,3}(?!\d)", 0),
    ("private_ip_192_168", "private_ip", r"(?<!\d)192\.168\.\d{1,3}\.\d{1,3}(?!\d)", 0),
    ("private_ip_172", "private_ip", r"(?<!\d)172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}(?!\d)", 0),
    ("openai_live_key", "credential", r"\b" + _join("sk", "-") + r"(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b", 0),
    ("tavily_key", "credential", r"\b" + _join("tv", "ly-") + r"[A-Za-z0-9_-]{12,}\b", 0),
    ("github_pat", "credential", r"\b(?:gh[pousr]_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{24,})\b", 0),
    ("google_api_key", "credential", r"\bAIza[0-9A-Za-z_-]{30,}\b", 0),
    ("aws_access_key", "credential", r"\bAKIA[0-9A-Z]{16}\b", 0),
    ("slack_token", "credential", r"\bxox[baprs]-[0-9A-Za-z-]{16,}\b", 0),
    ("jwt_token", "credential", r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b", 0),
    ("real_pem_private_key", "credential", r"-----BEGIN (?:[A-Z ]*?)PRIVATE KEY-----\s+[A-Za-z0-9+/=]{40,}", 0),
]


def scan_bundle(bundle_dir: Path) -> dict[str, Any]:
    compiled = [(rid, cat, re.compile(pat, flags)) for rid, cat, pat, flags in PRIVACY_RULES]
    scanned_files = 0
    binary_skipped: list[str] = []
    forbidden_artifacts: list[dict[str, str]] = []
    hits: list[dict[str, Any]] = []

    def scan_text(text: str, rel: str, first_line: int = 1) -> None:
        for rid, cat, rx in compiled:
            for match in rx.finditer(text):
                hits.append({
                    "rule": rid, "category": cat, "file": rel,
                    "line": first_line + text.count("\n", 0, match.start()),
                })

    def fail_walk(error: OSError) -> None:
        raise error

    for root, dirs, files in os.walk(bundle_dir, onerror=fail_walk):
        root_path = Path(root)
        for d in sorted(dirs):
            rel = str((root_path / d).relative_to(bundle_dir))
            scan_text(d, rel, 0)
            if d in FORBIDDEN_DIR_NAMES or (root_path / d).is_symlink():
                dirs.remove(d)
                forbidden_artifacts.append({
                    "kind": "forbidden_dir",
                    "path": rel,
                })
        for fname in sorted(files):
            fpath = root_path / fname
            rel = str(fpath.relative_to(bundle_dir))
            scan_text(fname, rel, 0)
            if fpath.is_symlink() or not fpath.is_file():
                forbidden_artifacts.append({"kind": "non_regular_file", "path": rel})
                continue
            if (fname in FORBIDDEN_EXACT_NAMES or fname.startswith(".env.")
                    or fname.endswith(FORBIDDEN_FILE_SUFFIXES) or ".bak-" in fname):
                forbidden_artifacts.append({"kind": "forbidden_file", "path": rel})
            scanned_files += 1
            raw_bytes = fpath.read_bytes()
            try:
                text = raw_bytes.decode("utf-8")
            except UnicodeDecodeError:
                text = raw_bytes.decode("utf-8", errors="replace")
                forbidden_artifacts.append({"kind": "invalid_utf8", "path": rel})
            if "\x00" in text:
                binary_skipped.append(rel)
                forbidden_artifacts.append({"kind": "unexpected_binary", "path": rel})
                continue
            scan_text(text, rel)

    by_category: dict[str, int] = {}
    for h in hits:
        by_category[h["category"]] = by_category.get(h["category"], 0) + 1

    return {
        "scannedAt": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        "bundleDir": bundle_dir.name,
        "scannedFiles": scanned_files,
        "binaryFilesSkipped": binary_skipped,
        "forbiddenArtifactsCount": len(forbidden_artifacts),
        "forbiddenArtifacts": forbidden_artifacts,
        "privacyHitCount": len(hits),
        "hitsByCategory": by_category,
        "hits": hits,
    }


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    emit_json = False
    report_path: Path | None = None

    i = 0
    while i < len(args):
        arg = args[i]
        if arg == "--json":
            emit_json = True
        elif arg == "--report" and i + 1 < len(args):
            i += 1
            report_path = Path(args[i]).resolve()
        elif arg in ("-h", "--help"):
            print("Usage: python3 -B privacy_audit.py [--json] [--report <path>]")
            return 0
        else:
            print(f"Unknown argument: {arg}", file=sys.stderr)
            return 2
        i += 1

    if not BUNDLE_DIR.is_dir():
        print(f"Missing bundle dir: {BUNDLE_DIR}", file=sys.stderr)
        return 2

    scan_res = scan_bundle(BUNDLE_DIR)
    ok = scan_res["privacyHitCount"] == 0 and scan_res["forbiddenArtifactsCount"] == 0
    payload = {"ok": ok, **scan_res}

    if report_path is not None:
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if emit_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(
            f"privacy_audit: scannedFiles={scan_res['scannedFiles']} "
            f"privacyHits={scan_res['privacyHitCount']} "
            f"forbiddenArtifacts={scan_res['forbiddenArtifactsCount']}"
        )

    if not ok:
        for h in scan_res["hits"][:25]:
            print(f"  HIT [{h['rule']}] {h['file']}:{h['line']}", file=sys.stderr)
        for fa in scan_res["forbiddenArtifacts"][:25]:
            print(f"  ARTIFACT [{fa['kind']}] {fa['path']}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
