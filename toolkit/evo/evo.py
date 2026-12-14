#!/usr/bin/env python3
"""evo — Self-evolution append-only ledger & multi-stream telemetry judge CLI.

Strictly read-only on stream run logs (toolcalls.jsonl).
Append-only writes to ledger.jsonl (or --ledger override).
All paths default to XDG/user data locations and can be configured via env vars.
"""
from __future__ import annotations

import argparse
import collections
import datetime as dt
import glob
import hashlib
import json
import math
import os
import re
import sys
from pathlib import Path
from typing import Any

TOOLKIT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DATA_DIR = Path(
    os.environ.get("EVO_DATA_DIR") or (Path.home() / ".local" / "share" / "cortico-self-evo")
)
DEFAULT_LEDGER = Path(os.environ.get("EVO_LEDGER") or (DEFAULT_DATA_DIR / "ledger.jsonl"))
DEFAULT_EPISODES = Path(os.environ.get("EVO_EPISODES") or (DEFAULT_DATA_DIR / "episodes.jsonl"))
DEFAULT_CACHE_FILE = Path(os.environ.get("EVO_CACHE_FILE") or (DEFAULT_DATA_DIR / ".toolcalls-cache.json"))
DEFAULT_KIT_ROOT = Path(os.environ.get("KIT_HOME") or (TOOLKIT_ROOT / "kit"))
DEFAULT_KIT_REGISTRY = Path(os.environ.get("KIT_REGISTRY") or (DEFAULT_KIT_ROOT / "registry.json"))
KIT_SCRIPTS_DIR = Path(os.environ.get("KIT_SCRIPTS_DIR") or (DEFAULT_KIT_ROOT / "scripts"))
CACHE_SCHEMA_VERSION = 1

PROTECTED_BOUNDARIES = (
    "CONSTITUTION.md",
    "IDENTITY.md",
    "SEED.md",
    "approval_rules",
    "evo_gates",
)
PROTECTED_BOUNDARY_GUARD = (
    "只读诊断信号：严禁自动修改 CONSTITUTION.md、IDENTITY.md、SEED.md、既有审批规则或 evo 门禁红线；"
    "任何工程改造须独立验证后再提交。"
)


def default_stream_run_dirs() -> dict[str, Path]:
    raw = os.environ.get("EVO_STREAMS_JSON", "").strip()
    if raw:
        try:
            loaded = json.loads(Path(raw).read_text(encoding="utf-8")) if not raw.startswith("{") else json.loads(raw)
            if isinstance(loaded, dict):
                return {str(k): Path(str(v)) for k, v in loaded.items() if isinstance(k, str) and v}
        except Exception:
            pass
    return {
        "main": DEFAULT_DATA_DIR / "runs" / "main",
        "worker-a": DEFAULT_DATA_DIR / "runs" / "worker-a",
        "worker-b": DEFAULT_DATA_DIR / "runs" / "worker-b",
    }


STREAM_RUN_DIRS = default_stream_run_dirs()

ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{2,79}$")
VALID_SOURCES = ("human", "self_log")
VALID_VERDICTS = ("pass", "partial", "fail", "rolled_back")

# Wire-fidelity anomaly patterns
RE_DOLLAR_GLUE = re.compile(
    r"(?:-[A-Za-z]{2,}|\b(?:if|in|for|kill|Test-Path|Set-Location|Get-Item|Copy-Item|Set-Content|Get-FileHash|-not|-ne|-eq|-and|-or))\$[A-Za-z_]"
)
RE_ESCAPED_PERCENT = re.compile(r"\\+%[A-Za-z{]")
RE_SYNTAX_GATE = re.compile(r"(?:\bsyntax\b.*(?:error|fail)|SyntaxError|invalid syntax|syntax check failed)", re.I)

DEFAULT_KIT_SKILLS = ("dispatch",)

# Real `kit <skill>` invocation matcher inside workspace_run scripts
RE_KIT_CALL = re.compile(
    r"(?:^|[;&|\n(`])[ \t]*(?:(?:time|env)[ \t]+)?(?:(?:/[^\s\"']*/)?kit)[ \t]+([a-z0-9][a-z0-9_-]*)\b"
)
KIT_META_SUBCMDS = {"ls", "list", "help", "test", "version"}


def discover_kit_skills(scripts_dir: Path = KIT_SCRIPTS_DIR) -> tuple[str, ...]:
    skills = set(DEFAULT_KIT_SKILLS)
    if scripts_dir.is_dir():
        for p in scripts_dir.iterdir():
            name = p.name
            if not p.is_file() or name.startswith(".") or ".bak" in name or name.endswith(".py"):
                continue
            if re.fullmatch(r"[a-z0-9][a-z0-9_-]*", name) and name not in KIT_META_SUBCMDS:
                skills.add(name)
    return tuple(sorted(skills))


def build_direct_kit_regex(skills: tuple[str, ...]) -> re.Pattern[str]:
    alt = "|".join(re.escape(s) for s in skills)
    return re.compile(
        rf"(?:^|[;&|\n(`])[ \t]*(?:(?:time|env)[ \t]+)?[\x22']?(?:[^\s\x22']*/)?(?:bin|kit/scripts)/({alt})[\x22']?(?=[ \t;&|\n)]|$)"
    )


def now_iso() -> str:
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def parse_ts(raw: Any) -> dt.datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    s = raw.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(s)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed
    except ValueError:
        return None


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    arr = sorted(values)
    if len(arr) == 1:
        return round(float(arr[0]), 2)
    k = (len(arr) - 1) * p
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return round(float(arr[int(k)]), 2)
    return round(float(arr[f] + (arr[c] - arr[f]) * (k - f)), 2)


def extract_script_texts(tool: str, args: Any) -> list[str]:
    if not isinstance(args, dict):
        return []
    texts: list[str] = []
    if tool == "workspace_run":
        if isinstance(args.get("script"), str):
            texts.append(args["script"])
        steps = args.get("steps")
        if isinstance(steps, list):
            for st in steps:
                if isinstance(st, dict) and isinstance(st.get("script"), str):
                    texts.append(st["script"])
    elif tool == "workspace_write":
        if isinstance(args.get("text"), str):
            texts.append(args["text"])
    elif tool == "workspace_edit":
        edits = args.get("edits")
        if isinstance(edits, list):
            for ed in edits:
                if isinstance(ed, dict) and isinstance(ed.get("new"), str):
                    texts.append(ed["new"])
    return texts


def compute_kit_skills_signature(skills: tuple[str, ...]) -> str:
    joined = ",".join(skills)
    return hashlib.sha256(joined.encode("utf-8")).hexdigest()[:16]


def _cache_file_key(fp: str) -> str:
    return hashlib.sha256(os.path.abspath(fp).encode("utf-8")).hexdigest()[:24]


def _load_toolcalls_cache(cache_path: Path, kit_sig: str) -> dict[str, dict[str, Any]]:
    try:
        if not cache_path.is_file():
            return {}
        raw = json.loads(cache_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return {}
        if raw.get("schemaVersion") != CACHE_SCHEMA_VERSION:
            return {}
        if raw.get("kitSkillsSignature") != kit_sig:
            return {}
        files = raw.get("files")
        if not isinstance(files, dict):
            return {}
        return {k: v for k, v in files.items() if isinstance(k, str) and isinstance(v, dict)}
    except Exception:
        return {}


def _save_toolcalls_cache(cache_path: Path, kit_sig: str, files_map: dict[str, dict[str, Any]]) -> None:
    payload = {
        "schemaVersion": CACHE_SCHEMA_VERSION,
        "kitSkillsSignature": kit_sig,
        "updatedAt": now_iso(),
        "files": files_map,
    }
    tmp_path = cache_path.parent / f".{cache_path.name}.tmp.{os.getpid()}"
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
        except Exception:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
            return
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, cache_path)
        os.chmod(cache_path, 0o600)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass


