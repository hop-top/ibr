import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  parseLaunchTimeoutMs,
  createLaunchGuard,
  DEFAULT_LAUNCH_TIMEOUT_MS,
  playwrightLaunchTimeout,
  browserOutputFromPlaywrightError,
  LAUNCH_TIMEOUT_CODE,
  killChildProcesses,
} from '../../../src/browser/launchTimeout.js';
import {
  resetDiagnostics, setPhase, noteTarget, writeBrowserOutput,
} from '../../../src/browser/launchDiagnostics.js';

const never = () => new Promise(() => {});

describe('parseLaunchTimeoutMs', () => {
  it('defaults to 60000 when unset or empty', () => {
    expect(parseLaunchTimeoutMs({})).toBe(DEFAULT_LAUNCH_TIMEOUT_MS);
    expect(parseLaunchTimeoutMs({ BROWSER_LAUNCH_TIMEOUT_MS: '' })).toBe(60000);
  });
  it('parses integers; 0 disables', () => {
    expect(parseLaunchTimeoutMs({ BROWSER_LAUNCH_TIMEOUT_MS: '1500' })).toBe(1500);
    expect(parseLaunchTimeoutMs({ BROWSER_LAUNCH_TIMEOUT_MS: '0' })).toBe(0);
  });
  it.each(['abc', '-5', '1.5', '10s'])('rejects %s with CONFIG_ERROR', (v) => {
    try {
      parseLaunchTimeoutMs({ BROWSER_LAUNCH_TIMEOUT_MS: v });
      throw new Error('expected throw');
    } catch (err) {
      expect(err.code).toBe('CONFIG_ERROR');
      expect(err.message).toMatch(/BROWSER_LAUNCH_TIMEOUT_MS/);
    }
  });
});

describe('createLaunchGuard', () => {
  beforeEach(() => { vi.useFakeTimers(); resetDiagnostics(); });
  afterEach(() => { vi.useRealTimers(); });

  it('passes through results and does not time out', async () => {
    const guard = createLaunchGuard({ timeoutMs: 1000 });
    await expect(guard.run('new-page', async () => 42)).resolves.toBe(42);
    guard.done();
    expect(guard.timedOut).toBe(false);
  });

  it.each(['resolve-browser', 'new-context', 'wsm-profile', 'new-page'])(
    'times out a hung %s step and names it',
    async (step) => {
      const guard = createLaunchGuard({ timeoutMs: 1000 });
      const p = guard.run(step, never);
      const assertion = expect(p).rejects.toMatchObject({
        code: LAUNCH_TIMEOUT_CODE,
        step: expect.stringContaining(step),
      });
      await vi.advanceTimersByTimeAsync(1000);
      await assertion;
      expect(guard.timedOut).toBe(true);
    },
  );

  it('budget is shared across steps', async () => {
    const guard = createLaunchGuard({ timeoutMs: 1000 });
    await guard.run('resolve-browser', async () => 1);
    await vi.advanceTimersByTimeAsync(900);
    const p = guard.run('new-page', never);
    const assertion = expect(p).rejects.toMatchObject({ code: LAUNCH_TIMEOUT_CODE });
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
  });

  it('includes phase, target, and browser stderr tail; no env values', async () => {
    process.env.SECRET_FOR_TEST = 'hunter2-secret';
    setPhase('launch:chromium-launch');
    noteTarget({ kind: 'chromium-launch', executablePath: '/opt/fake-chrome' }, 'chrome');
    writeBrowserOutput('fake-browser: cannot open display\n');
    const guard = createLaunchGuard({ timeoutMs: 500 });
    const p = guard.run('resolve-browser', never);
    const assertion = expect(p).rejects.toSatisfy((err) => {
      expect(err.message).toContain('resolve-browser/launch:chromium-launch');
      expect(err.message).toContain('channel=chrome');
      expect(err.message).toContain('executable=/opt/fake-chrome');
      expect(err.message).toContain('fake-browser: cannot open display');
      expect(err.message).not.toContain('hunter2-secret');
      return true;
    });
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
    delete process.env.SECRET_FOR_TEST;
  });

  it('strips CRLF from the stderr tail; keeps Windows paths with spaces', async () => {
    setPhase('launch:chromium-launch');
    const exe = 'C:\\Program Files\\Fake Browser\\fake.exe';
    noteTarget({ kind: 'chromium-launch', executablePath: exe }, null);
    writeBrowserOutput('line one\r\nline two\r\n');
    const guard = createLaunchGuard({ timeoutMs: 500 });
    const p = guard.run('resolve-browser', never);
    const assertion = expect(p).rejects.toSatisfy((err) => {
      expect(err.message).not.toContain('\r');
      expect(err.message).toContain('line one\nline two');
      expect(err.message).toContain(`executable=${exe}`);
      return true;
    });
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
  });

  it('timeoutMs 0 disables the timer', async () => {
    const guard = createLaunchGuard({ timeoutMs: 0 });
    let settled = false;
    guard.run('new-page', never).then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(settled).toBe(false);
  });

  it('maps Playwright TimeoutError during a step to BROWSER_LAUNCH_TIMEOUT', async () => {
    const guard = createLaunchGuard({ timeoutMs: 60000 });
    const pwErr = Object.assign(new Error('browserType.launch: Timeout 30000ms exceeded.'), { name: 'TimeoutError' });
    await expect(guard.run('resolve-browser', async () => { throw pwErr; }))
      .rejects.toMatchObject({ code: LAUNCH_TIMEOUT_CODE });
    guard.done();
  });

  it('leaves other errors untouched', async () => {
    const guard = createLaunchGuard({ timeoutMs: 60000 });
    const boom = new Error('boom');
    await expect(guard.run('new-page', async () => { throw boom; })).rejects.toBe(boom);
    guard.done();
  });

  it('hands a handle that resolves after the timeout to onLate', async () => {
    const guard = createLaunchGuard({ timeoutMs: 100 });
    const onLate = vi.fn();
    let resolveLate;
    const p = guard.run('resolve-browser', () => new Promise((r) => { resolveLate = r; }), { onLate });
    const assertion = expect(p).rejects.toMatchObject({ code: LAUNCH_TIMEOUT_CODE });
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    resolveLate('handle');
    await vi.advanceTimersByTimeAsync(0);
    expect(onLate).toHaveBeenCalledWith('handle');
  });
});

