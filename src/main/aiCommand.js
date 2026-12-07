// Shell command runner for the AI agent's run_command tool (no Electron imports, so it can be unit-tested).
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_TIMEOUT_MS = 60 * 1000;
const MAX_TIMEOUT_MS = 10 * 60 * 1000;
/** Output kept per stream for the model and the chat (head + tail when longer). */
const MAX_OUTPUT_CHARS = 20000;

function shellLabel(platform = process.platform) {
  return platform === 'win32' ? 'PowerShell' : 'Shell';
}

function clampTimeout(seconds) {
  const ms = Number(seconds) > 0 ? Math.round(Number(seconds) * 1000) : DEFAULT_TIMEOUT_MS;
  return Math.min(ms, MAX_TIMEOUT_MS);
}

/** Keep the start and the end of long output; errors usually show up at the end. */
function truncateMiddle(text, max = MAX_OUTPUT_CHARS) {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  const dropped = text.length - 2 * half;
  return `${text.slice(0, half)}\n... [${dropped.toLocaleString('en-US')} characters omitted] ...\n${text.slice(-half)}`;
}

/** Kill a process and everything it started (taskkill /T on Windows, the process group elsewhere). */
function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
  }
}

function windowsEnv(baseEnv) {
  // Started from PowerShell 7, PSModulePath points at PS7 modules that Windows PowerShell 5.1
  // can't load; without it 5.1 rebuilds its own default (including the user's module folder).
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'psmodulepath') delete env[key];
  }
  return env;
}

/**
 * Run `command` in PowerShell (Windows) or /bin/sh (elsewhere).
 * Resolves { exit_code, stdout, stderr, timed_out, aborted }; never rejects for a failing command.
 */
function runCommand(command, { cwd, timeoutSeconds, signal, env = process.env, platform = process.platform } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      resolve({ exit_code: null, stdout: '', stderr: '', timed_out: false, aborted: true });
      return;
    }

    let file;
    let args;
    let childEnv = env;
    let tmpDir = null;
    if (platform === 'win32') {
      // A temp .ps1 run with -File avoids every command-line quoting problem.
      // UTF-8 with BOM so Windows PowerShell 5.1 reads non-ASCII characters correctly.
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-cmd-'));
      const scriptPath = path.join(tmpDir, 'command.ps1');
      // One line, so PowerShell's error line numbers are only off by one from the command's
      const prologue = "$ProgressPreference = 'SilentlyContinue'; "
        + 'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}; '
        + '$OutputEncoding = [System.Text.Encoding]::UTF8\r\n';
      fs.writeFileSync(scriptPath, '﻿' + prologue + command, 'utf-8');
      file = 'powershell.exe';
      args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath];
      childEnv = windowsEnv(env);
    } else {
      file = '/bin/sh';
      args = ['-c', command];
    }

    const cleanup = () => {
      if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
    };

    let child;
    try {
      child = spawn(file, args, {
        cwd: cwd || os.homedir(),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: platform !== 'win32', // own process group so killTree reaches children
      });
    } catch (err) {
      cleanup();
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    // Hard cap on what we buffer so a runaway command can't exhaust memory
    const HARD_CAP = 5 * 1024 * 1024;
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', (d) => { if (stdout.length < HARD_CAP) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < HARD_CAP) stderr += d; });

    let timedOut = false;
    let aborted = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, clampTimeout(timeoutSeconds));
    const onAbort = () => { aborted = true; killTree(child); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    let done = false;
    const finish = (exitCode, spawnError) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      cleanup();
      if (spawnError) { reject(spawnError); return; }
      resolve({
        exit_code: timedOut || aborted ? null : exitCode,
        stdout: truncateMiddle(stdout.replace(/\r\n/g, '\n').trimEnd()),
        stderr: truncateMiddle(stderr.replace(/\r\n/g, '\n').trimEnd()),
        timed_out: timedOut,
        aborted,
      });
    };
    child.on('error', (err) => finish(null, err));
    // 'close' waits for every process holding our output pipes, including apps the command
    // launched (e.g. `start /b app.exe`). Finish shortly after the shell itself exits instead,
    // so launching an app neither hangs the agent nor gets the app killed at the timeout.
    child.on('exit', (code) => {
      setTimeout(() => {
        try { child.stdout.destroy(); child.stderr.destroy(); } catch {}
        finish(code, null);
      }, 250);
    });
    child.on('close', (code) => finish(code, null));
  });
}

module.exports = {
  runCommand,
  shellLabel,
  clampTimeout,
  truncateMiddle,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
};
