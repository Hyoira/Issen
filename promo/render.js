// Renders promo/showcase.html scenes to FHD (1920x1080) MP4 and GIF via headless Chrome + ffmpeg.
// Usage: node promo/render.js [sceneName]
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const FPS = 30;
const PORT = 9229;
const ROOT = __dirname;
const OUT_DIR = path.join(ROOT, 'out');
const HTML_URL = 'file:///' + path.join(ROOT, 'showcase.html').replace(/\\/g, '/');
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) { console.error('Chrome/Edge not found'); process.exit(1); }

fs.mkdirSync(OUT_DIR, { recursive: true });
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'issen-cdp-'));

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { this.ws.close(); }
}

async function waitForTarget() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for Chrome DevTools');
}

function runFfmpeg(args) {
  const r = spawnSync('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr.toString().slice(-600)}`);
}

async function renderScene(cdp, name, dur) {
  const frames = Math.round(dur * FPS);
  const mp4 = path.join(OUT_DIR, `${name}.mp4`);
  const gif = path.join(OUT_DIR, `${name}.gif`);

  await cdp.send('Runtime.evaluate', { expression: `window.initScene(${JSON.stringify(name)})` });

  const ff = spawn('ffmpeg', [
    '-y',
    '-f', 'image2pipe',
    '-vcodec', 'png',
    '-framerate', String(FPS),
    '-i', '-',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-crf', '16',
    '-movflags', '+faststart',
    mp4,
  ], { stdio: ['pipe', 'ignore', 'pipe'] });

  let ffErr = '';
  ff.stderr.on('data', (d) => { ffErr += d.toString(); });

  for (let f = 0; f < frames; f++) {
    await cdp.send('Runtime.evaluate', { expression: `window.renderFrame(${f}, ${FPS})` });
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const buf = Buffer.from(data, 'base64');
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
  }
  ff.stdin.end();
  await new Promise((resolve, reject) => {
    ff.on('close', (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg mp4 exit ${code}: ${ffErr.slice(-500)}`)));
  });

  // Convert FHD MP4 -> FHD GIF (1920x1080) with 2-pass optimal palette for crisp Paper & Ink colors
  runFfmpeg([
    '-y',
    '-i', mp4,
    '-vf', `fps=${FPS},scale=1920:1080:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=64:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`,
    '-loop', '0',
    gif,
  ]);

  const mp4KB = Math.round(fs.statSync(mp4).size / 1024);
  const gifKB = Math.round(fs.statSync(gif).size / 1024);
  console.log(`${name}: ${frames}f (${dur}s) -> mp4 ${mp4KB} KB, gif ${gifKB} KB`);
}

(async () => {
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    '--window-size=1920,1080',
    '--force-device-scale-factor=1',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: 'ignore' });

  try {
    const wsUrl = await waitForTarget();
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    const cdp = new CDP(ws);

    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false,
    });
    await cdp.send('Page.navigate', { url: HTML_URL });
    await new Promise((r) => setTimeout(r, 500));

    const { result } = await cdp.send('Runtime.evaluate', {
      expression: 'JSON.stringify(window.SCENES)',
      returnByValue: true,
    });
    const allScenes = JSON.parse(result.value);
    const filter = process.argv[2];
    const targetScenes = filter ? allScenes.filter((s) => s.name === filter) : allScenes;

    for (const s of targetScenes) {
      await renderScene(cdp, s.name, s.dur);
    }
    cdp.close();
  } finally {
    chrome.kill();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
})().catch((e) => { console.error(e); process.exit(1); });
