// Auto DJ — song analysis and set ordering.
// Pure functions (chorus finding, key math, ordering) plus the two outside lookups:
//   - LRCLIB (lrclib.net): free, time-stamped lyrics. Repeated lyric blocks = the chorus.
//   - ReccoBeats (reccobeats.com): free tempo / key / energy data keyed by Spotify track id.
// Neither service touches Spotify's audio; they work from their own data.
(function (root) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- Lyrics -> chorus ----------
  function parseLrc(lrc) {
    const out = [];
    for (const raw of (lrc || '').split('\n')) {
      const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
      const text = raw.replace(/\[[^\]]*\]/g, '').trim();
      for (const m of stamps) out.push({ t: Math.round((+m[1] * 60 + +m[2]) * 1000), text });
    }
    return out.sort((a, b) => a.t - b.t).filter((l) => l.text);
  }
  const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();

  // Finds the chorus: the longest block of consecutive lyric lines that repeats.
  // Returns { start, end, lineTimes, method } in ms, or null.
  function findChorus(lines, durationMs) {
    if (!lines || lines.length < 6) return null;
    const n = lines.map((l) => norm(l.text));
    const lineEnd = (i) => (i + 1 < lines.length ? lines[i + 1].t : Math.min(lines[i].t + 4000, durationMs));
    let best = null;
    for (let k = 6; k >= 2 && !best; k--) {
      const seen = new Map();
      for (let i = 0; i + k <= n.length; i++) {
        const key = n.slice(i, i + k).join('|');
        if (key.replace(/\|/g, '').length < 12) continue;          // skip "oh|oh" style filler
        if (!seen.has(key)) seen.set(key, []);
        const hits = seen.get(key);
        if (!hits.length || i >= hits[hits.length - 1] + k) hits.push(i);   // non-overlapping
      }
      for (const hits of seen.values()) {
        if (hits.length < 2) continue;
        // Prefer: more repeats, then the earliest first appearance that isn't the intro.
        const first = hits.find((i) => lines[i].t >= 15000) ?? hits[0];
        const score = hits.length * 10 - lines[first].t / 60000;
        if (!best || score > best.score) best = { score, first, k, hits };
      }
    }
    if (best) {
      // Grow the block forward while the lines after the first and second copies keep matching.
      let k = best.k;
      const [a, b] = best.hits;
      if (b !== undefined) while (a + k < b && b + k < n.length && n[a + k] === n[b + k]) k++;
      const i = best.first;
      return { start: lines[i].t, end: lineEnd(Math.min(i + k - 1, lines.length - 1)), lineTimes: lines.map((l) => l.t), method: 'lyrics' };
    }
    // Fallback: a single hook line that shows up 3+ times.
    const count = new Map();
    n.forEach((s) => s.length > 6 && count.set(s, (count.get(s) || 0) + 1));
    const hook = [...count.entries()].filter(([, c]) => c >= 3).sort((x, y) => y[1] - x[1])[0];
    if (hook) {
      const i = n.findIndex((s, j) => s === hook[0] && lines[j].t >= 15000);
      if (i >= 0) return { start: lines[i].t, end: lineEnd(i), lineTimes: lines.map((l) => l.t), method: 'lyrics (hook line)' };
    }
    return null;
  }

  const cleanTitle = (s) => s.replace(/\s*[-–(\[].*?(remaster|feat\.?|ft\.|with |version|edit|mix|live|mono|stereo).*$/i, '').trim() || s;

  // LRCLIB asks browser clients to stay under ~45 requests a minute and go one at a time.
  let lrclibNext = 0, lrclibChain = Promise.resolve();
  function lrclib(url) {
    const run = lrclibChain.then(async () => {
      const wait = lrclibNext - Date.now();
      if (wait > 0) await sleep(wait);
      lrclibNext = Date.now() + 1400;
      // No custom headers: they would force a CORS preflight. Browsers get LRCLIB's generic rate tier.
      let res = await fetch(url);
      if (res.status === 429) {
        const ra = +(res.headers.get('Retry-After') || 10);
        lrclibNext = Date.now() + ra * 1000;
        await sleep(ra * 1000);
        res = await fetch(url);
      }
      return res;
    });
    lrclibChain = run.catch(() => {});
    return run;
  }

  async function fetchLyrics(track) {
    const artist = track.artists?.[0] || track.artist.split(',')[0];
    const q = new URLSearchParams({ track_name: cleanTitle(track.name), artist_name: artist, duration: Math.round(track.duration / 1000) });
    if (track.album) q.set('album_name', track.album);
    const res = await lrclib('https://lrclib.net/api/get?' + q);
    if (res.ok) { const d = await res.json(); if (d.syncedLyrics) return d.syncedLyrics; if (d.instrumental) return null; }
    // Second try: search, and take the closest duration that has timed lyrics.
    const s = await lrclib('https://lrclib.net/api/search?' + new URLSearchParams({ track_name: cleanTitle(track.name), artist_name: artist }));
    if (!s.ok) return null;
    const list = (await s.json()).filter((r) => r.syncedLyrics && Math.abs(r.duration * 1000 - track.duration) < 6000);
    list.sort((x, y) => Math.abs(x.duration * 1000 - track.duration) - Math.abs(y.duration * 1000 - track.duration));
    return list[0]?.syncedLyrics || null;
  }

  // ---------- Tempo / key / energy ----------
  async function fetchFeatures(trackId) {
    const res = await fetch('https://api.reccobeats.com/v1/audio-features?ids=' + encodeURIComponent(trackId), { headers: { Accept: 'application/json' } });
    if (res.status === 429) { await sleep(3000); return fetchFeatures(trackId); }
    if (!res.ok) return null;
    const f = (await res.json())?.content?.[0];
    if (!f || typeof f.tempo !== 'number') return null;
    return { tempo: f.tempo, key: f.key, mode: f.mode, energy: f.energy, danceability: f.danceability, valence: f.valence };
  }

  // ---------- Key math (Camelot wheel) ----------
  // Pitch class 0=C … 11=B. Major keys are "B" on the wheel, minor keys "A".
  const MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
  const MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];
  function camelot(key, mode) {
    if (key == null || key < 0 || key > 11) return null;
    return { num: (mode === 1 ? MAJOR : MINOR)[key], letter: mode === 1 ? 'B' : 'A' };
  }
  const camelotLabel = (c) => (c ? c.num + c.letter : '?');
  // 0 = same key, 1 = a perfect neighbour (±1 on the wheel or relative major/minor), higher = clash.
  function keyDistance(a, b) {
    if (!a || !b) return 1.5;
    const d = Math.min(Math.abs(a.num - b.num), 12 - Math.abs(a.num - b.num));
    if (a.letter === b.letter) return d === 0 ? 0 : d === 1 ? 1 : d === 2 ? 2.5 : 4;
    return d === 0 ? 1 : d === 1 ? 2.5 : 4;
  }
  // Tempo gap as a fraction, treating half/double time as close (90 BPM pairs well with 180).
  function tempoGap(a, b) {
    if (!a || !b) return 0.08;
    return Math.min(Math.abs(a - b), Math.abs(a - 2 * b), Math.abs(2 * a - b)) / Math.max(a, b);
  }

  // ---------- Set ordering ----------
  // Energy shape of the set: start mid-low, build to a peak around 70%, ease off at the end.
  const targetEnergy = (x) => (x < 0.7 ? 0.45 + 0.45 * (x / 0.7) : 0.9 - 0.3 * ((x - 0.7) / 0.3));
  function transitionCost(a, b) {
    const fa = a.features, fb = b.features;
    const key = keyDistance(fa && camelot(fa.key, fa.mode), fb && camelot(fb.key, fb.mode));
    const tempo = tempoGap(fa?.tempo, fb?.tempo);
    const energyJump = fa && fb ? Math.abs(fa.energy - fb.energy) : 0.15;
    const moodJump = fa && fb ? Math.abs((fa.valence ?? 0.5) - (fb.valence ?? 0.5)) + Math.abs((fa.danceability ?? 0.5) - (fb.danceability ?? 0.5)) : 0.3;
    return key * 1.0 + tempo * 12 + energyJump * 3 + moodJump * 1.5;
  }
  function setCost(order, tracks) {
    let c = 0;
    for (let i = 0; i < order.length; i++) {
      const t = tracks[order[i]];
      const e = t.features?.energy;
      if (e != null) c += Math.abs(e - targetEnergy(order.length > 1 ? i / (order.length - 1) : 0)) * 4;
      if (i) c += transitionCost(tracks[order[i - 1]], t);
    }
    return c;
  }
  // Greedy chain from the best opener, then 2-opt clean-up (reverse a stretch if that lowers the total).
  // Songs without data keep their place in a second group at the end, in playlist order.
  function orderSet(tracks) {
    const known = tracks.map((_, i) => i).filter((i) => tracks[i].features);
    const unknown = tracks.map((_, i) => i).filter((i) => !tracks[i].features);
    if (known.length < 3) return { order: tracks.map((_, i) => i), cost: null };
    const left = new Set(known);
    const opener = known.reduce((b, i) => (Math.abs(tracks[i].features.energy - targetEnergy(0)) < Math.abs(tracks[b].features.energy - targetEnergy(0)) ? i : b));
    const order = [opener]; left.delete(opener);
    while (left.size) {
      const x = order.length / Math.max(1, known.length - 1);
      const prev = tracks[order[order.length - 1]];
      let best = null, bestC = Infinity;
      for (const i of left) {
        const c = transitionCost(prev, tracks[i]) + Math.abs(tracks[i].features.energy - targetEnergy(x)) * 4;
        if (c < bestC) { bestC = c; best = i; }
      }
      order.push(best); left.delete(best);
    }
    let cost = setCost(order, tracks);
    const deadline = Date.now() + 1500;                      // keep the page responsive on big playlists
    for (let improved = true; improved && Date.now() < deadline;) {
      improved = false;
      for (let i = 0; i < order.length - 1 && Date.now() < deadline; i++) {
        for (let j = i + 1; j < order.length; j++) {
          const cand = order.slice(0, i).concat(order.slice(i, j + 1).reverse(), order.slice(j + 1));
          const c = setCost(cand, tracks);
          if (c < cost - 1e-9) { order.splice(0, order.length, ...cand); cost = c; improved = true; }
        }
      }
    }
    return { order: order.concat(unknown), cost };
  }

  // ---------- Transitions ----------
  // Picks how to leave song A and enter song B, timed in beats of A's tempo.
  //   blend: keys and tempos match -> long, smooth fade (8 beats out, 4 in)
  //   fade:  okay match            -> 4 beats out, 2 in
  //   drop:  B is much more energetic -> quick 2-beat fade out, B comes in almost at full volume
  //   cut:   clashing keys/tempos  -> 1 beat out, fast in (a clean cut beats a muddy fade)
  function planTransition(a, b, maxFadeMs) {
    const fa = a?.features, fb = b?.features;
    const beat = fa?.tempo ? 60000 / fa.tempo : 500;
    const cost = a && b ? transitionCost(a, b) : 3;
    let style, out, inn;
    if (fa && fb && fb.energy - fa.energy > 0.25) { style = 'drop'; out = 2 * beat; inn = 250; }
    else if (cost < 2) { style = 'blend'; out = 8 * beat; inn = 4 * beat; }
    else if (cost < 4.5) { style = 'fade'; out = 4 * beat; inn = 2 * beat; }
    else { style = 'cut'; out = beat; inn = 400; }
    return { style, fadeOut: Math.min(out, maxFadeMs), fadeIn: Math.min(inn, maxFadeMs), beat };
  }

  // Clip end on the musical grid: whole 8-bar phrases counted from the chorus start
  // (pop and dance music is built in 8-bar phrases, so this lands on a section change).
  function phraseEnd(anchorMs, tempo, clipMs, durationMs) {
    if (!tempo) return null;
    const phrase = (60000 / tempo) * 4 * 8;
    const n = Math.max(1, Math.round(clipMs / phrase));
    return Math.min(anchorMs + n * phrase, durationMs);
  }

  // Snap a time to the nearest lyric line start within ±window, so fades land between phrases.
  function snapToLine(ms, lineTimes, windowMs = 8000) {
    if (!lineTimes?.length) return ms;
    let best = ms, bd = windowMs;
    for (const t of lineTimes) { const d = Math.abs(t - ms); if (d <= bd) { bd = d; best = t; } }
    return best;
  }

  // ---------- Scan one track (with cache) ----------
  const CACHE_VERSION = 1;
  async function analyzeTrack(track, cache) {
    const hit = cache.get('dj.an.' + track.id);
    if (hit && hit.v === CACHE_VERSION) return hit;
    let failed = false;
    const [lrc, features] = await Promise.all([
      fetchLyrics(track).catch(() => { failed = true; return null; }),
      fetchFeatures(track.id).catch(() => { failed = true; return null; }),
    ]);
    const chorus = lrc ? findChorus(parseLrc(lrc), track.duration) : null;
    const result = { v: CACHE_VERSION, chorus, features, lyricsFound: !!lrc };
    if (!failed) cache.set('dj.an.' + track.id, result);        // don't remember network errors
    return result;
  }

  const api = { parseLrc, findChorus, camelot, camelotLabel, keyDistance, tempoGap, targetEnergy, transitionCost, setCost, orderSet, snapToLine, planTransition, phraseEnd, analyzeTrack, fetchLyrics, fetchFeatures, cleanTitle };
  if (typeof module !== 'undefined') module.exports = api; else root.DJAnalyze = api;
})(typeof window !== 'undefined' ? window : globalThis);
