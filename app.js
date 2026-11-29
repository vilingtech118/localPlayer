'use strict';

/* ---------- Stockage local (IndexedDB) ----------
 * items : métadonnées + progression de chaque fichier
 * blobs : le contenu des fichiers (copié depuis Fichiers / Photos)
 * kv    : réglages (vitesse, répétition, muet, dernier fichier)
 */
const DB_NAME = 'lecteur';
const DB_VERSION = 1;
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx(stores, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction annulée'));
    const r = fn(...stores.map((s) => t.objectStore(s)));
    if (r && 'onsuccess' in r) r.onsuccess = () => { result = r.result; };
  });
}

const idb = {
  all: (store) => tx([store], 'readonly', (s) => s.getAll()),
  get: (store, key) => tx([store], 'readonly', (s) => s.get(key)),
  put: (store, val, key) => tx([store], 'readwrite', (s) => (key === undefined ? s.put(val) : s.put(val, key))),
  del: (store, key) => tx([store], 'readwrite', (s) => s.delete(key)),
  clear: () => tx(['items', 'blobs', 'kv'], 'readwrite', (a, b, c) => { a.clear(); b.clear(); c.clear(); }),
};

/* ---------- État ---------- */
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const state = {
  items: [],          // triés par `order`
  urls: new Map(),    // id -> object URL
  curId: null,
  rate: 1,
  loop: false,
  muted: false,
  playing: false,
  dur: 0,
  vw: 0, vh: 0,
  fps: 0, dropped: 0, totalFrames: 0,
  log: [],
  view: 'play',
  listen: false,      // vidéo : son seul (continue écran verrouillé)
  kids: false,        // mode enfant
};
let handoff = false;  // passage automatique au son seul pendant le verrouillage
let pendingPos = null;
let lastT = null;
let lastSeekAt = 0;
let lastFrames = null;
let ignoreSeek = false;
let switching = false;
let dirty = false;

const $ = (id) => document.getElementById(id);
const videoEl = $('video');
const audioEl = $('audio');
let media = videoEl;  // élément actif : <video> pour l'image, <audio> pour le son seul

/* Les événements des deux éléments passent ici ; seul l'élément actif compte. */
function onMedia(evt, fn) {
  [videoEl, audioEl].forEach((el) => el.addEventListener(evt, (e) => { if (e.target === media) fn(e); }));
}

/* ---------- Formatage ---------- */
function fmt(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? h + ':' + p(m) + ':' + p(s) : m + ':' + p(s);
}
function bytes(n) {
  if (!n) return '—';
  const u = ['o', 'Ko', 'Mo', 'Go']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0).replace('.', ',') + ' ' + u[i];
}
const pctFr = (v) => v.toFixed(1).replace('.', ',') + ' %';
const rateFr = (r) => '×' + String(r).replace('.', ',');

function log(msg) {
  const t = new Date().toTimeString().slice(0, 8);
  state.log.unshift({ t, msg });
  state.log.length = Math.min(state.log.length, 80);
  renderLog();
}

/* ---------- Modèle ---------- */
const cur = () => state.items.find((x) => x.id === state.curId) || null;
const idxOf = (id) => state.items.findIndex((x) => x.id === id);

function mergeRange(ranges, a, b) {
  const all = ranges.concat([[a, b]]).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const r of all) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 0.25) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}
const covered = (it) => (it.ranges || []).reduce((s, r) => s + (r[1] - r[0]), 0);

function save(it) {
  if (!it) return;
  idb.put('items', it).catch((e) => log('Erreur d’enregistrement : ' + e.message));
}
function saveSettings() {
  idb.put('kv', { rate: state.rate, loop: state.loop, muted: state.muted, curId: state.curId, listen: state.listen, kids: state.kids }, 'settings').catch(() => {});
}

/* ---------- Import ---------- */
const AUDIO_EXT = /\.(mp3|m4a|wav|flac|ogg|oga|aac|opus|aif|aiff|caf)$/i;
const MEDIA_EXT = /\.(mp3|m4a|wav|flac|ogg|oga|aac|opus|aif|aiff|caf|mp4|m4v|mov|webm|mkv|ogv|3gp)$/i;

