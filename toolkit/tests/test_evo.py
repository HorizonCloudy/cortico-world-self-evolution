#!/usr/bin/env python3
"""Isolated unittest suite for `evo` ledger mutations, validation guards, stats cache, and signals."""
from __future__ import annotations

import datetime as dt
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TOOLKIT_ROOT = Path(__file__).resolve().parent.parent
EVO_DIR = TOOLKIT_ROOT / "evo"
EVO_BIN = str(TOOLKIT_ROOT / "bin" / "evo")
SCHEMA_PATH = EVO_DIR / "schema.json"

if str(EVO_DIR) not in sys.path:
    sys.path.insert(0, str(EVO_DIR))
import evo as evo_mod  # noqa: E402


def run_evo(*args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    merged_env = dict(os.environ)
    if env:
        merged_env.update(env)
    return subprocess.run([EVO_BIN, *args], capture_output=True, text=True, timeout=30, env=merged_env)


class EvoCliTest(unittest.TestCase):
    def test_ledger_add_verdict_and_schema(self) -> None:
        with tempfile.TemporaryDirectory(prefix="evo-unit-") as td:
            tmp_dir = Path(td)
            tmp_ledger = tmp_dir / "ledger.jsonl"

            # 1. Add a valid entry
            r_add = run_evo(
                "ledger", "add",
                "--ledger", str(tmp_ledger),
                "--id", "evo-test-001",
                "--title", "Isolated smoke proposal",
                "--source", "self_log",
                "--evidence", "synthetic log evidence",
                "--artifact", "/tmp/fake-script",
                "--prediction", "cut retries by 50%",
                "--window-hours", "12",
                "--min-calls", "50",
            )
            self.assertEqual(r_add.returncode, 0, r_add.stderr)

            # 2. Duplicate ID must fail
            r_dup = run_evo(
                "ledger", "add",
                "--ledger", str(tmp_ledger),
                "--id", "evo-test-001",
                "--title", "Duplicate",
                "--source", "human",
                "--evidence", "ev",
                "--artifact", "art",
                "--prediction", "pred",
            )
            self.assertNotEqual(r_dup.returncode, 0, "Duplicate ID must fail")

            # 3. Invalid ID must fail
            r_bad_id = run_evo(
                "ledger", "add",
                "--ledger", str(tmp_ledger),
                "--id", "BAD ID WITH SPACES!",
                "--title", "Bad",
                "--source", "human",
                "--evidence", "ev",
                "--artifact", "art",
                "--prediction", "pred",
            )
            self.assertNotEqual(r_bad_id.returncode, 0, "Invalid ID must fail")

            # 4. List open entries
            r_open = run_evo("ledger", "list", "--ledger", str(tmp_ledger), "--status", "open", "--json")
            self.assertEqual(r_open.returncode, 0, r_open.stderr)
            open_data = json.loads(r_open.stdout)
            self.assertEqual(open_data["count"], 1)
            self.assertEqual(open_data["items"][0]["verdict"], "pending")

            # 5. Append verdict & verify append-only history (2 lines)
            r_ver = run_evo(
                "ledger", "verdict",
                "--ledger", str(tmp_ledger),
                "--id", "evo-test-001",
                "--result", "pass",
                "--metrics-json", '{"rework_pct":0.0,"calls":64}',
                "--note", "verified cleanly",
            )
            self.assertEqual(r_ver.returncode, 0, r_ver.stderr)
            lines = [ln for ln in tmp_ledger.read_text(encoding="utf-8").splitlines() if ln.strip()]
            self.assertEqual(len(lines), 2)

            r_passed = run_evo("ledger", "list", "--ledger", str(tmp_ledger), "--status", "passed", "--json")
            self.assertEqual(r_passed.returncode, 0)
            passed_data = json.loads(r_passed.stdout)
            self.assertEqual(passed_data["count"], 1)
            self.assertEqual(passed_data["items"][0]["metrics"]["calls"], 64)

            # 5b. Verdict --result partial + list --status partial
            r_add2 = run_evo(
                "ledger", "add",
                "--ledger", str(tmp_ledger),
                "--id", "evo-test-002-partial",
                "--title", "Partial verdict smoke",
                "--source", "self_log",
                "--evidence", "functional pass, perf pending",
                "--artifact", "/tmp/fake-script-2",
                "--prediction", "cut wallSec by 20%",
            )
            self.assertEqual(r_add2.returncode, 0, r_add2.stderr)
            r_part = run_evo(
                "ledger", "verdict",
                "--ledger", str(tmp_ledger),
                "--id", "evo-test-002-partial",
                "--result", "partial",
                "--metrics-json", '{"functional_pass":true,"perf_compared":false}',
                "--note", "functional green, perf baseline pending",
            )
            self.assertEqual(r_part.returncode, 0, r_part.stderr)
            r_part_list = run_evo("ledger", "list", "--ledger", str(tmp_ledger), "--status", "partial", "--json")
            self.assertEqual(r_part_list.returncode, 0, r_part_list.stderr)
            part_data = json.loads(r_part_list.stdout)
            self.assertEqual(part_data["count"], 1)
            self.assertEqual(part_data["items"][0]["id"], "evo-test-002-partial")
            self.assertEqual(part_data["items"][0]["verdict"], "partial")

            # 6. Unknown ID & malformed JSON must fail
            r_unk = run_evo(
                "ledger", "verdict",
                "--ledger", str(tmp_ledger),
                "--id", "evo-does-not-exist",
                "--result", "fail",
                "--metrics-json", '{"x":1}',
            )
            self.assertNotEqual(r_unk.returncode, 0)

            r_bad_json = run_evo(
                "ledger", "verdict",
                "--ledger", str(tmp_ledger),
                "--id", "evo-test-001",
                "--result", "fail",
                "--metrics-json", "{not-json",
            )
            self.assertNotEqual(r_bad_json.returncode, 0)

            # 7. Schema includes all verdict & result enums
            schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
            for val in ("pass", "partial", "fail", "rolled_back"):
                self.assertIn(val, schema["properties"]["verdict"]["enum"])
                self.assertIn(val, schema["properties"]["result"]["enum"])

    def test_stats_episodes_and_cache_hygiene(self) -> None:
        with tempfile.TemporaryDirectory(prefix="evo-stats-") as td:
            tmp_dir = Path(td)
            now = dt.datetime.now().astimezone()
            run_dir = tmp_dir / "runs" / "r-test-1"
            run_dir.mkdir(parents=True)
            tc_file = run_dir / "toolcalls.jsonl"

            kit_scripts = tmp_dir / "custom-kit" / "scripts"
            kit_scripts.mkdir(parents=True)
            for sname in ("dispatch", "lint-check", "build-sync"):
                sp = kit_scripts / sname
                sp.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
                sp.chmod(0o755)

            sample_records = [
                {
                    "seq": 1, "ts": (now - dt.timedelta(hours=1)).isoformat(), "round": 1, "resp": "r1",
                    "tool": "workspace_run", "durMs": 120, "chars": 400,
                    "args": {
                        "script": (
                            "which evo kit\n"
                            "python3 -V\n"
                            "kit lint-check /tmp/a.txt\n"
                            "kit build-sync --dry-run\n"
                            "/opt/toolkit/bin/dispatch status\n"
                            "ls -la /opt/toolkit/bin/dispatch"
                        )
                    },
                    "receipt": "RUN bg id=j1 pid=1 (running >60s, will auto-wake on exit)",
                },
                {
                    "seq": 2, "ts": (now - dt.timedelta(minutes=50)).isoformat(), "round": 2, "resp": "r2",
                    "tool": "workspace_job", "durMs": 20, "chars": 60,
                    "args": {"action": "tail", "id": "j1"},
                    "receipt": "JOB j1 tail (running, last 20 lines, 0B)",
                },
                {
                    "seq": 3, "ts": (now - dt.timedelta(minutes=49)).isoformat(), "round": 3, "resp": "r3",
                    "tool": "workspace_job", "durMs": 20, "chars": 60,
                    "args": {"action": "tail", "id": "j1"},
                    "receipt": "JOB j1 tail (running, last 20 lines, 0B)",
                },
                {
                    "seq": 4, "ts": (now - dt.timedelta(minutes=40)).isoformat(), "round": 4, "resp": "r4",
                    "tool": "workspace_run", "durMs": 500, "chars": 100, "failed": True,
                    "args": {"script": "Set-Location -LiteralPath$repoDir"},
                    "receipt": "RUN exit=1 (500ms, 100B)",
                },
                {
                    "seq": 5, "ts": (now - dt.timedelta(days=10)).isoformat(), "round": 1, "resp": "r0",
                    "tool": "workspace_run", "durMs": 80, "chars": 50,
                    "args": {"script": "kit lint-check /tmp/old.txt"},
                    "receipt": "RUN exit=0 (80ms, 50B)",
                },
            ]
            tc_file.write_text("\n".join(json.dumps(r) for r in sample_records) + "\n", encoding="utf-8")

            # Old-mtime run dir containing only direct /bin/dispatch (no literal 'kit')
            old_run_dir = tmp_dir / "runs" / "r-test-old"
            old_run_dir.mkdir(parents=True)
            old_tc = old_run_dir / "toolcalls.jsonl"
            old_ts = now - dt.timedelta(days=10)
            old_rec = {
                "seq": 1, "ts": old_ts.isoformat(), "round": 1, "resp": "rold",
                "tool": "workspace_run", "durMs": 60, "chars": 40,
                "args": {"script": "/opt/toolkit/bin/dispatch history"},
                "receipt": "RUN exit=0 (60ms, 40B)",
            }
            old_tc.write_text(json.dumps(old_rec) + "\n", encoding="utf-8")
            os.utime(old_tc, (old_ts.timestamp(), old_ts.timestamp()))

            ep_file = tmp_dir / "episodes.jsonl"
            ep_records = [
                {"event": "dispatch", "ts": (now - dt.timedelta(hours=2)).isoformat(), "taskId": "episode-a", "target": "worker-a"},
                {"event": "steer", "ts": (now - dt.timedelta(hours=1, minutes=30)).isoformat(), "taskId": "episode-a", "target": "worker-a"},
                {"event": "finish", "ts": (now - dt.timedelta(hours=1)).isoformat(), "taskId": "episode-a", "target": "worker-a", "outcome": "done", "wallSec": 120.0, "kitUsed": ["dispatch"]},
                {"event": "finish", "ts": (now - dt.timedelta(minutes=30)).isoformat(), "taskId": "episode-b", "target": "worker-b", "outcome": "failed", "wallSec": 240.0, "kitUsed": []},
            ]
            ep_file.write_text("\n".join(json.dumps(r) for r in ep_records) + "\n", encoding="utf-8")

            stats = evo_mod.compute_stats(
                stream_filter="main",
                hours=24,
                stream_dirs={"main": tmp_dir / "runs"},
                now_dt=now,
                episodes_file=ep_file,
                kit_scripts_dir=kit_scripts,
            )
            self.assertEqual(stats["summary"]["totalCalls"], 4)
            self.assertEqual(stats["fidelity"]["dollarGlueHits"], 1)
            self.assertEqual(stats["fidelity"]["rewriteReworkEst"], 1)
            self.assertEqual(stats["waste"]["emptyTail0bCount"], 2)
            self.assertEqual(stats["waste"]["maxEmptyTailStreak"], 2)
            self.assertEqual(stats["waste"]["duplicateCalls"], 1)
            self.assertEqual(stats["backgroundJobs"]["started"], 1)
            self.assertEqual(stats["kitUsage"]["lint-check"], {"window": 1, "7d": 1, "30d": 2})
            self.assertEqual(stats["kitUsage"]["build-sync"], {"window": 1, "7d": 1, "30d": 1})
            self.assertEqual(stats["kitUsage"]["dispatch"], {"window": 1, "7d": 1, "30d": 2})
            self.assertEqual(stats["episodes"]["total"], 2)
            self.assertEqual(stats["episodes"]["byOutcome"], {"done": 1, "failed": 1})
            self.assertEqual(stats["episodes"]["byTarget"], {"worker-a": 1, "worker-b": 1})
            self.assertEqual(stats["episodes"]["medianWallSec"], 180.0)
            self.assertEqual(stats["episodes"]["avgWallSec"], 180.0)
            self.assertEqual(stats["episodes"]["totalWallSumSec"], 360.0)
            self.assertEqual(stats["episodes"]["totalAttempts"], 2)
            self.assertEqual(stats["episodes"]["cancelledAttempts"], 0)
            self.assertEqual(stats["episodes"]["failedAttempts"], 1)
            self.assertEqual(stats["episodes"]["retryTasks"], 0)
            self.assertEqual(stats["episodes"]["avgSteers"], 0.5)
            self.assertEqual(stats["episodes"]["withKit"], 1)

            # Multi-attempt episodes + inferred cancel wallSec
            ep_retry_file = tmp_dir / "episodes-retry.jsonl"
            ep_retry_records = [
                {"event": "dispatch", "ts": "2026-12-12T18:24:29+08:00", "taskId": "task-sim-1", "target": "worker-b"},
                {"event": "steer", "ts": "2026-12-12T19:16:18+08:00", "taskId": "task-sim-1", "target": "worker-b"},
                {"event": "cancel", "ts": "2026-12-12T19:43:29+08:00", "taskId": "task-sim-1", "target": "worker-b"},
                {"event": "finish", "ts": "2026-12-12T19:43:29+08:00", "taskId": "task-sim-1", "target": "worker-b", "outcome": "cancelled", "wallSec": 4740.3},
                {"event": "dispatch", "ts": "2026-12-12T20:13:24+08:00", "taskId": "task-sim-1", "target": "worker-a"},
                {"event": "finish", "ts": "2026-12-12T20:39:29+08:00", "taskId": "task-sim-1", "target": "worker-a", "outcome": "done", "wallSec": 1565.8},
                {"event": "dispatch", "ts": "2026-12-12T20:44:48+08:00", "taskId": "task-sim-2", "target": "worker-b"},
                {"event": "cancel", "ts": "2026-12-12T20:50:43+08:00", "taskId": "task-sim-2", "target": "worker-b"},
                {"event": "dispatch", "ts": "2026-12-12T20:50:44+08:00", "taskId": "task-sim-2", "target": "worker-a"},
                {"event": "finish", "ts": "2026-12-12T21:19:22+08:00", "taskId": "task-sim-2", "target": "worker-a", "outcome": "done", "wallSec": 1718.9},
            ]
            ep_retry_file.write_text("\n".join(json.dumps(r) for r in ep_retry_records) + "\n", encoding="utf-8")
            ep_stats = evo_mod.compute_episode_stats(
                ep_retry_file,
                dt.datetime(2026, 12, 1, tzinfo=dt.timezone.utc),
            )
            self.assertEqual(ep_stats["total"], 2)
            self.assertEqual(ep_stats["byOutcome"], {"done": 2})
            self.assertEqual(ep_stats["totalAttempts"], 4)
            self.assertEqual(ep_stats["cancelledAttempts"], 2)
            self.assertEqual(ep_stats["retryTasks"], 2)
            self.assertEqual(ep_stats["totalWallSumSec"], 8380.0)
            self.assertEqual(ep_stats["avgTotalWallSec"], 4190.0)
            self.assertEqual(ep_stats["avgWallSec"], 1642.3)

            # CLI stats check with isolated EVO_DATA_DIR
            iso_cli_cache = tmp_dir / "cli-cache.json"
            r_stats_txt = run_evo(
                "stats", "--stream", "main", "--hours", "1",
                "--episodes-file", str(ep_retry_file),
                "--cache-file", str(iso_cli_cache),
                "--no-cache",
                env={"EVO_DATA_DIR": str(tmp_dir / "empty-data")},
            )
            self.assertEqual(r_stats_txt.returncode, 0, r_stats_txt.stderr)
            self.assertIn("total_wall_sum=", r_stats_txt.stdout)
            self.assertIn("cancelled_attempts=", r_stats_txt.stdout)
            self.assertIn("retry_tasks=", r_stats_txt.stdout)

            # Incremental cache equivalence, hygiene, 0600 mode, invalidation on append, corrupt recovery
            cache_file = tmp_dir / ".toolcalls-cache.json"
            for h in (24, 72, 720):
                s_nc = evo_mod.compute_stats(
                    stream_filter="main", hours=h, stream_dirs={"main": tmp_dir / "runs"},
                    now_dt=now, episodes_file=ep_file, use_cache=False, kit_scripts_dir=kit_scripts,
                )
                s_c1 = evo_mod.compute_stats(
                    stream_filter="main", hours=h, stream_dirs={"main": tmp_dir / "runs"},
                    now_dt=now, episodes_file=ep_file, use_cache=True, cache_file=cache_file, kit_scripts_dir=kit_scripts,
                )
                s_c2 = evo_mod.compute_stats(
                    stream_filter="main", hours=h, stream_dirs={"main": tmp_dir / "runs"},
                    now_dt=now, episodes_file=ep_file, use_cache=True, cache_file=cache_file, kit_scripts_dir=kit_scripts,
                )
                self.assertEqual(s_nc, s_c1)
                self.assertEqual(s_c1, s_c2)

            self.assertTrue(cache_file.is_file())
            self.assertEqual(stat.S_IMODE(cache_file.stat().st_mode), 0o600)
            cache_raw = cache_file.read_text(encoding="utf-8")
            for forbidden in ("LiteralPath", "lint-check /tmp", "RUN bg id=j1", str(tmp_dir)):
                self.assertNotIn(forbidden, cache_raw)

            appended_rec = {
                "seq": 6, "ts": (now - dt.timedelta(minutes=5)).isoformat(), "round": 5, "resp": "r5",
                "tool": "workspace_run", "durMs": 300, "chars": 120, "failed": True,
                "args": {"script": "echo fail"}, "receipt": "RUN exit=1 (300ms, 120B)",
            }
            with tc_file.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(appended_rec) + "\n")
            s_nc_after = evo_mod.compute_stats(
                stream_filter="main", hours=24, stream_dirs={"main": tmp_dir / "runs"},
                now_dt=now, episodes_file=ep_file, use_cache=False, kit_scripts_dir=kit_scripts,
            )
            s_c_after, diag_after = evo_mod._compute_stats_core(
                stream_filter="main", hours=24, stream_dirs={"main": tmp_dir / "runs"},
                now_dt=now, episodes_file=ep_file, use_cache=True, cache_file=cache_file, kit_scripts_dir=kit_scripts,
            )
            self.assertEqual(s_nc_after, s_c_after)
            self.assertEqual(s_c_after["summary"]["totalCalls"], 5)
            self.assertGreaterEqual(diag_after["cache"]["misses"], 1)

            cache_file.write_text("{corrupt-json!!!", encoding="utf-8")
            s_corrupt = evo_mod.compute_stats(
                stream_filter="main", hours=24, stream_dirs={"main": tmp_dir / "runs"},
                now_dt=now, episodes_file=ep_file, use_cache=True, cache_file=cache_file, kit_scripts_dir=kit_scripts,
            )
            self.assertEqual(s_corrupt, s_nc_after)
            rebuilt = json.loads(cache_file.read_text(encoding="utf-8"))
            self.assertEqual(rebuilt["schemaVersion"], evo_mod.CACHE_SCHEMA_VERSION)

    def test_signals_six_categories_and_zero_false_positives(self) -> None:
        with tempfile.TemporaryDirectory(prefix="evo-sig-") as td:
            tmp_dir = Path(td)
            now = dt.datetime.now().astimezone()
            sig_dir = tmp_dir / "sig_env"

            # Clean log -> 0 signals even with <14d skill in registry
            clean_runs = sig_dir / "clean_runs" / "r-clean"
            clean_runs.mkdir(parents=True)
            clean_recs = [
                {
                    "seq": i + 1, "ts": (now - dt.timedelta(minutes=30 - i)).isoformat(),
                    "round": i + 1, "resp": f"rc{i}", "tool": "workspace_read", "durMs": 25, "chars": 100,
                    "args": {"paths": [f"f{i}.txt"]}, "receipt": "READ ok",
                }
                for i in range(60)
            ]
            (clean_runs / "toolcalls.jsonl").write_text(
                "\n".join(json.dumps(r) for r in clean_recs) + "\n", encoding="utf-8"
            )
            clean_ledger = sig_dir / "clean_ledger.jsonl"
            clean_ledger.write_text("", encoding="utf-8")
            clean_ep = sig_dir / "clean_ep.jsonl"
            clean_ep.write_text(
                json.dumps({"event": "finish", "ts": (now - dt.timedelta(hours=1)).isoformat(), "taskId": "w-ok", "target": "worker-a", "outcome": "done", "wallSec": 30.0}) + "\n",
                encoding="utf-8",
            )
            reg_young = sig_dir / "registry_young.json"
            reg_young.write_text(
                json.dumps({
                    "schemaVersion": 1,
                    "skills": [{"name": "brand-new-skill", "createdAt": (now - dt.timedelta(days=3)).isoformat()}],
                }),
                encoding="utf-8",
            )
            sig_clean = evo_mod.compute_signals(
                stream_filter="main", hours=24, stream_dirs={"main": sig_dir / "clean_runs"},
                now_dt=now, ledger_file=clean_ledger, episodes_file=clean_ep,
                kit_registry_file=reg_young, use_cache=False, max_signals=10,
            )
            self.assertEqual(sig_clean["signalCount"], 0)
            self.assertIn("CONSTITUTION.md", sig_clean["protectedBoundaries"])
            self.assertIn("IDENTITY.md", sig_clean["protectedBoundaries"])

            # Noisy log -> all 6 signal categories
            noisy_runs = sig_dir / "noisy_runs" / "r-noisy"
            noisy_runs.mkdir(parents=True)
            noisy_recs = []
            seq = 1
            for i in range(45):
                noisy_recs.append({
                    "seq": seq, "ts": (now - dt.timedelta(hours=2) + dt.timedelta(seconds=i * 5)).isoformat(),
                    "round": seq, "resp": f"rn{seq}", "tool": "workspace_read", "durMs": 30, "chars": 80,
                    "args": {"paths": [f"p{i}.py"]}, "receipt": "READ ok",
                })
                seq += 1
            for i in range(6):
                noisy_recs.append({
                    "seq": seq, "ts": (now - dt.timedelta(hours=1) + dt.timedelta(seconds=i * 5)).isoformat(),
                    "round": seq, "resp": f"rf{seq}", "tool": "workspace_run", "durMs": 400, "chars": 90, "failed": True,
                    "args": {"script": "Set-Location -LiteralPath$repoDir"}, "receipt": "RUN exit=1 (400ms, 90B)",
                })
                seq += 1
            for i in range(3):
                noisy_recs.append({
                    "seq": seq, "ts": (now - dt.timedelta(minutes=20) + dt.timedelta(seconds=i * 5)).isoformat(),
                    "round": seq, "resp": f"rt{seq}", "tool": "workspace_job", "durMs": 15, "chars": 50,
                    "args": {"action": "tail", "id": "j99"}, "receipt": "JOB j99 tail (running, last 20 lines, 0B)",
                })
                seq += 1
            (noisy_runs / "toolcalls.jsonl").write_text(
                "\n".join(json.dumps(r) for r in noisy_recs) + "\n", encoding="utf-8"
            )
            due_ledger = sig_dir / "due_ledger.jsonl"
            due_ledger.write_text(
                json.dumps({
                    "event": "propose", "id": "evo-due-001", "ts": (now - dt.timedelta(hours=30)).isoformat(),
                    "title": "Due test", "source": "self_log", "triggerEvidence": "ev", "commitOrArtifact": "art",
                    "prediction": "pred", "windowHours": 24, "minCalls": 10, "verdict": "pending",
                }) + "\n",
                encoding="utf-8",
            )
            noisy_ep = sig_dir / "noisy_ep.jsonl"
            noisy_ep.write_text(
                "\n".join([
                    json.dumps({"event": "dispatch", "ts": (now - dt.timedelta(hours=2)).isoformat(), "taskId": "w-r", "target": "worker-b"}),
                    json.dumps({"event": "cancel", "ts": (now - dt.timedelta(hours=1, minutes=50)).isoformat(), "taskId": "w-r", "target": "worker-b"}),
                    json.dumps({"event": "dispatch", "ts": (now - dt.timedelta(hours=1, minutes=40)).isoformat(), "taskId": "w-r", "target": "worker-a"}),
                    json.dumps({"event": "finish", "ts": (now - dt.timedelta(hours=1)).isoformat(), "taskId": "w-r", "target": "worker-a", "outcome": "done", "wallSec": 120.0}),
                ]) + "\n",
                encoding="utf-8",
            )
            reg_dormant = sig_dir / "registry_dormant.json"
            reg_dormant.write_text(
                json.dumps({
                    "schemaVersion": 1,
                    "skills": [
                        {"name": "old-unused", "createdAt": (now - dt.timedelta(days=20)).isoformat()},
                        {"name": "fresh-unused", "createdAt": (now - dt.timedelta(days=5)).isoformat()},
                    ],
                }),
                encoding="utf-8",
            )
            sig_noisy = evo_mod.compute_signals(
                stream_filter="main", hours=24, stream_dirs={"main": sig_dir / "noisy_runs"},
                now_dt=now, ledger_file=due_ledger, episodes_file=noisy_ep,
                kit_registry_file=reg_dormant, use_cache=False, max_signals=10,
            )
            cats = {s["category"] for s in sig_noisy["signals"]}
            expected_cats = {
                "pending_verdict_due",
                "fidelity_friction",
                "tool_waste",
                "failure_rate_outlier",
                "episode_retry_or_cancel",
                "kit_dormant",
            }
            self.assertTrue(expected_cats.issubset(cats), f"Missing categories: {expected_cats - cats}")
            dormant_ids = [s["id"] for s in sig_noisy["signals"] if s["category"] == "kit_dormant"]
            self.assertEqual(dormant_ids, ["kit_dormant:old-unused"])
            for s in sig_noisy["signals"]:
                self.assertIn("CONSTITUTION.md", s["protectedBoundaryGuard"])


if __name__ == "__main__":
    unittest.main()
