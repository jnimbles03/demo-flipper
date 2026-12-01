/**
 * Spec for the Generate HTML loop in index.html.
 *
 * These tests fail while that loop is unbounded: a short video whose container
 * duration is hours long causes every capture step to retain another encoded
 * image, and a capture interval that is not a positive finite number keeps
 * seeking and retaining images. They pass once a non-positive capture step is
 * refused before any image is retained, and once a successful export retains
 * at most MAX_EXPORT_FRAMES images and only then builds the download.
 *
 * The preview sampler (at most 20 frames) is not this bug and is only checked
 * so it is not confused with export. Loading a remote URL is not covered:
 * cross-origin canvas export stops on the first tainted frame.
 *
 * Run from the repository root:
 *   npm install
 *   npm test
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test, before, after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import puppeteer from 'puppeteer-core';

const INDEX_HTML = path.resolve('index.html');
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';

/** One minute of flipbook at the page's default 0.5s capture step. */
const MAX_EXPORT_FRAMES = 240;

/** Container duration, in seconds, written into the short attack file. */
const CLAIMED_DURATION_SECONDS = 10000;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'flipper-export-'));

/**
 * Frames the export loop retains for a finite duration.
 * Mirrors index.html: start at 0, keep one image, add step, stop once the
 * clock has reached the media duration.
 */
function naturalFrameCount(durationSeconds, captureN) {
  const step = captureN / 30;
  if (!Number.isFinite(durationSeconds) || !Number.isFinite(step) || step <= 0) {
    return Infinity;
  }
  let frames = 0;
  let curTime = 0;
  while (frames < 1_000_000) {
    frames += 1;
    curTime += step;
    if (curTime >= durationSeconds) break;
  }
  return frames;
}

function readId(buf, offset) {
  let length = 1;
  let mask = 0x80;
  while ((buf[offset] & mask) === 0) {
    length += 1;
    mask >>= 1;
    if (length > 8) throw new Error('bad EBML id');
  }
  return { value: Number(buf.readUIntBE(offset, length)), length, next: offset + length };
}

function readSize(buf, offset) {
  let length = 1;
  let mask = 0x80;
  while ((buf[offset] & mask) === 0) {
    length += 1;
    mask >>= 1;
    if (length > 8) throw new Error('bad EBML size');
  }
  let value = buf[offset] & (mask - 1);
  for (let i = 1; i < length; i += 1) value = value * 256 + buf[offset + i];
  return { value, length, next: offset + length };
}

/**
 * Matroska Duration is a float in TimestampScale units (default 1e6 ns).
 * Chrome 157 reports that value as HTMLMediaElement.duration in seconds.
 */
function patchWebmDuration(filePath, durationSeconds) {
  const buf = fs.readFileSync(filePath);
  let timescale = 1_000_000;
  let durationOffset = -1;
  let offset = 0;
  while (offset + 2 < buf.length) {
    const id = readId(buf, offset);
    const size = readSize(buf, id.next);
    const payload = size.next;
    if (id.value === 0x2ad7b1) {
      timescale = 0;
      for (let i = 0; i < size.value; i += 1) timescale = timescale * 256 + buf[payload + i];
    }
    if (id.value === 0x4489) {
      if (size.value !== 8) throw new Error(`Duration element width ${size.value}`);
      durationOffset = payload;
    }
    const isContainer = id.value === 0x1a45dfa3 || id.value === 0x18538067
      || id.value === 0x1549a966 || id.value === 0x1654ae6b
      || id.value === 0x1f43b675 || id.value === 0x114d9b74
      || id.value === 0x1c53bb6b;
    offset = isContainer ? payload : payload + size.value;
    if (!isContainer && offset <= payload) break;
  }
  if (durationOffset < 0) throw new Error('WebM Duration element not found');
  if (!Number.isFinite(timescale) || timescale <= 0) throw new Error(`bad TimestampScale ${timescale}`);
  const units = durationSeconds * (1e9 / timescale);
  buf.writeDoubleBE(units, durationOffset);
  fs.writeFileSync(filePath, buf);
}