async function addFiles(fileList) {
  const all = Array.from(fileList || []);
  const ok = all.filter((f) => /^(audio|video)\//.test(f.type) || MEDIA_EXT.test(f.name));
  if (all.length > ok.length) log((all.length - ok.length) + ' fichier(s) ignoré(s) : pas audio/vidéo');
  if (!ok.length) return;

  requestPersist();
  const status = $('import-status');
  status.hidden = false;
  let order = state.items.reduce((m, x) => Math.max(m, x.order), -1) + 1;
  let added = 0;
  for (let i = 0; i < ok.length; i++) {
    const f = ok[i];
    status.textContent = 'Copie dans le lecteur… ' + (i + 1) + ' / ' + ok.length + ' · ' + f.name;
    const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    const it = {
      id, name: f.name, size: f.size, type: f.type || '', modified: f.lastModified || null,
      kind: (f.type.indexOf('audio/') === 0 || (!f.type && AUDIO_EXT.test(f.name))) ? 'audio' : 'video',
      order: order++, addedAt: Date.now(),
      dur: 0, pos: 0, watched: 0, pauses: 0, seeks: 0, completes: 0, ranges: [],
    };
    try {
      await idb.put('blobs', f, id);
      await idb.put('items', it);
      const blob = await idb.get('blobs', id);
      state.urls.set(id, URL.createObjectURL(blob || f));
      state.items.push(it);
      added++;
    } catch (e) {
      log('Impossible de copier ' + f.name + ' : ' + (e && e.name === 'QuotaExceededError' ? 'espace insuffisant' : (e && e.message) || 'erreur'));
    }
  }
  status.hidden = true;
  if (added) {
    log(added + ' fichier' + (added > 1 ? 's' : '') + ' ajouté' + (added > 1 ? 's' : ''));
    renderPlaylist();
    if (!cur()) load(state.items[state.items.length - added].id, false);
    else renderAll();
    renderStorage();
  }
}

async function requestPersist() {
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) { /* ignoré */ }
}

/* ---------- Lecture ---------- */
function load(id, autoplay) {
  const it = state.items.find((x) => x.id === id);
  const url = state.urls.get(id);
  if (!it || !url) return;
  flush();
  switching = true;
  state.curId = id;
  state.playing = false;
  state.dur = it.dur || 0; state.vw = 0; state.vh = 0;
  state.fps = 0; state.dropped = 0; state.totalFrames = 0;
  lastT = null; lastFrames = null;
  if (it.kind === 'audio' || !state.listen) handoff = false;
  attach(pickEl(it), url, autoplay, null);
  saveSettings();
  setMediaSession(it);
  renderAll();
}

function pickEl(it) {
  return (it.kind === 'audio' || state.listen || handoff) ? audioEl : videoEl;
}

/* Branche le fichier sur un élément ; l'autre est vidé (jamais deux sons). */
function attach(el, url, autoplay, pos) {
  const old = media;
  switching = true;
  media = el;
  if (old !== el) { old.pause(); old.removeAttribute('src'); old.load(); }
  pendingPos = pos;
  el.src = url;
  el.loop = state.loop;
  el.muted = state.muted;
  el.load();
  if (autoplay) el.play().catch(() => {}); // appelé dans le geste : iOS l’autorise
}

/* Vidéo en cours : bascule image <-> son seul en gardant la position. */
function switchOutput() {
  const it = cur();
  if (!it || it.kind !== 'video') return;
  const target = pickEl(it);
  if (target === media) { renderAll(); return; }
  const pos = media.currentTime || 0;
  const wasPlaying = !media.paused;
  attach(target, state.urls.get(it.id), wasPlaying, pos);
  renderAll();
}

function toggleListen() {
  state.listen = !state.listen;
  handoff = false;
  log(state.listen ? 'Écoute : son seul (continue écran verrouillé)' : 'Écoute : vidéo');
  saveSettings();
  switchOutput();
}

/* iOS n'autorise play() hors geste que sur un élément déjà lancé par un toucher.
 * Au premier toucher sur une vidéo, on lance l'<audio> en muet un instant pour
 * que le passage automatique au son seul (écran verrouillé) soit permis. */
