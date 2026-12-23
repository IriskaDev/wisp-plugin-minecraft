/**
 * Backend A1: Persistent offscreen Electron WebGL2 / Three.js RGB-D Frame Source
 * (with automatic software RGB-D fallback when Electron is unavailable or disabled).
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Bot } from 'mineflayer';

import { McAssetCatalog } from './mc-jar-assets.js';
import {
  clampVisionDimension,
  type VisionCaptureRequest,
  type VisionConfig,
  type VisionFrame,
  type VisionFrameSource,
} from './types.js';
import { buildWorldScene, renderBotSoftwareRgbd } from './world-scene-builder.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function resolveThreeModuleUrl(): string | null {
  try {
    const pkgEntry = require.resolve('three');
    const buildDir = dirname(pkgEntry);
    const modPath = join(buildDir, 'three.module.js');
    if (existsSync(modPath)) return pathToFileURL(modPath).href;
    return pathToFileURL(pkgEntry).href;
  } catch {
    return null;
  }
}

function resolveElectronBinary(configuredPath?: string): string | null {
  if (typeof configuredPath === 'string' && configuredPath.trim() !== '') {
    const p = resolve(configuredPath.trim());
    if (existsSync(p)) return p;
  }
  const envPath = process.env['WISP_VISION_ELECTRON_PATH'];
  if (typeof envPath === 'string' && envPath.trim() !== '' && existsSync(envPath.trim())) {
    return envPath.trim();
  }
  const argv1Dir =
    typeof process.argv[1] === 'string' && process.argv[1].trim() !== ''
      ? dirname(resolve(process.argv[1]))
      : null;
  const candidates = [
    join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe'),
    join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron'),
    join(process.cwd(), 'wisp', 'node_modules', 'electron', 'dist', 'electron.exe'),
    join(process.cwd(), 'wisp', 'node_modules', 'electron', 'dist', 'electron'),
    ...(argv1Dir !== null
      ? [
          join(argv1Dir, '..', 'node_modules', 'electron', 'dist', 'electron.exe'),
          join(argv1Dir, '..', 'node_modules', 'electron', 'dist', 'electron'),
          join(argv1Dir, 'node_modules', 'electron', 'dist', 'electron.exe'),
        ]
      : []),
    join(MODULE_DIR, '..', '..', '..', 'wisp', 'node_modules', 'electron', 'dist', 'electron.exe'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export interface WebGlFrameSourceOptions {
  readonly config: VisionConfig;
  /** Force software raycaster (used in fast headless unit tests). */
  readonly forceSoftware?: boolean;
}

export class WebGlVisionFrameSource implements VisionFrameSource {
  readonly id = 'webgl-rgbd';
  readonly #config: VisionConfig;
  readonly #catalog: McAssetCatalog;
  readonly #forceSoftware: boolean;

  #proc: ChildProcess | null = null;
  #port: number | null = null;
  #token: string | null = null;
  #readyFile: string | null = null;
  #bootPromise: Promise<boolean> | null = null;
  #uploadedTextures = new Set<string>();
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #disposed = false;
  #webglDisabledReason: string | null = null;

