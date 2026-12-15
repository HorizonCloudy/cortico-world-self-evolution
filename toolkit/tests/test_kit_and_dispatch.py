#!/usr/bin/env python3
"""Isolated unittest suite for `kit` and `dispatch` delegation contract CLI."""
from __future__ import annotations

import http.server
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

TOOLKIT_ROOT = Path(__file__).resolve().parent.parent
KIT_BIN = str(TOOLKIT_ROOT / "bin" / "kit")
DISPATCH_BIN = str(TOOLKIT_ROOT / "bin" / "dispatch")


def run_cli(bin_path: str, *args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    merged = dict(os.environ)
    if env:
        merged.update(env)
    return subprocess.run([bin_path, *args], capture_output=True, text=True, timeout=30, env=merged)


def wait_for_file_text(path: Path, needle: str, timeout: float = 5.0) -> str:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.is_file():
            txt = path.read_text(encoding="utf-8", errors="replace")
            if needle in txt:
                return txt
        time.sleep(0.05)
    return path.read_text(encoding="utf-8", errors="replace") if path.is_file() else ""


class KitAndDispatchTest(unittest.TestCase):
    def test_kit_help_ls_and_mock_skill_test(self) -> None:
        r_help = run_cli(KIT_BIN, "--help")
        self.assertEqual(r_help.returncode, 0, r_help.stderr)
        self.assertIn("kit ls", r_help.stdout)
        self.assertIn("kit test", r_help.stdout)

        r_ls = run_cli(KIT_BIN, "ls", "--json", env={"EVO_DATA_DIR": "/nonexistent-evo-dir-for-test"})
        self.assertEqual(r_ls.returncode, 0, r_ls.stderr)
        ls_data = json.loads(r_ls.stdout)
        self.assertGreaterEqual(ls_data["count"], 1)
        self.assertTrue(any(s["name"] == "dispatch" and s["executable"] for s in ls_data["skills"]))

        r_dh = run_cli(KIT_BIN, "help", "dispatch")
        self.assertEqual(r_dh.returncode, 0, r_dh.stderr)
        self.assertIn("status", r_dh.stdout)

        with tempfile.TemporaryDirectory(prefix="kit-iso-") as td:
            tmp = Path(td)
            kit_home = tmp / "kit"
            scripts_dir = kit_home / "scripts"
            tests_dir = kit_home / "tests"
            scripts_dir.mkdir(parents=True)
            tests_dir.mkdir(parents=True)

            demo_skill = scripts_dir / "echo-check"
            demo_skill.write_text("#!/bin/sh\necho ECHO_SKILL_OK\n", encoding="utf-8")
            demo_skill.chmod(0o755)
            demo_test = tests_dir / "test_echo.py"
            demo_test.write_text("import sys\nprint('smoke ok')\nsys.exit(0)\n", encoding="utf-8")
            reg = kit_home / "registry.json"
            reg.write_text(
                json.dumps({
                    "schemaVersion": 1,
                    "skills": [{
                        "name": "echo-check",
                        "summary": "Demo isolated skill",
                        "sourceRun": "unit-test",
                        "createdAt": "2026-12-12T10:00:00+08:00",
                        "smokeTest": "tests/test_echo.py",
                    }],
                }),
                encoding="utf-8",
            )
            env = {"KIT_HOME": str(kit_home), "KIT_REGISTRY": str(reg), "KIT_SCRIPTS_DIR": str(scripts_dir), "EVO_BIN": "/nonexistent"}
            r_exec = run_cli(KIT_BIN, "echo-check", env=env)
            self.assertEqual(r_exec.returncode, 0, r_exec.stderr)
            self.assertIn("ECHO_SKILL_OK", r_exec.stdout)

            r_test = run_cli(KIT_BIN, "test", env=env)
            self.assertEqual(r_test.returncode, 0, r_test.stderr)
            self.assertIn("1 passed, 0 failed", r_test.stdout)

    def test_dispatch_dry_run_codex_subagent_history_and_preflight(self) -> None:
        r_help = run_cli(DISPATCH_BIN, "--help")
        self.assertEqual(r_help.returncode, 0, r_help.stderr)
        for token in ("status", "send", "steer", "cancel", "finish", "history"):
            self.assertIn(token, r_help.stdout)

        with tempfile.TemporaryDirectory(prefix="dispatch-unit-") as td:
            tmp = Path(td)
            ep_file = tmp / "episodes.jsonl"
            brief_file = tmp / "BRIEF.md"
            brief_file.write_text("# Synthetic Brief\nRun offline mock task.\n", encoding="utf-8")

            # Fake codex executable & fake subagent runner
            fake_codex = tmp / "fake-codex"
            fake_codex.write_text(
                "#!/usr/bin/env python3\n"
                "import json, os, sys\n"
                "if len(sys.argv) >= 2 and sys.argv[1] == '--version':\n"
                "    print('codex-cli 0.177.3-mock')\n"
                "    sys.exit(0)\n"
                "out_path = None\n"
                "for i, a in enumerate(sys.argv):\n"
                "    if a in ('-o', '--output-last-message') and i + 1 < len(sys.argv):\n"
                "        out_path = sys.argv[i + 1]\n"
                "stdin_txt = sys.stdin.read() if (sys.argv and sys.argv[-1] == '-') else ''\n"
                "payload = {\n"
                "    'argv': sys.argv[1:],\n"
                "    'cwd': os.getcwd(),\n"
                "    'stdin': stdin_txt,\n"
                "    'http_proxy': os.environ.get('HTTP_PROXY'),\n"
                "    'https_proxy': os.environ.get('HTTPS_PROXY'),\n"
                "}\n"
                "print(json.dumps(payload, ensure_ascii=False))\n"
                "if out_path:\n"
                "    with open(out_path, 'w', encoding='utf-8') as f:\n"
                "        f.write('FAKE_CODEX_DONE\\n')\n",
                encoding="utf-8",
            )
            fake_codex.chmod(fake_codex.stat().st_mode | stat.S_IXUSR)

            fake_subagent = tmp / "fake-subagent.py"
            fake_subagent.write_text(
                "import sys\nprint('SUBAGENT_OK', ' '.join(sys.argv[1:]))\n",
                encoding="utf-8",
            )

            fake_auth = tmp / "auth.json"
            fake_auth.write_text('{"secret_token": "NEVER_PRINT_THIS_VALUE"}', encoding="utf-8")

            # Mock control-plane HTTP server + mock peer-cli
            mock_state: dict[str, object] = {
                "peer_line": "status=idle task=idle epoch=10 hop=- round=- phase=idle phaseAge=5s unreadSteers=0",
                "status_code": 200,
                "status_body": {
                    "modelConnection": {"name": "llm-gateway", "model": "model-alpha-mock", "ready": True},
                    "loop": {"running": True, "paused": False, "phase": {"state": "idle"}},
                    "lastError": None,
                    "uptimeSec": 123,
                },
                "test_code": 200,
                "test_body": {"ok": True, "status": 200, "elapsedMs": 88, "model": "model-alpha-mock"},
                "probe_calls": 0,
            }

            class MockControlHandler(http.server.BaseHTTPRequestHandler):
                def log_message(self, fmt: str, *args: object) -> None:
                    return

                def do_GET(self) -> None:
                    if self.path == "/api/status":
                        code = int(mock_state["status_code"])  # type: ignore[arg-type]
                        body = json.dumps(mock_state["status_body"]).encode("utf-8")
                        self.send_response(code)
                        self.send_header("Content-Type", "application/json")
                        self.end_headers()
                        self.wfile.write(body)
                    else:
                        self.send_response(404)
                        self.end_headers()

                def do_POST(self) -> None:
                    clen = int(self.headers.get("Content-Length", "0"))
                    if clen:
                        self.rfile.read(clen)
                    if self.path == "/api/providers/llm-gateway/test":
                        mock_state["probe_calls"] = int(mock_state["probe_calls"]) + 1  # type: ignore[arg-type]
                        code = int(mock_state["test_code"])  # type: ignore[arg-type]
                        body = json.dumps(mock_state["test_body"]).encode("utf-8")
                        self.send_response(code)
                        self.send_header("Content-Type", "application/json")
                        self.end_headers()
                        self.wfile.write(body)
                    else:
                        self.send_response(404)
                        self.end_headers()

            srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockControlHandler)
            ctrl_port = srv.server_address[1]
            srv_thread = threading.Thread(target=srv.serve_forever, daemon=True)
            srv_thread.start()

            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s_dead:
                s_dead.bind(("127.0.0.1", 0))
                dead_port = s_dead.getsockname()[1]

            peer_state_file = tmp / "mock_peer_status.txt"
            peer_dispatch_log = tmp / "mock_peer_dispatch.log"
            fake_peer_cli = tmp / "fake-peer-cli"
            fake_peer_cli.write_text(
                "#!/usr/bin/env python3\n"
                "import sys\n"
                f"STATE = {str(peer_state_file)!r}\n"
                f"LOG = {str(peer_dispatch_log)!r}\n"
                "cmd = sys.argv[1] if len(sys.argv) > 1 else ''\n"
                "if cmd == 'status':\n"
                "    print(open(STATE, encoding='utf-8').read().strip())\n"
                "    sys.exit(0)\n"
                "if cmd in ('dispatch', 'steer', 'cancel'):\n"
                "    with open(LOG, 'a', encoding='utf-8') as f:\n"
                "        f.write(' '.join(sys.argv[1:]) + '\\n')\n"
                "    print(f'MOCK_{cmd.upper()}_OK')\n"
                "    sys.exit(0)\n"
                "sys.exit(1)\n",
                encoding="utf-8",
            )
            fake_peer_cli.chmod(fake_peer_cli.stat().st_mode | stat.S_IXUSR)
            peer_state_file.write_text(str(mock_state["peer_line"]), encoding="utf-8")

            targets_file = tmp / "targets.json"
            targets_file.write_text(
                json.dumps({
                    "schemaVersion": 1,
                    "peerCli": str(fake_peer_cli),
                    "runsRoot": str(tmp / "runs"),
                    "targets": {
                        "worker-a": {
                            "type": "peer",
                            "url": "http://127.0.0.1:17811",
                            "controlUrl": f"http://127.0.0.1:{ctrl_port}",
                            "tokenFile": str(tmp / "tok"),
                            "service": "mock-worker-a.service",
                        },
                        "worker-b": {
                            "type": "peer",
                            "url": "http://127.0.0.1:17812",
                            "controlUrl": f"http://127.0.0.1:{dead_port}",
                            "tokenFile": str(tmp / "tok"),
                            "service": "mock-worker-b.service",
                        },
                        "subagent": {
                            "type": "subagent",
                            "runner": sys.executable,
                            "script": str(fake_subagent),
                            "defaultModel": "pro",
                        },
                        "codex": {
                            "type": "codex",
                            "bin": str(fake_codex),
                            "authFile": str(fake_auth),
                            "sandbox": "workspace-write",
                            "defaultModel": "",
                            "proxyEnv": {
                                "HTTP_PROXY": "http://127.0.0.1:17890",
                                "HTTPS_PROXY": "http://127.0.0.1:17890",
                            },
                        },
                    },
                }),
                encoding="utf-8",
            )

            try:
                # 1. dry-run send for worker-a, worker-b, subagent, codex
                for target in ("worker-a", "worker-b", "subagent", "codex"):
                    extra = ["--model", "o3-mini"] if target == "codex" else []
                    r_dry = run_cli(
                        DISPATCH_BIN,
                        "send",
                        "--to", target,
                        "--task", f"fixture-test-{target}",
                        "--goal", "synthetic dry run",
                        "--brief", str(brief_file),
                        "--workdir", str(tmp / f"work-{target}"),
                        *extra,
                        "--dry-run",
                        "--targets-file", str(targets_file),
                        "--episodes-file", str(ep_file),
                        "--json",
                    )
                    self.assertEqual(r_dry.returncode, 0, f"{target} dry-run failed: {r_dry.stderr}")
                    d = json.loads(r_dry.stdout)
                    self.assertTrue(d["ok"] and d["dryRun"])
                    if target == "subagent":
                        self.assertIn("--no-wait", d["command"])
                        self.assertIn("--prompt-file", d["command"])
                    if target == "codex":
                        self.assertEqual(d["command"][1], "exec")
                        self.assertIn("-C", d["command"])
                        self.assertIn("-s", d["command"])
                        self.assertEqual(d["command"][-1], "-")
                        self.assertTrue(d["logPath"].endswith("codex-run.log"))
                self.assertFalse(ep_file.exists(), "dry-run must not write episodes.jsonl")

                # 2. status all + codex status (zero auth leak)
                r_pst = run_cli(DISPATCH_BIN, "status", "all", "--targets-file", str(targets_file))
                self.assertEqual(r_pst.returncode, 0, r_pst.stderr)
                self.assertIn("ctrl=ready | model=model-alpha-mock", r_pst.stdout)
                self.assertIn("ctrl=ERR(", r_pst.stdout)

                r_mst = run_cli(DISPATCH_BIN, "status", "codex", "--targets-file", str(targets_file), "--json")
                self.assertEqual(r_mst.returncode, 0, r_mst.stderr)
                self.assertNotIn("NEVER_PRINT_THIS_VALUE", r_mst.stdout)
                mst = json.loads(r_mst.stdout)["targets"]["codex"]
                self.assertTrue(mst["ok"] and mst["loggedIn"])
                self.assertEqual(mst["version"], "codex-cli 0.177.3-mock")

                # 3. End-to-end mock codex send + proxy passthrough
                codex_work = tmp / "codex-work"
                codex_ep = tmp / "codex-episodes.jsonl"
                r_csend = run_cli(
                    DISPATCH_BIN,
                    "send",
                    "--to", "codex",
                    "--task", "fixture-mock-codex",
                    "--workdir", str(codex_work),
                    "--goal", "mock codex end-to-end",
                    "--brief", str(brief_file),
                    "--model", "gpt-5-codex",
                    "--targets-file", str(targets_file),
                    "--episodes-file", str(codex_ep),
                    "--json",
                    env={"HTTP_PROXY": "http://127.0.0.1:17890", "HTTPS_PROXY": "http://127.0.0.1:17890"},
                )
                self.assertEqual(r_csend.returncode, 0, r_csend.stderr)
                csend = json.loads(r_csend.stdout)
                self.assertTrue(csend["ok"] and csend["pid"] > 0)
                log_txt = wait_for_file_text(Path(csend["logPath"]), '"http_proxy"', timeout=5.0)
                json_lines = [ln for ln in log_txt.splitlines() if ln.startswith("{")]
                self.assertTrue(json_lines)
                mock_payload = json.loads(json_lines[-1])
                self.assertEqual(mock_payload["http_proxy"], "http://127.0.0.1:17890")
                self.assertIn("Run offline mock task.", mock_payload["stdin"])
                self.assertEqual(wait_for_file_text(Path(csend["lastMessagePath"]), "FAKE_CODEX_DONE", timeout=5.0).strip(), "FAKE_CODEX_DONE")

                # 4. End-to-end mock subagent send
                r_sub = run_cli(
                    DISPATCH_BIN,
                    "send",
                    "--to", "subagent",
                    "--task", "fixture-sub",
                    "--goal", "subagent run",
                    "--brief", str(brief_file),
                    "--targets-file", str(targets_file),
                    "--episodes-file", str(ep_file),
                    "--json",
                )
                self.assertEqual(r_sub.returncode, 0, r_sub.stderr)
                self.assertIn("SUBAGENT_OK", json.loads(r_sub.stdout)["stdout"])

                # 5. Peer preflight: PASS, BUSY (rc=3), dead control (rc=3), model_not_ready (rc=3), --probe-llm PASS & 504 fail (rc=3), --no-preflight
                pf_ep = tmp / "pf_episodes.jsonl"
                r_ok = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-a", "--task", "fixture-pf-ok", "--goal", "pf ok",
                    "--text", "hello", "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_ok.returncode, 0, r_ok.stderr or r_ok.stdout)
                d_ok = json.loads(r_ok.stdout)
                self.assertTrue(d_ok["ok"] and d_ok["preflight"]["ok"])
                self.assertEqual(d_ok["preflight"]["controlStatus"]["model"], "model-alpha-mock")

                peer_state_file.write_text(
                    "status=running task=fixture-other epoch=11 hop=1/10 round=2 phase=tools phaseAge=3s unreadSteers=0",
                    encoding="utf-8",
                )
                ep_before = pf_ep.read_text(encoding="utf-8")
                r_busy = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-a", "--task", "fixture-pf-busy", "--goal", "pf busy",
                    "--text", "hello", "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_busy.returncode, 3)
                d_busy = json.loads(r_busy.stdout)
                self.assertEqual(d_busy["preflight"]["reason"], "peer_busy")
                self.assertIn("worker-b", d_busy["preflight"]["fallbackTargets"])
                self.assertEqual(pf_ep.read_text(encoding="utf-8"), ep_before)

                peer_state_file.write_text(str(mock_state["peer_line"]), encoding="utf-8")
                r_dead = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-b", "--task", "fixture-pf-dead", "--goal", "pf dead",
                    "--text", "hello", "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_dead.returncode, 3)
                self.assertEqual(json.loads(r_dead.stdout)["preflight"]["reason"], "control_unreachable")

                mock_state["status_body"] = {
                    "modelConnection": {"name": "llm-gateway", "model": "model-alpha-mock", "ready": False},
                    "loop": {"running": True, "paused": False, "phase": {"state": "idle"}},
                }
                r_nr = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-a", "--task", "fixture-pf-notready", "--goal", "pf nr",
                    "--text", "hello", "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_nr.returncode, 3)
                self.assertEqual(json.loads(r_nr.stdout)["preflight"]["reason"], "model_not_ready")

                mock_state["status_body"] = {
                    "modelConnection": {"name": "llm-gateway", "model": "model-alpha-mock", "ready": True},
                    "loop": {"running": True, "paused": False, "phase": {"state": "idle"}},
                }
                r_pl_ok = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-a", "--task", "fixture-pf-probe-ok", "--goal", "probe ok",
                    "--text", "hello", "--probe-llm", "--probe-timeout", "5",
                    "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_pl_ok.returncode, 0, r_pl_ok.stderr or r_pl_ok.stdout)
                self.assertTrue(json.loads(r_pl_ok.stdout)["preflight"]["llmProbe"]["ok"])

                mock_state["test_body"] = {"ok": False, "status": 504, "error": "Gateway 504 timeout"}
                r_pl_fail = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-a", "--task", "fixture-pf-probe-fail", "--goal", "probe fail",
                    "--text", "hello", "--probe-llm", "--probe-timeout", "5",
                    "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_pl_fail.returncode, 3)
                self.assertEqual(json.loads(r_pl_fail.stdout)["preflight"]["reason"], "llm_probe_failed")

                peer_state_file.write_text(
                    "status=running task=fixture-other epoch=11 hop=1/10 round=2 phase=tools phaseAge=3s unreadSteers=0",
                    encoding="utf-8",
                )
                r_bypass = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-b", "--task", "fixture-pf-bypass", "--goal", "bypass",
                    "--text", "hello", "--no-preflight",
                    "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_bypass.returncode, 0, r_bypass.stderr or r_bypass.stdout)

                # 6. steer & cancel (dry-run and mock live)
                r_steer = run_cli(
                    DISPATCH_BIN, "steer", "--to", "worker-a", "--task", "fixture-pf-ok",
                    "--text", "check edge case", "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_steer.returncode, 0, r_steer.stderr)
                r_can = run_cli(
                    DISPATCH_BIN, "cancel", "--to", "worker-b", "--task", "fixture-pf-bypass",
                    "--reason", "upstream 502", "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_can.returncode, 0, r_can.stderr)

                # 7. finish + multi-attempt history aggregation
                rep_file = tmp / "report.md"
                rep_file.write_text("# Report\n", encoding="utf-8")
                fin_ep = tmp / "fin_episodes.jsonl"
                r_fin = run_cli(
                    DISPATCH_BIN, "finish", "--task", "fixture-fin-1", "--outcome", "done",
                    "--target", "worker-a", "--report", str(rep_file), "--wall-sec", "123.4",
                    "--kit-used", "dispatch", "--episodes-file", str(fin_ep), "--json",
                )
                self.assertEqual(r_fin.returncode, 0, r_fin.stderr)
                self.assertTrue(json.loads(r_fin.stdout)["event"]["reportExists"])

                ep_retry = tmp / "episodes-retry.jsonl"
                retry_events = [
                    {"event": "dispatch", "ts": "2026-12-12T18:24:29+08:00", "taskId": "task-sim-1", "target": "worker-b"},
                    {"event": "steer", "ts": "2026-12-12T19:16:18+08:00", "taskId": "task-sim-1", "target": "worker-b"},
                    {"event": "cancel", "ts": "2026-12-12T19:43:29+08:00", "taskId": "task-sim-1", "target": "worker-b"},
                    {"event": "finish", "ts": "2026-12-12T19:43:29+08:00", "taskId": "task-sim-1", "target": "worker-b", "outcome": "cancelled", "wallSec": 4740.3},
                    {"event": "dispatch", "ts": "2026-12-12T20:13:24+08:00", "taskId": "task-sim-1", "target": "worker-a"},
                    {"event": "finish", "ts": "2026-12-12T20:39:29+08:00", "taskId": "task-sim-1", "target": "worker-a", "outcome": "done", "wallSec": 1565.8},
                    {"event": "dispatch", "ts": "2026-12-12T20:44:48+08:00", "taskId": "task-sim-2", "target": "worker-b"},
                    {"event": "cancel", "ts": "2026-12-12T20:50:43+08:00", "taskId": "task-sim-2", "target": "worker-b", "reason": "502"},
                    {"event": "dispatch", "ts": "2026-12-12T20:50:44+08:00", "taskId": "task-sim-2", "target": "worker-a"},
                    {"event": "finish", "ts": "2026-12-12T21:19:22+08:00", "taskId": "task-sim-2", "target": "worker-a", "outcome": "done", "wallSec": 1718.9},
                ]
                ep_retry.write_text("\n".join(json.dumps(e) for e in retry_events) + "\n", encoding="utf-8")
                r_both = run_cli(DISPATCH_BIN, "history", "--episodes-file", str(ep_retry), "--json")
                self.assertEqual(r_both.returncode, 0, r_both.stderr)
                by_id = {it["taskId"]: it for it in json.loads(r_both.stdout)["items"]}
                self.assertEqual(by_id["task-sim-1"]["wallSec"], 1565.8)
                self.assertEqual(by_id["task-sim-1"]["totalWallSec"], 6306.1)
                self.assertEqual(by_id["task-sim-1"]["attemptCount"], 2)
                self.assertEqual(by_id["task-sim-2"]["attempts"][0]["wallSec"], 355.0)
                self.assertEqual(by_id["task-sim-2"]["attempts"][0]["wallSecSource"], "inferred_cancel")
                self.assertEqual(by_id["task-sim-2"]["totalWallSec"], 2073.9)
            finally:
                srv.shutdown()
                srv.server_close()


if __name__ == "__main__":
    unittest.main()