let audioPrimed = false;
function primeAudio() {
  const it = cur();
  if (audioPrimed || media !== videoEl || !it) return;
  audioPrimed = true;
  audioEl.muted = true;
  audioEl.src = state.urls.get(it.id);
  audioEl.play().then(() => {
    if (media !== audioEl) { audioEl.pause(); audioEl.removeAttribute('src'); audioEl.load(); }
    audioEl.muted = state.muted;
  }).catch(() => { audioPrimed = false; audioEl.muted = state.muted; });
}

function stopAll() {
  [videoEl, audioEl].forEach((el) => { el.pause(); el.removeAttribute('src'); el.load(); });
}

function select(id) {
  primeAudio();
  if (id === state.curId) {
    if (media.paused) media.play().catch(() => {});
    return;
  }
  load(id, true);
}

function toggle() {
  if (!cur()) return;
  primeAudio();
  if (media.paused) media.play().catch((e) => log('Lecture impossible : ' + e.message));
  else media.pause();
}
function skip(n) {
  if (!cur()) return;
  const d = isFinite(media.duration) ? media.duration : 0;
  media.currentTime = Math.max(0, Math.min(d, media.currentTime + n));
}
function prev() {
  if (media.currentTime > 3) { media.currentTime = 0; return; }
  const i = idxOf(state.curId);
  if (i > 0) load(state.items[i - 1].id, true);
}
function next() {
  const i = idxOf(state.curId);
  if (i >= 0 && i < state.items.length - 1) load(state.items[i + 1].id, true);
}
function setRate(r) {
  state.rate = r;
  media.playbackRate = r; media.defaultPlaybackRate = r;
  if (cur()) log('Vitesse ' + rateFr(r));
  saveSettings(); renderSpeeds(); renderDetails();
}
function toggleLoop() {
  state.loop = !state.loop; media.loop = state.loop;
  log(state.loop ? 'Répétition activée' : 'Répétition désactivée');
  saveSettings(); renderToggles();
}
function toggleMute() {
  state.muted = !state.muted; media.muted = state.muted;
  saveSettings(); renderToggles();
}
function fullscreen() {
  if (videoEl.webkitEnterFullscreen) videoEl.webkitEnterFullscreen();
  else if (videoEl.requestFullscreen) videoEl.requestFullscreen().catch(() => {});
}

/* Enregistre la progression du fichier courant (position, temps lu…). */
function flush() {
  const it = cur();
  if (!it || !dirty) return;
  if (isFinite(media.currentTime) && media.currentTime > 0) it.pos = media.currentTime;
  dirty = false;
  save(it);
}
setInterval(flush, 5000);
document.addEventListener('visibilitychange', () => {
  const it = cur();
  if (document.visibilityState === 'hidden') {
    flush();
    // iOS coupe les <video> en arrière-plan : on passe au son seul.
    if (it && it.kind === 'video' && media === videoEl && !videoEl.paused) {
      handoff = true;
      log('Écran verrouillé : passage au son seul');
      switchOutput();
    }
  } else if (handoff) {
    handoff = false;
    if (it && it.kind === 'video' && !state.listen) { log('Retour à la vidéo'); switchOutput(); }
  }
});
window.addEventListener('pagehide', flush);

