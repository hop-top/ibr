/**
 * `judge-e2e` script: argument handling, result-file matching, report
 * files, exit code, and --validate score averaging. The LLM judge and the
 * fixture loader are stubbed; the report generator is real.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const judgeFixtureExtraction = vi.fn();
const loadAllFixtures = vi.fn();
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

vi.mock('../../../src/judge/QualityJudge.js', () => ({ judgeFixtureExtraction }));
vi.mock('../fixtures/fixture-loader.js', () => ({ loadAllFixtures }));
vi.mock('../../../src/utils/logger.js', () => ({ default: logger }));

const FIXTURES = [
  { name: 'alpha', filePath: '/fx/alpha.yaml', category: 'extract' },
  { name: 'beta', filePath: '/fx/beta.yaml', category: 'extract' },
];

function judged(entry, score) {
  return {
    fixtureFile: entry.filePath,
    fixtureName: entry.name,
    fixtureCategory: entry.category,
    score,
    status: score === null ? 'skipped' : 'pass',
  };
}

let tmpDir;
let savedArgv;
let stdout;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibr-judge-e2e-'));
  savedArgv = process.argv;
  judgeFixtureExtraction.mockReset();
  loadAllFixtures.mockReset().mockResolvedValue(FIXTURES);
  for (const fn of Object.values(logger)) fn.mockClear();
  stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  process.argv = savedArgv;
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Import the script with argv and resolve with its process.exit code. */
async function runScript(args) {
  process.argv = ['node', 'judge-e2e.js', ...args];
  const exited = new Promise((resolve) => {
    vi.spyOn(process, 'exit').mockImplementation((code) => { resolve(code); });
  });
  await import('../../../src/commands/judge-e2e.js');
  return exited;
}

function writeResult(name, data) {
  fs.writeFileSync(path.join(tmpDir, name), JSON.stringify(data));
}

