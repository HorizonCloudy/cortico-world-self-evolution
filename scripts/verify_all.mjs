#!/usr/bin/env node
/**
 * One-click repository verification runner for Cortico Self Evolution (Step 1 + Step 2).
 * Executes all package tests, manifest checks, npm pack dry-runs, toolkit tests,
 * Step 2 E2E integration tests, and the full-repo privacy/hygiene gate sequentially.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const BUNDLE_DIR = resolve(SCRIPTS_DIR, '..');

function parseArgs(argv) {
  const opts = { reportPath: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--report' && i + 1 < argv.length) opts.reportPath = resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function tailLines(text, maxLines = 12) {
  const lines = String(text ?? '').trim().split(/\r?\n/).filter(Boolean);
  return lines.slice(-maxLines).join('\n');
}

const REPO = 'https://github.com/rtmhjx/cortico-world-self-evolution';
const PACKAGES = [
  {
    id: 'self_evolution', version: '3.1.0', tests: 110, prepack: true,
    bin: { wse: 'bin/wse.mjs' }, extras: ['assets', 'bin', 'skills'],
  },
  {
    id: 'peer_stream', version: '0.2.7', tests: 40,
    bin: { 'peer-cli': 'src/peer-cli.mjs' }, extras: ['deploy'],
  },
  {
    id: 'dynamic_operator', version: '0.1.1', tests: 19, prepack: true,
    extras: ['experience-cards', 'examples', 'scripts'],
  },
];

function packageChecks(pkg) {
  const name = 'cortico-world-' + pkg.id.replaceAll('_', '-');
  const cwd = resolve(BUNDLE_DIR, 'packages', name);
  const commands = [];
  const add = (suffix, cmd, args, extra = {}) => {
    commands.push({ name: pkg.id + '_' + suffix, cwd, cmd, args, ...extra });
  };
  if (pkg.prepack) add('prepack', 'npm', ['run', 'prepack']);
  if (pkg.id === 'self_evolution') {
    add('describe_check', process.execPath, ['scripts/describe.mjs', '--check']);
    add('sync_algos', process.execPath, ['scripts/sync-algos-check.mjs']);
  }
  if (pkg.id === 'dynamic_operator') add('describe_check', 'npm', ['run', 'describe:check']);
  add('tests', 'npm', ['test'], { expectedTests: pkg.tests });
  add('pack_dry_run', 'npm', ['pack', '--dry-run', '--json'], { pkg: { ...pkg, name } });
  return commands;
}

function verifyPack({ cwd, pkg }, stdout) {
  const manifest = JSON.parse(readFileSync(resolve(cwd, 'package.json'), 'utf8'));
  // Lifecycle hooks can write status lines before npm prints the JSON array.
  const start = stdout.search(/^\s*\[\s*\{/m);
  assert.ok(start >= 0, 'Missing npm pack JSON');
  const [pack, ...other] = JSON.parse(stdout.slice(start));
  assert.equal(other.length, 0);
  for (const key of ['name', 'version']) {
    assert.equal(manifest[key], pkg[key]);
    assert.equal(pack[key], pkg[key]);
  }
  assert.deepEqual(manifest.os, ['linux', 'darwin', 'win32']);
  assert.equal(manifest.engines.node, '>=24');
  assert.equal(manifest.type, 'module');
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}), []);
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.author, 'rtmhjx (https://github.com/rtmhjx)');
  assert.equal(manifest.homepage, REPO + '#readme');
  assert.equal(manifest.bugs.url, REPO + '/issues');
  assert.deepEqual(manifest.repository, {
    type: 'git', url: 'git+' + REPO + '.git', directory: 'packages/' + pkg.name,
  });
  assert.deepEqual(manifest.bin, pkg.bin);
  const allowed = ['package.json', 'LICENSE', 'README.md', 'ENV_PROMPT.md', 'describe.json', 'src', ...pkg.extras];
  // npm always includes package.json. Compare every file under the allowed roots.
  assert.deepEqual([...new Set([...manifest.files, 'package.json'])].sort(), allowed.sort());
  const expected = allowed.flatMap(path => {
    const full = resolve(cwd, path);
    if (!statSync(full).isDirectory()) return [path];
    const files = readdirSync(full, { recursive: true, withFileTypes: true }).filter(f => f.isFile());
    assert.ok(files.length, 'Empty package directory ' + path);
    return files.map(f => relative(cwd, resolve(f.parentPath, f.name)).replaceAll('\\', '/'));
  });
  const paths = pack.files.map(f => f.path);
  assert.deepEqual(paths.sort(), expected.sort());
  assert.equal(pack.entryCount, paths.length);
  assert.ok(pack.size > 0 && pack.unpackedSize > 0);
  for (const path of Object.values(pkg.bin ?? {})) {
    assert.ok(pack.files.find(f => f.path === path)?.mode & 0o111, 'Missing executable ' + path);
    assert.ok(readFileSync(resolve(cwd, path), 'utf8').startsWith('#!/usr/bin/env node'));
  }
  if (pkg.id === 'self_evolution') {
    assert.equal(manifest.cortico.icon, 'assets/icon.svg');
    assert.ok(paths.includes(manifest.cortico.icon));
  }
  if (pkg.id === 'dynamic_operator') {
    assert.ok(paths.includes('experience-cards/index.json'));
    assert.equal(paths.filter(p => /^experience-cards\/[^/]+\.md$/.test(p)).length, 6);
  }
  return {
    name: pack.name, version: pack.version, size: pack.size, unpackedSize: pack.unpackedSize,
    entryCount: pack.entryCount, warnings: 0, integrity: pack.integrity, files: paths,
  };
}

function checkOutput(chk, stdout, stderr) {
  const combined = stdout + '\n' + stderr;
  if (chk.cmd === 'npm') {
    const warnings = combined.match(/^\s*npm\s+warn(?:ing)?\b.*$/gim) ?? [];
    assert.equal(warnings.length, 0, warnings.join('\n'));
  }
  if (chk.pkg) {
    const pack = verifyPack(chk, stdout);
    return { pack, detail: pack.name + '@' + pack.version + ', files=' + pack.entryCount
      + ', packed=' + pack.size + ' B, unpacked=' + pack.unpackedSize + ' B, npm warn=' + pack.warnings };
  }
  if (chk.expectedTests) {
    const stats = Object.fromEntries([...stdout.matchAll(/^\s*[ℹ#]\s+(tests|pass|fail|skipped|cancelled|todo)\s+(\d+)\s*$/gm)]
      .map(([, key, count]) => [key, Number(count)]));
    assert.deepEqual(stats, { tests: chk.expectedTests, pass: chk.expectedTests, fail: 0, skipped: 0, cancelled: 0, todo: 0 });
    return { stats, detail: 'pass=' + stats.pass + '/' + stats.tests + ', fail=' + stats.fail + ', skipped=' + stats.skipped };
  }
  switch (chk.name) {
    case 'privacy_audit': {
      const audit = JSON.parse(stdout);
      assert.ok(audit.ok && audit.scannedFiles > 0 && audit.privacyHitCount === 0
        && audit.forbiddenArtifactsCount === 0 && audit.binaryFilesSkipped.length === 0);
      return { detail: 'files=' + audit.scannedFiles + ', privacyHits=' + audit.privacyHitCount
        + ', forbiddenArtifacts=' + audit.forbiddenArtifactsCount };
    }
    case 'self_evolution_sync_algos': {
      const total = stdout.match(/TOTAL\s+\d+L\s+forbiddenIO=0\b/);
      assert.ok(total, 'Missing zero-I/O summary');
      return { detail: total[0].replace(/\s+/g, ' ') };
    }
    case 'toolkit_unittest':
      assert.match(combined, /Ran [1-9]\d* tests? in [^\n]+\s+OK\s*$/);
      return { detail: combined.match(/Ran \d+ tests? in [^\n]+/)[0] + ' (OK)' };
    case 'toolkit_kit_test': {
      const summary = combined.match(/kit test summary: [1-9]\d* passed, 0 failed/);
      assert.ok(summary, 'Expected at least one passing kit and no failures');
      return { detail: summary[0] };
    }
    default:
      return { detail: tailLines(stdout || stderr, 1) || 'describe.json ok' };
  }
}

function pad(text, width) {
  const str = String(text);
  return str.length >= width ? str : `${str}${' '.repeat(width - str.length)}`;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log('Usage: node scripts/verify_all.mjs [--report <audit_report.json>]');
    process.exit(0);
  }

  const pyBin = process.env.PYTHON_BIN || 'python3';
  const checks = [
    ...PACKAGES.flatMap(packageChecks),
    {
      name: 'toolkit_unittest',
      cwd: resolve(BUNDLE_DIR, 'toolkit'),
      cmd: pyBin,
      args: ['-B', '-m', 'unittest', 'discover', '-s', 'tests', '-v'],
    },
    {
      name: 'toolkit_kit_test',
      cwd: resolve(BUNDLE_DIR, 'toolkit'),
      cmd: './bin/kit',
      args: ['test'],
    },
    {
      name: 'e2e_step2_equalization',
      expectedTests: 3,
      cwd: BUNDLE_DIR,
      cmd: process.execPath,
      args: ['--test', 'tests/e2e-step2-equalization.test.mjs'],
    },
    {
      name: 'privacy_audit',
      cwd: BUNDLE_DIR,
      cmd: pyBin,
      args: ['-B', 'scripts/privacy_audit.py', '--json'],
    },
  ];

  const baseEnv = {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    NO_COLOR: '1',
    npm_config_loglevel: 'notice',
    npm_config_update_notifier: 'false',
    npm_config_ignore_scripts: 'false',
  };

  const results = [];
  let privacyAuditObj = null;

  for (const chk of checks) {
    const startMs = Date.now();
    const res = spawnSync(chk.cmd, chk.args, {
      cwd: chk.cwd,
      env: baseEnv,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    const durationMs = Date.now() - startMs;
    const exitCode = res.status ?? 1;
    const stdout = res.stdout ?? '';
    const stderr = res.stderr ?? (res.error ? String(res.error) : '');
    let passed = exitCode === 0 && !res.error;
    let output = { detail: String(res.error ?? res.signal ?? tailLines(stderr || stdout, 1)) };
    if (passed) {
      try {
        output = checkOutput(chk, stdout, stderr);
      } catch (err) {
        passed = false;
        output = { detail: err.message };
      }
    }

    if (chk.name === 'privacy_audit') {
      try {
        privacyAuditObj = JSON.parse(stdout);
      } catch {
        privacyAuditObj = { ok: false, parseError: tailLines(stderr || stdout, 5) };
      }
    }

    results.push({
      name: chk.name,
      cwd: relative(BUNDLE_DIR, chk.cwd) || '.',
      command: `${chk.cmd === process.execPath ? 'node' : chk.cmd} ${chk.args.join(' ')}`,
      exitCode,
      durationMs,
      passed,
      ...output,
      stdoutTail: tailLines(stdout, 14),
      stderrTail: tailLines(stderr, 10),
    });
  }

  const passedCount = results.filter((r) => r.passed).length;
  const totalCount = results.length;
  const privacyOk = Boolean(
    privacyAuditObj
    && privacyAuditObj.ok === true
    && privacyAuditObj.privacyHitCount === 0
    && privacyAuditObj.forbiddenArtifactsCount === 0,
  );
  const overallOk = passedCount === totalCount && privacyOk;

  const col1 = Math.max(30, ...results.map((r) => r.name.length));
  const col2 = 8;
  const col3 = 10;
  const header = `${pad('CHECK', col1)} | ${pad('STATUS', col2)} | ${pad('TIME', col3)} | DETAIL`;
  const sep = `${'-'.repeat(col1)}-+-${'-'.repeat(col2)}-+-${'-'.repeat(col3)}-+----------------------------------------`;

  console.log('=== Cortico Self Evolution (Step 1 + Step 2) Verification ===');
  console.log(header);
  console.log(sep);
  for (const r of results) {
    const statusStr = r.passed ? 'PASS' : r.exitCode === 0 ? 'FAIL' : `FAIL(${r.exitCode})`;
    console.log(`${pad(r.name, col1)} | ${pad(statusStr, col2)} | ${pad(`${r.durationMs}ms`, col3)} | ${r.detail}`);
  }
  console.log(sep);
  console.log(`SUMMARY: ${passedCount}/${totalCount} checks passed | overall=${overallOk ? 'PASS' : 'FAIL'}`);

  if (!overallOk) {
    for (const r of results.filter((x) => !x.passed)) {
      console.error(`\n--- FAILED: ${r.name} (cwd=${r.cwd}, exit=${r.exitCode}) ---`);
      if (r.stdoutTail) console.error(r.stdoutTail);
      if (r.stderrTail) console.error(r.stderrTail);
    }
  }

  if (opts.reportPath) {
    const reportObj = {
      generatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      ok: overallOk,
      summary: {
        scannedFiles: privacyAuditObj?.scannedFiles,
        totalChecks: totalCount,
        passedChecks: passedCount,
        failedChecks: totalCount - passedCount,
      },
      packages: results.filter(r => r.pack).map(r => r.pack),
      privacyAudit: privacyAuditObj,
      qualityChecks: results,
    };
    mkdirSync(dirname(opts.reportPath), { recursive: true });
    writeFileSync(opts.reportPath, `${JSON.stringify(reportObj, null, 2)}\n`, 'utf8');
  }

  process.exit(overallOk ? 0 : 1);
}

main();