/* ---------- Événements du média ---------- */
onMedia('loadedmetadata', () => {
  const it = cur(); if (!it) return;
  switching = false;
  media.playbackRate = state.rate; media.defaultPlaybackRate = state.rate;
  state.dur = media.duration;
  if (media === videoEl) { state.vw = videoEl.videoWidth; state.vh = videoEl.videoHeight; }
  if (isFinite(media.duration) && it.dur !== media.duration) { it.dur = media.duration; save(it); }
  if (pendingPos != null) {
    ignoreSeek = pendingPos > 0;
    if (pendingPos > 0) media.currentTime = pendingPos;
    pendingPos = null;
  } else if (it.pos > 2 && it.dur && it.pos < it.dur * 0.97) {
    ignoreSeek = true;
    media.currentTime = it.pos;
    log('Reprise à ' + fmt(it.pos) + ' : ' + it.name);
  } else {
    log('Chargé : ' + it.name + ' (' + fmt(media.duration) + ')');
  }
  lastT = media.currentTime;
  renderAll();
});
onMedia('timeupdate', () => {
  const it = cur(); if (!it) return;
  const t = media.currentTime;
  if (lastT != null && !media.paused && !media.seeking) {
    const d = t - lastT;
    if (d > 0 && d < 1.5) {
      it.watched += d; // temps de média réellement parcouru
      it.ranges = mergeRange(it.ranges || [], lastT, t);
      dirty = true;
    }
  }
  lastT = t;
  renderTime();
  updatePositionState();
});
onMedia('play', () => {
  state.playing = true; lastT = media.currentTime;
  log('Lecture à ' + fmt(media.currentTime));
  renderPlayState();
});
onMedia('pause', () => {
  state.playing = false;
  renderPlayState();
  const it = cur();
  if (switching || media.ended || !it) return;
  it.pauses++; dirty = true; flush();
  log('Pause à ' + fmt(media.currentTime));
  renderDetails();
});
onMedia('seeked', () => {
  const it = cur(); if (!it) return;
  lastT = media.currentTime;
  if (ignoreSeek) { ignoreSeek = false; renderTime(); return; }
  const now = Date.now();
  if (now - lastSeekAt > 800) { it.seeks++; dirty = true; log('Saut vers ' + fmt(media.currentTime)); }
  lastSeekAt = now;
  renderTime(); renderDetails();
});
onMedia('ended', () => {
  const it = cur(); if (!it) return;
  it.completes++; it.pos = 0; dirty = true; flush();
  log('Terminé : ' + it.name);
  state.playing = false; renderPlayState();
  const i = idxOf(it.id);
  if (i < state.items.length - 1) load(state.items[i + 1].id, true);
  else renderAll();
});
onMedia('ratechange', () => { state.rate = media.playbackRate; renderSpeeds(); });
onMedia('volumechange', () => { state.muted = media.muted; renderToggles(); });
onMedia('error', () => {
  switching = false;
  const it = cur();
  if (it && media.getAttribute('src')) log('Format non pris en charge sur cet iPhone : ' + it.name);
});

/* Images / s mesurées (vidéo uniquement). */
setInterval(() => {
  const it = cur();
  if (!it || it.kind !== 'video' || media !== videoEl || !videoEl.getVideoPlaybackQuality) return;
  const q = videoEl.getVideoPlaybackQuality();
  const frames = q.totalVideoFrames;
  state.fps = (lastFrames != null && !media.paused) ? Math.max(0, frames - lastFrames) : (media.paused ? 0 : state.fps);
  lastFrames = frames;
  state.dropped = q.droppedVideoFrames; state.totalFrames = frames;
  if (state.view === 'details') renderDetails();
}, 1000);

/* ---------- Écran verrouillé / Centre de contrôle ---------- */
function setMediaSession(it) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: it.name.replace(/\.[^.]+$/, ''),
      artist: 'Lecteur',
      artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
    });
  } catch (e) { /* ignoré */ }
}
function updatePositionState() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  const d = media.duration;
  if (!isFinite(d) || d <= 0) return;
  try { navigator.mediaSession.setPositionState({ duration: d, playbackRate: media.playbackRate || 1, position: Math.min(media.currentTime, d) }); } catch (e) { /* ignoré */ }
}
if ('mediaSession' in navigator) {
  const h = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch (e) { /* non pris en charge */ } };
  h('play', () => media.play().catch(() => {}));
  h('pause', () => media.pause());
  h('previoustrack', prev);
  h('nexttrack', next);
  h('seekbackward', (d) => skip(-((d && d.seekOffset) || 10)));
  h('seekforward', (d) => skip((d && d.seekOffset) || 10));
  h('seekto', (d) => { if (d && isFinite(d.seekTime)) media.currentTime = d.seekTime; });
}

/* ---------- Rendu ---------- */
function renderAll() {
  renderStage(); renderPlayState(); renderTime(); renderSpeeds(); renderToggles();
  renderPlaylistState(); renderDetails();
}

