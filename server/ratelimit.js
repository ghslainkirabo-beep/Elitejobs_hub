// Per-identity request limiter: a flood from one device or account is answered
// with 429 instead of doing the work; normal use — even a full room-load burst —
// stays far below the cap. Sliding window, pruned as it goes, no timers.
module.exports = function makeLimit({ windowMs = 60000, max = 600, now = Date.now } = {}) {
  const hits = new Map(); // key -> [timestamps inside the window]
  let lastPrune = 0;
  function check(key) {
    const t = now();
    if (t - lastPrune > windowMs) {
      for (const [k, arr] of hits) if (!arr.length || t - arr[arr.length - 1] > windowMs) hits.delete(k);
      lastPrune = t;
    }
    let arr = hits.get(key);
    if (!arr) { arr = []; hits.set(key, arr); }
    while (arr.length && t - arr[0] > windowMs) arr.shift();
    if (arr.length >= max) return { ok: false, retryAfter: Math.max(1, Math.ceil((arr[0] + windowMs - t) / 1000)) };
    arr.push(t);
    return { ok: true };
  }
  return { check, size: () => hits.size };
};
