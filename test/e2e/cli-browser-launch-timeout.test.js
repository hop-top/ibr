/**
 * Story 018 — browser launch timeout (BROWSER_LAUNCH_TIMEOUT_MS).
 *
 * A fake browser executable that never opens its debugging endpoint must not
 * hang ibr: it exits 1 with BROWSER_LAUNCH_TIMEOUT, names the step, includes
 * the browser's stderr tail, and leaves no orphaned browser process.
 */
import { spawn, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const CWD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function runIbr(args, env = {}) {
  return new Promise((resolve) => {
    const proc = spawn('node', ['src/index.js', ...args], {
      env: { ...process.env, ...env },
      cwd: CWD,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const WIN = process.platform === 'win32';

// Windows fake browser: a real .exe (Playwright spawns executablePath with
// shell:false, so scripts/shims cannot be one). Compiled with the .NET
// Framework csc that ships with Windows PowerShell 5.1. Never ready; spawns
// one child of itself to prove tree kill.
function buildWindowsFakeBrowser(dir, pidFile) {
  const exe = path.join(dir, 'fake-browser.exe');
  const cs = path.join(dir, 'fake-browser.cs');
  fs.writeFileSync(cs, `
using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
public static class FakeBrowser {
  public static int Main(string[] args) {
    string pf = @"${pidFile}";
    int pid = Process.GetCurrentProcess().Id;
    if (args.Length > 0 && args[0] == "--ibr-child") {
      File.WriteAllText(pf + ".child", pid.ToString());
      Thread.Sleep(Timeout.Infinite);
      return 0;
    }
    File.WriteAllText(pf, pid.ToString());
    Console.Error.WriteLine("fake-browser: waiting for display");
    Console.Error.Flush();
    ProcessStartInfo psi = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "--ibr-child");
    psi.UseShellExecute = false;
    psi.CreateNoWindow = true;
    Process.Start(psi);
    Thread.Sleep(Timeout.Infinite);
    return 0;
  }
}
`);
  execFileSync('powershell', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Add-Type -TypeDefinition (Get-Content -Raw -LiteralPath '${cs}') ` +
    `-OutputAssembly '${exe}' -OutputType ConsoleApplication`,
  ], { stdio: 'pipe', timeout: 120000 });
  return exe;
}

async function readPid(file, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      const n = Number(fs.readFileSync(file, 'utf8'));
      if (n > 0) return n;
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`pid file not written: ${file}`);
}

const BASE_ENV = {
  OPENAI_API_KEY: 'test-key',
  BROWSER_HEADLESS: 'true',
  BROWSER_SLOWMO: '0',
  CACHE_ENABLED: 'false',
  LOG_LEVEL: 'error',
  AI_PROVIDER: 'openai',
};
const PROMPT = 'go to http://127.0.0.1:9/ and extract the title';

describe('browser launch timeout', () => {
  let dir;
  let fake;
  let pidFile;

  beforeAll(() => {
    // space in the dir name: executablePath with spaces must work end to end
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr fake browser-'));
    pidFile = path.join(dir, 'pid');
    if (WIN) {
      fake = buildWindowsFakeBrowser(dir, pidFile);
      return;
    }
    // Node script = never-ready browser (portable body); thin sh shim execs it.
    const body = path.join(dir, 'fake-browser.cjs');
    fs.writeFileSync(
      body,
      `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
      "process.stderr.write('fake-browser: waiting for display\\n');\n" +
      'setInterval(() => {}, 60000);\n',
    );
    fake = path.join(dir, 'fake-browser.sh');
    fs.writeFileSync(
      fake,
      `#!/bin/sh\nexec "${process.execPath}" "${body}"\n`,
      { mode: 0o755 },
    );
  }, 150000);

  afterAll(() => {
    for (const f of [pidFile, `${pidFile}.child`]) {
      try {
        const pid = Number(fs.readFileSync(f, 'utf8'));
        if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
      } catch { /* none */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('fails fast with BROWSER_LAUNCH_TIMEOUT, stderr tail, and no orphan', async () => {
    const started = Date.now();
    const result = await runIbr([PROMPT], {
      ...BASE_ENV,
      BROWSER_EXECUTABLE_PATH: fake,
      BROWSER_CHANNEL: '',
      BROWSER_TIMEOUT: '120000', // Playwright's own bound must not be what fires
      BROWSER_LAUNCH_TIMEOUT_MS: '3000',
    });
    expect(Date.now() - started).toBeLessThan(30000);
    expect(result.code).toBe(1);
    const m = result.stderr.match(/\{"error":\{.*"code":"BROWSER_LAUNCH_TIMEOUT".*\}\}/s);
    expect(m).toBeTruthy();
    const err = JSON.parse(m[0].split('\n').find((l) => l.startsWith('{"error"')));
    expect(err.error.code).toBe('BROWSER_LAUNCH_TIMEOUT');
    expect(err.error.message).toMatch(/during step "resolve-browser\/launch:chromium-launch"/);
    expect(err.error.message).toContain(fake);
    expect(err.error.message).toContain('fake-browser: waiting for display');
    expect(err.error.message).not.toContain('test-key');

    const pid = await readPid(pidFile);
    const childPid = WIN ? await readPid(`${pidFile}.child`) : null;
    await new Promise((r) => setTimeout(r, 1000));
    expect(alive(pid)).toBe(false);
    if (childPid) expect(alive(childPid)).toBe(false); // tree killed
  }, 60000);

  it('invalid BROWSER_LAUNCH_TIMEOUT_MS fails with CONFIG_ERROR', async () => {
    const result = await runIbr([PROMPT], {
      ...BASE_ENV,
      BROWSER_LAUNCH_TIMEOUT_MS: 'soon',
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/"code":"CONFIG_ERROR"/);
    expect(result.stderr).toMatch(/BROWSER_LAUNCH_TIMEOUT_MS/);
  }, 30000);
});
