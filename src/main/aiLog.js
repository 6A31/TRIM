// Small append-only log of AI failures (one JSON object per line), so problems can be
// diagnosed after the fact. Never stores prompts or answers, only what went wrong.
const fs = require('fs');
const path = require('path');

const MAX_LOG_BYTES = 1024 * 1024;

let logDir = null;

function initAILog(dir) {
  logDir = dir;
}

function getAILogPath() {
  return logDir ? path.join(logDir, 'ai.log') : null;
}

/** Keep the newest half when the log grows past the cap. */
function trimIfLarge(file) {
  try {
    const { size } = fs.statSync(file);
    if (size <= MAX_LOG_BYTES) return;
    const text = fs.readFileSync(file, 'utf-8');
    const tail = text.slice(Math.floor(text.length / 2));
    fs.writeFileSync(file, tail.slice(tail.indexOf('\n') + 1), 'utf-8');
  } catch { /* logging must never break the app */ }
}

/** Describe an error from @google/genai (or anything else) without losing the API's details. */
function describeError(err) {
  if (!err) return {};
  const out = { name: err.name, message: String(err.message || err).slice(0, 2000) };
  if (err.status !== undefined) out.status = err.status;
  if (err.code !== undefined) out.code = err.code;
  return out;
}

function logAIEvent(kind, details = {}) {
  const file = getAILogPath();
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), kind, ...details }) + '\n', 'utf-8');
    trimIfLarge(file);
  } catch { /* logging must never break the app */ }
}

/** True for "try again later" errors: overloaded (503), rate limited (429), unavailable. */
function isRetryableAIError(err) {
  const text = `${err && err.status} ${err && err.message}`;
  return /\b(503|429)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|high demand/i.test(text);
}

module.exports = { initAILog, getAILogPath, logAIEvent, describeError, isRetryableAIError, MAX_LOG_BYTES };