function renderStage() {
  const it = cur();
  const stage = $('stage');
  const isVideo = !!it && it.kind === 'video';
  const listenView = isVideo && media === audioEl;
  stage.classList.toggle('is-audio', !!it && it.kind === 'audio');
  stage.classList.toggle('is-listen', listenView);
  $('audio-art').hidden = !(it && (it.kind === 'audio' || listenView));
  $('empty').hidden = !!it;
  $('empty-title').textContent = state.kids ? 'Demande à un parent d’ajouter des vidéos' : 'Touchez pour ajouter des fichiers';
  if (it) {
    $('audio-name').textContent = it.name;
    $('audio-type').textContent = listenView ? 'Son seul · continue écran verrouillé' : 'Piste audio' + (it.type ? ' · ' + it.type.split('/')[1] : '');
  }
  $('b-full').hidden = !(isVideo && media === videoEl);
  $('b-listen').hidden = !isVideo;
  $('b-listen').setAttribute('aria-pressed', String(state.listen));
  $('b-listen').setAttribute('aria-label', state.listen ? 'Revenir à la vidéo' : 'Écouter le son seul, même écran verrouillé');
  const off = !it;
  $('seek').disabled = off;
  ['b-play', 'b-back', 'b-fwd'].forEach((id) => { $(id).disabled = off; });
  const i = idxOf(state.curId);
  $('b-prev').disabled = off;
  $('b-next').disabled = off || i >= state.items.length - 1;
}

function renderPlayState() {
  $('stage').classList.toggle('is-playing', state.playing);
  $('ic-play').hidden = state.playing;
  $('ic-pause').hidden = !state.playing;
  $('b-play').setAttribute('aria-label', state.playing ? 'Pause' : 'Lecture');
  $('d-state').textContent = !cur() ? 'En attente' : (state.playing ? 'En lecture' : 'En pause');
}

let seeking = false;
function renderTime() {
  const it = cur();
  const dur = isFinite(state.dur) ? state.dur : 0;
  const t = it ? media.currentTime || 0 : 0;
  const seek = $('seek');
  seek.max = String(dur || 0);
  if (!seeking) seek.value = String(Math.min(t, dur || 0));
  $('t-cur').textContent = fmt(t);
  $('t-rest').textContent = '−' + fmt(Math.max(0, dur - t)) + ' · ' + (dur ? fmt(dur) : '—');

  const played = $('played');
  const ranges = it && dur ? it.ranges || [] : [];
  while (played.children.length > ranges.length) played.lastChild.remove();
  while (played.children.length < ranges.length) played.appendChild(document.createElement('span'));
  ranges.forEach((r, k) => {
    const el = played.children[k];
    el.style.left = (r[0] / dur * 100).toFixed(3) + '%';
    el.style.width = ((r[1] - r[0]) / dur * 100).toFixed(3) + '%';
  });

  renderRowProgress();
  if (state.view === 'details') renderDetails();
}

function renderSpeeds() {
  const box = $('speeds');
  if (!box.children.length) {
    SPEEDS.forEach((r) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = rateFr(r);
      b.addEventListener('click', () => setRate(r));
      box.appendChild(b);
    });
  }
  Array.from(box.children).forEach((b, k) => b.setAttribute('aria-pressed', String(SPEEDS[k] === state.rate)));
}

function renderToggles() {
  $('b-loop').setAttribute('aria-pressed', String(state.loop));
  $('b-mute').setAttribute('aria-pressed', String(state.muted));
  $('b-mute').setAttribute('aria-label', state.muted ? 'Réactiver le son' : 'Couper le son');
  $('ic-sound').hidden = state.muted;
  $('ic-muted').hidden = !state.muted;
}

function typeLabel(it) {
  const sub = it.type ? it.type.split('/')[1] : (it.name.split('.').pop() || '').toLowerCase();
  return (it.kind === 'audio' ? 'Audio' : 'Vidéo') + (sub ? ' · ' + sub : '');
}

/* Liste : construite une fois par changement, puis mise à jour sur place
 * (reconstruire sous le doigt ferait perdre les touchers). */
