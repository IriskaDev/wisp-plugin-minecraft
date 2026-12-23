'use strict';

/**
 * Persistent hidden Electron WebGL2 RGB-D render worker for @wisp/plugin-minecraft.
 *
 * Exposes a token-authenticated localhost-only HTTP API (`127.0.0.1:0`):
 *   GET  /health   -> { ok: true, webgl2: true }
 *   POST /textures -> { textures: Record<string, base64Png> }
 *   POST /render   -> binary [u32 headerLen][headerJson][rgbaBytes][depthFloat32Bytes]
 *   POST /shutdown -> cleanly tears down Electron process
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const TOKEN = process.env.WISP_VISION_TOKEN || '';
const READY_FILE = process.env.WISP_VISION_READY_FILE || '';
const THREE_URL = process.env.WISP_VISION_THREE_URL || '';

if (!TOKEN || !READY_FILE || !THREE_URL) {
  process.stderr.write('[wisp-vision-worker] Missing required environment variables\n');
  process.exit(2);
}

app.disableHardwareAcceleration = false;
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-webgl');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let win = null;
let server = null;
let reqSeq = 0;
const pending = new Map();

function callRenderer(channel, payload, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (!win || win.isDestroyed()) {
      reject(new Error('Renderer window not available'));
      return;
    }
    const id = ++reqSeq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Renderer IPC timeout on ${channel}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    win.webContents.send(channel, { id, payload });
  });
}

ipcMain.on('vision-reply', (_event, msg) => {
  const slot = pending.get(msg.id);
  if (!slot) return;
  pending.delete(msg.id);
  clearTimeout(slot.timer);
  if (msg.ok) {
    slot.resolve(msg.data);
  } else {
    slot.reject(new Error(msg.error || 'Unknown renderer error'));
  }
});

function readJsonBody(req, maxBytes = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function startHttpServer() {
  server = http.createServer(async (req, res) => {
    const auth = req.headers['x-wisp-vision-token'];
    if (auth !== TOKEN) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
      return;
    }

    try {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, webgl2: true }));
        return;
      }

      if (req.method === 'POST' && req.url === '/textures') {
        const body = await readJsonBody(req);
        const result = await callRenderer('vision-upload-textures', body.textures || {}, 15000);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, loaded: result.loaded }));
        return;
      }

      if (req.method === 'POST' && req.url === '/render') {
        const body = await readJsonBody(req);
        const result = await callRenderer('vision-render', body, 20000);
        const rgbaBuf = Buffer.from(
          result.rgba.buffer,
          result.rgba.byteOffset,
          result.rgba.byteLength,
        );
        const depthBuf = Buffer.from(
          result.depth.buffer,
          result.depth.byteOffset,
          result.depth.byteLength,
        );
        const headerJson = Buffer.from(
          JSON.stringify({
            width: result.width,
            height: result.height,
            renderMs: result.renderMs,
            centerDepthBlocks: result.centerDepthBlocks,
          }),
          'utf8',
        );
        const lenBuf = Buffer.allocUnsafe(4);
        lenBuf.writeUInt32BE(headerJson.length, 0);
        const packet = Buffer.concat([lenBuf, headerJson, rgbaBuf, depthBuf]);
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(packet.length),
        });
        res.end(packet);
        return;
      }

      if (req.method === 'POST' && req.url === '/shutdown') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        setTimeout(() => {
          try {
            server?.close();
          } catch {}
          app.quit();
        }, 20);
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  fs.writeFileSync(READY_FILE, JSON.stringify({ port, pid: process.pid }), 'utf8');
}

app.on('window-all-closed', () => {
  app.quit();
});

app.whenReady().then(async () => {
  try {
    win = new BrowserWindow({
      show: false,
      width: 640,
      height: 360,
      webPreferences: {
        offscreen: true,
        nodeIntegration: true,
        contextIsolation: false,
        backgroundThrottling: false,
      },
    });

    const readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Renderer init timeout')), 15000);
      ipcMain.once('vision-page-ready', (_ev, info) => {
        clearTimeout(timer);
        if (info && info.ok) resolve(info);
        else reject(new Error((info && info.error) || 'WebGL init failed'));
      });
    });

    const pagePath = path.join(__dirname, 'electron-webgl-page.html');
    await win.loadFile(pagePath, { query: { three: THREE_URL } });
    await readyPromise;
    await startHttpServer();
  } catch (err) {
    process.stderr.write(
      `[wisp-vision-worker] Fatal startup error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
    );
    app.exit(1);
  }
});
