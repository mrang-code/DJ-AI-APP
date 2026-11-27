// Auto DJ — first prototype.
// Signs in with Spotify (OAuth + PKCE, no secret needed), lists your playlists,
// and plays a short "best part" clip of each track with a fade between them.

const SCOPES = [
  'streaming', 'user-read-email', 'user-read-private',            // needed by the Web Playback SDK
  'user-read-playback-state', 'user-modify-playback-state',       // start / seek / volume
  'playlist-read-private', 'playlist-read-collaborative',         // list playlists
].join(' ');
const API = 'https://api.spotify.com/v1';
const REDIRECT_URI = location.origin + location.pathname;
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- small storage helpers (localStorage can throw in private mode) ----------
const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

// ---------- Auth (Authorization Code with PKCE) ----------
function randomString(len = 64) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}
async function sha256b64url(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function startLogin() {
  const clientId = $('clientId').value.trim();
  if (!/^[0-9a-f]{32}$/i.test(clientId)) { $('loginErr').textContent = 'That does not look like a Client ID (it should be 32 letters and numbers).'; return; }
  store.set('dj.clientId', clientId);
  const verifier = randomString(64);
  const state = randomString(16);
  store.set('dj.pkce', { verifier, state });
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, scope: SCOPES, redirect_uri: REDIRECT_URI,
    code_challenge_method: 'S256', code_challenge: await sha256b64url(verifier), state,
  });
  location.href = 'https://accounts.spotify.com/authorize?' + params;
}
async function tokenRequest(body) {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error_description || data.error || 'Token request failed');
  const prev = store.get('dj.token', {});
  const tok = { access: data.access_token, refresh: data.refresh_token || prev.refresh, expires: Date.now() + (data.expires_in - 60) * 1000 };
  store.set('dj.token', tok);
  return tok;
}
async function handleRedirect() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return;
  history.replaceState(null, '', REDIRECT_URI);
  if (q.get('error')) throw new Error('Spotify sign-in was cancelled or refused: ' + q.get('error'));
  const pkce = store.get('dj.pkce');
  if (!pkce || pkce.state !== q.get('state')) throw new Error('Sign-in check failed (state mismatch). Please try again.');
  store.del('dj.pkce');
  await tokenRequest({
    grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT_URI,
    client_id: store.get('dj.clientId'), code_verifier: pkce.verifier,
  });
}
async function getToken() {
  let tok = store.get('dj.token');
  if (!tok) return null;
  if (Date.now() > tok.expires) {
    if (!tok.refresh) return null;
    tok = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tok.refresh, client_id: store.get('dj.clientId') });
  }
  return tok.access;
}
function logout() { store.del('dj.token'); location.reload(); }