const rowEls = new Map();
function renderPlaylist() {
  const ul = $('playlist');
  ul.textContent = '';
  rowEls.clear();
  state.items.forEach((it, i) => {
    const li = document.createElement('li');
    li.className = 'row';

    const main = document.createElement('button');
    main.type = 'button'; main.className = 'row-main';
    main.addEventListener('click', () => select(it.id));
    const num = document.createElement('span'); num.className = 'row-num'; num.textContent = String(i + 1).padStart(2, '0');
    const text = document.createElement('span'); text.className = 'row-text';
    const name = document.createElement('span'); name.className = 'row-name ellipsis'; name.textContent = it.name;
    const meta = document.createElement('span'); meta.className = 'row-meta';
    text.append(name, meta);
    const prog = document.createElement('span'); prog.className = 'row-prog';
    const lbl = document.createElement('span');
    const bar = document.createElement('span'); bar.className = 'bar'; bar.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('i'); bar.appendChild(fill);
    prog.append(lbl, bar);
    main.append(num, text, prog);

    const del = document.createElement('button');
    del.type = 'button'; del.className = 'row-del';
    del.setAttribute('aria-label', 'Supprimer ' + it.name);
    del.innerHTML = '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';
    del.addEventListener('click', () => removeItem(it.id));

    li.append(main, del);
    ul.appendChild(li);
    rowEls.set(it.id, { li, main, meta, lbl, fill });
  });
  renderPlaylistState();
}

function renderPlaylistState() {
  const n = state.items.length;
  $('pl-empty').hidden = n > 0;
  const total = state.items.reduce((a, x) => a + x.size, 0);
  const totalDur = state.items.reduce((a, x) => a + (isFinite(x.dur) ? x.dur : 0), 0);
  $('pl-summary').textContent = n ? n + ' fichier' + (n > 1 ? 's' : '') + ' · ' + bytes(total) + (totalDur ? ' · ' + fmt(totalDur) : '') : 'Vide';
  state.items.forEach((it) => {
    const r = rowEls.get(it.id); if (!r) return;
    const on = it.id === state.curId;
    r.li.classList.toggle('is-current', on);
    if (on) r.main.setAttribute('aria-current', 'true'); else r.main.removeAttribute('aria-current');
  });
  renderRowProgress();
}

function renderRowProgress() {
  state.items.forEach((it) => {
    const r = rowEls.get(it.id); if (!r) return;
    r.meta.textContent = (it.kind === 'audio' ? 'Audio' : 'Vidéo') + ' · ' + bytes(it.size) + (it.dur ? ' · ' + fmt(it.dur) : '');
    r.lbl.textContent = 'lu ' + fmt(it.watched) + (it.completes ? ' · ✓' + it.completes : '');
    r.fill.style.width = (it.dur ? Math.min(100, covered(it) / it.dur * 100) : 0).toFixed(1) + '%';
  });
}

function renderDetails() {
  const it = cur();
  const dur = isFinite(state.dur) ? state.dur : 0;
  const t = media.currentTime || 0;
  $('d-pct').textContent = it && dur ? pctFr(t / dur * 100) : '—';
  $('d-cover').textContent = it && dur ? pctFr(Math.min(100, covered(it) / dur * 100)) : '—';
  $('d-watched').textContent = fmt(it ? it.watched : 0);
  $('d-eta').textContent = it && dur && state.playing ? new Date(Date.now() + Math.max(0, dur - t) / (state.rate || 1) * 1000).toTimeString().slice(0, 5) : '—';
  $('d-pauses').textContent = it ? it.pauses : 0;
  $('d-seeks').textContent = it ? it.seeks : 0;
  $('d-completes').textContent = it ? it.completes : 0;
  $('d-rate').textContent = rateFr(state.rate);
  $('d-total').textContent = fmt(state.items.reduce((a, x) => a + (x.watched || 0), 0));

  $('f-name').textContent = it ? it.name : '—';
  $('f-type').textContent = it ? typeLabel(it) : '—';
  $('f-size').textContent = it ? bytes(it.size) : '—';
  $('f-dur').textContent = dur ? fmt(dur) : '—';
  $('f-bitrate').textContent = it && dur ? Math.round(it.size * 8 / dur / 1000).toLocaleString('fr-FR') + ' kb/s' : '—';
  $('f-res').textContent = state.vw ? state.vw + ' × ' + state.vh + (state.vh >= 2160 ? ' (4K)' : state.vh >= 1080 ? ' (Full HD)' : state.vh >= 720 ? ' (HD)' : '') : '—';
  const isVid = it && it.kind === 'video';
  $('f-fps').textContent = isVid && state.fps ? String(state.fps) : '—';
  $('f-dropped').textContent = isVid && state.totalFrames ? state.dropped + ' / ' + state.totalFrames.toLocaleString('fr-FR') : '—';
  $('f-mod').textContent = it && it.modified ? new Date(it.modified).toLocaleDateString('fr-FR') : '—';
}

