/**
 * Spec for the flipbook preview memory budget.
 *
 * These tests fail while index.html sizes canvases and caches raw frames
 * from the video sample-entry dimensions with no pixel cap. They pass once
 * every canvas assignment, getImageData, and ImageData construction stays
 * inside the budget below, and a failed preview allocation cannot leave
 * caching stuck.
 *
 * Run: node --test tests/preview-memory-budget.test.mjs
 * Requires Google Chrome on PATH (google-chrome).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'base-64x64.mp4');

/** Source frames and preview outputs must fit in a 1920 by 1080 budget. */
const MAX_SIDE = 1920;
const MAX_PIXELS = 1920 * 1080;

const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flipper-videos-'));
let server;
let origin;
let chrome;
let browser;

function overBudget(width, height) {
  return !Number.isFinite(width) || !Number.isFinite(height)
    || width > MAX_SIDE || height > MAX_SIDE
    || width * height > MAX_PIXELS;
}

function budgetProblems(allocs) {
  const problems = [];
  for (const alloc of allocs) {
    if (!overBudget(alloc.width, alloc.height)) continue;
    problems.push(
      `${alloc.kind} ${alloc.width}x${alloc.height}`
      + ` (${alloc.pixels} px, ${alloc.bytes} bytes${alloc.ok === false ? `, ${alloc.error}` : ''})`,
    );
  }
  return problems;
}

/**
 * Patch the avc1 visual sample entry (and the tkhd display size) of the
 * 64x64 fixture. Chrome 157 reports videoWidth/videoHeight from the avc1
 * sample entry at loadedmetadata; the coded sample stays 64x64.
 */
function videoWithSampleSize(width, height) {
  const data = Buffer.from(fs.readFileSync(FIXTURE));
  const tkhd = data.indexOf(Buffer.from('tkhd'));
  const avc1 = data.indexOf(Buffer.from('avc1'), tkhd);
  assert.ok(tkhd > 0 && avc1 > tkhd, 'fixture is not the expected mp4');
  assert.equal(data.readUInt16BE(avc1 + 28), 64);
  assert.equal(data.readUInt16BE(avc1 + 30), 64);
  data.writeUInt32BE(width << 16, tkhd + 80);
  data.writeUInt32BE(height << 16, tkhd + 84);
  data.writeUInt16BE(width, avc1 + 28);
  data.writeUInt16BE(height, avc1 + 30);
  const name = `${width}x${height}.mp4`;
  const file = path.join(videoDir, name);
  fs.writeFileSync(file, data);
  return { file, urlPath: `/videos/${name}` };
}

function getText(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });
}

function startServer() {
  const indexHtml = path.join(ROOT, 'index.html');
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let file = null;
    if (url.pathname === '/' || url.pathname === '/index.html') file = indexHtml;
    else if (url.pathname.startsWith('/videos/')) {
      file = path.join(videoDir, path.basename(url.pathname));
    }
    if (!file || !fs.existsSync(file)) {
      res.statusCode = 404;
      res.end('missing');
      return;
    }
    const ext = path.extname(file);
    res.setHeader('Content-Type', ext === '.mp4' ? 'video/mp4' : 'text/html; charset=utf-8');
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      origin = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}