// ---------- Web API wrapper ----------
async function api(path, opts = {}) {
  const token = await getToken();
  if (!token) { logout(); throw new Error('Signed out'); }
  const res = await fetch(path.startsWith('http') ? path : API + path, {
    ...opts, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (res.status === 204) return null;
  const text = await res.text();
  const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
  if (!res.ok) {
    const msg = data?.error?.message || res.statusText;
    const err = new Error(`${res.status} ${msg}`);
    err.status = res.status; err.reason = data?.error?.reason;
    throw err;
  }
  return data;
}
async function pageAll(path) {
  const out = [];
  let next = path;
  while (next) { const page = await api(next); out.push(...(page.items || [])); next = page.next; }
  return out;
}

// ---------- Playlists ----------
async function showPlaylists() {
  show('pick');
  const box = $('playlists');
  box.innerHTML = '<p class="hint">Loading…</p>';
  const me = await api('/me');
  const lists = await pageAll('/me/playlists?limit=50');
  box.innerHTML = '';
  for (const p of lists) {
    if (!p) continue;
    const mine = p.owner?.id === me.id || p.collaborative;
    const total = (p.items || p.tracks)?.total;              // field renamed from "tracks" to "items" in 2026
    const b = document.createElement('button');
    b.className = 'pl' + (mine ? '' : ' locked');
    b.title = mine ? '' : 'Spotify does not let apps read songs from playlists you do not own. Copy it to your own playlist first.';
    b.innerHTML = `<img alt="" src="${p.images?.[0]?.url || ''}"><span></span>`;
    b.querySelector('span').textContent = `${p.name}${total != null ? ` · ${total}` : ''}${mine ? '' : ' (not yours)'}`;
    b.onclick = () => openDeck(p);
    box.appendChild(b);
  }
  if (!lists.length) box.innerHTML = '<p class="hint">No playlists found.</p>';
}

async function loadTracks(playlistId) {
  let raw;
  try { raw = await pageAll(`/playlists/${playlistId}/items?limit=50`); }
  catch (e) { if (e.status === 404) raw = await pageAll(`/playlists/${playlistId}/tracks?limit=50`); else throw e; }
  return raw
    .map((e) => e?.item || e?.track)                       // "track" was renamed to "item" in 2026
    .filter((t) => t && t.type === 'track' && !t.is_local && t.uri)
    .map((t) => ({
      id: t.id, uri: t.uri, name: t.name, duration: t.duration_ms,
      artists: (t.artists || []).map((a) => a.name),
      artist: (t.artists || []).map((a) => a.name).join(', '),
      album: t.album?.name || '',
      art: t.album?.images?.[1]?.url || t.album?.images?.[0]?.url || '',
    }));
}

// ---------- "Best part" ----------
// Order of preference:
//   1. Your own pick (buttons on the deck), remembered per song.
//   2. The chorus found from time-stamped lyrics (see analyze.js). We start ~1.5s early
//      so the clip lands into the chorus instead of cutting in mid-word.
//   3. GUESS: about a third of the way in, where the first chorus usually sits in pop/dance songs.
function cueFor(track, clipMs) {
  const saved = store.get('dj.cue.' + track.id);
  if (saved != null) return { ms: saved, source: 'your pick' };
  const d = track.duration;
  const c = track.analysis?.chorus;
  if (c && c.start + 10000 < d) return { ms: Math.max(0, c.start - 1500), source: 'chorus from lyrics' };
  if (d <= clipMs + 10000) return { ms: 0, source: 'short song, from the start' };
  const guess = Math.min(Math.max(d * 0.33, 30000), d - clipMs - 5000);
  return { ms: Math.round(guess), source: 'guess' };
}

// ---------- Player + DJ engine ----------
let player = null, deviceId = null, playerReady = null;
window.onSpotifyWebPlaybackSDKReady = () => { sdkLoaded(); };
let sdkLoaded; const sdkReady = new Promise((r) => (sdkLoaded = r));

async function initPlayer() {
  if (playerReady) return playerReady;
  playerReady = (async () => {
    await sdkReady;
    player = new Spotify.Player({ name: 'Auto DJ', volume: 0.8, getOAuthToken: async (cb) => cb(await getToken()) });
    const ready = new Promise((resolve, reject) => {
      player.addListener('ready', ({ device_id }) => { deviceId = device_id; resolve(); });
      player.addListener('initialization_error', ({ message }) => reject(new Error('This browser cannot play Spotify here: ' + message)));
      player.addListener('authentication_error', ({ message }) => reject(new Error('Spotify sign-in problem: ' + message)));
      player.addListener('account_error', () => reject(new Error('Playback needs Spotify Premium on the signed-in account.')));
    });
    player.addListener('playback_error', ({ message }) => showErr('Playback error: ' + message));
    if (!(await player.connect())) throw new Error('Could not connect the in-browser Spotify player.');
    await ready;
  })();
  return playerReady;
}

const dj = {
  tracks: [], order: [], pos: -1, running: false, busy: false, cue: 0, endAt: 0, token: 0, scanToken: 0,
  get clipMs() { return +$('clipLen').value * 1000; },
  get fadeMs() { return +$('fadeLen').value * 1000; },
  get autoFade() { return $('autoFade').checked; },
  plan: null,                                            // how we leave the current song
  get track() { return this.tracks[this.order[this.pos]]; },
};
const MAX_VOL = 0.8;

// Equal-power curve (sine/cosine) instead of a straight line: sounds even to the ear,
// without the "hole" in the middle that a linear fade has.
async function fade(from, to, ms, token) {
  if (ms <= 0) { await player.setVolume(Math.max(to, 0.0001)); return; }
  const steps = Math.max(1, Math.round(ms / 60));
  for (let i = 1; i <= steps; i++) {
    if (token !== dj.token) return;                       // a newer action took over
    const x = i / steps;
    const shape = to > from ? Math.sin((x * Math.PI) / 2) : 1 - Math.cos((x * Math.PI) / 2);
    await player.setVolume(Math.max(from + (to - from) * shape, 0.0001));
    await sleep(ms / steps);
  }
}
async function currentVolume() { try { return await player.getVolume(); } catch { return MAX_VOL; } }
function transitionFor(pos) {
  const a = dj.tracks[dj.order[pos]], b = dj.tracks[dj.order[pos + 1]];
  if (!dj.autoFade) return { style: 'fade', fadeOut: dj.fadeMs, fadeIn: dj.fadeMs };
  return DJAnalyze.planTransition(a && { features: a.analysis?.features }, b && { features: b.analysis?.features }, dj.fadeMs || 1);
}

async function playIndex(pos) {
  const token = ++dj.token;
  dj.busy = true;
  if (pos >= dj.order.length) { dj.running = false; dj.busy = false; setNow(null); setButtons(); $('clipInfo').textContent = 'Set finished.'; return; }
  dj.pos = pos;
  const t = dj.track;
  const cue = cueFor(t, dj.clipMs);
  dj.cue = cue.ms;
  const enter = pos > 0 ? dj.plan : null;                 // the transition planned when leaving the last song
  dj.plan = transitionFor(pos);
  // Where the clip ends. Best: whole 8-bar phrases from the chorus (needs tempo).
  // Next best: a lyric line boundary. Otherwise: just the clip length.
  const tempo = t.analysis?.features?.tempo;
  const anchor = cue.source === 'chorus from lyrics' ? t.analysis.chorus.start : cue.ms;
  const lines = t.analysis?.chorus?.lineTimes;
  dj.endAt = Math.min(
    DJAnalyze.phraseEnd(anchor, tempo, dj.clipMs, t.duration)
      ?? (lines ? DJAnalyze.snapToLine(cue.ms + dj.clipMs, lines.filter((x) => x > cue.ms + 15000)) : cue.ms + dj.clipMs),
    t.duration);
  setNow(t, cue.source);
  renderQueue();
  try {
    const fadeIn = enter ? enter.fadeIn : dj.autoFade ? 1500 : dj.fadeMs;
    if (!enter) await player.setVolume(fadeIn > 0 ? 0.0001 : MAX_VOL);
    const body = JSON.stringify({ uris: [t.uri], position_ms: cue.ms });
    try { await api(`/me/player/play?device_id=${deviceId}`, { method: 'PUT', body }); }
    catch (e) { if (e.status === 404 || e.status === 502) { await sleep(1200); await api(`/me/player/play?device_id=${deviceId}`, { method: 'PUT', body }); } else throw e; }
    // Wait until the new song is actually sounding, then bring it up.
    for (let i = 0; i < 40 && token === dj.token; i++) {
      const s = await player.getCurrentState();
      if (s && !s.paused && s.track_window?.current_track?.uri === t.uri) break;
      await sleep(50);
    }
    if (token !== dj.token) return;
    await fade(await currentVolume(), MAX_VOL, fadeIn, token);
  } catch (e) {
    showErr(e.reason === 'QUOTA_EXCEEDED' ? 'Spotify says this app hit its request limit. Wait a bit and try again.' : 'Could not play ' + t.name + ': ' + e.message);
    if (token === dj.token) { dj.busy = false; return playIndex(pos + 1); }
  }
  if (token === dj.token) dj.busy = false;
}

// Leave the current song. To hide Spotify's start-up delay for the next song, we ask for it
// when the fade-out is 80% done; the last bit of the fade covers the gap.
async function next(manual = false) {
  const token = ++dj.token;
  dj.busy = true;
  const out = manual ? Math.min(dj.plan?.fadeOut ?? 1000, 1500) : dj.plan?.fadeOut ?? dj.fadeMs;
  $('clipInfo').textContent = `Transition: ${dj.plan?.style || 'fade'} into the next song`;
  const v0 = await currentVolume();
  await fade(v0, v0 * 0.25, out * 0.8, token);
  if (token !== dj.token) return;
  playIndex(dj.pos + 1);
}

// Watch the playhead and start the fade-out so it ends right at the clip's end.
setInterval(async () => {
  if (!dj.running || dj.busy || !player) return;
  const s = await player.getCurrentState();
  if (!s || !dj.track) return;
  const p = s.position;
  const span = dj.endAt - dj.cue;
  $('clipBar').style.width = Math.min(100, Math.max(0, ((p - dj.cue) / span) * 100)) + '%';
  const songEnded = s.paused && p === 0 && s.track_window?.previous_tracks?.some((x) => x.uri === dj.track.uri);
  // Start leaving so the fade straddles the phrase boundary.
  if (!s.paused && p >= dj.endAt - (dj.plan?.fadeOut ?? dj.fadeMs) * 0.5) next();
  else if (songEnded) playIndex(dj.pos + 1);
}, 250);

async function adjustCue(deltaMs, absolute = false) {
  const t = dj.track; if (!t) return;
  let ms;
  if (absolute) { const s = await player.getCurrentState(); if (!s) return; ms = s.position; }
  else ms = dj.cue + deltaMs;
  ms = Math.max(0, Math.min(ms, t.duration - 5000));
  store.set('dj.cue.' + t.id, ms);
  dj.cue = ms;
  dj.endAt = Math.min(ms + dj.clipMs, t.duration);
  if (!absolute) await player.seek(ms);
  setNow(t, 'your pick');
}

// ---------- UI ----------
function show(id) { for (const s of ['login', 'pick', 'deck']) $(s).classList.toggle('hidden', s !== id); }
function showErr(msg) { $('deckErr').textContent = msg; }
const fmt = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function setNow(t, source) {
  $('trackName').textContent = t ? t.name : 'Press Start';
  $('trackArtist').textContent = t ? t.artist : '';
  $('art').src = t?.art || '';
  $('clipBar').style.width = '0';
  $('clipInfo').textContent = t ? `Playing ${fmt(dj.cue)} to ${fmt(dj.endAt)} of ${fmt(t.duration)} (${source})` : '';
}
function setButtons() {
  $('startBtn').textContent = dj.running ? 'Restart' : 'Start';
  for (const id of ['pauseBtn', 'skipBtn', 'earlierBtn', 'laterBtn', 'hereBtn']) $(id).disabled = !dj.running;
}
function trackTags(t) {
  const a = t.analysis;
  if (!a) return '';
  const f = a.features;
  const parts = [];
  if (f) parts.push(`${Math.round(f.tempo)} BPM`, DJAnalyze.camelotLabel(DJAnalyze.camelot(f.key, f.mode)), `energy ${Math.round(f.energy * 100)}`);
  parts.push(a.chorus ? 'chorus found' : 'chorus guessed');
  return ' · ' + parts.join(' · ');
}
function renderQueue() {
  const ol = $('queue'); ol.innerHTML = '';
  dj.order.forEach((i, k) => {
    if (k < dj.pos) return;
    const li = document.createElement('li');
    li.textContent = `${dj.tracks[i].name} — ${dj.tracks[i].artist}${trackTags(dj.tracks[i])}`;
    if (k > 0 && k > dj.pos && dj.autoFade) {
      const a = dj.tracks[dj.order[k - 1]];
      const tr = DJAnalyze.planTransition({ features: a.analysis?.features }, { features: dj.tracks[i].analysis?.features }, dj.fadeMs || 1);
      li.textContent += ` · in by ${tr.style}`;
    }
    if (k === dj.pos) li.className = 'cur';
    ol.appendChild(li);
  });
}
async function openDeck(p) {
  show('deck');
  $('deckTitle').textContent = p.name;
  showErr('');
  dj.running = false; dj.token++; setButtons(); setNow(null);
  $('queue').innerHTML = '<li>Loading songs…</li>';
  try {
    dj.tracks = await loadTracks(p.id);
    if (!dj.tracks.length) throw new Error('No playable songs found. If this playlist belongs to someone else, Spotify will not share its songs with apps.');
    dj.order = dj.tracks.map((_, i) => i); dj.pos = -1;
    renderQueue();
    scan();
  } catch (e) {
    $('queue').innerHTML = '';
    showErr(e.status === 403 ? 'Spotify will not share this playlist\'s songs with the app (you need to own it or be a collaborator).' : e.message);
  }
}
async function start() {
  showErr('');
  if (!dj.tracks.length) return;
  try {
    await initPlayer();
    await player.activateElement();                       // lets mobile browsers play after this tap
  } catch (e) { showErr(e.message); playerReady = null; return; }
  dj.order = buildOrder();
  dj.running = true; setButtons();
  playIndex(0);
}

// ---------- Scan: look up every song's chorus, tempo, key and energy before playing ----------
async function scan() {
  const token = ++dj.scanToken;
  const tracks = dj.tracks;
  let done = 0;
  const info = () => {
    const a = tracks.filter((t) => t.analysis);
    const ch = a.filter((t) => t.analysis.chorus).length, ft = a.filter((t) => t.analysis.features).length;
    $('scanInfo').textContent = done < tracks.length
      ? `Scanning songs ${done}/${tracks.length}… (you can press Start any time; songs not scanned yet use a guess)`
      : `Scan done. Chorus found for ${ch}/${tracks.length} songs, tempo and key for ${ft}/${tracks.length}.`;
  };
  info();
  for (const t of tracks) {
    if (token !== dj.scanToken) return;
    t.analysis = await DJAnalyze.analyzeTrack(t, store);
    done++; info();
    if (!dj.running && done % 5 === 0) { dj.order = buildOrder(); renderQueue(); }
  }
  if (!dj.running) { dj.order = buildOrder(); renderQueue(); }
}
function buildOrder() {
  const n = dj.tracks.length, mode = $('orderMode').value;
  if (mode === 'smart') return DJAnalyze.orderSet(dj.tracks.map((t) => ({ features: t.analysis?.features }))).order;
  const order = [...Array(n).keys()];
  if (mode === 'shuffle') for (let i = n - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  return order;
}

// ---------- Boot ----------
function bindUi() {
  $('redirectUri').textContent = REDIRECT_URI;
  $('clientId').value = store.get('dj.clientId', '');
  for (const [r, v] of [['clipLen', 'clipLenVal'], ['fadeLen', 'fadeLenVal']]) {
    $(r).value = store.get('dj.' + r, $(r).value);
    const upd = () => { $(v).textContent = $(r).value; store.set('dj.' + r, $(r).value); };
    $(r).oninput = upd; upd();
  }
  $('loginBtn').onclick = startLogin;
  $('logoutBtn').onclick = logout;
  $('autoFade').checked = store.get('dj.autoFade', true);
  $('autoFade').onchange = () => { store.set('dj.autoFade', $('autoFade').checked); renderQueue(); };
  $('orderMode').value = store.get('dj.orderMode', 'smart');
  $('orderMode').onchange = () => { store.set('dj.orderMode', $('orderMode').value); if (!dj.running) { dj.order = buildOrder(); renderQueue(); } };
  $('backBtn').onclick = () => { dj.running = false; dj.token++; dj.scanToken++; player?.pause(); setButtons(); showPlaylists(); };
  $('startBtn').onclick = start;
  $('pauseBtn').onclick = async () => { await player.togglePlay(); const s = await player.getCurrentState(); $('pauseBtn').textContent = s?.paused ? 'Resume' : 'Pause'; };
  $('skipBtn').onclick = () => next(true);
  $('earlierBtn').onclick = () => adjustCue(-10000);
  $('laterBtn').onclick = () => adjustCue(10000);
  $('hereBtn').onclick = () => adjustCue(0, true);
}

(async function boot() {
  bindUi();
  if (location.hostname === 'localhost') {
    $('loginErr').textContent = 'Spotify no longer accepts "localhost". Open this page at http://127.0.0.1' + (location.port ? ':' + location.port : '') + location.pathname + ' instead.';
  }
  try { await handleRedirect(); } catch (e) { show('login'); $('loginErr').textContent = e.message; return; }
  if (await getToken().catch(() => null)) {
    try { await showPlaylists(); } catch (e) { show('login'); $('loginErr').textContent = e.message; }
  } else show('login');
})();