function renderLog() {
  const ol = $('log');
  $('log-empty').hidden = state.log.length > 0;
  ol.textContent = '';
  state.log.forEach((ev) => {
    const li = document.createElement('li');
    const a = document.createElement('span'); a.textContent = ev.t;
    const b = document.createElement('span'); b.textContent = ev.msg;
    li.append(a, b); ol.appendChild(li);
  });
}

async function renderStorage() {
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const e = await navigator.storage.estimate();
      $('s-used').textContent = bytes(e.usage || 0);
      $('s-quota').textContent = e.quota ? bytes(Math.max(0, e.quota - (e.usage || 0))) : '—';
    }
    if (navigator.storage && navigator.storage.persisted) {
      $('s-persist').textContent = (await navigator.storage.persisted()) ? 'Oui' : 'Non';
    }
  } catch (e) { /* ignoré */ }
}

/* ---------- Suppression ---------- */
async function removeItem(id) {
  const it = state.items.find((x) => x.id === id); if (!it) return;
  if (!confirm('Supprimer « ' + it.name + ' » du lecteur ?\nLe fichier d’origine n’est pas touché.')) return;
  const wasCur = id === state.curId;
  const i = idxOf(id);
  if (wasCur) { switching = true; stopAll(); state.curId = null; state.playing = false; }
  try { await idb.del('blobs', id); await idb.del('items', id); } catch (e) { log('Erreur : ' + e.message); }
  const url = state.urls.get(id); if (url) URL.revokeObjectURL(url);
  state.urls.delete(id);
  state.items.splice(i, 1);
  log('Supprimé : ' + it.name);
  renderPlaylist();
  if (wasCur && state.items.length) load(state.items[Math.min(i, state.items.length - 1)].id, false);
  else { saveSettings(); renderAll(); }
  renderStorage();
}

async function clearAll() {
  if (!state.items.length) return;
  if (!confirm('Supprimer tous les fichiers du lecteur ?\nLes fichiers d’origine ne sont pas touchés.')) return;
  switching = true; stopAll();
  state.urls.forEach((u) => URL.revokeObjectURL(u));
  state.urls.clear(); state.items = []; state.curId = null; state.playing = false; state.dur = 0;
  try { await idb.clear(); } catch (e) { log('Erreur : ' + e.message); }
  saveSettings();
  log('Liste vidée');
  renderPlaylist(); renderAll(); renderStorage();
}

/* ---------- Vues ---------- */
function setView(v) {
  state.view = v;
  $('view-play').hidden = v !== 'play';
  $('view-details').hidden = v !== 'details';
  $('tab-play').setAttribute('aria-pressed', String(v === 'play'));
  $('tab-details').setAttribute('aria-pressed', String(v === 'details'));
  if (v === 'details') { renderDetails(); renderStorage(); }
  try { localStorage.setItem('lecteur-view', v); } catch (e) { /* ignoré */ }
}

