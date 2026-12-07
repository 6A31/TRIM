const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { initAILog, getAILogPath, logAIEvent, describeError, isRetryableAIError, MAX_LOG_BYTES } = require('../src/main/aiLog');

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-ailog-test-')); initAILog(dir); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('aiLog', () => {
  it('appends one JSON line per event', () => {
    logAIEvent('query_error', { model: 'gemini-4-hydrogen', error: describeError(Object.assign(new Error('boom'), { status: 503 })) });
    const lines = fs.readFileSync(getAILogPath(), 'utf-8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    assert.equal(last.kind, 'query_error');
    assert.equal(last.model, 'gemini-4-hydrogen');
    assert.deepEqual(last.error, { name: 'Error', message: 'boom', status: 503 });
    assert.match(last.time, /^\d{4}-\d\d-\d\dT/);
  });

  it('stays under the size cap', () => {
    const big = 'x'.repeat(10000);
    for (let i = 0; i < 150; i++) logAIEvent('filler', { big });
    assert.ok(fs.statSync(getAILogPath()).size <= MAX_LOG_BYTES);
    // Every remaining line is still valid JSON
    for (const line of fs.readFileSync(getAILogPath(), 'utf-8').trim().split('\n')) JSON.parse(line);
  });

  it('recognises retryable errors', () => {
    assert.equal(isRetryableAIError(new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand."}}')), true);
    assert.equal(isRetryableAIError(Object.assign(new Error('x'), { status: 429 })), true);
    assert.equal(isRetryableAIError(new Error('API key not valid')), false);
  });
});