def _summarize_toolcalls_file(
    fp: str,
    mtime_ns: int,
    size: int,
    re_kit_direct: re.Pattern[str],
) -> dict[str, Any]:
    """Parse one toolcalls.jsonl file into a sanitized numeric/enum/digest-only summary.

    Stores NO args body text, NO receipt text, NO private messages, NO credentials, and NO raw paths.
    """
    min_ts: float | None = None
    max_ts: float | None = None
    kit_hits: list[list[Any]] = []

    total_calls = 0
    rounds_seen: set[str] = set()
    tool_counts: collections.Counter[str] = collections.Counter()
    failed_by_tool: collections.Counter[str] = collections.Counter()
    durations: list[float] = []
    total_receipt_chars = 0
    failed_calls = 0

    syntax_gate_hits = 0
    dollar_glue_hits = 0
    escaped_percent_hits = 0
    suspicious_calls = 0
    rewrite_rework_est = 0

    empty_tail_0b_count = 0
    max_empty_tail_streak = 0
    cur_empty_tail_streak: dict[str, int] = collections.defaultdict(int)
    duplicate_calls = 0

    bg_jobs_started = 0
    auto_wake_signals = 0
    bg_wait_calls = 0
    bg_tail_calls = 0

    prev_sig_digest: tuple[str, str] | None = None
    last_write_state: dict[str, tuple[bool, int]] = {}
    saw_present_seq = False
    saw_missing_seq = False

    with open(fp, "r", encoding="utf-8", errors="replace") as fh:
        for raw_line in fh:
            line = raw_line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(rec, dict):
                continue
            ts_dt = parse_ts(rec.get("ts"))
            if ts_dt is None:
                continue
            ts_ep = ts_dt.timestamp()
            if min_ts is None or ts_ep < min_ts:
                min_ts = ts_ep
            if max_ts is None or ts_ep > max_ts:
                max_ts = ts_ep

            tool = str(rec.get("tool") or "unknown")
            args = rec.get("args")
            receipt = str(rec.get("receipt") or "")

            if tool == "workspace_run":
                for script_txt in extract_script_texts(tool, args):
                    for m in RE_KIT_CALL.finditer(script_txt):
                        skill = m.group(1)
                        if skill not in KIT_META_SUBCMDS:
                            kit_hits.append([ts_ep, skill])
                    for m in re_kit_direct.finditer(script_txt):
                        kit_hits.append([ts_ep, m.group(1)])

            total_calls += 1
            tool_counts[tool] += 1

            resp_key = str(rec.get("resp") or f"round:{rec.get('round')}")
            rounds_seen.add(resp_key)

            dur_ms = rec.get("durMs")
            if isinstance(dur_ms, (int, float)) and not math.isnan(dur_ms) and dur_ms >= 0:
                durations.append(float(dur_ms))

            chars = rec.get("chars")
            if isinstance(chars, int) and chars >= 0:
                total_receipt_chars += chars
            else:
                total_receipt_chars += len(receipt)

            is_failed = (
                bool(rec.get("failed"))
                or receipt.startswith("[tool failed]")
                or receipt.startswith("RUN exit=1")
                or receipt.startswith("RUN exit=2")
            )
            if is_failed:
                failed_calls += 1
                failed_by_tool[tool] += 1

            if tool in ("workspace_write", "workspace_edit", "workspace_run"):
                call_glue = 0
                call_pct = 0
                for txt in extract_script_texts(tool, args):
                    call_glue += len(RE_DOLLAR_GLUE.findall(txt))
                    call_pct += len(RE_ESCAPED_PERCENT.findall(txt))
                if call_glue or call_pct:
                    suspicious_calls += 1
                    dollar_glue_hits += call_glue
                    escaped_percent_hits += call_pct

                syntax_hit = tool in ("workspace_write", "workspace_edit") and bool(RE_SYNTAX_GATE.search(receipt))
                if syntax_hit:
                    syntax_gate_hits += 1

                if tool in ("workspace_write", "workspace_edit") and isinstance(args, dict):
                    fpath = str(args.get("path") or "")
                    prev_bad, prev_seq = last_write_state.get(fpath, (False, -999))
                    raw_seq = rec.get("seq")
                    if raw_seq:
                        saw_present_seq = True
                        cur_seq = int(raw_seq)
                    else:
                        saw_missing_seq = True
                        cur_seq = total_calls
                    if fpath and prev_bad and (cur_seq - prev_seq) <= 3:
                        rewrite_rework_est += 1
                    last_write_state[fpath] = (bool(syntax_hit or is_failed or call_glue > 0), cur_seq)
                elif tool == "workspace_run" and (call_glue > 0 or call_pct > 0) and is_failed:
                    rewrite_rework_est += 1

            try:
                args_sig = json.dumps(args, sort_keys=True, ensure_ascii=False)
            except TypeError:
                args_sig = str(args)
            sig = (tool, args_sig)
            if prev_sig_digest == sig and tool not in ("end_turn",):
                duplicate_calls += 1
            prev_sig_digest = sig

            if tool == "workspace_run" and "RUN bg id=" in receipt:
                bg_jobs_started += 1
                if "auto-wake" in receipt:
                    auto_wake_signals += 1
            if tool == "workspace_job" and isinstance(args, dict):
                action = args.get("action")
                job_id = str(args.get("id") or "")
                if action == "wait":
                    bg_wait_calls += 1
                    if "JOB " in receipt and " done " in receipt:
                        auto_wake_signals += 1
                elif action == "tail":
                    bg_tail_calls += 1
                    if "(running," in receipt and "0B)" in receipt:
                        empty_tail_0b_count += 1
                        cur_empty_tail_streak[job_id] += 1
                        if cur_empty_tail_streak[job_id] > max_empty_tail_streak:
                            max_empty_tail_streak = cur_empty_tail_streak[job_id]
                    else:
                        cur_empty_tail_streak[job_id] = 0

    return {
        "mtimeNs": mtime_ns,
        "size": size,
        "minTs": min_ts,
        "maxTs": max_ts,
        "kitHits": kit_hits,
        "mixedSeq": bool(saw_present_seq and saw_missing_seq),
        "full": {
            "totalCalls": total_calls,
            "uniqueRounds": len(rounds_seen),
            "toolCounts": dict(tool_counts),
            "failedByTool": dict(failed_by_tool),
            "durs": durations,
            "totalReceiptChars": total_receipt_chars,
            "failedCalls": failed_calls,
            "syntaxGateHits": syntax_gate_hits,
            "dollarGlueHits": dollar_glue_hits,
            "escapedPercentHits": escaped_percent_hits,
            "suspiciousCalls": suspicious_calls,
            "rewriteReworkEst": rewrite_rework_est,
            "emptyTail0bCount": empty_tail_0b_count,
            "maxEmptyTailStreak": max_empty_tail_streak,
            "duplicateCalls": duplicate_calls,
            "bgJobsStarted": bg_jobs_started,
            "autoWakeSignals": auto_wake_signals,
            "bgWaitCalls": bg_wait_calls,
            "bgTailCalls": bg_tail_calls,
        },
    }


def iter_toolcalls_single_file(
    fp: str,
    scan_cutoff: dt.datetime,
    kit_only_file: bool,
    kit_fast_tokens: tuple[str, ...],
):
    try:
        with open(fp, "r", encoding="utf-8", errors="replace") as fh:
            for raw_line in fh:
                if kit_only_file and not any(tok in raw_line for tok in kit_fast_tokens):
                    continue
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(rec, dict):
                    continue
                ts_dt = parse_ts(rec.get("ts"))
                if ts_dt is None or ts_dt < scan_cutoff:
                    continue
                yield rec, ts_dt
    except OSError:
        return


