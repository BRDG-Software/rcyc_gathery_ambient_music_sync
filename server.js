// Synced background music server.
// Zero dependencies — needs only Node.js (https://nodejs.org, LTS).
//
//   node server.js            (default port 8080)
//   set PORT=9000 && node server.js
//
// Serves the player page, the audio (raw WAV, byte-range requests) and a
// high-resolution clock (/api/time). Every browser syncs its clock to this
// server and schedules playback so that all players output the same sample
// at the same moment.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = parseInt(process.env.PORT || '8080', 10);
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const AUDIO_DIR = path.join(ROOT, 'audio');

// ---- Clock -----------------------------------------------------------------
// Monotonic milliseconds since server start (immune to system clock changes).
// "Track time zero" = server start, so the loop starts from the top whenever
// the server is (re)started.
const now = () => performance.now();

// ---- Audio file ------------------------------------------------------------
function findWav() {
  const preferred = path.join(AUDIO_DIR, 'track.wav');
  if (fs.existsSync(preferred)) return preferred;
  const wavs = fs.existsSync(AUDIO_DIR)
    ? fs.readdirSync(AUDIO_DIR).filter((f) => f.toLowerCase().endsWith('.wav'))
    : [];
  if (!wavs.length) {
    console.error(`No .wav file found in ${AUDIO_DIR}`);
    process.exit(1);
  }
  return path.join(AUDIO_DIR, wavs[0]);
}

function parseWav(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(1 << 16);
  fs.readSync(fd, head, 0, head.length, 0);
  const size = fs.fstatSync(fd).size;
  fs.closeSync(fd);
  if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a RIFF/WAVE file');
  }
  let p = 12;
  let fmt = null;
  while (p + 8 <= head.length) {
    const id = head.toString('ascii', p, p + 4);
    const len = head.readUInt32LE(p + 4);
    if (id === 'fmt ') {
      fmt = {
        format: head.readUInt16LE(p + 8),
        channels: head.readUInt16LE(p + 10),
        sampleRate: head.readUInt32LE(p + 12),
        blockAlign: head.readUInt16LE(p + 20),
        bitsPerSample: head.readUInt16LE(p + 22),
      };
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV data chunk before fmt chunk');
      if (fmt.bitsPerSample !== 16 || (fmt.format !== 1 && fmt.format !== 0xfffe)) {
        throw new Error('WAV must be 16-bit PCM');
      }
      const dataOffset = p + 8;
      const dataBytes = Math.min(len, size - dataOffset);
      return { ...fmt, dataOffset, frames: Math.floor(dataBytes / fmt.blockAlign) };
    }
    p += 8 + len + (len & 1);
  }
  throw new Error('WAV data chunk not found');
}

const WAV_PATH = findWav();
const WAV = parseWav(WAV_PATH);
const WAV_SIZE = fs.statSync(WAV_PATH).size;

// ---- HTTP ------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function serveAudio(req, res) {
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  if (!range) {
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': WAV_SIZE, 'Accept-Ranges': 'bytes' });
    fs.createReadStream(WAV_PATH).pipe(res);
    return;
  }
  const start = parseInt(range[1], 10);
  const end = range[2] ? Math.min(parseInt(range[2], 10), WAV_SIZE - 1) : WAV_SIZE - 1;
  if (start > end || start >= WAV_SIZE) {
    res.writeHead(416, { 'Content-Range': `bytes */${WAV_SIZE}` });
    res.end();
    return;
  }
  res.writeHead(206, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': end - start + 1,
    'Content-Range': `bytes ${start}-${end}/${WAV_SIZE}`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=86400',
  });
  fs.createReadStream(WAV_PATH, { start, end }).pipe(res);
}

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/api/time') {
    // Timestamp as late as possible, right before the response goes out.
    sendJson(res, { t: now() });
  } else if (urlPath === '/api/info') {
    sendJson(res, {
      sampleRate: WAV.sampleRate,
      channels: WAV.channels,
      blockAlign: WAV.blockAlign,
      frames: WAV.frames,
      dataOffset: WAV.dataOffset,
      file: path.basename(WAV_PATH),
      serverTime: now(),
    });
  } else if (urlPath === '/audio') {
    serveAudio(req, res);
  } else {
    serveStatic(req, res, urlPath);
  }
});

server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;

server.listen(PORT, '0.0.0.0', () => {
  const mins = (WAV.frames / WAV.sampleRate / 60).toFixed(1);
  console.log(`Synced music server running.`);
  console.log(`Track: ${path.basename(WAV_PATH)}  (${mins} min, ${WAV.sampleRate} Hz, ${WAV.channels} ch)`);
  console.log(`Open one of these addresses on each PC:`);
  console.log(`   http://localhost:${PORT}   (this PC)`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`   http://${a.address}:${PORT}`);
    }
  }
  console.log(`Keep this window open. Press Ctrl+C to stop.`);
});
