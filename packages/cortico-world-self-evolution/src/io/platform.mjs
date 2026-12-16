import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const windows = process.platform === 'win32';
export const privateMode = windows ? undefined : 0o600;
export const posixShell = !windows && existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';

export async function findPython(env = process.env) {
  for (const [bin, ...args] of [['python3'], ['python'], ['py', '-3']]) {
    try {
      const { stdout } = await exec(bin, [...args, '-c', 'import sys; print(sys.version_info.major)'],
        { env, windowsHide: true, timeout: 3000 });
      if (stdout.trim() === '3') return { bin, args };
    } catch { /* missing executable or inactive Windows Store alias */ }
  }
  return null;
}

// Detached Windows processes may have redirected handles but no console code page.
const PS_UTF8 = `$ProgressPreference = 'SilentlyContinue'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try { [Console]::OutputEncoding = $OutputEncoding } catch {
  $__wse_out = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $OutputEncoding)
  $__wse_err = [IO.StreamWriter]::new([Console]::OpenStandardError(), $OutputEncoding)
  $__wse_out.AutoFlush = $__wse_err.AutoFlush = $true
  [Console]::SetOut($__wse_out)
  [Console]::SetError($__wse_err)
}`;

export function powerShellSpec(script, pathEnv = process.env.PATH, platform = process.platform) {
  const win = platform === 'win32';
  const hasPwsh = win && (pathEnv ?? '').split(';').some(dir => dir && existsSync(join(dir, 'pwsh.exe')));
  const bin = !win ? 'pwsh' : hasPwsh ? 'pwsh.exe' : 'powershell.exe';
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text'];
  const source = PS_UTF8 + '\n' + script;
  // Leave room for the executable and switches within the Windows command line limit.
  if (win && source.length > 11000) return { bin, args, fileSource: '\uFEFF' + source };
  const encoded = Buffer.from(source, 'utf16le').toString('base64');
  // Windows PowerShell 5.1 serializes progress on stderr under -EncodedCommand
  // even in Text mode. Decode inside -Command so stdin and real errors stay intact.
  if (bin === 'powershell.exe') {
    const command = `& ([ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encoded}'))))`;
    return { bin, args: [...args, '-Command', command] };
  }
  return { bin, args: [...args, '-EncodedCommand', encoded] };
}

export function shellSpec(script, loginShell, pathEnv, platform = process.platform) {
  if (platform === 'win32') return powerShellSpec(script, pathEnv, platform);
  return { bin: posixShell, args: [loginShell ? '-lc' : '-c', script] };
}

export const taskkillArgs = pid => ['/PID', String(pid), '/T', '/F'];

export function retryDelay(error, attempt) {
  return ['EPERM', 'EBUSY'].includes(error.code) && attempt < 4 ? 10 * 2 ** attempt : 0;
}