def _compute_stats_core(
    stream_filter: str = "all",
    hours: float = 24.0,
    stream_dirs: dict[str, Path] | None = None,
    now_dt: dt.datetime | None = None,
    episodes_file: Path | None = None,
    use_cache: bool = True,
    cache_file: Path | None = None,
    kit_scripts_dir: Path | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    now_dt = now_dt or dt.datetime.now().astimezone()
    selected_dirs = stream_dirs if stream_dirs is not None else default_stream_run_dirs()
    if stream_filter != "all":
        if stream_filter not in selected_dirs:
            raise ValueError(f"Unknown stream: {stream_filter}")
        active_dirs = {stream_filter: selected_dirs[stream_filter]}
    else:
        active_dirs = dict(selected_dirs)

    window_cutoff = now_dt - dt.timedelta(hours=hours)
    cutoff_7d = now_dt - dt.timedelta(days=7)
    cutoff_30d = now_dt - dt.timedelta(days=30)
    scan_cutoff = min(window_cutoff, cutoff_30d)

    window_ep = window_cutoff.timestamp()
    cutoff_7d_ep = cutoff_7d.timestamp()
    cutoff_30d_ep = cutoff_30d.timestamp()
    scan_epoch = scan_cutoff.timestamp() - 3600
    win_epoch = window_ep - 3600

    total_calls = 0
    total_rounds = 0
    stream_calls: collections.Counter[str] = collections.Counter()
    failed_by_stream: collections.Counter[str] = collections.Counter()
    tool_counts: collections.Counter[str] = collections.Counter()
    failed_by_tool: collections.Counter[str] = collections.Counter()
    durations: list[float] = []
    total_receipt_chars = 0
    failed_calls = 0

    syntax_gate_hits = 0
    dollar_glue_hits = 0
    escaped_percent_hits = 0
    suspicious_calls = 0
    rewrite_rework_est = 0

    empty_tail_0b_count = 0
    max_empty_tail_streak = 0
    duplicate_calls = 0

    bg_jobs_started = 0
    auto_wake_signals = 0
    bg_wait_calls = 0
    bg_tail_calls = 0

    kit_window: collections.Counter[str] = collections.Counter()
    kit_7d: collections.Counter[str] = collections.Counter()
    kit_30d: collections.Counter[str] = collections.Counter()

    scripts_dir = kit_scripts_dir if kit_scripts_dir is not None else KIT_SCRIPTS_DIR
    known_skills = discover_kit_skills(scripts_dir)
    re_kit_direct = build_direct_kit_regex(known_skills)
    kit_fast_tokens = ("kit",) + known_skills
    kit_sig = compute_kit_skills_signature(known_skills)

    effective_cache_path: Path | None = None
    if use_cache:
        if cache_file is not None:
            effective_cache_path = cache_file
        elif stream_dirs is None:
            effective_cache_path = DEFAULT_CACHE_FILE

    cache_map: dict[str, dict[str, Any]] = {}
    cache_dirty = False
    cache_hits = 0
    cache_misses = 0
    straddle_rescans = 0

    if effective_cache_path is not None:
        cache_map = _load_toolcalls_cache(effective_cache_path, kit_sig)

    def _scan_records_for_file(stream: str, fp: str, kit_only_file: bool) -> None:
        nonlocal total_calls, total_rounds, total_receipt_chars, failed_calls
        nonlocal syntax_gate_hits, dollar_glue_hits, escaped_percent_hits, suspicious_calls, rewrite_rework_est
        nonlocal empty_tail_0b_count, max_empty_tail_streak, duplicate_calls
        nonlocal bg_jobs_started, auto_wake_signals, bg_wait_calls, bg_tail_calls

        file_rounds: set[str] = set()
        prev_call_sig: tuple[str, str] | None = None
        last_write_state: dict[str, tuple[bool, int]] = {}
        cur_empty_tail_streak: dict[str, int] = collections.defaultdict(int)

        for rec, ts_dt in iter_toolcalls_single_file(fp, scan_cutoff, kit_only_file, kit_fast_tokens):
            tool = str(rec.get("tool") or "unknown")
            args = rec.get("args")
            receipt = str(rec.get("receipt") or "")

            if tool == "workspace_run":
                for script_txt in extract_script_texts(tool, args):
                    matched_skills: list[str] = []
                    for m in RE_KIT_CALL.finditer(script_txt):
                        skill = m.group(1)
                        if skill not in KIT_META_SUBCMDS:
                            matched_skills.append(skill)
                    for m in re_kit_direct.finditer(script_txt):
                        matched_skills.append(m.group(1))
                    for skill in matched_skills:
                        if ts_dt >= cutoff_30d:
                            kit_30d[skill] += 1
                        if ts_dt >= cutoff_7d:
                            kit_7d[skill] += 1
                        if ts_dt >= window_cutoff:
                            kit_window[skill] += 1

            if ts_dt < window_cutoff:
                continue

            total_calls += 1
            stream_calls[stream] += 1
            tool_counts[tool] += 1

            resp_key = str(rec.get("resp") or f"round:{rec.get('round')}")
            file_rounds.add(resp_key)

            dur_ms = rec.get("durMs")
            if isinstance(dur_ms, (int, float)) and not math.isnan(dur_ms) and dur_ms >= 0:
                durations.append(float(dur_ms))

            chars = rec.get("chars")
            if isinstance(chars, int) and chars >= 0:
                total_receipt_chars += chars
            else:
                total_receipt_chars += len(receipt)

            is_failed = (
                bool(rec.get("failed"))
                or receipt.startswith("[tool failed]")
                or receipt.startswith("RUN exit=1")
                or receipt.startswith("RUN exit=2")
            )
            if is_failed:
                failed_calls += 1
                failed_by_tool[tool] += 1
                failed_by_stream[stream] += 1

            if tool in ("workspace_write", "workspace_edit", "workspace_run"):
                call_glue = 0
                call_pct = 0
                for txt in extract_script_texts(tool, args):
                    call_glue += len(RE_DOLLAR_GLUE.findall(txt))
                    call_pct += len(RE_ESCAPED_PERCENT.findall(txt))
                if call_glue or call_pct:
                    suspicious_calls += 1
                    dollar_glue_hits += call_glue
                    escaped_percent_hits += call_pct

                syntax_hit = tool in ("workspace_write", "workspace_edit") and bool(RE_SYNTAX_GATE.search(receipt))
                if syntax_hit:
                    syntax_gate_hits += 1

                if tool in ("workspace_write", "workspace_edit") and isinstance(args, dict):
                    fpath = str(args.get("path") or "")
                    prev_bad, prev_seq = last_write_state.get(fpath, (False, -999))
                    cur_seq = int(rec.get("seq") or total_calls)
                    if fpath and prev_bad and (cur_seq - prev_seq) <= 3:
                        rewrite_rework_est += 1
                    last_write_state[fpath] = (bool(syntax_hit or is_failed or call_glue > 0), cur_seq)
                elif tool == "workspace_run" and (call_glue > 0 or call_pct > 0) and is_failed:
                    rewrite_rework_est += 1

            try:
                args_sig = json.dumps(args, sort_keys=True, ensure_ascii=False)
            except TypeError:
                args_sig = str(args)
            sig = (tool, args_sig)
            if prev_call_sig == sig and tool not in ("end_turn",):
                duplicate_calls += 1
            prev_call_sig = sig

            if tool == "workspace_run" and "RUN bg id=" in receipt:
                bg_jobs_started += 1
                if "auto-wake" in receipt:
                    auto_wake_signals += 1
            if tool == "workspace_job" and isinstance(args, dict):
                action = args.get("action")
                job_id = str(args.get("id") or "")
                if action == "wait":
                    bg_wait_calls += 1
                    if "JOB " in receipt and " done " in receipt:
                        auto_wake_signals += 1
                elif action == "tail":
                    bg_tail_calls += 1
                    if "(running," in receipt and "0B)" in receipt:
                        empty_tail_0b_count += 1
                        cur_empty_tail_streak[job_id] += 1
                        if cur_empty_tail_streak[job_id] > max_empty_tail_streak:
                            max_empty_tail_streak = cur_empty_tail_streak[job_id]
                    else:
                        cur_empty_tail_streak[job_id] = 0

        total_rounds += len(file_rounds)

    for stream, base_dir in active_dirs.items():
        if not base_dir.is_dir():
            continue
        pattern = str(base_dir / "*" / "toolcalls.jsonl")
        for fp in sorted(glob.glob(pattern)):
            try:
                st = os.stat(fp)
            except OSError:
                continue
            mtime = st.st_mtime
            if mtime < scan_epoch:
                continue
            kit_only_file = mtime < win_epoch

            if effective_cache_path is None:
                _scan_records_for_file(stream, fp, kit_only_file)
                continue

            ckey = _cache_file_key(fp)
            entry = cache_map.get(ckey)
            if (
                not isinstance(entry, dict)
                or entry.get("mtimeNs") != st.st_mtime_ns
                or entry.get("size") != st.st_size
                or not isinstance(entry.get("full"), dict)
            ):
                try:
                    entry = _summarize_toolcalls_file(fp, st.st_mtime_ns, st.st_size, re_kit_direct)
                except OSError:
                    continue
                cache_map[ckey] = entry
                cache_dirty = True
                cache_misses += 1
            else:
                cache_hits += 1

            min_ts = entry.get("minTs")
            max_ts = entry.get("maxTs")
            if max_ts is None or max_ts < scan_cutoff.timestamp():
                continue

            if max_ts < window_ep:
                for kh in entry.get("kitHits") or ():
                    ts_ep, skill = kh[0], kh[1]
                    if ts_ep >= cutoff_30d_ep:
                        kit_30d[skill] += 1
                    if ts_ep >= cutoff_7d_ep:
                        kit_7d[skill] += 1
                continue

            if (
                not kit_only_file
                and min_ts is not None
                and min_ts >= window_ep
                and not entry.get("mixedSeq")
            ):
                for kh in entry.get("kitHits") or ():
                    ts_ep, skill = kh[0], kh[1]
                    if ts_ep >= cutoff_30d_ep:
                        kit_30d[skill] += 1
                    if ts_ep >= cutoff_7d_ep:
                        kit_7d[skill] += 1
                    if ts_ep >= window_ep:
                        kit_window[skill] += 1
                full = entry["full"]
                f_calls = int(full.get("totalCalls", 0))
                total_calls += f_calls
                if f_calls:
                    stream_calls[stream] += f_calls
                total_rounds += int(full.get("uniqueRounds", 0))
                for tname, cnt in (full.get("toolCounts") or {}).items():
                    tool_counts[tname] += int(cnt)
                f_failed = int(full.get("failedCalls", 0))
                failed_calls += f_failed
                if f_failed:
                    failed_by_stream[stream] += f_failed
                for tname, cnt in (full.get("failedByTool") or {}).items():
                    failed_by_tool[tname] += int(cnt)
                f_durs = full.get("durs")
                if f_durs:
                    durations.extend(f_durs)
                total_receipt_chars += int(full.get("totalReceiptChars", 0))
                syntax_gate_hits += int(full.get("syntaxGateHits", 0))
                dollar_glue_hits += int(full.get("dollarGlueHits", 0))
                escaped_percent_hits += int(full.get("escapedPercentHits", 0))
                suspicious_calls += int(full.get("suspiciousCalls", 0))
                rewrite_rework_est += int(full.get("rewriteReworkEst", 0))
                empty_tail_0b_count += int(full.get("emptyTail0bCount", 0))
                f_max_streak = int(full.get("maxEmptyTailStreak", 0))
                if f_max_streak > max_empty_tail_streak:
                    max_empty_tail_streak = f_max_streak
                duplicate_calls += int(full.get("duplicateCalls", 0))
                bg_jobs_started += int(full.get("bgJobsStarted", 0))
                auto_wake_signals += int(full.get("autoWakeSignals", 0))
                bg_wait_calls += int(full.get("bgWaitCalls", 0))
                bg_tail_calls += int(full.get("bgTailCalls", 0))
            else:
                straddle_rescans += 1
                _scan_records_for_file(stream, fp, kit_only_file)

    if effective_cache_path is not None and cache_dirty:
        _save_toolcalls_cache(effective_cache_path, kit_sig, cache_map)

    avg_dur = round(sum(durations) / len(durations), 1) if durations else 0.0
    p95_dur = percentile(durations, 0.95)
    top_tools = [{"tool": k, "count": v} for k, v in tool_counts.most_common(8)]

    all_skills = sorted(set(kit_window.keys()) | set(kit_7d.keys()) | set(kit_30d.keys()))
    kit_usage = {
        sk: {
            "window": kit_window.get(sk, 0),
            "7d": kit_7d.get(sk, 0),
            "30d": kit_30d.get(sk, 0),
        }
        for sk in all_skills
    }

    stats_data = {
        "generatedAt": now_dt.isoformat(timespec="seconds"),
        "stream": stream_filter,
        "windowHours": hours,
        "since": window_cutoff.isoformat(timespec="seconds"),
        "summary": {
            "totalCalls": total_calls,
            "totalRounds": total_rounds,
            "failedCalls": failed_calls,
            "byStream": dict(stream_calls),
            "avgDurMs": avg_dur,
            "p95DurMs": p95_dur,
            "totalReceiptChars": total_receipt_chars,
        },
        "topTools": top_tools,
        "fidelity": {
            "syntaxGateHits": syntax_gate_hits,
            "suspiciousCalls": suspicious_calls,
            "dollarGlueHits": dollar_glue_hits,
            "escapedPercentHits": escaped_percent_hits,
            "rewriteReworkEst": rewrite_rework_est,
        },
        "waste": {
            "emptyTail0bCount": empty_tail_0b_count,
            "maxEmptyTailStreak": max_empty_tail_streak,
            "duplicateCalls": duplicate_calls,
        },
        "backgroundJobs": {
            "started": bg_jobs_started,
            "autoWakeSignals": auto_wake_signals,
            "waitCalls": bg_wait_calls,
            "tailCalls": bg_tail_calls,
        },
        "kitUsage": kit_usage,
        "episodes": compute_episode_stats(episodes_file if episodes_file is not None else DEFAULT_EPISODES, window_cutoff),
    }

    diag = {
        "toolCounts": dict(tool_counts),
        "failedByTool": dict(failed_by_tool),
        "failedByStream": dict(failed_by_stream),
        "cache": {
            "enabled": effective_cache_path is not None,
            "hits": cache_hits,
            "misses": cache_misses,
            "straddleRescans": straddle_rescans,
        },
    }
    return stats_data, diag


def compute_stats(
    stream_filter: str = "all",
    hours: float = 24.0,
    stream_dirs: dict[str, Path] | None = None,
    now_dt: dt.datetime | None = None,
    episodes_file: Path | None = None,
    use_cache: bool = True,
    cache_file: Path | None = None,
    kit_scripts_dir: Path | None = None,
) -> dict[str, Any]:
    stats_data, _ = _compute_stats_core(
        stream_filter=stream_filter,
        hours=hours,
        stream_dirs=stream_dirs,
        now_dt=now_dt,
        episodes_file=episodes_file,
        use_cache=use_cache,
        cache_file=cache_file,
        kit_scripts_dir=kit_scripts_dir,
    )
    return stats_data


def _infer_wall_sec(started_at: Any, ended_at: Any) -> float | None:
    s_dt = parse_ts(started_at)
    e_dt = parse_ts(ended_at)
    if s_dt is None or e_dt is None:
        return None
    return round(max(0.0, (e_dt - s_dt).total_seconds()), 1)


def compute_episode_stats(episodes_path: Path, window_cutoff: dt.datetime) -> dict[str, Any]:
    empty = {
        "total": 0,
        "byOutcome": {},
        "byTarget": {},
        "medianWallSec": 0.0,
        "avgWallSec": 0.0,
        "totalWallSumSec": 0.0,
        "medianTotalWallSec": 0.0,
        "avgTotalWallSec": 0.0,
        "totalAttempts": 0,
        "cancelledAttempts": 0,
        "failedAttempts": 0,
        "retryTasks": 0,
        "avgSteers": 0.0,
        "withKit": 0,
    }
    if not episodes_path.is_file():
        return empty
    by_task: dict[str, dict[str, Any]] = {}
    has_finish_on_last: dict[str, bool] = {}
    with episodes_path.open("r", encoding="utf-8", errors="replace") as fh:
        for raw in fh:
            line = raw.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(ev, dict):
                continue
            tid = ev.get("taskId")
            if not isinstance(tid, str) or not tid:
                continue
            ts_dt = parse_ts(ev.get("ts"))
            if tid not in by_task:
                has_finish_on_last[tid] = False
                by_task[tid] = {
                    "taskId": tid,
                    "target": ev.get("target") or "unknown",
                    "status": "running",
                    "outcome": None,
                    "steerCount": 0,
                    "wallSec": None,
                    "attempts": [],
                    "kitUsed": [],
                    "lastTs": ts_dt,
                }
            row = by_task[tid]
            if ts_dt is not None and (row["lastTs"] is None or ts_dt > row["lastTs"]):
                row["lastTs"] = ts_dt
            if ev.get("target"):
                row["target"] = ev["target"]
            etype = ev.get("event")
            if etype == "dispatch":
                row["status"] = "running"
                row["outcome"] = None
                row["attempts"].append({
                    "target": ev.get("target") or row["target"],
                    "outcome": None,
                    "wallSec": None,
                    "wallSecSource": None,
                    "startedAt": ev.get("ts"),
                    "endedAt": None,
                })
                has_finish_on_last[tid] = False
            elif etype == "steer":
                row["steerCount"] += 1
            elif etype == "cancel":
                row["status"] = "cancelled"
                row["outcome"] = "cancelled"
                if not row["attempts"] or has_finish_on_last[tid]:
                    row["attempts"].append({
                        "target": ev.get("target") or row["target"],
                        "outcome": "cancelled",
                        "wallSec": None,
                        "wallSecSource": None,
                        "startedAt": ev.get("ts"),
                        "endedAt": ev.get("ts"),
                    })
                    has_finish_on_last[tid] = False
                else:
                    att = row["attempts"][-1]
                    att["outcome"] = "cancelled"
                    if ev.get("ts"):
                        att["endedAt"] = ev["ts"]
                    if ev.get("target"):
                        att["target"] = ev["target"]
                    if att["wallSec"] is None:
                        inferred = _infer_wall_sec(att.get("startedAt"), att.get("endedAt"))
                        if inferred is not None:
                            att["wallSec"] = inferred
                            att["wallSecSource"] = "inferred_cancel"
            elif etype == "finish":
                outcome = ev.get("outcome") or "done"
                row["status"] = outcome
                row["outcome"] = outcome
                raw_wall = ev.get("wallSec")
                fin_wall = float(raw_wall) if isinstance(raw_wall, (int, float)) else None
                if fin_wall is not None:
                    row["wallSec"] = fin_wall
                if isinstance(ev.get("kitUsed"), list):
                    row["kitUsed"] = list(dict.fromkeys(row["kitUsed"] + [str(x) for x in ev["kitUsed"] if x]))
                if not row["attempts"]:
                    row["attempts"].append({
                        "target": ev.get("target") or row["target"],
                        "outcome": outcome,
                        "wallSec": fin_wall,
                        "wallSecSource": "finish" if fin_wall is not None else None,
                        "startedAt": ev.get("ts"),
                        "endedAt": ev.get("ts"),
                    })
                else:
                    att = row["attempts"][-1]
                    att["outcome"] = outcome
                    if ev.get("ts"):
                        att["endedAt"] = ev["ts"]
                    if ev.get("target"):
                        att["target"] = ev["target"]
                    if fin_wall is not None:
                        att["wallSec"] = fin_wall
                        att["wallSecSource"] = "finish"
                    elif att["wallSec"] is None:
                        inferred = _infer_wall_sec(att.get("startedAt"), att.get("endedAt"))
                        if inferred is not None:
                            att["wallSec"] = inferred
                            att["wallSecSource"] = "inferred_finish"
                has_finish_on_last[tid] = True

    in_win = [r for r in by_task.values() if r["lastTs"] is not None and r["lastTs"] >= window_cutoff]
    by_outcome: collections.Counter[str] = collections.Counter()
    by_target: collections.Counter[str] = collections.Counter()
    walls: list[float] = []
    total_walls: list[float] = []
    steers: list[int] = []
    total_attempts = 0
    cancelled_attempts = 0
    failed_attempts = 0
    retry_tasks = 0
    with_kit = 0
    for r in in_win:
        attempts = r["attempts"]
        att_count = len(attempts)
        total_attempts += att_count
        cancelled_attempts += sum(1 for a in attempts if a.get("outcome") == "cancelled")
        failed_attempts += sum(1 for a in attempts if a.get("outcome") == "failed")
        if att_count > 1:
            retry_tasks += 1
        att_walls = [float(a["wallSec"]) for a in attempts if isinstance(a.get("wallSec"), (int, float))]
        if att_walls:
            total_walls.append(round(sum(att_walls), 1))
        by_outcome[str(r["status"])] += 1
        by_target[str(r["target"])] += 1
        steers.append(int(r["steerCount"]))
        if r["wallSec"] is not None:
            walls.append(float(r["wallSec"]))
        if r["kitUsed"]:
            with_kit += 1

    return {
        "total": len(in_win),
        "byOutcome": dict(by_outcome),
        "byTarget": dict(by_target),
        "medianWallSec": percentile(walls, 0.5) if walls else 0.0,
        "avgWallSec": round(sum(walls) / len(walls), 1) if walls else 0.0,
        "totalWallSumSec": round(sum(total_walls), 1) if total_walls else 0.0,
        "medianTotalWallSec": percentile(total_walls, 0.5) if total_walls else 0.0,
        "avgTotalWallSec": round(sum(total_walls) / len(total_walls), 1) if total_walls else 0.0,
        "totalAttempts": total_attempts,
        "cancelledAttempts": cancelled_attempts,
        "failedAttempts": failed_attempts,
        "retryTasks": retry_tasks,
        "avgSteers": round(sum(steers) / len(steers), 2) if steers else 0.0,
        "withKit": with_kit,
    }


def load_ledger_events(ledger_path: Path) -> list[dict[str, Any]]:
    if not ledger_path.is_file():
        return []
    events: list[dict[str, Any]] = []
    with ledger_path.open("r", encoding="utf-8") as fh:
        for lineno, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError as err:
                raise RuntimeError(f"Malformed JSONL at {ledger_path}:{lineno}: {err}") from err
            if isinstance(obj, dict):
                events.append(obj)
    return events


def aggregate_ledger(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_id: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for ev in events:
        eid = ev.get("id")
        if not isinstance(eid, str) or not eid:
            continue
        if eid not in by_id:
            order.append(eid)
            by_id[eid] = {
                "id": eid,
                "title": "",
                "source": "",
                "triggerEvidence": "",
                "commitOrArtifact": "",
                "prediction": "",
                "windowHours": 24,
                "minCalls": 200,
                "verdict": "pending",
                "createdAt": "",
                "updatedAt": "",
                "eventsCount": 0,
            }
        row = by_id[eid]
        row["eventsCount"] += 1
        for k in ("title", "source", "triggerEvidence", "commitOrArtifact", "prediction", "windowHours", "minCalls"):
            if ev.get(k) not in (None, ""):
                row[k] = ev[k]
        ev_type = ev.get("event")
        if ev_type == "verdict" and ev.get("result"):
            row["verdict"] = ev["result"]
        elif ev_type == "rollback":
            row["verdict"] = "rolled_back"
        elif ev.get("verdict"):
            row["verdict"] = ev["verdict"]
        if ev.get("metrics") is not None:
            row["metrics"] = ev["metrics"]
        if ev.get("note"):
            row["note"] = ev["note"]
        if ev.get("ts"):
            if not row["createdAt"]:
                row["createdAt"] = ev["ts"]
            row["updatedAt"] = ev["ts"]
    return [by_id[eid] for eid in order]


def append_ledger_event(ledger_path: Path, event: dict[str, Any]) -> None:
    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n"
    with ledger_path.open("a", encoding="utf-8") as fh:
        fh.write(line)


def parse_metrics_arg(raw: str) -> dict[str, Any]:
    s = raw.strip()
    if not s:
        raise ValueError("--metrics-json cannot be empty")
    p = Path(s)
    if not s.startswith("{") and p.is_file():
        s = p.read_text(encoding="utf-8").strip()
    try:
        parsed = json.loads(s)
    except json.JSONDecodeError as err:
        raise ValueError(f"Invalid --metrics-json: {err}") from err
    if not isinstance(parsed, dict):
        raise ValueError("--metrics-json must decode to a JSON object")
    return parsed


def cmd_stats(args: argparse.Namespace) -> int:
    ep_path = Path(args.episodes_file) if getattr(args, "episodes_file", None) else DEFAULT_EPISODES
    cache_path = Path(args.cache_file) if getattr(args, "cache_file", None) else DEFAULT_CACHE_FILE
    data = compute_stats(
        stream_filter=args.stream,
        hours=args.hours,
        episodes_file=ep_path,
        use_cache=not bool(getattr(args, "no_cache", False)),
        cache_file=cache_path,
    )
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    s = data["summary"]
    f = data["fidelity"]
    w = data["waste"]
    bg = data["backgroundJobs"]
    print(f"=== evo stats | stream={data['stream']} | window={data['windowHours']}h (since {data['since']}) ===")
    print(
        f"Calls: {s['totalCalls']} | Rounds: {s['totalRounds']} | Failed: {s['failedCalls']} | "
        f"Streams: {s['byStream']}"
    )
    print(
        f"Latency: avg={s['avgDurMs']}ms, p95={s['p95DurMs']}ms | "
        f"Receipt chars: {s['totalReceiptChars']:,}"
    )
    top_str = ", ".join(f"{t['tool']}={t['count']}" for t in data["topTools"]) or "(none)"
    print(f"Top tools: {top_str}")
    print(
        f"Fidelity: syntax_gate={f['syntaxGateHits']}, suspicious_calls={f['suspiciousCalls']} "
        f"($glue={f['dollarGlueHits']}, \\%={f['escapedPercentHits']}), rework_est={f['rewriteReworkEst']}"
    )
    print(
        f"Waste: empty_tail_0b={w['emptyTail0bCount']} (max_streak={w['maxEmptyTailStreak']}), "
        f"dup_calls={w['duplicateCalls']}"
    )
    print(
        f"Background: started={bg['started']}, auto_wake={bg['autoWakeSignals']}, "
        f"wait={bg['waitCalls']}, tail={bg['tailCalls']}"
    )
    if data["kitUsage"]:
        ku = ", ".join(
            f"{k}(win={v['window']},7d={v['7d']},30d={v['30d']})"
            for k, v in data["kitUsage"].items()
        )
    else:
        ku = "(none in last 30d)"
    print(f"Kit usage (real logs): {ku}")
    ep = data["episodes"]
    print(
        f"Episodes: total={ep['total']} | outcomes={ep['byOutcome']} | targets={ep['byTarget']} | "
        f"wall_med={ep['medianWallSec']}s, wall_avg={ep['avgWallSec']}s | "
        f"total_wall_sum={ep['totalWallSumSec']}s | "
        f"cancelled_attempts={ep['cancelledAttempts']} | retry_tasks={ep['retryTasks']} | "
        f"avg_steers={ep['avgSteers']} | with_kit={ep['withKit']}"
    )
    return 0


def cmd_ledger_list(args: argparse.Namespace) -> int:
    ledger_path = Path(args.ledger)
    rows = aggregate_ledger(load_ledger_events(ledger_path))
    status_filter = args.status
    if status_filter == "open":
        rows = [r for r in rows if r["verdict"] == "pending"]
    elif status_filter == "passed":
        rows = [r for r in rows if r["verdict"] == "pass"]
    elif status_filter == "partial":
        rows = [r for r in rows if r["verdict"] == "partial"]
    elif status_filter == "rolled_back":
        rows = [r for r in rows if r["verdict"] == "rolled_back"]
    elif status_filter == "failed":
        rows = [r for r in rows if r["verdict"] == "fail"]
    if args.limit > 0:
        rows = rows[-args.limit :]

    if args.json:
        print(json.dumps({"ledger": str(ledger_path), "count": len(rows), "items": rows}, ensure_ascii=False, indent=2))
        return 0

    if not rows:
        print(f"(no ledger entries matching status={status_filter} in {ledger_path})")
        return 0
    for r in rows:
        print(
            f"[{r['verdict']:<11}] {r['id']} | src={r['source']} | "
            f"win={r['windowHours']}h/{r['minCalls']}calls | updated={r['updatedAt']}"
        )
        print(f"  title     : {r['title']}")
        print(f"  prediction: {r['prediction']}")
        print(f"  artifact  : {r['commitOrArtifact']}")
        print(f"  evidence  : {r['triggerEvidence']}")
        if r.get("note"):
            print(f"  note      : {r['note']}")
    return 0


def cmd_ledger_add(args: argparse.Namespace) -> int:
    ledger_path = Path(args.ledger)
    eid = args.id.strip()
    if not ID_RE.match(eid):
        raise ValueError(f"Invalid --id '{eid}': must match {ID_RE.pattern}")
    for field_name, val in (
        ("--title", args.title),
        ("--evidence", args.evidence),
        ("--artifact", args.artifact),
        ("--prediction", args.prediction),
    ):
        if not val or not val.strip():
            raise ValueError(f"{field_name} must be non-empty")
    if args.window_hours < 1 or args.min_calls < 1:
        raise ValueError("--window-hours and --min-calls must be >= 1")

    existing = {r["id"] for r in aggregate_ledger(load_ledger_events(ledger_path))}
    if eid in existing:
        raise ValueError(f"Ledger id already exists: {eid}")

    event = {
        "event": "propose",
        "id": eid,
        "ts": now_iso(),
        "title": args.title.strip(),
        "source": args.source,
        "triggerEvidence": args.evidence.strip(),
        "commitOrArtifact": args.artifact.strip(),
        "prediction": args.prediction.strip(),
        "windowHours": args.window_hours,
        "minCalls": args.min_calls,
        "verdict": "pending",
    }
    append_ledger_event(ledger_path, event)
    print(json.dumps({"ok": True, "action": "add", "ledger": str(ledger_path), "event": event}, ensure_ascii=False))
    return 0


def cmd_ledger_verdict(args: argparse.Namespace) -> int:
    ledger_path = Path(args.ledger)
    eid = args.id.strip()
    existing = {r["id"] for r in aggregate_ledger(load_ledger_events(ledger_path))}
    if eid not in existing:
        raise ValueError(f"Unknown ledger id: {eid}")
    metrics = parse_metrics_arg(args.metrics_json)
    event: dict[str, Any] = {
        "event": "verdict",
        "id": eid,
        "ts": now_iso(),
        "result": args.result,
        "metrics": metrics,
    }
    if args.note and args.note.strip():
        event["note"] = args.note.strip()
    append_ledger_event(ledger_path, event)
    print(json.dumps({"ok": True, "action": "verdict", "ledger": str(ledger_path), "event": event}, ensure_ascii=False))
    return 0


SEVERITY_RANK = {"high": 0, "medium": 1, "low": 2}
SAFE_ENUM_TOKEN_RE = re.compile(r"^[A-Za-z0-9._:-]{1,80}$")


def _safe_token(raw: Any, fallback: str = "unknown") -> str:
    s = str(raw or "").strip()
    if SAFE_ENUM_TOKEN_RE.match(s):
        return s
    return fallback


def _load_kit_registry_entries(registry_path: Path) -> list[dict[str, Any]]:
    try:
        if not registry_path.is_file():
            return []
        data = json.loads(registry_path.read_text(encoding="utf-8"))
        skills = data.get("skills") if isinstance(data, dict) else None
        if not isinstance(skills, list):
            return []
        return [s for s in skills if isinstance(s, dict) and isinstance(s.get("name"), str)]
    except Exception:
        return []


def compute_signals(
    stream_filter: str = "all",
    hours: float = 24.0,
    stream_dirs: dict[str, Path] | None = None,
    now_dt: dt.datetime | None = None,
    ledger_file: Path | None = None,
    episodes_file: Path | None = None,
    kit_registry_file: Path | None = None,
    use_cache: bool = True,
    cache_file: Path | None = None,
    max_signals: int = 5,
    kit_scripts_dir: Path | None = None,
) -> dict[str, Any]:
    now_dt = now_dt or dt.datetime.now().astimezone()
    l_path = ledger_file if ledger_file is not None else DEFAULT_LEDGER
    ep_path = episodes_file if episodes_file is not None else DEFAULT_EPISODES
    reg_path = kit_registry_file if kit_registry_file is not None else DEFAULT_KIT_REGISTRY

    stats_data, diag = _compute_stats_core(
        stream_filter=stream_filter,
        hours=hours,
        stream_dirs=stream_dirs,
        now_dt=now_dt,
        episodes_file=ep_path,
        use_cache=use_cache,
        cache_file=cache_file,
        kit_scripts_dir=kit_scripts_dir,
    )

    signals: list[dict[str, Any]] = []

    def add_signal(
        sig_id: str,
        severity: str,
        category: str,
        title: str,
        evidence: str,
        suggested_action: str,
        metrics: dict[str, Any],
    ) -> None:
        signals.append({
            "id": sig_id,
            "severity": severity,
            "category": category,
            "title": title,
            "evidence": evidence,
            "metrics": metrics,
            "suggestedAction": suggested_action,
            "protectedBoundaryGuard": PROTECTED_BOUNDARY_GUARD,
        })

    # 1. pending_verdict_due
    try:
        ledger_rows = aggregate_ledger(load_ledger_events(l_path))
    except Exception:
        ledger_rows = []
    for row in ledger_rows:
        if row.get("verdict") != "pending":
            continue
        eid = _safe_token(row.get("id"), "unknown-entry")
        created_dt = parse_ts(row.get("createdAt") or row.get("updatedAt"))
        if created_dt is None:
            continue
        win_h = max(1.0, float(row.get("windowHours") or 24))
        min_calls = max(1, int(row.get("minCalls") or 200))
        elapsed_h = round(max(0.0, (now_dt - created_dt).total_seconds() / 3600.0), 1)
        if elapsed_h < win_h * 0.8:
            continue
        win_stats = compute_stats(
            stream_filter="all",
            hours=max(0.1, elapsed_h),
            stream_dirs=stream_dirs,
            now_dt=now_dt,
            episodes_file=ep_path,
            use_cache=use_cache,
            cache_file=cache_file,
            kit_scripts_dir=kit_scripts_dir,
        )
        actual_calls = int(win_stats["summary"]["totalCalls"])
        if elapsed_h >= win_h and actual_calls >= min_calls:
            add_signal(
                sig_id=f"pending_verdict_due:{eid}",
                severity="high",
                category="pending_verdict_due",
                title=f"账本条目 {eid} 已满观察窗可裁决",
                evidence=f"elapsed={elapsed_h}h/{win_h:g}h, calls={actual_calls}/{min_calls}, status=due_ready",
                suggested_action=f"复核指标后执行: evo ledger verdict --id {eid} --result pass|partial|fail --metrics-json '{{...}}'",
                metrics={
                    "ledgerId": eid,
                    "elapsedHours": elapsed_h,
                    "windowHours": win_h,
                    "actualCalls": actual_calls,
                    "minCalls": min_calls,
                    "dueState": "ready",
                },
            )
        elif elapsed_h >= win_h:
            add_signal(
                sig_id=f"pending_verdict_due:{eid}",
                severity="medium",
                category="pending_verdict_due",
                title=f"账本条目 {eid} 已过观察窗但样本待补证据",
                evidence=f"elapsed={elapsed_h}h/{win_h:g}h, calls={actual_calls}/{min_calls}, status=due_low_sample",
                suggested_action=f"核查样本缺口或按部分证据执行: evo ledger verdict --id {eid} --result partial --metrics-json '{{...}}'",
                metrics={
                    "ledgerId": eid,
                    "elapsedHours": elapsed_h,
                    "windowHours": win_h,
                    "actualCalls": actual_calls,
                    "minCalls": min_calls,
                    "dueState": "awaiting_evidence",
                },
            )
        else:
            add_signal(
                sig_id=f"pending_verdict_due:{eid}",
                severity="low",
                category="pending_verdict_due",
                title=f"账本条目 {eid} 接近复核窗口",
                evidence=f"elapsed={elapsed_h}h/{win_h:g}h, calls={actual_calls}/{min_calls}, status=approaching",
                suggested_action=f"窗口满 {win_h:g}h 后执行 evo stats 复核并准备 verdict",
                metrics={
                    "ledgerId": eid,
                    "elapsedHours": elapsed_h,
                    "windowHours": win_h,
                    "actualCalls": actual_calls,
                    "minCalls": min_calls,
                    "dueState": "approaching",
                },
            )

    summary = stats_data["summary"]
    total_calls = int(summary["totalCalls"])
    failed_calls = int(summary["failedCalls"])

    # 2. fidelity_friction
    fid = stats_data["fidelity"]
    syn_hits = int(fid["syntaxGateHits"])
    susp_calls = int(fid["suspiciousCalls"])
    rework_est = int(fid["rewriteReworkEst"])
    if syn_hits >= 2 or susp_calls >= 10 or rework_est >= 5:
        susp_pct = round(100.0 * susp_calls / total_calls, 2) if total_calls else 0.0
        rework_pct = round(100.0 * rework_est / total_calls, 2) if total_calls else 0.0
        sev = (
            "high"
            if (syn_hits >= 5 or rework_est >= 15 or (total_calls >= 50 and rework_est / total_calls >= 0.02))
            else "medium"
        )
        add_signal(
            sig_id="fidelity_friction",
            severity=sev,
            category="fidelity_friction",
            title=f"保真与返工偏高(rework={rework_est},syntax={syn_hits},susp={susp_calls})",
            evidence=(
                f"syntax_gate={syn_hits}, suspicious_calls={susp_calls} ({susp_pct}%), "
                f"dollar_glue={fid['dollarGlueHits']}, escaped_pct={fid['escapedPercentHits']}, "
                f"rework_est={rework_est} ({rework_pct}%) / total_calls={total_calls}"
            ),
            suggested_action="运行 evo stats --hours 24 核查保真项并优先用 kit 固化高频脚本模板",
            metrics={
                "syntaxGateHits": syn_hits,
                "suspiciousCalls": susp_calls,
                "suspiciousPct": susp_pct,
                "dollarGlueHits": int(fid["dollarGlueHits"]),
                "escapedPercentHits": int(fid["escapedPercentHits"]),
                "rewriteReworkEst": rework_est,
                "reworkPct": rework_pct,
                "totalCalls": total_calls,
            },
        )

    # 3. tool_waste
    waste = stats_data["waste"]
    empty_tail = int(waste["emptyTail0bCount"])
    max_streak = int(waste["maxEmptyTailStreak"])
    dup_calls = int(waste["duplicateCalls"])
    if max_streak >= 2 or empty_tail >= 5 or dup_calls >= 3:
        sev = "high" if (max_streak >= 4 or empty_tail >= 15 or dup_calls >= 10) else "medium"
        add_signal(
            sig_id="tool_waste",
            severity=sev,
            category="tool_waste",
            title=f"工具空转或重复调用(0B_tail={empty_tail},streak={max_streak},dup={dup_calls})",
            evidence=f"empty_tail_0b={empty_tail}, max_empty_tail_streak={max_streak}, duplicate_calls={dup_calls}",
            suggested_action="后台任务改用 workspace_job(action='wait') 一次等待，减少 0B 空 tail 与重复参数调用",
            metrics={
                "emptyTail0bCount": empty_tail,
                "maxEmptyTailStreak": max_streak,
                "duplicateCalls": dup_calls,
            },
        )

    # 4. failure_rate_outlier
    fail_rate = (failed_calls / total_calls) if total_calls else 0.0
    tool_counts_map: dict[str, int] = diag["toolCounts"]
    failed_by_tool: dict[str, int] = diag["failedByTool"]
    failed_by_stream: dict[str, int] = diag["failedByStream"]

    concentrated_tools: list[tuple[str, int, int, float]] = []
    for tname, fcnt in sorted(failed_by_tool.items(), key=lambda kv: (-kv[1], kv[0])):
        tcnt = int(tool_counts_map.get(tname, fcnt))
        trate = (fcnt / tcnt) if tcnt else 0.0
        if (tcnt >= 10 and fcnt >= 5 and trate >= 0.15) or fcnt >= 15:
            concentrated_tools.append((_safe_token(tname), int(fcnt), tcnt, round(100.0 * trate, 1)))

    overall_fail_outlier = total_calls >= 50 and fail_rate >= 0.04
    if overall_fail_outlier or concentrated_tools:
        top_fail_tools = [
            {"tool": _safe_token(k), "failed": int(v), "total": int(tool_counts_map.get(k, v))}
            for k, v in sorted(failed_by_tool.items(), key=lambda kv: (-kv[1], kv[0]))[:3]
        ]
        top_fail_streams = {
            _safe_token(k): int(v)
            for k, v in sorted(failed_by_stream.items(), key=lambda kv: (-kv[1], kv[0]))
        }
        top_tool_str = ",".join(f"{t['tool']}={t['failed']}/{t['total']}" for t in top_fail_tools) or "none"
        stream_str = ",".join(f"{k}={v}" for k, v in top_fail_streams.items()) or "none"
        fail_pct = round(100.0 * fail_rate, 2)
        sev = (
            "high"
            if (fail_rate >= 0.08 or (top_fail_tools and top_fail_tools[0]["failed"] >= 25))
            else "medium"
        )
        title = (
            f"工具失败率偏高({failed_calls}/{total_calls}={fail_pct}%)"
            if overall_fail_outlier
            else f"单工具失败集中({top_tool_str})"
        )
        add_signal(
            sig_id="failure_rate_outlier",
            severity=sev,
            category="failure_rate_outlier",
            title=title,
            evidence=(
                f"failed={failed_calls}/{total_calls} ({fail_pct}%), p95={summary['p95DurMs']}ms, "
                f"top_tools=[{top_tool_str}], by_stream=[{stream_str}]"
            ),
            suggested_action="按失败最高工具与事件流定位根因，优先补预检或确定性脚本避免盲试重试",
            metrics={
                "failedCalls": failed_calls,
                "totalCalls": total_calls,
                "failureRatePct": fail_pct,
                "p95DurMs": summary["p95DurMs"],
                "topFailedTools": top_fail_tools,
                "failedByStream": top_fail_streams,
            },
        )

    # 5. episode_retry_or_cancel
    ep = stats_data["episodes"]
    ep_cancelled = int(ep.get("cancelledAttempts", 0))
    ep_failed = int(ep.get("failedAttempts", 0))
    ep_retry = int(ep.get("retryTasks", 0))
    if ep_cancelled >= 1 or ep_failed >= 1 or ep_retry >= 1:
        sev = "high" if (ep_cancelled + ep_failed >= 3 or ep_retry >= 3) else "medium"
        add_signal(
            sig_id="episode_retry_or_cancel",
            severity=sev,
            category="episode_retry_or_cancel",
            title=f"委派任务存在重试或取消(retry={ep_retry},cancel={ep_cancelled},fail={ep_failed})",
            evidence=(
                f"retry_tasks={ep_retry}, cancelled_attempts={ep_cancelled}, failed_attempts={ep_failed}, "
                f"total_attempts={ep.get('totalAttempts', 0)}, total_wall_sum={ep.get('totalWallSumSec', 0.0)}s"
            ),
            suggested_action="运行 dispatch history 复盘取消/重派根因，优化派单前探活与熔断切换",
            metrics={
                "retryTasks": ep_retry,
                "cancelledAttempts": ep_cancelled,
                "failedAttempts": ep_failed,
                "totalAttempts": int(ep.get("totalAttempts", 0)),
                "totalWallSumSec": float(ep.get("totalWallSumSec", 0.0)),
            },
        )

    # 6. kit_dormant
    kit_usage = stats_data["kitUsage"]
    for sk in _load_kit_registry_entries(reg_path):
        sname = _safe_token(sk.get("name"), "")
        if not sname:
            continue
        created_dt = parse_ts(sk.get("createdAt"))
        if created_dt is None:
            continue
        age_days = round((now_dt - created_dt).total_seconds() / 86400.0, 1)
        calls_30d = int((kit_usage.get(sname) or {}).get("30d", 0))
        if age_days >= 14.0 and calls_30d == 0:
            sev = "medium" if age_days >= 30.0 else "low"
            add_signal(
                sig_id=f"kit_dormant:{sname}",
                severity=sev,
                category="kit_dormant",
                title=f"技能 {sname} 连续30天零调用(已建{age_days}天)",
                evidence=f"skill={sname}, age_days={age_days}, calls_30d=0",
                suggested_action=f"复查 kit help {sname} 是否被绕过或已过期，决定补入口或归档审查",
                metrics={
                    "skill": sname,
                    "ageDays": age_days,
                    "calls30d": 0,
                },
            )

    signals.sort(key=lambda s: (SEVERITY_RANK.get(s["severity"], 9), s["category"], s["id"]))
    total_before_limit = len(signals)
    limit = max(0, int(max_signals))
    limited_signals = signals[:limit] if limit > 0 else signals

    return {
        "generatedAt": now_dt.isoformat(timespec="seconds"),
        "stream": stream_filter,
        "windowHours": hours,
        "signalCount": len(limited_signals),
        "totalSignalsBeforeLimit": total_before_limit,
        "protectedBoundaries": list(PROTECTED_BOUNDARIES),
        "protectedBoundaryGuard": PROTECTED_BOUNDARY_GUARD,
        "signals": limited_signals,
    }


def cmd_signals(args: argparse.Namespace) -> int:
    ep_path = Path(args.episodes_file) if getattr(args, "episodes_file", None) else DEFAULT_EPISODES
    l_path = Path(args.ledger) if getattr(args, "ledger", None) else DEFAULT_LEDGER
    cache_path = Path(args.cache_file) if getattr(args, "cache_file", None) else DEFAULT_CACHE_FILE
    reg_path = Path(args.kit_registry) if getattr(args, "kit_registry", None) else DEFAULT_KIT_REGISTRY
    data = compute_signals(
        stream_filter=args.stream,
        hours=args.hours,
        ledger_file=l_path,
        episodes_file=ep_path,
        kit_registry_file=reg_path,
        use_cache=not bool(getattr(args, "no_cache", False)),
        cache_file=cache_path,
        max_signals=args.max_signals,
    )
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0

    print(
        f"=== evo signals | stream={data['stream']} | window={data['windowHours']}h | "
        f"signals={data['signalCount']}/{data['totalSignalsBeforeLimit']} ==="
    )
    if not data["signals"]:
        print("(no actionable signals in current window)")
        return 0
    for sig in data["signals"]:
        print(f"[{sig['severity'].upper():<6}] {sig['id']} ({sig['category']})")
        print(f"  title   : {sig['title']}")
        print(f"  evidence: {sig['evidence']}")
        print(f"  action  : {sig['suggestedAction']}")
    print(f"Guard: {data['protectedBoundaryGuard']}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="evo",
        description="Self-evolution append-only ledger and multi-stream telemetry judge.",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_stats = sub.add_parser("stats", help="Read-only telemetry summary across configured toolcalls.jsonl streams")
    p_stats.add_argument("--stream", default="all", help="Stream name or 'all' (default: all)")
    p_stats.add_argument("--hours", type=float, default=24.0)
    p_stats.add_argument("--episodes-file", default=str(DEFAULT_EPISODES))
    p_stats.add_argument("--cache-file", default=str(DEFAULT_CACHE_FILE))
    p_stats.add_argument("--no-cache", action="store_true")
    p_stats.add_argument("--json", action="store_true")
    p_stats.set_defaults(func=cmd_stats)

    p_sig = sub.add_parser("signals", help="Read-only self-evolution anomaly & pending-verdict diagnostic signals")
    p_sig.add_argument("--stream", default="all", help="Stream name or 'all' (default: all)")
    p_sig.add_argument("--hours", type=float, default=24.0)
    p_sig.add_argument("--ledger", default=str(DEFAULT_LEDGER))
    p_sig.add_argument("--episodes-file", default=str(DEFAULT_EPISODES))
    p_sig.add_argument("--kit-registry", default=str(DEFAULT_KIT_REGISTRY))
    p_sig.add_argument("--cache-file", default=str(DEFAULT_CACHE_FILE))
    p_sig.add_argument("--no-cache", action="store_true")
    p_sig.add_argument("--max-signals", type=int, default=5)
    p_sig.add_argument("--json", action="store_true")
    p_sig.set_defaults(func=cmd_signals)

    p_ledger = sub.add_parser("ledger", help="Manage append-only self-evolution ledger")
    lsub = p_ledger.add_subparsers(dest="ledger_cmd", required=True)

    p_list = lsub.add_parser("list", help="List aggregated ledger entries")
    p_list.add_argument("--ledger", default=str(DEFAULT_LEDGER))
    p_list.add_argument("--limit", type=int, default=20)
    p_list.add_argument("--status", choices=["all", "open", "passed", "partial", "failed", "rolled_back"], default="all")
    p_list.add_argument("--json", action="store_true")
    p_list.set_defaults(func=cmd_ledger_list)

    p_add = lsub.add_parser("add", help="Append a new proposal entry")
    p_add.add_argument("--ledger", default=str(DEFAULT_LEDGER))
    p_add.add_argument("--id", required=True)
    p_add.add_argument("--title", required=True)
    p_add.add_argument("--source", required=True, choices=list(VALID_SOURCES))
    p_add.add_argument("--evidence", required=True)
    p_add.add_argument("--artifact", required=True)
    p_add.add_argument("--prediction", required=True)
    p_add.add_argument("--window-hours", type=int, default=24)
    p_add.add_argument("--min-calls", type=int, default=200)
    p_add.set_defaults(func=cmd_ledger_add)

    p_verdict = lsub.add_parser("verdict", help="Append a verdict for an existing entry")
    p_verdict.add_argument("--ledger", default=str(DEFAULT_LEDGER))
    p_verdict.add_argument("--id", required=True)
    p_verdict.add_argument("--result", required=True, choices=list(VALID_VERDICTS))
    p_verdict.add_argument("--metrics-json", required=True)
    p_verdict.add_argument("--note", default="")
    p_verdict.set_defaults(func=cmd_ledger_verdict)

    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    try:
        return args.func(args)
    except Exception as err:
        print(f"evo error: {err}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