async function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flipper-chrome-'));
  chrome = spawn('google-chrome', [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--remote-debugging-port=9444',
    `--user-data-dir=${profile}`,
    'about:blank',
  ], { stdio: 'ignore' });
  let version;
  for (let i = 0; i < 40; i += 1) {
    try {
      version = JSON.parse(await getText('http://127.0.0.1:9444/json/version'));
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  if (!version) throw new Error('Chrome DevTools did not start');
  const list = JSON.parse(await getText('http://127.0.0.1:9444/json/list'));
  const page = list.find((target) => target.type === 'page');
  browser = await connect(page.webSocketDebuggerUrl);
  await browser.send('Page.enable');
  await browser.send('Runtime.enable');
  await browser.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      window.__allocs = [];
      window.__metas = [];
      document.addEventListener('loadedmetadata', (event) => {
        const target = event.target;
        if (!target || target.tagName !== 'VIDEO') return;
        window.__metas.push({ w: target.videoWidth, h: target.videoHeight });
      }, true);
      function record(kind, width, height, extra) {
        const w = Number(width);
        const h = Number(height);
        window.__allocs.push({
          kind, width: w, height: h, pixels: w * h, bytes: w * h * 4, ...extra,
        });
      }
      const widthDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width');
      const heightDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height');
      Object.defineProperty(HTMLCanvasElement.prototype, 'width', {
        configurable: true,
        get() { return widthDesc.get.call(this); },
        set(value) {
          widthDesc.set.call(this, value);
          record('canvas.width', this.width, this.height, { requested: Number(value) });
        },
      });
      Object.defineProperty(HTMLCanvasElement.prototype, 'height', {
        configurable: true,
        get() { return heightDesc.get.call(this); },
        set(value) {
          heightDesc.set.call(this, value);
          record('canvas.height', this.width, this.height, { requested: Number(value) });
        },
      });
      const originalGetImageData = CanvasRenderingContext2D.prototype.getImageData;
      CanvasRenderingContext2D.prototype.getImageData = function (x, y, w, h) {
        try {
          const image = originalGetImageData.apply(this, arguments);
          record('getImageData', image.width, image.height, { bytes: image.data.byteLength, ok: true });
          return image;
        } catch (error) {
          record('getImageData', w, h, { ok: false, error: error.name });
          throw error;
        }
      };
      const OriginalImageData = window.ImageData;
      function RecordingImageData(...args) {
        const width = args[0] && args[0].buffer ? args[1] : args[0];
        const height = args[0] && args[0].buffer ? args[2] : args[1];
        record('ImageData', width, height, { ok: true });
        return new OriginalImageData(...args);
      }
      RecordingImageData.prototype = OriginalImageData.prototype;
      window.ImageData = RecordingImageData;
    `,
  });
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    }
  });
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const callId = ++id;
          return new Promise((resolveCall, rejectCall) => {
            pending.set(callId, { resolve: resolveCall, reject: rejectCall });
            ws.send(JSON.stringify({ id: callId, method, params }));
          });
        },
        close() { ws.close(); },
      });
    });
    ws.addEventListener('error', reject);
  });
}

async function openApp() {
  await browser.send('Page.navigate', { url: `${origin}/index.html?r=${Math.random()}` });
  await new Promise((r) => setTimeout(r, 250));
}

async function snapshot() {
  const result = await browser.send('Runtime.evaluate', {
    expression: `({
      info: document.getElementById('preview-info').innerText,
      status: document.getElementById('status').innerText,
      error: document.getElementById('error-msg').innerText,
      cross: document.getElementById('hiddenVideo').getAttribute('crossorigin'),
      crop: [document.getElementById('cropCanvas').width, document.getElementById('cropCanvas').height],
      preview: [document.getElementById('previewCanvas').width, document.getElementById('previewCanvas').height],
      metas: window.__metas,
      allocs: window.__allocs
    })`,
    returnByValue: true,
  });
  return result.result.value;
}

async function waitForPreview(timeoutMs = 8000) {
  const start = Date.now();
  let state = await snapshot();
  while (Date.now() - start < timeoutMs) {
    if (state.info.startsWith('Previewing') || state.error) return state;
    await new Promise((r) => setTimeout(r, 100));
    state = await snapshot();
  }
  return state;
}

async function dropVideo(file, { captureN, scrollSpeed } = {}) {
  await openApp();
  const assignments = [];
  if (captureN != null) assignments.push(`document.getElementById('captureN').value='${captureN}'`);
  if (scrollSpeed != null) assignments.push(`document.getElementById('scrollSpeed').value='${scrollSpeed}'`);
  if (assignments.length) {
    await browser.send('Runtime.evaluate', { expression: assignments.join(';') });
  }
  const doc = await browser.send('DOM.getDocument', { depth: 0 });
  const node = await browser.send('DOM.querySelector', {
    nodeId: doc.root.nodeId,
    selector: '#fileInput',
  });
  await browser.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [file] });
}

before(async () => {
  await startServer();
  await launchChrome();
});

after(async () => {
  if (browser) browser.close();
  if (chrome) chrome.kill();
  if (server) server.close();
});

test('a normal 64x64 video stays inside the 1920x1080 budget', async () => {
  const { file } = videoWithSampleSize(64, 64);
  await dropVideo(file, { scrollSpeed: 600000 });
  const state = await waitForPreview();
  assert.equal(state.info, 'Previewing: 3 frames');
  assert.deepEqual(budgetProblems(state.allocs), []);
});

test('a declared 1000x1059 sample entry caches twenty over-budget preview frames', async () => {
  const { file } = videoWithSampleSize(1000, 1059);
  await dropVideo(file, { captureN: 1, scrollSpeed: 600000 });
  const state = await waitForPreview();
  assert.ok(
    state.metas.some((meta) => meta.w === 1000 && meta.h === 1059),
    'browser did not expose the declared sample size at loadedmetadata',
  );
  assert.equal(state.cross, null, 'dropped files clear the crossorigin flag');
  const frames = state.allocs.filter((alloc) => alloc.kind === 'getImageData' && alloc.ok);
  assert.equal(frames.length, 20);
  assert.deepEqual(budgetProblems(state.allocs), []);
});

test('a declared 2048x1152 sample entry sizes the crop canvas past the budget', async () => {
  const { file } = videoWithSampleSize(2048, 1152);
  await dropVideo(file, { scrollSpeed: 600000 });
  const state = await waitForPreview();
  assert.ok(state.metas.some((meta) => meta.w === 2048 && meta.h === 1152));
  assert.deepEqual(budgetProblems(state.allocs), []);
});

test('loading that file by URL takes the same uncapped preview path', async () => {
  const { urlPath } = videoWithSampleSize(1000, 1059);
  await openApp();
  await browser.send('Runtime.evaluate', {
    expression: `document.getElementById('scrollSpeed').value='600000';
      document.getElementById('urlInput').value=${JSON.stringify(`${origin}${urlPath}`)};
      loadFromUrl();`,
  });
  const state = await waitForPreview();
  assert.equal(state.cross, 'anonymous');
  assert.ok(state.metas.some((meta) => meta.w === 1000 && meta.h === 1059));
  assert.deepEqual(budgetProblems(state.allocs), []);
});

test('Generate HTML copies the over-budget preview frame', async () => {
  const { file } = videoWithSampleSize(1000, 1059);
  await dropVideo(file, { scrollSpeed: 600000 });
  const ready = await waitForPreview();
  assert.ok(ready.info.startsWith('Previewing'));
  const before = ready.allocs.length;
  await browser.send('Runtime.evaluate', {
    expression: `document.getElementById('processBtn').click()`,
  });
  const start = Date.now();
  let state = await snapshot();
  while (Date.now() - start < 4000) {
    const added = state.allocs.slice(before);
    if (added.some((alloc) => alloc.kind === 'getImageData')) break;
    await new Promise((r) => setTimeout(r, 100));
    state = await snapshot();
  }
  const added = state.allocs.slice(before);
  assert.ok(added.some((alloc) => alloc.kind === 'getImageData'), 'process path did not read a frame');
  assert.deepEqual(budgetProblems(added), []);
});

test('a tall 2x1080 sample entry does not wedge preview caching when output exceeds the budget', async () => {
  const { file } = videoWithSampleSize(2, 1080);
  await dropVideo(file, { scrollSpeed: 600000 });
  await new Promise((r) => setTimeout(r, 1000));
  const stuck = await snapshot();
  await browser.send('Runtime.evaluate', {
    expression: `document.getElementById('resizeWidth').value='2';
      document.getElementById('resizeWidth').dispatchEvent(new Event('change'));`,
  });
  await new Promise((r) => setTimeout(r, 1500));
  const after = await snapshot();
  const newAllocs = after.allocs.slice(stuck.allocs.length);
  const safeFrame = newAllocs.some((alloc) => alloc.kind === 'getImageData' && alloc.ok && !overBudget(alloc.width, alloc.height));
  const problems = [
    ...budgetProblems(after.allocs),
    ...(after.info === 'Generating Preview...' ? ['preview stayed on "Generating Preview..." after a failed allocation'] : []),
    ...(!safeFrame ? ['lowering resize width did not produce an in-budget frame, so caching is still stuck'] : []),
  ];
  assert.deepEqual(problems, []);
});
