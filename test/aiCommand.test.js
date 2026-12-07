const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const { runCommand, truncateMiddle, clampTimeout, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS } = require('../src/main/aiCommand');

const isWin = process.platform === 'win32';
const sleepCmd = isWin ? 'Start-Sleep -Seconds 20' : 'sleep 20';

describe('truncateMiddle / clampTimeout', () => {
  it('keeps short output and shortens long output from the middle', () => {
    assert.equal(truncateMiddle('abc', 10), 'abc');
    const out = truncateMiddle('a'.repeat(50) + 'b'.repeat(50), 20);
    assert.match(out, /^a{10}\n\.\.\. \[80 characters omitted\] \.\.\.\nb{10}$/);
  });

  it('defaults and caps the timeout', () => {
    assert.equal(clampTimeout(undefined), DEFAULT_TIMEOUT_MS);
    assert.equal(clampTimeout(5), 5000);
    assert.equal(clampTimeout(99999), MAX_TIMEOUT_MS);
  });
});

describe('runCommand', { timeout: 60000 }, () => {
  it('runs a command with quotes and non-ASCII text', async () => {
    const cmd = isWin ? 'Write-Output "say ""hi"" grüezi"' : 'echo "say \\"hi\\" grüezi"';
    const r = await runCommand(cmd);
    assert.equal(r.exit_code, 0);
    assert.equal(r.stdout, 'say "hi" grüezi');
  });

  it('runs in the given folder, defaulting to home', async () => {
    const pwd = isWin ? '(Get-Location).Path' : 'pwd';
    assert.equal((await runCommand(pwd)).stdout, os.homedir());
    assert.equal((await runCommand(pwd, { cwd: os.tmpdir() })).stdout.toLowerCase(), os.tmpdir().toLowerCase());
  });

  it('reports exit codes and stderr', async () => {
    assert.equal((await runCommand('exit 3')).exit_code, 3);
    const err = isWin ? 'Write-Error "boom"' : 'echo boom >&2';
    assert.match((await runCommand(err)).stderr, /boom/);
  });

  it('kills the command at the timeout', async () => {
    const t0 = Date.now();
    const r = await runCommand(sleepCmd, { timeoutSeconds: 1 });
    assert.equal(r.timed_out, true);
    assert.equal(r.exit_code, null);
    assert.ok(Date.now() - t0 < 15000);
  });

  it('returns when the shell exits even if a launched program keeps running', { skip: !isWin }, async () => {
    const t0 = Date.now();
    // start /b inherits our output pipes; we must not wait for ping to close them
    const r = await runCommand('cmd /c start /b ping -n 8 127.0.0.1; Write-Output launched', { timeoutSeconds: 30 });
    assert.match(r.stdout, /launched$/);
    assert.equal(r.timed_out, false);
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  });

  it('stops when aborted', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 500);
    const r = await runCommand(sleepCmd, { signal: ac.signal });
    assert.equal(r.aborted, true);
  });
});
