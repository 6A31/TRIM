const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  replaceFirstLiteral, snapshotPath, restoreChange, readTextPreview, MAX_SNAPSHOT_BYTES,
} = require('../src/main/aiFileTools');

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-aifile-test-')); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('replaceFirstLiteral', () => {
  it('keeps $ sequences in the new text literally', () => {
    for (const n of ['echo $$ > pid', '$$x^2$$', 'keep $& here', "a $` b $' c", '$1']) {
      assert.equal(replaceFirstLiteral('x = 1;', 'x = 1', n), `${n};`);
    }
  });

  it('replaces only the first occurrence', () => {
    assert.equal(replaceFirstLiteral('a a a', 'a', 'b'), 'b a a');
  });

  it('returns null when the text is missing', () => {
    assert.equal(replaceFirstLiteral('abc', 'zzz', 'y'), null);
  });
});

describe('snapshotPath + restoreChange', () => {
  it('restores binary files byte-for-byte', () => {
    const p = path.join(dir, 'img.bin');
    const orig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xd8, 0x00, 0x80]);
    fs.writeFileSync(p, orig);
    const snap = snapshotPath(p);
    fs.writeFileSync(p, 'overwritten by the agent');
    restoreChange({ tool: 'write_file', path: p, ...snap });
    assert.ok(fs.readFileSync(p).equals(orig));
  });

  it('restores a deleted file', () => {
    const p = path.join(dir, 'notes.txt');
    fs.writeFileSync(p, 'hello');
    const snap = snapshotPath(p);
    fs.unlinkSync(p);
    restoreChange({ tool: 'delete_file', path: p, ...snap });
    assert.equal(fs.readFileSync(p, 'utf-8'), 'hello');
  });

  it('removes a file the agent created', () => {
    const p = path.join(dir, 'new.txt');
    const snap = snapshotPath(p);
    assert.equal(snap.existed, false);
    fs.writeFileSync(p, 'created');
    restoreChange({ tool: 'write_file', path: p, ...snap });
    assert.equal(fs.existsSync(p), false);
  });

  it('reports deleted folders as not restorable instead of claiming success', () => {
    const d = path.join(dir, 'folder');
    fs.mkdirSync(d);
    const snap = snapshotPath(d);
    assert.equal(snap.restorable, false);
    assert.throws(() => restoreChange({ tool: 'delete_file', path: d, ...snap }), /Recycle Bin/);
  });

  it('does not snapshot files over the size cap', () => {
    const p = path.join(dir, 'big.bin');
    fs.writeFileSync(p, Buffer.alloc(MAX_SNAPSHOT_BYTES + 1));
    const snap = snapshotPath(p);
    assert.equal(snap.restorable, false);
    assert.equal(snap.before, null);
  });
});

describe('readTextPreview', () => {
  it('reads small text files fully', () => {
    const p = path.join(dir, 'a.txt');
    fs.writeFileSync(p, 'line one\nline two');
    assert.deepEqual(readTextPreview(p), { text: 'line one\nline two', truncated: false, binary: false });
  });

  it('caps large files without reading them whole', () => {
    const p = path.join(dir, 'big.log');
    fs.writeFileSync(p, 'x'.repeat(2 * 1024 * 1024));
    const r = readTextPreview(p, 50000);
    assert.equal(r.text.length, 50000);
    assert.equal(r.truncated, true);
  });

  it('flags binary files', () => {
    const p = path.join(dir, 'app.exe');
    fs.writeFileSync(p, Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]));
    assert.equal(readTextPreview(p).binary, true);
  });

  it('decodes UTF-16 and UTF-8 files with a byte-order mark', () => {
    const le = path.join(dir, 'ps-out.txt');
    fs.writeFileSync(le, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello', 'utf16le')]));
    assert.deepEqual(readTextPreview(le), { text: 'hello', truncated: false, binary: false });

    const be = path.join(dir, 'be.txt');
    fs.writeFileSync(be, Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('hi', 'utf16le').swap16()]));
    assert.equal(readTextPreview(be).text, 'hi');

    const u8 = path.join(dir, 'bom8.txt');
    fs.writeFileSync(u8, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('grüezi')]));
    assert.equal(readTextPreview(u8).text, 'grüezi');
  });

  it('handles empty files', () => {
    const p = path.join(dir, 'empty.txt');
    fs.writeFileSync(p, '');
    assert.deepEqual(readTextPreview(p), { text: '', truncated: false, binary: false });
  });
});