  constructor(options: WebGlFrameSourceOptions) {
    this.#config = options.config;
    this.#forceSoftware = options.forceSoftware === true;
    this.#catalog = new McAssetCatalog({
      ...(options.config.clientJarPath !== undefined
        ? { clientJarPath: options.config.clientJarPath }
        : {}),
      ...(options.config.resourcePackPaths !== undefined
        ? { resourcePackPaths: options.config.resourcePackPaths }
        : {}),
      ...(options.config.modsDir !== undefined
        ? { modsDir: options.config.modsDir }
        : {}),
      ...(options.config.ysmPacksDir !== undefined
        ? { ysmPacksDir: options.config.ysmPacksDir }
        : {}),
    });
  }

  get webglUnavailableReason(): string | null {
    return this.#webglDisabledReason;
  }

  #touchIdleTimer(): void {
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
    const idleMs = this.#config.idleShutdownMs ?? 180_000;
    if (idleMs > 0 && this.#proc !== null) {
      this.#idleTimer = setTimeout(() => {
        void this.#stopWorker();
      }, idleMs);
      this.#idleTimer.unref();
    }
  }

  async #ensureWorkerReady(): Promise<boolean> {
    if (this.#disposed || this.#forceSoftware) return false;
    if (this.#proc !== null && this.#port !== null && this.#token !== null) {
      this.#touchIdleTimer();
      return true;
    }
    if (this.#webglDisabledReason !== null) return false;
    if (this.#bootPromise !== null) return this.#bootPromise;

    this.#bootPromise = this.#spawnWorker();
    try {
      return await this.#bootPromise;
    } finally {
      this.#bootPromise = null;
    }
  }

  async #spawnWorker(): Promise<boolean> {
    const electronBin = resolveElectronBinary(this.#config.electronPath);
    if (electronBin === null) {
      this.#webglDisabledReason = 'electron binary not found';
      return false;
    }
    const threeUrl = resolveThreeModuleUrl();
    if (threeUrl === null) {
      this.#webglDisabledReason = 'three.module.js not found';
      return false;
    }
    const workerScript = join(MODULE_DIR, 'electron-webgl-worker.cjs');
    if (!existsSync(workerScript)) {
      this.#webglDisabledReason = `worker script missing: ${workerScript}`;
      return false;
    }

    const token = randomBytes(24).toString('hex');
    const readyFile = join(tmpdir(), `wisp-vision-ready-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.json`);
    this.#token = token;
    this.#readyFile = readyFile;
    this.#uploadedTextures.clear();

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      WISP_VISION_TOKEN: token,
      WISP_VISION_READY_FILE: readyFile,
      WISP_VISION_THREE_URL: threeUrl,
    };
    delete env['ELECTRON_RUN_AS_NODE'];

    const child = spawn(electronBin, [workerScript], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env,
    });
    this.#proc = child;

    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-1024);
    });

    let exitedEarly = false;
    child.once('exit', () => {
      exitedEarly = true;
      if (this.#proc === child) {
        this.#proc = null;
        this.#port = null;
        this.#uploadedTextures.clear();
      }
    });

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !exitedEarly && !this.#disposed) {
      if (existsSync(readyFile)) {
        try {
          const parsed = JSON.parse(await readFile(readyFile, 'utf8')) as { port?: number };
          if (typeof parsed.port === 'number' && parsed.port > 0) {
            this.#port = parsed.port;
            await rm(readyFile, { force: true }).catch(() => {});
            this.#readyFile = null;
            this.#touchIdleTimer();
            return true;
          }
        } catch {
          // File may still be flushing; retry next tick
        }
      }
      await new Promise((r) => setTimeout(r, 60));
    }

    await this.#stopWorker();
    this.#webglDisabledReason = `electron worker failed to start (${stderrTail.trim() || 'timeout'})`;
    return false;
  }

  async #stopWorker(): Promise<void> {
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
    const port = this.#port;
    const token = this.#token;
    const proc = this.#proc;
    const readyFile = this.#readyFile;

    this.#port = null;
    this.#proc = null;
    this.#readyFile = null;
    this.#uploadedTextures.clear();

    if (port !== null && token !== null) {
      try {
        await fetch(`http://127.0.0.1:${port}/shutdown`, {
          method: 'POST',
          headers: { 'x-wisp-vision-token': token },
          signal: AbortSignal.timeout(1500),
        });
      } catch {
        // Fallback to process kill below
      }
    }
    if (proc !== null && !proc.killed) {
      try {
        proc.kill();
      } catch {
        // Ignore already exited
      }
    }
    if (readyFile !== null) {
      await rm(readyFile, { force: true }).catch(() => {});
    }
  }

  async capture(bot: Bot, req: VisionCaptureRequest, signal?: AbortSignal): Promise<VisionFrame> {
    const { width, height } = clampVisionDimension(
      req.width,
      req.height,
      this.#config.defaultWidth ?? 640,
      this.#config.defaultHeight ?? 360,
    );
    const maxDistance = req.maxDistance ?? this.#config.maxViewDistance ?? 96;

    const webglOk = await this.#ensureWorkerReady();
    if (!webglOk || this.#port === null || this.#token === null) {
      return renderBotSoftwareRgbd(bot, req, width, height, maxDistance);
    }

    const t0 = performance.now();
    const scene = await buildWorldScene(bot, { ...req, width, height, maxDistance }, this.#catalog, maxDistance);

    // Upload only newly encountered textures once to the persistent Three.js cache
    const missingTextures: Record<string, string> = {};
    let missingCount = 0;
    for (const texKey of scene.requiredTextures) {
      if (this.#uploadedTextures.has(texKey)) continue;
      this.#uploadedTextures.add(texKey);
      const b64 = await this.#catalog.getBlockTextureBase64(texKey);
      if (b64 !== null) {
        missingTextures[texKey] = b64;
        missingCount += 1;
      }
    }

    try {
      if (missingCount > 0) {
        const texRes = await fetch(`http://127.0.0.1:${this.#port}/textures`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-wisp-vision-token': this.#token,
          },
          body: JSON.stringify({ textures: missingTextures }),
          signal: signal ?? AbortSignal.timeout(15_000),
        });
        if (!texRes.ok) {
          throw new Error(`texture upload HTTP ${texRes.status}`);
        }
      }

      const renderRes = await fetch(`http://127.0.0.1:${this.#port}/render`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-wisp-vision-token': this.#token,
        },
        body: JSON.stringify({ width, height, scene }),
        signal: signal ?? AbortSignal.timeout(20_000),
      });
      if (!renderRes.ok) {
        throw new Error(`render HTTP ${renderRes.status}: ${await renderRes.text()}`);
      }

      const rawBuf = Buffer.from(await renderRes.arrayBuffer());
      const headerLen = rawBuf.readUInt32BE(0);
      const header = JSON.parse(rawBuf.subarray(4, 4 + headerLen).toString('utf8')) as {
        readonly width: number;
        readonly height: number;
        readonly renderMs: number;
        readonly centerDepthBlocks: number | null;
      };

      const rgbaStart = 4 + headerLen;
      const rgbaLen = header.width * header.height * 4;
      const depthStart = rgbaStart + rgbaLen;
      const depthLen = header.width * header.height * 4;

      const rgba = new Uint8Array(rgbaLen);
      rgba.set(rawBuf.subarray(rgbaStart, rgbaStart + rgbaLen));

      const depthCopy = new ArrayBuffer(depthLen);
      new Uint8Array(depthCopy).set(rawBuf.subarray(depthStart, depthStart + depthLen));
      const depth = new Float32Array(depthCopy);

      this.#touchIdleTimer();
      return {
        width: header.width,
        height: header.height,
        pose: scene.pose,
        capturedAtMs: Date.now(),
        source: 'webgl',
        rgba,
        depth,
        meta: {
          renderMs: Math.round(performance.now() - t0),
          blockCount: scene.blockCount,
          quadCount: scene.quadCount,
          entityCount: scene.entities.length,
          ysmTaggedEntities: scene.ysmTaggedEntities,
          centerDepthBlocks: header.centerDepthBlocks,
          timeOfDay: scene.timeOfDay,
          isRaining: scene.isRaining,
        },
      };
    } catch {
      // Worker crashed or timed out — reset worker and gracefully fall back to software RGB-D
      await this.#stopWorker();
      return renderBotSoftwareRgbd(bot, req, width, height, maxDistance);
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#stopWorker();
  }
}
