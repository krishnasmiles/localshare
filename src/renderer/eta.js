// Speed and time-left from real byte counts. Speed is measured over the last ~6 seconds of
// samples (so it follows the network but doesn't jump), and time-left = bytes left / speed.
(function (root) {
  const WINDOW_MS = 6000;
  const tracks = new Map();

  function update(id, doneBytes, now = Date.now()) {
    let t = tracks.get(id);
    if (!t) { t = { samples: [] }; tracks.set(id, t); }
    const s = t.samples;
    if (s.length && doneBytes < s[s.length - 1].b) s.length = 0; // restarted
    s.push({ t: now, b: doneBytes });
    while (s.length > 2 && now - s[0].t > WINDOW_MS) s.shift();
    if (s.length < 2) return null;
    const dt = (s[s.length - 1].t - s[0].t) / 1000;
    const db = s[s.length - 1].b - s[0].b;
    return dt >= 0.5 && db > 0 ? db / dt : null; // bytes per second
  }

  function clear(id) { tracks.delete(id); }

  function fmtDuration(sec) {
    sec = Math.max(0, Math.ceil(sec));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60), r = sec % 60;
    if (m < 60) return `${m}m ${String(r).padStart(2, '0')}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  }

  function fmtSpeed(bps) {
    return bps >= 1048576 ? `${(bps / 1048576).toFixed(1)} MB/s` : `${Math.max(1, Math.round(bps / 1024))} KB/s`;
  }

  // "12.4 MB/s · 1m 20s left", or "Calculating…" until there is enough data.
  function describe(id, doneBytes, totalBytes, now) {
    const bps = update(id, doneBytes, now);
    if (!bps) return 'Calculating time left…';
    return `${fmtSpeed(bps)} · ${fmtDuration((totalBytes - doneBytes) / bps)} left`;
  }

  const api = { update, clear, fmtDuration, fmtSpeed, describe };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Eta = api;
})(typeof window !== 'undefined' ? window : globalThis);