describe('playwrightLaunchTimeout', () => {
  it('fires before the overall guard', () => {
    expect(playwrightLaunchTimeout(120000, 3000)).toBe(2000);
    expect(playwrightLaunchTimeout(30000, 60000)).toBe(30000);
  });
  it('leaves BROWSER_TIMEOUT alone when the guard is disabled', () => {
    expect(playwrightLaunchTimeout(30000, 0)).toBe(30000);
  });
  it('never goes below a floor', () => {
    expect(playwrightLaunchTimeout(30000, 500)).toBe(250);
  });
});

describe('browserOutputFromPlaywrightError', () => {
  it('keeps browser output lines, drops launch-arg echo', () => {
    const err = new Error(
      'browserType.launch: Timeout 2000ms exceeded.\nCall log:\n' +
      '  - <launching> /x/chrome --proxy-server=user:pw@host\n' +
      '  - [pid=12][err] cannot open display\n  - <launched> pid=12\n',
    );
    const out = browserOutputFromPlaywrightError(err);
    expect(out).toBe('[pid=12][err] cannot open display');
  });
  it('is empty without a call log', () => {
    expect(browserOutputFromPlaywrightError(new Error('x'))).toBe('');
  });
});

describe('killChildProcesses', () => {
  it('posix: pgrep -P then SIGKILL each child', () => {
    const exec = vi.fn(() => '101\n102\n');
    const kill = vi.fn();
    expect(killChildProcesses(7, { platform: 'linux', exec, kill })).toEqual([101, 102]);
    expect(exec.mock.calls[0].slice(0, 2)).toEqual(['pgrep', ['-P', '7']]);
    expect(kill).toHaveBeenCalledWith(101, 'SIGKILL');
    expect(kill).toHaveBeenCalledWith(102, 'SIGKILL');
  });

  it('posix: no match (pgrep throws) -> []', () => {
    const exec = vi.fn(() => { throw new Error('exit 1'); });
    expect(killChildProcesses(7, { platform: 'darwin', exec, kill: vi.fn() })).toEqual([]);
  });

  it('win32: single powershell call enumerates + tree-kills; no pgrep, no extra spawns', () => {
    const exec = vi.fn((cmd) => (cmd === 'powershell' ? '4242\r\n4343\r\n' : ''));
    const kill = vi.fn();
    expect(killChildProcesses(7, { platform: 'win32', exec, kill })).toEqual([4242, 4343]);
    expect(exec.mock.calls.map((c) => c[0])).toEqual(['powershell']);
    const script = exec.mock.calls[0][1].at(-1);
    expect(script).toContain('ParentProcessId=7');
    expect(script).toContain('taskkill.exe /PID $_.ProcessId /T /F');
    expect(kill).not.toHaveBeenCalled();
  });

  it('win32: falls back to wmic + taskkill when powershell fails', () => {
    const exec = vi.fn((cmd) => {
      if (cmd === 'powershell') throw new Error('ENOENT');
      if (cmd === 'wmic') return 'ProcessId=555\r\n\r\nProcessId=556\r\n';
      return '';
    });
    expect(killChildProcesses(7, { platform: 'win32', exec, kill: vi.fn() })).toEqual([555, 556]);
    expect(exec).toHaveBeenCalledWith('taskkill', ['/PID', '555', '/T', '/F'], expect.any(Object));
  });

  it('win32: wmic path, taskkill failure falls back to process.kill; never throws', () => {
    const exec = vi.fn((cmd) => {
      if (cmd === 'wmic') return 'ProcessId=900\r\n';
      throw new Error('failed');
    });
    const kill = vi.fn();
    expect(killChildProcesses(7, { platform: 'win32', exec, kill })).toEqual([900]);
    expect(kill).toHaveBeenCalledWith(900, 'SIGKILL');
  });

  it('win32: both lookups fail -> []', () => {
    const exec = vi.fn(() => { throw new Error('nope'); });
    expect(killChildProcesses(7, { platform: 'win32', exec, kill: vi.fn() })).toEqual([]);
  });
});