function makeVideo(name, seconds) {
  const filePath = path.join(TMP, name);
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=red:s=64x64:r=30:d=${seconds}`,
    '-c:v', 'libvpx', '-b:v', '40k', '-an', filePath,
  ], { stdio: 'inherit' });
  return filePath;
}

describe('flipbook export bounds', { concurrency: 1 }, () => {
  /** @type {import('puppeteer-core').Browser} */
  let browser;

  before(async () => {
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  });

  after(async () => {
    await browser?.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  });

  test('default Generate HTML stops retaining frames when container duration is huge', { timeout: 120_000 }, async () => {
    const samplesSeconds = 0.2;
    const filePath = makeVideo('long-container.webm', samplesSeconds);
    patchWebmDuration(filePath, CLAIMED_DURATION_SECONDS);

    const page = await openPage();
    try {
      await dropVideo(page, filePath);
      const loaded = await waitUntilEditable(page);
      assert.equal(loaded.crossOrigin, null, 'a local drop must clear crossorigin so canvas export runs');
      assert.equal(loaded.captureN, '15', 'attack uses the default capture interval');
      assert.equal(loaded.resizeWidth, '1400', 'attack uses the default resize width');
      assert.ok(loaded.previewFrames <= 20, `preview is capped, saw ${loaded.previewFrames}`);
      assert.ok(
        loaded.duration >= CLAIMED_DURATION_SECONDS / 2,
        `precondition: browser should honor the patched container duration, saw ${loaded.duration}`,
      );
      const uncapped = naturalFrameCount(loaded.duration, 15);
      assert.ok(uncapped > MAX_EXPORT_FRAMES, `precondition: ${uncapped} frames would be required to reach the claimed duration`);

      const outcome = await clickGenerate(page, { stopAbove: MAX_EXPORT_FRAMES });
      assert.ok(
        outcome.retained <= MAX_EXPORT_FRAMES,
        `export retained ${outcome.retained} encoded frames (currentTime ${outcome.currentTime}, duration ${outcome.duration}) for a ${samplesSeconds}s file. ` +
          `At most ${MAX_EXPORT_FRAMES} images may be retained. Outcome: ${JSON.stringify(outcome)}`,
      );
      assert.ok(outcome.clicks <= 1, `export started more than one download: ${outcome.clicks}`);
      if (outcome.clicks === 1) {
        assert.ok(
          outcome.images <= MAX_EXPORT_FRAMES + 1,
          `downloaded HTML contains ${outcome.images} image URLs`,
        );
      }
    } finally {
      await page.close();
    }
  });

  test('choosing a file feeds the same unbounded export as a drop', { timeout: 120_000 }, async () => {
    const filePath = makeVideo('long-container-input.webm', 0.2);
    patchWebmDuration(filePath, CLAIMED_DURATION_SECONDS);
    const page = await openPage();
    try {
      await chooseVideo(page, filePath);
      const loaded = await waitUntilEditable(page);
      assert.equal(loaded.crossOrigin, null);
      assert.ok(loaded.duration >= CLAIMED_DURATION_SECONDS / 2);
      const outcome = await clickGenerate(page, { stopAbove: MAX_EXPORT_FRAMES });
      assert.ok(
        outcome.retained <= MAX_EXPORT_FRAMES,
        `file input export retained ${outcome.retained} frames for duration ${outcome.duration}`,
      );
    } finally {
      await page.close();
    }
  });

  test('capture interval of zero retains nothing and does not download', { timeout: 30_000 }, async () => {
    const filePath = makeVideo('step-zero.webm', 0.2);
    const page = await openPage();
    try {
      await setNumber(page, '#captureN', '0');
      await chooseVideo(page, filePath);
      await waitUntilEditable(page);
      const outcome = await clickGenerate(page, { stopAbove: 12, refuse: true });
      assert.equal(outcome.retained, 0, `zero capture step retained ${outcome.retained} frames while currentTime stayed ${outcome.times.join(',')}`);
      assert.equal(outcome.clicks, 0, 'zero capture step must not build the download');
      assert.equal(outcome.images, 0);
    } finally {
      await page.close();
    }
  });

  test('negative capture interval retains nothing and does not download', { timeout: 30_000 }, async () => {
    const filePath = makeVideo('step-negative.webm', 0.2);
    const page = await openPage();
    try {
      await setNumber(page, '#captureN', '-5');
      await chooseVideo(page, filePath);
      await waitUntilEditable(page);
      const outcome = await clickGenerate(page, { stopAbove: 12, refuse: true });
      assert.equal(outcome.retained, 0, `negative capture step retained ${outcome.retained} frames (times ${outcome.times.join(',')})`);
      assert.equal(outcome.clicks, 0, 'negative capture step must not build the download');
      assert.equal(outcome.images, 0);
    } finally {
      await page.close();
    }
  });

  test('a short video with an honest duration still downloads its frames', { timeout: 30_000 }, async () => {
    const filePath = makeVideo('honest-short.webm', 0.2);
    const page = await openPage();
    try {
      await chooseVideo(page, filePath);
      const loaded = await waitUntilEditable(page);
      const expected = naturalFrameCount(loaded.duration, Number(loaded.captureN));
      assert.ok(expected >= 1 && expected <= 3, `precondition: short file should be a few frames, got ${expected} from duration ${loaded.duration}`);
      const outcome = await clickGenerate(page, { stopAbove: MAX_EXPORT_FRAMES });
      assert.equal(outcome.retained, expected, `honest short export retained ${outcome.retained}, expected ${expected}; ${JSON.stringify(outcome)}`);
      assert.equal(outcome.clicks, 1);
      assert.equal(outcome.downloadName, 'advisor.html');
      assert.equal(outcome.status, 'Done!');
    } finally {
      await page.close();
    }
  });

  test('a multi-second video still downloads every capture step under the cap', { timeout: 30_000 }, async () => {
    const filePath = makeVideo('honest-two-seconds.webm', 2);
    const page = await openPage();
    try {
      await chooseVideo(page, filePath);
      const loaded = await waitUntilEditable(page);
      const expected = naturalFrameCount(loaded.duration, Number(loaded.captureN));
      assert.ok(expected > 1 && expected <= MAX_EXPORT_FRAMES, `precondition: expected ${expected} from duration ${loaded.duration}`);
      const outcome = await clickGenerate(page, { stopAbove: MAX_EXPORT_FRAMES });
      assert.equal(outcome.retained, expected, JSON.stringify(outcome));
      assert.equal(outcome.clicks, 1);
      assert.equal(outcome.status, 'Done!');
    } finally {
      await page.close();
    }
  });

  async function openPage() {
    const page = await browser.newPage();
    page.on('pageerror', (error) => {
      page.__pageErrors = page.__pageErrors || [];
      page.__pageErrors.push(String(error));
    });
    await page.goto(`file://${INDEX_HTML}`);
    await page.evaluate(() => {
      window.__retained = 0;
      window.__dataUrls = 0;
      window.__times = [];
      window.__clicks = [];
      window.__images = 0;
      const originalPush = Array.prototype.push;
      Array.prototype.push = function (...items) {
        for (const item of items) {
          if (typeof item === 'string' && item.startsWith('data:image/')) window.__retained += 1;
        }
        return originalPush.apply(this, items);
      };
      const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
      HTMLCanvasElement.prototype.toDataURL = function (...args) {
        window.__dataUrls += 1;
        const video = document.getElementById('hiddenVideo');
        window.__times.push(video.currentTime);
        return originalToDataURL.apply(this, args);
      };
      const OriginalBlob = window.Blob;
      window.Blob = function Blob(parts, options) {
        const text = (parts || []).map((part) => (typeof part === 'string' ? part : '')).join('');
        const found = text.match(/data:image\/webp/g);
        if (found) window.__images += found.length;
        return new OriginalBlob(parts, options);
      };
      HTMLAnchorElement.prototype.click = function click() {
        window.__clicks.push(this.download || '');
      };
    });
    return page;
  }

  async function snapshot(page) {
    return page.evaluate(() => {
      const video = document.getElementById('hiddenVideo');
      const error = document.getElementById('error-msg');
      const button = document.getElementById('processBtn');
      return {
        retained: window.__retained,
        dataUrls: window.__dataUrls,
        times: window.__times.slice(0, 12),
        clicks: window.__clicks.length,
        downloadName: window.__clicks[0] || '',
        images: window.__images,
        status: document.getElementById('status').innerText,
        errorVisible: error.style.display === 'block',
        error: error.innerText,
        buttonDisabled: button.disabled,
        duration: video.duration,
        currentTime: video.currentTime,
      };
    });
  }

  async function dropVideo(page, filePath) {
    const bytes = fs.readFileSync(filePath);
    await page.evaluate((base64) => {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const file = new File([bytes], 'clip.webm', { type: 'video/webm' });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      document.getElementById('drop-area').dispatchEvent(new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
      }));
    }, bytes.toString('base64'));
  }

  async function chooseVideo(page, filePath) {
    const input = await page.$('#fileInput');
    await input.uploadFile(filePath);
  }

  async function setNumber(page, selector, value) {
    await page.$eval(selector, (element, next) => {
      element.value = next;
      element.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
  }

  async function waitUntilEditable(page) {
    const handle = await page.waitForFunction(() => {
      const section = document.getElementById('crop-section');
      const shown = getComputedStyle(section).display !== 'none';
      const preview = document.getElementById('preview-info').innerText;
      const error = document.getElementById('error-msg').innerText;
      if (error) return { error };
      if (shown && preview.startsWith('Previewing:')) {
        const video = document.getElementById('hiddenVideo');
        const match = preview.match(/Previewing:\s*(\d+)/);
        return {
          duration: video.duration,
          crossOrigin: video.getAttribute('crossorigin'),
          captureN: document.getElementById('captureN').value,
          resizeWidth: document.getElementById('resizeWidth').value,
          previewFrames: match ? Number(match[1]) : -1,
          preview,
        };
      }
      return false;
    }, { timeout: 15_000, polling: 50 });
    const loaded = await handle.jsonValue();
    assert.ok(!loaded.error, `video failed to load: ${loaded.error}`);
    return loaded;
  }

  async function clickGenerate(page, { stopAbove, refuse = false }) {
    await page.click('#processBtn');
    const started = Date.now();
    let sawDisabled = false;
    let last = null;
    while (Date.now() - started < 90_000) {
      last = await snapshot(page);
      if (last.buttonDisabled) sawDisabled = true;
      const stillRunning = last.buttonDisabled && !last.errorVisible && (last.status.startsWith('Processing') || last.retained === 0);
      if (last.retained > stopAbove || last.dataUrls > stopAbove) {
        await page.goto('about:blank').catch(() => {});
        return { ...last, outcome: 'exceeded' };
      }
      if (refuse && (last.clicks > 0 || (last.retained > 0 && !stillRunning))) {
        await page.goto('about:blank').catch(() => {});
        return { ...last, outcome: 'exceeded' };
      }
      if (!refuse && (last.clicks > 0 || last.status === 'Done!' || last.errorVisible)) {
        return { ...last, outcome: 'settled' };
      }
      if (refuse && last.retained === 0 && last.clicks === 0) {
        if (last.errorVisible) return { ...last, outcome: 'refused' };
        if (sawDisabled && !last.buttonDisabled && !last.status.startsWith('Processing')) {
          return { ...last, outcome: 'refused' };
        }
        if (!sawDisabled && Date.now() - started > 1500 && !stillRunning) {
          return { ...last, outcome: 'refused' };
        }
      }
      await delay(20);
    }
    return { ...last, outcome: 'timeout' };
  }
});
