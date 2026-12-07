const fs = require('fs');
const path = require('path');

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

// Turn any name a stranger sends us into one safe path segment on every OS.
function safeSegment(name, fallback = 'file') {
  let s = String(name ?? '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .replace(/^\.+/, '_')
    .trim();
  if (!s) s = fallback;
  if (RESERVED.test(s)) s = '_' + s;
  if (s.length > 120) {
    const ext = path.extname(s).slice(0, 12);
    s = s.slice(0, 120 - ext.length) + ext;
  }
  return s;
}

// "a/b/c.txt" from a peer -> ['a','b','c.txt'], each segment made safe. Rejects traversal.
function safeRelPath(rel) {
  const parts = String(rel ?? '').split(/[\\/]+/).filter((p) => p && p !== '.');
  if (!parts.length || parts.some((p) => p === '..')) return null;
  if (parts.length > 32) return null;
  return parts.map((p) => safeSegment(p));
}

// Create a brand-new empty file at dir/name (adding " (1)", " (2)"... if taken). Race-free.
async function reserveFile(dir, name) {
  await fs.promises.mkdir(dir, { recursive: true });
  const ext = path.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  for (let n = 0; n < 10000; n++) {
    const candidate = path.join(dir, n === 0 ? name : `${base} (${n})${ext}`);
    try {
      const fh = await fs.promises.open(candidate, 'wx');
      await fh.close();
      return candidate;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw new Error('Could not find a free file name');
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

// Expand a mix of files and folders into [{ abs, rel, size }]. Folders keep their structure.
async function expandPaths(paths, { limit = 20000 } = {}) {
  const out = [];
  async function walk(abs, relParts) {
    if (out.length >= limit) return;
    const st = await fs.promises.lstat(abs);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      const names = await fs.promises.readdir(abs);
      for (const n of names) await walk(path.join(abs, n), [...relParts, n]);
    } else if (st.isFile()) {
      out.push({ abs, rel: relParts.join('/'), size: st.size });
    }
  }
  for (const p of paths) {
    await walk(p, [path.basename(p)]);
  }
  return out;
}

module.exports = { safeSegment, safeRelPath, reserveFile, formatSize, expandPaths };
