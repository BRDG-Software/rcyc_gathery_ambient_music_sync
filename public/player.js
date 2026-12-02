// Synced looping player.
//
// How sync works:
//  1. Clock sync (NTP-style): the page repeatedly asks the server for its time,
//     measures the round trip and keeps the lowest-latency samples, so it knows
//     the server clock to within ~1 ms.
//  2. The track position is a pure function of server time:
//         frame = serverTimeMs * sampleRate / 1000   (mod track length)
//     so every player computes the same frame for the same instant.
//  3. Audio is fetched as raw PCM chunks and scheduled with the Web Audio API
//     at exact audio-clock times (sample accurate, gapless, seamless loop).
//  4. getOutputTimestamp() maps the audio clock to wall-clock time at the
//     speaker (includes output latency). Any remaining drift between the sound
//     card clock and the server clock is corrected by nudging playbackRate by
//     at most 0.2% (inaudible); large errors trigger a quick re-sync.

(() => {
  'use strict';

  // ---- Tunables -----------------------------------------------------------
  const CHUNK_SECONDS = 4;       // size of each PCM fetch
  const LOOKAHEAD_S = 3;         // how far ahead audio is scheduled
  const PREFETCH_S = 40;         // how much audio to keep buffered ahead
  const CLOCK_WINDOW_MS = 20000; // clock samples kept for the offset estimate
  const MAX_RATE_DEV = 0.002;    // max playbackRate correction (±0.2%)
  const DEADBAND_MS = 0.5;       // ignore errors smaller than this
  const CORRECTION_GAIN = 0.6;   // fraction of error corrected per segment
  const RESYNC_MS = 35;          // hard re-sync above this error

  // ---- State --------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  let info = null;          // track metadata from server
  let ctx = null;           // AudioContext
  let master = null;        // master GainNode (volume)
  let session = null;       // current playback session
  let chunkFrames = 0;
  const cache = new Map();  // chunk index -> { promise, buffer }
  let inflight = 0;

  const clock = {
    samples: [],     // { rtt, offset, at }
    offset: null,    // serverTime - performance.now()
    rtt: null,
    ok: false,
    lastOk: 0,
  };
  let ctxPerfDelta = null;  // performanceTime(ms) - contextTime*1000 at the speaker
  let userOffsetMs = Math.max(-150, Math.min(150, Number(load('userOffsetMs', 0)) || 0));
  let volume = Number(load('volume', 0.8));
  let stats = { err: 0, rate: 1, resyncs: 0 };

  function load(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } }
  function save(k, v) { try { localStorage.setItem(k, String(v)); } catch {} }
  const mod = (a, n) => ((a % n) + n) % n;
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

  // ---- Clock sync ---------------------------------------------------------
  async function ping() {
    const t0 = performance.now();
    const r = await fetch('/api/time', { cache: 'no-store' });
    const txt = await r.text();
    const t1 = performance.now();
    const t = JSON.parse(txt).t;
    return { rtt: t1 - t0, offset: t - (t0 + t1) / 2, at: t1 };
  }

  function updateOffset() {
    const cutoff = performance.now() - CLOCK_WINDOW_MS;
    clock.samples = clock.samples.filter((s) => s.at >= cutoff);
    if (!clock.samples.length) return;
    const best = [...clock.samples].sort((a, b) => a.rtt - b.rtt).slice(0, 5);
    const offs = best.map((s) => s.offset).sort((a, b) => a - b);
    const est = offs[Math.floor(offs.length / 2)];
    clock.rtt = best[0].rtt;
    // Smooth small changes; take large changes (first sync, server restart) directly.
    if (clock.offset === null || Math.abs(est - clock.offset) > 50) clock.offset = est;
    else clock.offset += (est - clock.offset) * 0.3;
  }

  async function clockBurst(n) {
    for (let i = 0; i < n; i++) {
      try {
        const smp = await ping();
        // Server restarted (its clock zero moved): drop stale samples.
        if (clock.offset !== null && Math.abs(smp.offset - clock.offset) > 1000) {
          clock.samples = [];
          clock.offset = null;
        }
        clock.samples.push(smp);
        clock.ok = true;
        clock.lastOk = performance.now();
      } catch {
        clock.ok = false;
        break;
      }
    }
    updateOffset();
  }

  async function clockLoop() {
    for (;;) {
      await clockBurst(3);
      await sleep(1000);
    }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---- Time mapping -------------------------------------------------------
  function sampleOutputTimestamp() {
    if (!ctx || ctx.state !== 'running') return;
    let ts = null;
    if (ctx.getOutputTimestamp) ts = ctx.getOutputTimestamp();
    let d;
    if (ts && ts.performanceTime > 0 && ts.contextTime > 0) {
      d = ts.performanceTime - ts.contextTime * 1000;
    } else {
      // Fallback: assume currentTime is "now" plus reported output latency.
      const lat = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
      d = performance.now() - ctx.currentTime * 1000 + lat * 1000;
    }
    // Median of the last ~2 s of readings: robust to callback jitter, still
    // follows slow drift and latency changes (e.g. switching output device).
    deltaSamples.push(d);
    if (deltaSamples.length > 40) deltaSamples.shift();
    const sorted = [...deltaSamples].sort((a, b) => a - b);
    ctxPerfDelta = sorted[Math.floor(sorted.length / 2)];
  }
  const deltaSamples = [];
  // The audio device needs a moment after starting before its timestamps settle.
  const audioClockReady = () => ctx.currentTime > 1.5 && deltaSamples.length >= 30;

  const ctxToServer = (c) => c * 1000 + ctxPerfDelta + clock.offset;
  // Global (un-wrapped) frame that should be heard at a given server time.
  const targetFrame = (serverMs) => ((serverMs - userOffsetMs) * info.sampleRate) / 1000;

  // ---- PCM chunks ---------------------------------------------------------
  function loadChunk(k) {
    let entry = cache.get(k);
    if (entry) return entry.promise;
    entry = { buffer: null, promise: null };
    const startFrame = k * chunkFrames;
    const n = Math.min(chunkFrames, info.frames - startFrame);
    const b0 = info.dataOffset + startFrame * info.blockAlign;
    const b1 = b0 + n * info.blockAlign - 1;
    inflight++;
    entry.promise = fetch('/audio', { headers: { Range: `bytes=${b0}-${b1}` } })
      .then((r) => {
        if (r.status !== 206 && r.status !== 200) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
      })
      .then((ab) => {
        const ch = info.channels;
        const pcm = new Int16Array(ab, 0, n * ch);
        const buf = ctx.createBuffer(ch, n, info.sampleRate);
        for (let c = 0; c < ch; c++) {
          const out = buf.getChannelData(c);
          for (let i = 0, j = c; i < n; i++, j += ch) out[i] = pcm[j] / 32768;
        }
        entry.buffer = buf;
        return buf;
      })
      .catch((e) => {
        cache.delete(k);
        throw e;
      })
      .finally(() => inflight--);
    cache.set(k, entry);
    return entry.promise;
  }

  const numChunks = () => Math.ceil(info.frames / chunkFrames);
  const chunkOfGlobal = (g) => Math.floor(mod(g, info.frames) / chunkFrames);

  function manageCache(g) {
    const N = numChunks();
    const first = chunkOfGlobal(g);
    const ahead = Math.ceil(PREFETCH_S / CHUNK_SECONDS) + 1;
    const keep = new Set();
    for (let i = -1; i <= ahead; i++) keep.add(mod(first + i, N));
    for (const k of cache.keys()) if (!keep.has(k)) cache.delete(k);
    for (let i = 0; i <= ahead && inflight < 3; i++) {
      const k = mod(first + i, N);
      if (!cache.has(k)) loadChunk(k).catch(() => {});
    }
  }

  // ---- Playback -----------------------------------------------------------
  function stopSession(fadeMs = 60) {
    const s = session;
    session = null;
    if (!s) return;
    const t = ctx.currentTime;
    s.bus.gain.cancelScheduledValues(t);
    s.bus.gain.setValueAtTime(s.bus.gain.value, t);
    s.bus.gain.linearRampToValueAtTime(0, t + fadeMs / 1000);
    setTimeout(() => {
      for (const seg of s.segs) { try { seg.src.stop(); } catch {} }
      s.bus.disconnect();
    }, fadeMs + 50);
  }

  async function startSession(reason) {
    if (session && session.starting) return;
    stopSession();
    const s = { starting: true, segs: [], bus: ctx.createGain(), nextG: 0, nextWhen: 0 };
    session = s;
    s.bus.connect(master);
    if (reason) stats.resyncs++;

    // Make sure the audio needed a moment from now is loaded.
    for (let tries = 0; tries < 20 && session === s; tries++) {
      const when = ctx.currentTime + 0.2;
      const g = targetFrame(ctxToServer(when));
      const k = chunkOfGlobal(g);
      const ready = cache.get(k) && cache.get(k).buffer;
      if (!ready) {
        manageCache(g);
        try { await loadChunk(k); } catch { await sleep(500); }
        continue;
      }
      const gi = Math.ceil(g);
      s.nextG = gi;
      s.nextWhen = when + (gi - g) / info.sampleRate;
      s.bus.gain.setValueAtTime(0, ctx.currentTime);
      s.bus.gain.linearRampToValueAtTime(1, s.nextWhen + 0.4);
      s.starting = false;
      return;
    }
    if (session === s) { session = null; s.bus.disconnect(); }
  }

  function schedule() {
    const s = session;
    if (!s || s.starting || clock.offset === null || ctxPerfDelta === null) return;
    const sr = info.sampleRate;
    s.segs = s.segs.filter((seg) => seg.end > ctx.currentTime - 1);
    manageCache(s.nextG);

    while (s.nextWhen < ctx.currentTime + LOOKAHEAD_S) {
      if (s.nextWhen < ctx.currentTime + 0.02) { startSession('underrun'); return; }
      const tf = mod(s.nextG, info.frames);
      const k = Math.floor(tf / chunkFrames);
      const entry = cache.get(k);
      if (!entry || !entry.buffer) { loadChunk(k).catch(() => {}); return; }
      const buf = entry.buffer;
      const within = tf - k * chunkFrames;
      const segFrames = buf.length - within;
      const segDur = segFrames / sr;

      // Where *should* we be when this segment starts?
      const errMs = ((s.nextG - targetFrame(ctxToServer(s.nextWhen))) / sr) * 1000; // >0 = early
      if (Math.abs(errMs) > RESYNC_MS) { startSession('drift'); return; }
      let rate = 1;
      if (Math.abs(errMs) > DEADBAND_MS) {
        rate = 1 - clamp(((errMs / 1000) / segDur) * CORRECTION_GAIN, -MAX_RATE_DEV, MAX_RATE_DEV);
      }

      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = rate;
      src.connect(s.bus);
      src.start(s.nextWhen, within / sr, segDur);
      const end = s.nextWhen + segDur / rate;
      s.segs.push({ src, when: s.nextWhen, end, g0: s.nextG, rate });
      s.nextWhen = end;
      s.nextG += segFrames;
      stats.rate = rate;
    }
  }

  // Measured error of what is being heard right now (for display).
  function currentStatus() {
    if (!session || session.starting) return null;
    const t = ctx.currentTime;
    const seg = session.segs.find((x) => x.when <= t && x.end > t);
    if (!seg) return null;
    const g = seg.g0 + (t - seg.when) * seg.rate * info.sampleRate;
    const errMs = ((g - targetFrame(ctxToServer(t))) / info.sampleRate) * 1000;
    return { g, errMs };
  }

  // ---- Main loop ----------------------------------------------------------
  function tick() {
    if (!ctx || ctx.state !== 'running' || clock.offset === null) return;
    if (!session) { if (audioClockReady()) startSession(); }
    else schedule();
  }

  // ---- UI -----------------------------------------------------------------
  function fmt(sec) {
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  }

  function render() {
    const st = currentStatus();
    const dot = $('dot');
    let state, cls;
    if (!info) { state = 'Connecting to server…'; cls = 'warn'; }
    else if (!ctx || ctx.state !== 'running') { state = 'Click anywhere to start audio'; cls = 'warn'; }
    else if (!st) { state = 'Syncing…'; cls = 'warn'; }
    else if (!clock.ok && performance.now() - clock.lastOk > 5000) { state = 'Playing — server unreachable'; cls = 'bad'; }
    else if (Math.abs(st.errMs) < 2) { state = 'Playing in sync'; cls = 'good'; }
    else { state = 'Playing — adjusting'; cls = 'warn'; }
    $('state').textContent = state;
    dot.className = 'dot ' + cls;
    document.body.classList.toggle('needs-start', !!info && (!ctx || ctx.state !== 'running'));

    if (info) {
      const total = info.frames / info.sampleRate;
      const pos = st ? mod(st.g, info.frames) / info.sampleRate : 0;
      $('pos').textContent = fmt(pos);
      $('dur').textContent = fmt(total);
      $('bar').style.width = ((pos / total) * 100).toFixed(3) + '%';
    }
    $('s-err').textContent = st ? st.errMs.toFixed(2) + ' ms' : '—';
    $('s-rtt').textContent = clock.rtt !== null ? clock.rtt.toFixed(1) + ' ms' : '—';
    $('s-lat').textContent = ctx ? (((ctx.outputLatency || 0) + (ctx.baseLatency || 0)) * 1000).toFixed(1) + ' ms' : '—';
    $('s-rate').textContent = ((stats.rate - 1) * 100).toFixed(3) + ' %';
    $('s-resync').textContent = stats.resyncs;
    requestAnimationFrame(render);
  }

  function setupControls() {
    const vol = $('vol'), off = $('off');
    vol.value = volume;
    off.value = userOffsetMs;
    $('vol-v').textContent = Math.round(volume * 100) + '%';
    $('off-v').textContent = (userOffsetMs > 0 ? '+' : '') + userOffsetMs + ' ms';
    vol.addEventListener('input', () => {
      volume = Number(vol.value);
      save('volume', volume);
      $('vol-v').textContent = Math.round(volume * 100) + '%';
      if (master) master.gain.setTargetAtTime(volume, ctx.currentTime, 0.05);
    });
    off.addEventListener('input', () => {
      userOffsetMs = Number(off.value);
      save('userOffsetMs', userOffsetMs);
      $('off-v').textContent = (userOffsetMs > 0 ? '+' : '') + userOffsetMs + ' ms';
      // Small steps are absorbed by rate correction; big ones re-sync instantly.
    });
    $('toggle-details').addEventListener('click', () => document.body.classList.toggle('show-details'));
  }

  async function resume() {
    if (!ctx) return;
    if (ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
  }

  async function init() {
    setupControls();
    requestAnimationFrame(render);

    for (;;) {
      try { info = await (await fetch('/api/info', { cache: 'no-store' })).json(); break; }
      catch { await sleep(2000); }
    }
    chunkFrames = Math.round(CHUNK_SECONDS * info.sampleRate);

    const AC = window.AudioContext || window.webkitAudioContext;
    try { ctx = new AC({ sampleRate: info.sampleRate, latencyHint: 'playback' }); }
    catch { ctx = new AC({ latencyHint: 'playback' }); }
    master = ctx.createGain();
    master.gain.value = volume;
    master.connect(ctx.destination);

    // Autoplay: works without a click if the browser allows it (see README).
    ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => window.addEventListener(ev, resume));
    resume();

    await clockBurst(15);
    clockLoop();
    setInterval(tick, 100);
    setInterval(sampleOutputTimestamp, 50);
  }

  init();
})();
