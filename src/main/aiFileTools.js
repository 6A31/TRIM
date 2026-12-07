// Pure file helpers for the AI agent's tools (no Electron imports, so they can be unit-tested).
const fs = require('fs');
const path = require('path');

/** Largest file we keep an in-memory undo snapshot of. */
const MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;

/**
 * Replace the first occurrence of `oldText` literally.
 * (String.prototype.replace would expand `$$`, `$&`, `` $` `` and `$'` in `newText`.)
 */
function replaceFirstLiteral(content, oldText, newText) {
  const i = content.indexOf(oldText);
  if (i === -1) return null;
  return content.slice(0, i) + newText + content.slice(i + oldText.length);
}

/**
 * Capture a path's state before the agent changes it, byte-exact.
 * Returns { existed, isDirectory, before: Buffer|null, restorable }.
 */
function snapshotPath(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { existed: false, isDirectory: false, before: null, restorable: true };
  }
  if (stat.isDirectory()) {
    return { existed: true, isDirectory: true, before: null, restorable: false };
  }
  if (stat.size > MAX_SNAPSHOT_BYTES) {
    return { existed: true, isDirectory: false, before: null, restorable: false };
  }
  try {
    return { existed: true, isDirectory: false, before: fs.readFileSync(filePath), restorable: true };
  } catch {
    return { existed: true, isDirectory: false, before: null, restorable: false };
  }
}

/**
 * Undo one logged change. Throws with a user-facing message when it can't be restored.
 * `change` has { tool, path, existed, isDirectory, before, restorable }.
 */
function restoreChange(change) {
  if (!change.restorable) {
    const reason = change.isDirectory ? 'Folders can\'t be restored automatically' : 'File was too large to snapshot (over 20 MB)';
    throw new Error(change.tool === 'delete_file'
      ? `${reason}; restore it from the Recycle Bin / Trash.`
      : `${reason}, so it can't be restored automatically.`);
  }
  if (!change.existed) {
    // Created by the agent: remove it again (files only, never a folder that appeared since)
    try {
      if (fs.statSync(change.path).isFile()) fs.unlinkSync(change.path);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    return;
  }
  fs.mkdirSync(path.dirname(change.path), { recursive: true });
  fs.writeFileSync(change.path, change.before);
}

/** Bytes we read when inlining a referenced text file (enough for the 50k-char cap). */
const MAX_INLINE_READ_BYTES = 256 * 1024;

/** True if the sample looks like binary data (NUL bytes, as git and grep check). */
function looksBinary(buf) {
  return buf.includes(0);
}

/**
 * Read at most `maxChars` characters of a text file without loading the whole file.
 * Returns { text, truncated, binary }.
 */
function readTextPreview(filePath, maxChars = 50000) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, MAX_INLINE_READ_BYTES));
    const bytesRead = buf.length ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
    let data = buf.subarray(0, bytesRead);
    let text;
    if (data[0] === 0xff && data[1] === 0xfe) {
      // UTF-16LE with BOM (Windows PowerShell's `>` / Out-File, regedit exports)
      data = data.subarray(2, 2 + ((bytesRead - 2) & ~1));
      text = data.toString('utf16le');
    } else if (data[0] === 0xfe && data[1] === 0xff) {
      // UTF-16BE with BOM
      data = Buffer.from(data.subarray(2, 2 + ((bytesRead - 2) & ~1))).swap16();
      text = data.toString('utf16le');
    } else {
      if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) data = data.subarray(3);
      if (looksBinary(data.subarray(0, 8192))) return { text: '', truncated: false, binary: true };
      text = data.toString('utf-8');
    }
    // A multi-byte character cut at the read boundary decodes as U+FFFD; drop it
    if (bytesRead < size) text = text.replace(/�$/, '');
    const truncated = bytesRead < size || text.length > maxChars;
    return { text: text.slice(0, maxChars), truncated, binary: false };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {
  MAX_SNAPSHOT_BYTES,
  replaceFirstLiteral,
  snapshotPath,
  restoreChange,
  readTextPreview,
  looksBinary,
};