/* ---------- Mode enfant ---------- */
function applyKids() {
  $('app').classList.toggle('kids', state.kids);
  if (state.kids && state.view !== 'play') setView('play');
  renderStage();
}
function enableKids() {
  if (!confirm('Activer le mode enfant ?\n\nPour en sortir : appui long de 3 secondes sur le logo en haut à gauche.')) return;
  state.kids = true;
  saveSettings(); applyKids();
  log('Mode enfant activé');
}
function askParent() {
  const a = 6 + Math.floor(Math.random() * 4), b = 6 + Math.floor(Math.random() * 4);
  const r = prompt('Quitter le mode enfant\nCombien font ' + a + ' × ' + b + ' ?');
  if (r === null) return;
  if (parseInt(r, 10) === a * b) {
    state.kids = false;
    saveSettings(); applyKids();
    log('Mode enfant désactivé');
  } else {
    alert('Réponse incorrecte.');
  }
}
(function longPressLogo() {
  const logo = $('logo');
  let timer = null;
  const cancel = () => { clearTimeout(timer); timer = null; logo.classList.remove('is-holding'); };
  logo.addEventListener('pointerdown', () => {
    if (!state.kids) return;
    logo.classList.add('is-holding');
    timer = setTimeout(() => { cancel(); askParent(); }, 3000);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((e) => logo.addEventListener(e, cancel));
  logo.addEventListener('contextmenu', (e) => e.preventDefault());
})();

/* ---------- Branchements ---------- */
$('file-input').addEventListener('change', (e) => { const files = e.target.files; addFiles(files).finally(() => { e.target.value = ''; }); });
$('b-play').addEventListener('click', toggle);
$('b-back').addEventListener('click', () => skip(-10));
$('b-fwd').addEventListener('click', () => skip(10));
$('b-prev').addEventListener('click', prev);
$('b-next').addEventListener('click', next);
$('b-loop').addEventListener('click', toggleLoop);
$('b-mute').addEventListener('click', toggleMute);
$('b-full').addEventListener('click', fullscreen);
$('b-clear').addEventListener('click', clearAll);
$('tab-play').addEventListener('click', () => setView('play'));
$('tab-details').addEventListener('click', () => setView('details'));
videoEl.addEventListener('click', toggle);
$('b-listen').addEventListener('click', toggleListen);
$('b-kids-on').addEventListener('click', enableKids);

const seek = $('seek');
seek.addEventListener('input', () => { seeking = true; $('t-cur').textContent = fmt(parseFloat(seek.value)); });
seek.addEventListener('change', () => { seeking = false; if (cur()) media.currentTime = parseFloat(seek.value); });

document.addEventListener('keydown', (e) => {
  if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
  if (e.key === ' ') { e.preventDefault(); toggle(); }
  else if (e.key === 'ArrowLeft') skip(-5);
  else if (e.key === 'ArrowRight') skip(5);
});

/* Égaliseur décoratif (pistes audio). */
(function buildEq() {
  const eq = $('eq');
  for (let i = 0; i < 24; i++) {
    const s = document.createElement('span');
    s.style.height = (32 + ((i * 37) % 64)) + 'px';
    s.style.opacity = (0.55 + ((i * 11) % 5) / 10).toFixed(2);
    s.style.animationDuration = (0.7 + ((i * 13) % 9) / 10).toFixed(2) + 's';
    s.style.animationDelay = (-((i * 7) % 10) / 10).toFixed(2) + 's';
    eq.appendChild(s);
  }
})();

/* ---------- Démarrage ---------- */
(async function init() {
  // Safari 17+ : session audio « lecture » = le son continue écran verrouillé
  // et ignore le bouton silencieux.
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* ignoré */ }
  try {
    const settings = (await idb.get('kv', 'settings')) || {};
    state.rate = SPEEDS.includes(settings.rate) ? settings.rate : 1;
    state.loop = !!settings.loop;
    state.muted = !!settings.muted;
    state.listen = !!settings.listen;
    state.kids = !!settings.kids;
    applyKids();
    try { if (!state.kids && localStorage.getItem('lecteur-view') === 'details') setView('details'); } catch (e) { /* ignoré */ }
    const items = (await idb.all('items')) || [];
    items.sort((a, b) => a.order - b.order);
    for (const it of items) {
      const blob = await idb.get('blobs', it.id);
      if (!blob) { idb.del('items', it.id).catch(() => {}); continue; }
      state.urls.set(it.id, URL.createObjectURL(blob));
      state.items.push(it);
    }
    renderPlaylist();
    const startId = state.items.some((x) => x.id === settings.curId) ? settings.curId : (state.items[0] && state.items[0].id);
    if (startId) load(startId, false); else renderAll();
  } catch (e) {
    log('Stockage indisponible : ' + ((e && e.message) || e));
    renderPlaylist(); renderAll();
  }
  renderLog();
  renderStorage();
})();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
}