describe('judge-e2e', () => {
  it('passes each fixture its matching result file and writes json + markdown reports', async () => {
    writeResult('alpha.json', { fixtureFile: '/fx/alpha.yaml', extracts: { actual: [1] } });
    writeResult('old-quality.json', { fixtureFile: '/fx/beta.yaml' });
    writeResult('notes.txt', 'ignored');
    judgeFixtureExtraction.mockImplementation(async (entry) => judged(entry, 9));

    const code = await runScript(['--output-dir', tmpDir, '--run-id', 'r1']);

    expect(code).toBe(0);
    const [alphaCall, betaCall] = judgeFixtureExtraction.mock.calls;
    expect(alphaCall[1]).toEqual({ fixtureFile: '/fx/alpha.yaml', extracts: { actual: [1] } });
    expect(betaCall[1]).toBeNull();
    expect(alphaCall[2]).toBe(7);

    const report = JSON.parse(fs.readFileSync(path.join(tmpDir, 'r1-quality.json'), 'utf8'));
    expect(report.runId).toBe('r1');
    expect(report.summary).toMatchObject({ passed: 2, failed: 0, meanScore: 9, pipelinePass: true });
    expect(fs.readFileSync(path.join(tmpDir, 'r1-summary.md'), 'utf8')).toContain('r1');
    expect(stdout.mock.calls.at(-1)[0]).toBe(
      '\nResult: PASS (mean: 9, passed: 2, failed: 0, skipped: 0)'
    );
  });

  it('exits 1 when the mean score is below --threshold', async () => {
    judgeFixtureExtraction.mockImplementation(async (entry) => judged(entry, 6));

    const code = await runScript(['--output-dir', tmpDir, '--run-id', 'r2', '--threshold', '8']);

    expect(code).toBe(1);
    expect(judgeFixtureExtraction.mock.calls[0][2]).toBe(8);
    const report = JSON.parse(fs.readFileSync(path.join(tmpDir, 'r2-quality.json'), 'utf8'));
    expect(report.summary).toMatchObject({ threshold: 8, failed: 2, pipelinePass: false });
  });

  it('falls back to threshold 7 for a non-numeric --threshold', async () => {
    judgeFixtureExtraction.mockImplementation(async (entry) => judged(entry, 7));
    const code = await runScript(['--output-dir', tmpDir, '--run-id', 'r3', '--threshold', 'high']);
    expect(code).toBe(0);
    expect(judgeFixtureExtraction.mock.calls[0][2]).toBe(7);
  });

  it('derives a timestamped run id when result files exist and none is given', async () => {
    writeResult('alpha.json', { fixtureFile: '/fx/alpha.yaml' });
    judgeFixtureExtraction.mockImplementation(async (entry) => judged(entry, 8));

    await runScript(['--output-dir', tmpDir]);

    const reports = fs.readdirSync(tmpDir).filter(f => f.endsWith('-quality.json'));
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatch(/^run-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-quality\.json$/);
  });

  it('uses run-<epoch ms> when there are no result files to date the run', async () => {
    judgeFixtureExtraction.mockImplementation(async (entry) => judged(entry, 8));
    await runScript(['--output-dir', tmpDir]);
    const reports = fs.readdirSync(tmpDir).filter(f => f.endsWith('-quality.json'));
    expect(reports[0]).toMatch(/^run-\d{13}-quality\.json$/);
  });

  it('creates a missing output dir', async () => {
    const nested = path.join(tmpDir, 'a', 'b');
    judgeFixtureExtraction.mockImplementation(async (entry) => judged(entry, 8));
    await runScript(['--output-dir', nested, '--run-id', 'r4']);
    expect(fs.existsSync(path.join(nested, 'r4-quality.json'))).toBe(true);
  });

  it('--validate judges three times and averages each fixture score', async () => {
    const alphaScores = [6, 7, 8];
    const betaScores = [9, 9, 9];
    judgeFixtureExtraction.mockImplementation(async (entry) => (
      judged(entry, entry.name === 'alpha' ? alphaScores.shift() : betaScores.shift())
    ));

    const code = await runScript(['--output-dir', tmpDir, '--run-id', 'v1', '--validate']);

    expect(code).toBe(0);
    expect(judgeFixtureExtraction).toHaveBeenCalledTimes(6);
    const report = JSON.parse(fs.readFileSync(path.join(tmpDir, 'v1-quality.json'), 'utf8'));
    expect(report.results.map(r => [r.fixtureName, r.score, r.status])).toEqual([
      ['alpha', 7, 'pass'],
      ['beta', 9, 'pass'],
    ]);
    // alpha variance = 2/3 > 0.5 → warned; beta is stable.
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][1]).toMatchObject({ fixture: 'alpha', scores: [6, 7, 8], variance: 0.67 });
  });

  it('--validate marks an averaged score below threshold as fail', async () => {
    const scores = [7, 6, 6];
    judgeFixtureExtraction.mockImplementation(async (entry) => (
      judged(entry, entry.name === 'alpha' ? scores.shift() : 8)
    ));

    await runScript(['--output-dir', tmpDir, '--run-id', 'v2', '--validate']);

    const report = JSON.parse(fs.readFileSync(path.join(tmpDir, 'v2-quality.json'), 'utf8'));
    expect(report.results[0]).toMatchObject({ fixtureName: 'alpha', score: 6.3, status: 'fail' });
  });

  it('--validate keeps the first result when fewer than two runs were scored', async () => {
    judgeFixtureExtraction.mockImplementation(async (entry) => judged(entry, null));

    await runScript(['--output-dir', tmpDir, '--run-id', 'v3', '--validate']);

    const report = JSON.parse(fs.readFileSync(path.join(tmpDir, 'v3-quality.json'), 'utf8'));
    expect(report.results.map(r => r.status)).toEqual(['skipped', 'skipped']);
    expect(report.summary.pipelinePass).toBe(true);
  });

  it('logs and exits 1 when judging throws', async () => {
    judgeFixtureExtraction.mockRejectedValue(new Error('provider down'));

    const code = await runScript(['--output-dir', tmpDir, '--run-id', 'e1']);

    expect(code).toBe(1);
    expect(logger.error).toHaveBeenCalledWith('judge-e2e failed', { error: 'provider down' });
    expect(fs.existsSync(path.join(tmpDir, 'e1-quality.json'))).toBe(false);
  });
});
