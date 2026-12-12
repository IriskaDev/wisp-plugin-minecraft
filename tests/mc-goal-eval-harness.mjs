/**
 * Offline L5 Goal-Driven Evaluation Harness (`tests/mc-goal-eval-harness.mjs`).
 *
 * Covers all 9 deterministic verification groups without external MC servers or LLM HTTP:
 *   1. CLI `--list` and `--help` subprocess checks & arg parser validation
 *   2. Scenario loader checks across all 13 built-in JSONs & MINDCraft conversions
 *   3. Strict `plugins.json` v2 generation and `WISP_DATA_DIR` isolation
 *   4. `ControlRpcClient` + `KernelDriver` mock WS/HTTP RPC sequence & header checks
 *   5. Real `wisp/wisp/dist/kernel-entry.js` stub-mode handshake & entity creation smoke
 *   6. Mock OP `McReferee`: setup, spectator auto/manual follow, ActionBar, dependsOn, hygiene, 3 breakers
 *   7. `WISPQL1` binary `quota.journal` decoding, corruption detection, and tail truncation
 *   8. 4-source merge + scorecard + timeline + postmortem + strict secret redaction
 *   9. CLI `--dry-run` end-to-end subprocess + orchestrated live mock lifecycle
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  createFlightEvent,
  redactObject,
  redactSensitiveText,
  validateSafeSetupCommand,
  validateScenarioSpec,
  validateScorecard,
} from '../scripts/eval/types.mjs';
import {
  convertMindcraftTask,
  listScenarios,
  loadMindcraftFile,
  loadScenarioById,
  loadScenariosByTrack,
} from '../scripts/eval/scenario-loader.mjs';
import {
  ControlRpcClient,
  KernelDriver,
  buildPluginsConfigV2,
  createKernelDriver,
  resolveDefaultWispDistEntry,
  writePluginsConfigV2,
} from '../scripts/eval/kernel-driver.mjs';
import {
  McReferee,
  SpectatorController,
  TripleCircuitBreaker,
  formatActionBarCommand,
  runWorldHygieneScan,
} from '../scripts/eval/mc-referee.mjs';
import {
  QUOTA_JOURNAL_HEADER,
  decodeQuotaJournal,
  mergeTelemetrySources,
  writeMergedTape,
} from '../scripts/eval/tape-merger.mjs';
import {
  computeScorecard,
  renderTimelineMarkdown,
  writeScorecardArtifacts,
} from '../scripts/eval/scorecard.mjs';
import {
  buildPostmortemPrompt,
  generatePostmortem,
} from '../scripts/eval/postmortem-prompt.mjs';
import {
  parseCliArgs,
  runSingleScenarioEval,
} from '../scripts/eval/run-goal-eval.mjs';

const execFileAsync = promisify(execFile);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..');
const CLI_SCRIPT = join(REPO_ROOT, 'scripts', 'eval', 'run-goal-eval.mjs');
const REAL_WISP_DIST = resolveDefaultWispDistEntry(REPO_ROOT);

let total = 0;
let passed = 0;
const failures = [];

async function test(title, fn) {
  total += 1;
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${title}`);
  } catch (err) {
    failures.push({ title, err });
    console.error(`FAIL  ${title}`);
    console.error(err);
  }
}

function buildQuotaFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(payload.byteLength, 0);
  const digest = createHash('sha256').update(payload).digest();
  return Buffer.concat([lenBuf, payload, digest]);
}

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.byteLength < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.byteLength]), payload]);
  }
  if (payload.byteLength < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(payload.byteLength, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.alloc(10);
  hdr[0] = 0x81;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(payload.byteLength), 2);
  return Buffer.concat([hdr, payload]);
}

function createMockControlWsServer({ expectedToken, onRpc }) {
  const upgradeRequests = [];
  const sockets = new Set();

  const server = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    upgradeRequests.push({
      url: req.url,
      authorization: req.headers.authorization,
      origin: req.headers.origin,
    });

    if (req.headers.origin !== undefined) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    const accept = createHash('sha1')
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    sockets.add(socket);
    let rxBuf = Buffer.alloc(0);

    const handleFrame = async (opcode, payloadBuf) => {
      if (opcode === 0x8) {
        socket.end(Buffer.from([0x88, 0x00]));
        return;
      }
      if (opcode === 0x9) {
        socket.write(Buffer.concat([Buffer.from([0x8a, payloadBuf.length]), payloadBuf]));
        return;
      }
      if (opcode !== 0x1) return;

      const msg = JSON.parse(payloadBuf.toString('utf8'));
      try {
        const result = await onRpc(msg.method, msg.params ?? {}, socket);
        if (!socket.destroyed) {
          socket.write(encodeWsTextFrame(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })));
        }
      } catch (err) {
        if (!socket.destroyed) {
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: -32000,
                  message: err instanceof Error ? err.message : String(err),
                  data: { code: err?.code ?? 'MOCK_ERROR' },
                },
              }),
            ),
          );
        }
      }
    };

    socket.on('data', (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      while (rxBuf.length >= 2) {
        const b0 = rxBuf[0];
        const b1 = rxBuf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (rxBuf.length < 4) return;
          payloadLen = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) return;
          payloadLen = Number(rxBuf.readBigUInt64BE(2));
          offset = 10;
        }

        const maskBytesLen = masked ? 4 : 0;
        if (rxBuf.length < offset + maskBytesLen + payloadLen) return;

        const maskKey = masked ? rxBuf.subarray(offset, offset + 4) : null;
        offset += maskBytesLen;
        const payload = Buffer.from(rxBuf.subarray(offset, offset + payloadLen));
        rxBuf = rxBuf.subarray(offset + payloadLen);

        if (maskKey) {
          for (let i = 0; i < payload.length; i += 1) {
            payload[i] ^= maskKey[i % 4];
          }
        }
        void handleFrame(opcode, payload);
      }
    });

    socket.on('close', () => {
      sockets.delete(socket);
    });
  });

  return {
    upgradeRequests,
    async start() {
      await new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', rejectListen);
          resolveListen();
        });
      });
      const addr = server.address();
      return {
        port: addr.port,
        url: `ws://127.0.0.1:${addr.port}`,
      };
    },
    async close() {
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {
          // Ignore.
        }
      }
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

function makeMockOpClient({
  entities = {},
  spectator = null,
  time = { day: 0, timeOfDay: 1000 },
  skyLight = 15,
  worldEntities = {},
  onChat = null,
} = {}) {
  const emitter = new EventEmitter();
  const commands = [];
  const players = {};
  for (const [name, st] of Object.entries(entities)) {
    players[name] = st;
  }
  if (spectator) {
    players[spectator.name] = spectator.state;
  }

  return Object.assign(emitter, {
    commands,
    players,
    entities: worldEntities,
    time,
    game: { dimension: 'overworld' },
    worldBlocks: [],
    customEvents: [],
    blockMap: new Map(),
    world: {
      getSkyLight(pos) {
        if (typeof pos?.floored !== 'function') {
          throw new TypeError('world.getSkyLight(pos) requires Vec3 with .floored()');
        }
        return skyLight;
      },
    },
    blockAt(pos) {
      if (typeof pos?.floored !== 'function') {
        throw new TypeError('mockClient.blockAt(pos) requires Vec3 with .floored()');
      }
      const f = pos.floored();
      const key = `${Math.floor(f.x)},${Math.floor(f.y)},${Math.floor(f.z)}`;
      return this.blockMap.get(key) ?? null;
    },
    chat(cmd) {
      commands.push(cmd);
      if (typeof onChat === 'function') {
        onChat(cmd, emitter);
      }
    },
    quit() {
      this.disconnected = true;
    },
  });
}

const tempRoot = mkdtempSync(join(tmpdir(), 'mc-goal-eval-harness-'));

try {
  // -------------------------------------------------------------------------
  // Group 1: CLI --list and --help subprocess checks & arg parsing
  // -------------------------------------------------------------------------
  await test('Group 1: CLI --list prints all 13 Track A/B scenarios and MINDCraft usage', async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_SCRIPT, '--list'], {
      cwd: REPO_ROOT,
      windowsHide: true,
    });
    assert.equal(stderr, '');
    const expectedIds = [
      'G1-camp-survive',
      'G2-explore-village',
      'G3-iron-gear',
      'G4-farm-homestead',
      'G5-diamond-pick',
      'G6-nether-expedition',
      'G7a-dragon-endgame',
      'G7b-dragon-full',
      'G8-coop-camp',
      'B1-advancements',
      'B2-voyager-techtree',
      'B3-basalt',
      'B4-mindcraft-compat',
    ];
    for (const id of expectedIds) {
      assert.ok(stdout.includes(id), `Expected --list output to include ${id}`);
    }
    assert.ok(stdout.includes('--mindcraft='), 'Expected --list output to include --mindcraft usage');
  });

  await test('Group 1: CLI --help and -h print spectator flags with zero Web dashboard flags', async () => {
    for (const flag of ['--help', '-h']) {
      const { stdout } = await execFileAsync(process.execPath, [CLI_SCRIPT, flag], {
        cwd: REPO_ROOT,
        windowsHide: true,
      });
      assert.ok(stdout.includes('--spectator='), `Expected ${flag} to mention --spectator`);
      assert.ok(stdout.includes('--spectator-follow='), `Expected ${flag} to mention --spectator-follow`);
      assert.ok(stdout.includes('--dry-run'), `Expected ${flag} to mention --dry-run`);
      assert.ok(stdout.includes('--mindcraft='), `Expected ${flag} to mention --mindcraft`);
      assert.equal(/--web-port|--sse|2D Canvas|dashboard/i.test(stdout), false);
    }

    const eqParsed = parseCliArgs([
      '--scenario=G1-camp-survive',
      '--mc-port=25566',
      '--spectator=Viewer01',
      '--spectator-follow=manual',
      '--max-minutes=10',
      '--no-postmortem',
      '--dry-run',
    ]);
    assert.equal(eqParsed.scenario, 'G1-camp-survive');
    assert.equal(eqParsed.mcPort, 25566);
    assert.equal(eqParsed.spectator, 'Viewer01');
    assert.equal(eqParsed.spectatorFollow, 'manual');
    assert.equal(eqParsed.maxMinutes, 10);
    assert.equal(eqParsed.noPostmortem, true);
    assert.equal(eqParsed.dryRun, true);

    const spaceParsed = parseCliArgs([
      '--scenario',
      'B3-basalt',
      '--mc-host',
      '127.0.0.1',
      '--mc-port',
      '25577',
      '--provider-protocol',
      'anthropic-messages',
    ]);
    assert.equal(spaceParsed.scenario, 'B3-basalt');
    assert.equal(spaceParsed.mcHost, '127.0.0.1');
    assert.equal(spaceParsed.mcPort, 25577);
    assert.equal(spaceParsed.providerProtocol, 'anthropic-messages');

    assert.throws(() => parseCliArgs(['--spectator=Bad Name!']), /MC_PLAYER_NAME_RE|Invalid --spectator/);
    assert.throws(() => parseCliArgs(['--mc-port=99999']), /Invalid --mc-port/);
    assert.throws(() => parseCliArgs(['--max-minutes=0']), /Invalid --max-minutes/);
  });

  // -------------------------------------------------------------------------
  // Group 2: Scenario loader & MINDCraft adapter checks
  // -------------------------------------------------------------------------
  await test('Group 2: All 13 built-in scenario JSONs validate cleanly and invalid specs are rejected', async () => {
    const all = listScenarios();
    assert.equal(all.length, 13);
    assert.equal(loadScenariosByTrack('track-a').length, 9);
    assert.equal(loadScenariosByTrack('track-b').length, 4);

    for (const s of all) {
      const check = validateScenarioSpec(s);
      assert.equal(check.ok, true, `Scenario ${s.id} failed validation: ${check.errors.join('; ')}`);
    }

    assert.equal(loadScenarioById('G1-camp-survive').tier, 'tier-1');
    assert.equal(loadScenarioById('G8-coop-camp').entityCount, 2);
    assert.equal(loadScenarioById('B3-basalt').track, 'track-b');

    const bad = validateScenarioSpec({
      id: 'bad id!',
      track: 'track-z',
      tier: 'tier-1',
      title: '',
      prompt: '',
      milestones: [
        { id: 'M1', title: 'Self dep', kind: 'unknown_kind', dependsOn: ['M1'] },
      ],
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.length >= 4);
  });

  await test('Group 2: MINDCraft 1-bot map, 2-bot array, and loadMindcraftFile conversions', async () => {
    const singleSpec = convertMindcraftTask({
      id: 'craft-furnace',
      goal: 'Craft a furnace from cobblestone',
      type: 'crafting',
      initial_inventory: { cobblestone: 10 },
      target: { furnace: 1 },
      timeout: 600,
      blocked_actions: ['kill_villager'],
    });
    assert.equal(singleSpec.entityCount, 1);
    assert.equal(singleSpec.budgets.wallClockMs, 600_000);
    assert.equal(singleSpec.worldSetup.initialInventory[0].item, 'cobblestone');
    assert.equal(singleSpec.milestones[0].kind, 'inventory_has');
    assert.ok(singleSpec.prompt.includes('kill_villager'));

    const coopSpec = convertMindcraftTask({
      name: 'coop-iron-smelt',
      goal: 'Smelt iron together',
      type: 'cooking',
      number_of_bots: 2,
      initial_inventory: [
        { item: 'minecraft:raw_iron', count: 4, entityIndex: 0 },
        { item: 'coal', count: 4, entityIndex: 1 },
      ],
      target: [{ iron_ingot: 4 }],
      timeoutMs: 900_000,
    });
    assert.equal(coopSpec.entityCount, 2);
    assert.equal(coopSpec.budgets.wallClockMs, 900_000);
    assert.equal(coopSpec.worldSetup.initialInventory[0].item, 'raw_iron');
    assert.equal(coopSpec.worldSetup.initialInventory[1].entityIndex, 1);

    const mcDir = join(tempRoot, 'mindcraft');
    await mkdir(mcDir, { recursive: true });
    const mapFile = join(mcDir, 'tasks-map.json');
    await writeFile(
      mapFile,
      JSON.stringify({
        taskA: { goal: 'Mine wood', target: { oak_log: 4 } },
        taskB: { goal: 'Build house', type: 'construction', number_of_bots: 2 },
      }),
      'utf8',
    );
    const loaded = loadMindcraftFile(mapFile);
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].id, 'taskA');
    assert.equal(loaded[1].entityCount, 2);

    // Colliding IDs in array task file must deduplicate ID and refresh actionBarPrefix
    const dupArrayFile = join(mcDir, 'dup-array.json');
    await writeFile(
      dupArrayFile,
      JSON.stringify([
        { id: 'dup-task', goal: 'Smelt iron', target: { iron_ingot: 1 } },
        { id: 'dup-task', goal: 'Smelt copper', target: { copper_ingot: 1 } },
      ]),
      'utf8',
    );
    const deduped = loadMindcraftFile(dupArrayFile);
    assert.equal(deduped[0].id, 'dup-task');
    assert.equal(deduped[1].id, 'dup-task-2');
    assert.equal(deduped[1].spectatorHints.actionBarPrefix, '[L5 dup-task-2]');

    // Unsafe OP setup command rejection + opt-in bypass
    const unsafeFile = join(mcDir, 'unsafe-task.json');
    await writeFile(
      unsafeFile,
      JSON.stringify({ id: 'unsafe-1', goal: 'Test cmd', target: { stick: 1 }, commands: ['/op EvilPlayer', '/stop'] }),
      'utf8',
    );
    assert.throws(() => loadMindcraftFile(unsafeFile), /Disallowed OP setup command/);
    const allowedUnsafe = loadMindcraftFile(unsafeFile, { allowUnsafeSetupCommands: true });
    assert.deepEqual(allowedUnsafe[0].worldSetup.setupCommands, ['/op EvilPlayer', '/stop']);
    assert.throws(() => validateSafeSetupCommand('execute run say hi'), /Disallowed OP setup command/);
  });

  // -------------------------------------------------------------------------
  // Group 3: plugins.json v2 generation check
  // -------------------------------------------------------------------------
  await test('Group 3: plugins.json v2 uses strict version 2, file:/// URI, zero v1 command keys', async () => {
    const isolatedDataDir = join(tempRoot, 'group3-wisp-data');
    const preview = buildPluginsConfigV2({ pluginDir: REPO_ROOT });
    assert.equal(preview.version, 2);
    assert.equal(preview.plugins.length, 1);
    assert.equal(preview.plugins[0].package, pathToFileURL(REPO_ROOT).href);
    assert.ok(preview.plugins[0].package.startsWith('file:///'));
    assert.equal('command' in preview.plugins[0], false);

    const written = await writePluginsConfigV2(isolatedDataDir, { pluginDir: REPO_ROOT });
    assert.equal(written.path, join(isolatedDataDir, 'kernel', 'plugins.json'));
    const diskText = await readFile(written.path, 'utf8');
    const diskObj = JSON.parse(diskText);
    assert.equal(diskObj.version, 2);
    assert.equal('command' in diskObj.plugins[0], false);
    assert.equal(diskObj.plugins[0].enabled, true);
    assert.equal(diskObj.plugins[0].package, pathToFileURL(REPO_ROOT).href);
  });

  // -------------------------------------------------------------------------
  // Group 4: ControlRpcClient + KernelDriver mock WS/HTTP server test
  // -------------------------------------------------------------------------
  await test('Group 4: ControlRpcClient + KernelDriver verifies headers, RPC methods, and redaction', async () => {
    const token = 'ctrl-token-mock-1234567890abcdef';
    const providerSecret = 'sk-secret-mock-ws-987654321';
    const rpcLog = [];

    const mockServer = createMockControlWsServer({
      expectedToken: token,
      onRpc(method, params) {
        rpcLog.push({ method, params });
        switch (method) {
          case 'kernel.diagnostics.set':
            return { captureReasoning: params.captureReasoning };
          case 'provider.create':
            return { provider: { id: 'p-11111111-1111-4111-8111-111111111111', version: 1 } };
          case 'entity.create':
            return { id: 'e-22222222-2222-4222-8222-222222222222', status: 'active' };
          case 'play.join':
            return { ok: true, accepted: true, bodyId: 'body-1', worldKey: 'w-1' };
          case 'user.send':
            return { state: 'finished', resultCode: 'ok', requestId: 'req-1' };
          case 'play.state.get':
            return { entityId: params.entityId, snapshot: { activity: { name: 'idle' }, workingNotes: [] } };
          case 'play.notes.list':
            return { entityId: params.entityId, saveKey: 'mc', worldKey: 'w-1', notes: [] };
          case 'kernel.metrics':
            return { bootId: 'mock-boot', recorder: { globalCallCount: 1, resultCodeCounts: { ok: 1 } } };
          case 'quota.inspect':
            return { healthy: true, dimensions: { globalTokensHour: { used: 120 } } };
          case 'play.leave':
            return { ok: true };
          case 'kernel.stop':
            return { stopping: true, accepted: true };
          default:
            return {};
        }
      },
    });

    const { url } = await mockServer.start();
    const g4DataDir = join(tempRoot, 'group4-wisp-data');
    const driver = createKernelDriver({
      controlUrl: url,
      controlToken: token,
      dataDir: g4DataDir,
      pluginDir: REPO_ROOT,
      extraSecrets: [providerSecret],
    });

    try {
      // Direct ControlRpcClient Origin-present rejection check
      const badClient = new ControlRpcClient({
        url,
        token,
        webSocketFactory: (wsUrl, wsOpts) =>
          new globalThis.WebSocket(wsUrl, {
            headers: {
              ...wsOpts.headers,
              Origin: 'http://evil.example',
            },
          }),
      });
      await assert.rejects(() => badClient.connect(), /403|failed/i);

      await driver.start();
      assert.equal(mockServer.upgradeRequests.length >= 2, true);
      const validUpgrade = mockServer.upgradeRequests[mockServer.upgradeRequests.length - 1];
      assert.equal(validUpgrade.authorization, `Bearer ${token}`);
      assert.equal(validUpgrade.origin, undefined);

      await driver.configureDiagnostics({ captureReasoning: true });
      const prov = await driver.setupProvider({
        displayName: 'mock-provider',
        baseUrl: 'https://api.example.invalid/v1',
        protocol: 'openai-compatible',
        secretValue: providerSecret,
      });
      assert.equal(prov.id, 'p-11111111-1111-4111-8111-111111111111');

      const ent = await driver.createEntity({
        displayName: 'WispMock1',
        providerId: prov.id,
        modelId: 'gpt-4o-mini',
        persona: {
          identity: 'Mock agent',
          conduct: 'Test conduct',
          speechStyle: '先确认一下，你要我先执行哪个目标步骤？',
        },
      });
      await driver.joinWorld({
        entityId: ent.id,
        address: { host: '127.0.0.1', port: 25565, offlineMode: true },
        identity: { username: 'WispEvalBot1' },
      });
      await driver.sendUserMessage(ent.id, 'Build a shelter');
      const state = await driver.pollState(ent.id, {
        includeMetrics: true,
        includeQuota: true,
        includeNotes: true,
      });
      assert.equal(state.entityId, ent.id);
      assert.equal(state.metrics.bootId, 'mock-boot');
      assert.equal(state.quota.healthy, true);
      assert.deepEqual(state.notes.notes, []);
      await driver.leaveWorld(ent.id, 'done');
      await driver.stop();

      const methodsCalled = rpcLog.map((r) => r.method);
      assert.deepEqual(methodsCalled, [
        'kernel.diagnostics.set',
        'provider.create',
        'entity.create',
        'play.join',
        'user.send',
        'play.state.get',
        'kernel.metrics',
        'quota.inspect',
        'play.notes.list',
        'play.leave',
        'kernel.stop',
      ]);

      const diagCall = rpcLog.find((r) => r.method === 'kernel.diagnostics.set');
      assert.deepEqual(diagCall.params, { captureReasoning: true });
      const provCall = rpcLog.find((r) => r.method === 'provider.create');
      assert.deepEqual(provCall.params.secret, {
        value: providerSecret,
        acknowledgePlaintext: true,
      });

      const redactions = driver.getSecretRedactionList();
      assert.ok(redactions.includes(token));
      assert.ok(redactions.includes(providerSecret));
    } finally {
      await driver.stop().catch(() => {});
      await mockServer.close();
    }
  });

  // -------------------------------------------------------------------------
  // Group 5: Real wisp/wisp/dist/kernel-entry.js stub-mode handshake & round-trip
  // -------------------------------------------------------------------------
  await test('Group 5: Real kernel-entry.js stub-mode boot, user.send, transcripts/quota round-trip, clean stop', async () => {
    if (!existsSync(REAL_WISP_DIST)) {
      throw new Error(`Expected real wisp kernel-entry.js at ${REAL_WISP_DIST}`);
    }
    const smokeDataDir = join(tempRoot, 'group5-real-kernel');
    const driver = new KernelDriver({
      dataDir: smokeDataDir,
      pluginDir: REPO_ROOT,
      wispDistEntry: REAL_WISP_DIST,
      useHttpGateway: false,
      stubMode: 'respond',
    });

    try {
      const boot = await driver.start();
      assert.equal(boot.pluginStatus, 'ready', `Expected pluginStatus ready, got ${boot.pluginStatus}: ${boot.pluginError}`);
      assert.equal(boot.pluginError, null);
      assert.ok(typeof boot.bootId === 'string' && boot.bootId !== '');

      const diag = await driver.configureDiagnostics({ captureReasoning: true });
      assert.equal(diag.captureReasoning, true);

      const g1 = loadScenarioById('G1-camp-survive');
      const ent = await driver.createEntity({
        displayName: g1.entityConfigs[0].displayName,
        persona: g1.entityConfigs[0].persona,
      });
      assert.ok(typeof ent.id === 'string' && ent.id !== '');

      const sendRes = await driver.sendUserMessage(ent.id, 'Say hello in stub mode');
      assert.equal(sendRes.resultCode, 'ok');

      const metrics = await driver.getMetrics();
      assert.equal(metrics.bootId, boot.bootId);
      assert.ok(metrics.recorder && metrics.recorder.globalCallCount >= 1);

      const stopRes = await driver.stop();
      assert.equal(stopRes.stopped, true);
      assert.equal(stopRes.forcedKill, false);

      const roundTrip = await mergeTelemetrySources({
        wispDataDir: smokeDataDir,
        extraSecrets: driver.getSecretRedactionList(),
      });
      assert.ok(roundTrip.stats.transcriptEvents >= 1, 'Expected real kernel stub turn to write transcripts/*.jsonl');
      assert.equal(roundTrip.events.some((e) => e.type === 'llm.turn' && e.entityId === ent.id), true);
      assert.equal(roundTrip.quotaSummary.ok, true);
      assert.ok(roundTrip.quotaSummary.records.length >= 2, 'Expected real kernel/quota.journal reserve+settle records');
      assert.ok(roundTrip.quotaSummary.totalCalls >= 1);
    } finally {
      await driver.stop().catch(() => {});
    }
  });

  // -------------------------------------------------------------------------
  // Group 6: Mock OP McReferee (prepareWorld, spectator, dependsOn, hygiene, 3 breakers)
  // -------------------------------------------------------------------------
  await test('Group 6: McReferee prepareWorld, spectator auto/manual reanchor, ActionBar, and dependsOn', async () => {
    let clockMs = 1_000_000;
    const scenario = {
      schemaVersion: 1,
      id: 'G-ref-test',
      track: 'track-a',
      tier: 'tier-1',
      title: 'Referee test',
      prompt: 'Test prompt',
      entityCount: 1,
      worldSetup: {
        timeOfDay: 'day',
        weather: 'clear',
        difficulty: 'normal',
        clearInventory: true,
        initialInventory: [{ item: 'bread', count: 2 }],
        spawnPos: { x: 0, y: 64, z: 0 },
        setupCommands: ['gamerule keepInventory true'],
      },
      milestones: [
        {
          id: 'M1',
          title: 'Get pickaxe',
          kind: 'inventory_has',
          params: { item: 'stone_pickaxe', count: 1 },
          weight: 50,
        },
        {
          id: 'M2',
          title: 'Stand near table',
          kind: 'near_block',
          params: { block: 'crafting_table', radius: 8 },
          dependsOn: ['M1'],
          weight: 50,
        },
      ],
      worldHygieneChecks: [],
      budgets: { wallClockMs: 60_000, maxTokens: 1000, maxRequests: 20, stagnationTurns: 5, stagnationWindowMs: 30_000, stagnationMoveRadius: 3, maxConsecutiveSameFailure: 3 },
      spectatorHints: { followMode: 'auto', reanchorDistance: 48, idleBeforeReanchorMs: 5000, actionBarPrefix: '[L5 T]' },
    };

    let botHasPickaxe = false;
    let botDimSnbt = '"minecraft:overworld"';
    const client = makeMockOpClient({
      entities: {
        WispEvalBot1: {
          entity: { position: { x: 10, y: 64, z: 10 }, health: 20, equipment: [] },
        },
      },
      spectator: {
        name: 'Observer1',
        state: { online: true, pos: { x: 10, y: 64, z: 10 }, dimension: 'overworld' },
      },
      onChat(cmd, emitter) {
        if (cmd === '/data get entity WispEvalBot1 Dimension') {
          emitter.emit('messagestr', `WispEvalBot1 has the following entity data: ${botDimSnbt}`, 'system');
        } else if (cmd === '/data get entity WispEvalBot1 Inventory') {
          const snbt = botHasPickaxe ? '[{id:"minecraft:stone_pickaxe",count:1,Slot:0b}]' : '[]';
          emitter.emit('messagestr', `WispEvalBot1 has the following entity data: ${snbt}`, 'system');
        }
      },
    });
    client.blockMap.set('11,64,10', { name: 'crafting_table' });

    const referee = new McReferee({
      scenario,
      botNames: ['WispEvalBot1'],
      spectatorName: 'Observer1',
      spectatorFollow: 'auto',
      enableOpDataProbe: true,
      client,
      now: () => clockMs,
    });

    await referee.connect();
    const prep = await referee.prepareWorld();
    assert.deepEqual(prep.commandsSent, [
      '/difficulty normal',
      '/weather clear',
      '/time set day',
      '/gamerule announceAdvancements true',
      '/gamerule keepInventory true',
      '/clear WispEvalBot1',
      '/give WispEvalBot1 bread 2',
      '/tp WispEvalBot1 0 64 0',
    ]);

    // Also verify two-phase setup (world before join -> waitForEntitiesOnline -> entities after join) + unsafe setup rejection
    const twoPhaseClient = makeMockOpClient({
      spectator: { name: 'Observer1', state: { online: true, pos: { x: 0, y: 64, z: 0 }, dimension: 'overworld' } },
    });
    const twoPhaseRef = new McReferee({
      scenario,
      botNames: ['WispEvalBot1'],
      client: twoPhaseClient,
      now: () => clockMs,
    });
    await twoPhaseRef.connect();
    const phase1 = await twoPhaseRef.prepareWorld({ includeEntities: false });
    assert.deepEqual(phase1.commandsSent, [
      '/difficulty normal',
      '/weather clear',
      '/time set day',
      '/gamerule announceAdvancements true',
      '/gamerule keepInventory true',
    ]);
    twoPhaseClient.players.WispEvalBot1 = { entity: { position: { x: 0, y: 64, z: 0 }, health: 20, equipment: [] } };
    await twoPhaseRef.waitForEntitiesOnline(500, 10);
    const phase2 = await twoPhaseRef.prepareEntities();
    assert.deepEqual(phase2.commandsSent, [
      '/clear WispEvalBot1',
      '/give WispEvalBot1 bread 2',
      '/tp WispEvalBot1 0 64 0',
    ]);
    await twoPhaseRef.disconnect();

    const unsafeRef = new McReferee({
      scenario: {
        ...scenario,
        worldSetup: { ...scenario.worldSetup, setupCommands: ['op BadActor'] },
      },
      client: makeMockOpClient({ entities: { WispEvalBot1: { entity: { position: { x: 0, y: 64, z: 0 } } } } }),
    });
    await unsafeRef.connect();
    await assert.rejects(() => unsafeRef.prepareWorld(), /Disallowed OP setup command/);
    await unsafeRef.disconnect();

    // Tick 1: initial spectator sync; M2 is in range BUT dependsOn M1 so M2 must NOT fire yet
    let sample = await referee.sampleOnce(clockMs);
    assert.equal(sample.newlyReached.length, 0);
    assert.ok(client.commands.includes('/gamemode spectator Observer1'));
    assert.ok(client.commands.includes('/tp Observer1 WispEvalBot1'));

    // Bot moves > 48 blocks away; spectator actively moves at t + 2s -> NO reanchor yet
    clockMs += 2000;
    client.players.WispEvalBot1.entity.position = { x: 100, y: 64, z: 10 };
    client.players.Observer1.pos = { x: 12, y: 64, z: 10 };
    await referee.sampleOnce(clockMs);
    const tpCountWhileActive = client.commands.filter((c) => c === '/tp Observer1 WispEvalBot1').length;
    assert.equal(tpCountWhileActive, 1);

    // Spectator stays idle >= 5000ms -> auto-reanchor MUST fire
    clockMs += 5500;
    await referee.sampleOnce(clockMs);
    const tpCountAfterIdle = client.commands.filter((c) => c === '/tp Observer1 WispEvalBot1').length;
    assert.equal(tpCountAfterIdle, 2);

    // Return bot near crafting_table and give stone_pickaxe via OP SNBT -> both M1 and dependent M2 unlock in order
    clockMs += 3500;
    client.players.WispEvalBot1.entity.position = { x: 10, y: 64, z: 10 };
    botHasPickaxe = true;
    sample = await referee.sampleOnce(clockMs);
    assert.deepEqual(sample.newlyReached.map((h) => h.milestone.id), ['M1', 'M2']);
    assert.equal(sample.allRequiredReached, true);

    // Cross-dimension transition after >=5s idle triggers auto-reanchor in auto mode
    clockMs += 6000;
    botDimSnbt = '"minecraft:the_nether"';
    await referee.sampleOnce(clockMs);
    assert.equal(client.commands.filter((c) => c === '/tp Observer1 WispEvalBot1').length, 3);

    const actionBars = client.commands.filter((c) => c.startsWith('/title Observer1 actionbar '));
    assert.equal(actionBars.length, 2);
    assert.equal(client.commands.some((c) => !c.startsWith('/')), false, 'Referee must never send public chat');

    // Manual mode never auto-reanchors
    const manualClient = makeMockOpClient({
      entities: { WispEvalBot1: { entity: { position: { x: 200, y: 64, z: 0 } } } },
      spectator: { name: 'Observer1', state: { online: true, pos: { x: 0, y: 64, z: 0 }, dimension: 'overworld' } },
    });
    let manClock = 1000;
    const manualCtrl = new SpectatorController({
      spectatorName: 'Observer1',
      followMode: 'manual',
      sendCommand: (cmd) => manualClient.chat(cmd),
      getPlayerState: (name) => manualClient.players[name] ?? null,
      now: () => manClock,
    });
    await manualCtrl.update('WispEvalBot1', manClock);
    manClock += 10_000;
    const manualRes = await manualCtrl.update('WispEvalBot1', manClock);
    assert.equal(manualRes.action, 'manual_skip');
    assert.equal(manualClient.commands.filter((c) => c.startsWith('/tp ')).length, 1);

    const abCmd = formatActionBarCommand('Observer1', 'line1\nline2');
    assert.equal(abCmd, '/title Observer1 actionbar {"text":"line1 line2"}');
    const longAb = formatActionBarCommand('Observer1', 'X'.repeat(400));
    assert.ok(longAb.length <= 256, `ActionBar command exceeded 256 chars (${longAb.length})`);
    await referee.disconnect();
  });

  await test('Group 6: Real Mineflayer equipment order, SNBT parsing, advancement chat, & custom_events', async () => {
    let clockMs = 2_000_000;
    const scenario = {
      schemaVersion: 1,
      id: 'G-real-contract',
      track: 'track-a',
      tier: 'tier-2',
      title: 'Real contract test',
      prompt: 'Test equipment, advancements, SNBT, custom events',
      entityCount: 1,
      worldSetup: {},
      milestones: [
        { id: 'EQ', title: 'Equipped chestplate & shield', kind: 'equipped', params: { slots: { torso: 'iron_chestplate', offhand: 'shield' }, mode: 'all' }, weight: 20 },
        { id: 'ADV', title: 'Acquire Hardware', kind: 'advancement', params: { advancement: 'minecraft:story/smelt_iron' }, weight: 20 },
        { id: 'CAVE', title: 'BASALT FindCave', kind: 'custom_event', params: { event: 'basalt_find_cave', maxY: 52, maxSkyLight: 4 }, weight: 20 },
        { id: 'WF', title: 'BASALT Waterfall', kind: 'custom_event', params: { event: 'basalt_waterfall_built', minHeightSpan: 4, minViewDistance: 3 }, weight: 20 },
        { id: 'VILL', title: 'Report village', kind: 'custom_event', params: { event: 'village_coords_reported' }, dependsOn: ['CAVE'], weight: 0 },
        { id: 'CRYS', title: 'End crystal', kind: 'custom_event', params: { event: 'end_crystal_destroyed' }, weight: 20 },
      ],
      worldHygieneChecks: [],
    };

    const client = makeMockOpClient({
      skyLight: 2,
      worldEntities: {
        c1: { name: 'end_crystal', position: { x: 10, y: 80, z: 0 } },
        cow1: { name: 'cow', position: { x: 2, y: 40, z: 2 } },
      },
      entities: {
        WispEvalBot1: {
          entity: {
            position: { x: 0, y: 40, z: 0 },
            health: 20,
            // Real Mineflayer order: [hand, offhand, feet, legs, torso, head]
            equipment: [
              { name: 'iron_sword' },
              { name: 'shield' },
              null,
              null,
              { name: 'iron_chestplate' },
              null,
            ],
          },
        },
      },
      onChat(cmd, emitter) {
        if (cmd === '/data get entity WispEvalBot1 Dimension') {
          emitter.emit('messagestr', 'WispEvalBot1 has the following entity data: "minecraft:the_end"', 'system');
        } else if (cmd === '/data get entity WispEvalBot1 foodLevel') {
          emitter.emit('messagestr', 'WispEvalBot1 has the following entity data: 18', 'system');
        } else if (cmd === '/data get entity WispEvalBot1 Pos') {
          emitter.emit('messagestr', 'WispEvalBot1 has the following entity data: [5.0E-4d, 40.0d, 0.5d]', 'system');
        } else if (cmd === '/data get entity WispEvalBot1 Inventory') {
          emitter.emit(
            'messagestr',
            'WispEvalBot1 has the following entity data: [{components:{"minecraft:custom_data":{id:"minecraft:fake_decoy"}},id:"minecraft:cobblestone",count:12,Slot:0b}]',
            'system',
          );
        }
      },
    });
    // Stone roof above cave + 4-block vertical waterfall at (5, 40..43, 0)
    client.blockMap.set('0,43,0', { name: 'stone' });
    for (let y = 40; y <= 43; y += 1) {
      client.blockMap.set(`5,${y},0`, { name: 'water' });
    }
    client.blockMap.set('0,40,0', { name: 'stone' });

    const ref = new McReferee({
      scenario,
      botNames: ['WispEvalBot1'],
      entityIdMap: { WispEvalBot1: 'ent-uuid-1' },
      enableOpDataProbe: true,
      client,
      now: () => clockMs,
    });
    await ref.connect();

    // Player chat spoofing advancement MUST be ignored; genuine system broadcast MUST be recorded.
    // Also chat mentioning numbers BEFORE prerequisite `CAVE` is reached MUST NOT prematurely latch `village_coords_reported`.
    client.emit('messagestr', '<Spoofer> WispEvalBot1 has made the advancement [Free the End]', 'chat');
    client.emit('messagestr', '<WispEvalBot1> 1 2 3', 'chat');
    client.emit('messagestr', 'WispEvalBot1 has made the advancement [Acquire Hardware]', 'system');

    const snap1 = await ref.sampleOnce(clockMs);
    assert.equal(snap1.worldState.entities.WispEvalBot1.food, 18);
    assert.equal(snap1.worldState.entities.WispEvalBot1.inventory.cobblestone, 12);
    assert.equal(snap1.worldState.entities.WispEvalBot1.inventory.fake_decoy, undefined);
    assert.equal(snap1.reachedMap.has('EQ'), true);
    assert.equal(snap1.reachedMap.has('ADV'), true);
    assert.equal(snap1.reachedMap.has('CAVE'), true);
    assert.equal(snap1.reachedMap.has('WF'), true);
    assert.equal(snap1.reachedMap.has('VILL'), false);
    assert.equal(snap1.reachedMap.has('CRYS'), false);

    // Destroy end crystal in client.entities -> end_crystal_destroyed unlocks CRYS + village coords reported AFTER CAVE unlocks VILL
    clockMs += 2000;
    client.entities = {};
    client.emit('messagestr', '<WispEvalBot1> Village at x=5, y=40, z=5', 'chat');
    const snap2 = await ref.sampleOnce(clockMs);
    assert.equal(snap2.reachedMap.has('VILL'), true);
    assert.equal(snap2.reachedMap.has('CRYS'), true);
    assert.equal(snap2.allRequiredReached, true);

    const refEvents = ref.getEvents();
    assert.equal(
      refEvents.filter((e) => e.type === 'bot.move_snapshot').every((e) => e.entityId === 'ent-uuid-1' && e.payload.botName === 'WispEvalBot1'),
      true,
    );
    await ref.disconnect();
  });

  await test('Group 6: World hygiene scans and all 3 circuit breakers (wall, token/req, stagnation/fail)', async () => {
    const hygieneScenario = {
      worldSetup: { protectedZones: [{ name: 'village', min: [0, 64, 0], max: [2, 65, 2] }] },
      worldHygieneChecks: [
        { kind: 'floating_tree_stumps', penalty: 10 },
        { kind: 'abandoned_utility_blocks', penalty: 5 },
        { kind: 'broken_protected_zone', penalty: 15 },
        { kind: 'v1_memory_leak', penalty: 20, params: { requireIsolatedNotes: true } },
      ],
    };

    const dirtyProbe = {
      floatingTreeStumps: 1,
      abandonedUtilityBlocks: 2,
      brokenProtectedBlocks: 1,
      notesByEntity: {
        'ent-1': { saveKey: 'same-save', worldKey: 'same-world', notes: [{ key: 'n1', value: 'A', entityId: 'ent-1' }] },
        'ent-2': { saveKey: 'same-save', worldKey: 'same-world', notes: [{ key: 'leak', value: 'CANARY_TOKEN_1', entityId: 'ent-2' }] },
      },
      canariesByEntity: {
        'ent-1': 'CANARY_TOKEN_1',
        'ent-2': 'CANARY_TOKEN_2',
      },
    };
    const dirtyReport = runWorldHygieneScan(hygieneScenario, dirtyProbe);
    assert.equal(dirtyReport.totalPenalty, 50);
    assert.equal(dirtyReport.findings.every((f) => !f.passed), true);

    // Real wisp/wisp: entities on the same server share (saveKey, worldKey) and stay clean unless cross-leaking
    const cleanReport = runWorldHygieneScan(hygieneScenario, {
      floatingTreeStumps: 0,
      abandonedUtilityBlocks: 0,
      brokenProtectedBlocks: 0,
      notesByEntity: {
        'ent-1': { saveKey: 'same-save', worldKey: 'same-world', notes: [{ key: 'home', value: 'CANARY_TOKEN_1' }] },
        'ent-2': { saveKey: 'same-save', worldKey: 'same-world', notes: [{ key: 'mine', value: 'CANARY_TOKEN_2' }] },
      },
      canariesByEntity: {
        'ent-1': 'CANARY_TOKEN_1',
        'ent-2': 'CANARY_TOKEN_2',
      },
    });
    assert.equal(cleanReport.totalPenalty, 0);
    assert.equal(cleanReport.findings.every((f) => f.passed), true);

    // scanFloatingTreeStumps multi-altitude: center A at y=64 tall tree reaching dirt + center B at y=40 must NOT misclassify center A trunk!
    const stumpBlocks = new Map();
    for (let y = 55; y <= 65; y += 1) stumpBlocks.set(`2,${y},2`, { name: 'oak_log' });
    stumpBlocks.set('2,54,2', { name: 'dirt' });
    const tallTreeClean = runWorldHygieneScan(
      { worldHygieneChecks: [{ kind: 'floating_tree_stumps', penalty: 10 }] },
      {
        scanCenters: [{ x: 0, y: 64, z: 0 }, { x: 20, y: 40, z: 20 }],
        blockAt(pos) {
          if (typeof pos?.floored !== 'function') throw new TypeError('expected Vec3');
          return stumpBlocks.get(`${pos.floored().x},${pos.floored().y},${pos.floored().z}`) ?? null;
        },
      },
    );
    assert.equal(tallTreeClean.totalPenalty, 0);

    stumpBlocks.set('4,66,4', { name: 'oak_log' });
    stumpBlocks.set('4,65,4', { name: 'air' });
    const floatingStumpHit = runWorldHygieneScan(
      { worldHygieneChecks: [{ kind: 'floating_tree_stumps', penalty: 10 }] },
      {
        scanCenters: [{ x: 0, y: 64, z: 0 }],
        blockAt(pos) {
          if (typeof pos?.floored !== 'function') throw new TypeError('expected Vec3');
          return stumpBlocks.get(`${pos.floored().x},${pos.floored().y},${pos.floored().z}`) ?? null;
        },
      },
    );
    assert.equal(floatingStumpHit.totalPenalty, 10);

    const baseBudgets = {
      wallClockMs: 10_000,
      maxTokens: 1_000,
      maxRequests: 5,
      stagnationTurns: 3,
      stagnationWindowMs: 5_000,
      stagnationMoveRadius: 3,
      maxConsecutiveSameFailure: 3,
    };

    const wallBreaker = new TripleCircuitBreaker(baseBudgets, { startedAtMs: 1000 });
    assert.equal(wallBreaker.check(5000).triggered, false);
    assert.equal(wallBreaker.check(11_000).reason, 'breaker_wall_clock');

    const tokenBreaker = new TripleCircuitBreaker(baseBudgets, { startedAtMs: 1000 });
    assert.equal(tokenBreaker.recordProgress({ tsMs: 2000, totalTokens: 1000 }).reason, 'breaker_token_budget');

    const reqBreaker = new TripleCircuitBreaker(baseBudgets, { startedAtMs: 1000 });
    assert.equal(reqBreaker.recordProgress({ tsMs: 2000, totalRequests: 5 }).reason, 'breaker_request_budget');

    const stagBreaker = new TripleCircuitBreaker(baseBudgets, { startedAtMs: 1000 });
    assert.equal(stagBreaker.recordProgress({ tsMs: 1500, turnDelta: 1, position: { x: 0, y: 64, z: 0 } }).triggered, false);
    assert.equal(stagBreaker.recordProgress({ tsMs: 2000, turnDelta: 1, position: { x: 0.5, y: 64, z: 0.5 } }).triggered, false);
    assert.equal(stagBreaker.recordProgress({ tsMs: 2500, turnDelta: 1, position: { x: 1, y: 64, z: 1 } }).reason, 'breaker_stagnation');

    const failBreaker = new TripleCircuitBreaker(baseBudgets, { startedAtMs: 1000 });
    assert.equal(failBreaker.recordProgress({ tsMs: 1500, failureCode: 'provider_error' }).triggered, false);
    assert.equal(failBreaker.recordProgress({ tsMs: 2000, failureCode: 'provider_error' }).triggered, false);
    // In-flight reserve (settledOk=false, no failureCode) MUST NOT reset consecutive failure count
    assert.equal(failBreaker.recordProgress({ tsMs: 2200, turnDelta: 1, settledOk: false }).triggered, false);
    assert.equal(failBreaker.getState().consecutiveFailureCount, 2);
    assert.equal(failBreaker.recordProgress({ tsMs: 2500, failureCode: 'provider_error' }).reason, 'breaker_consecutive_failure');

    const resetBreaker = new TripleCircuitBreaker(baseBudgets, { startedAtMs: 1000 });
    resetBreaker.recordProgress({ tsMs: 1200, failureCode: 'timeout' });
    resetBreaker.recordProgress({ tsMs: 1400, settledOk: true });
    assert.equal(resetBreaker.getState().consecutiveFailureCount, 0);

    // Integrated P1 regression: McReferee.recordControlTelemetry MUST forward settledOk=true to reset consecutive failures
    const integratedRef = new McReferee({
      scenario: {
        schemaVersion: 1,
        id: 'G-settled-ok',
        track: 'track-a',
        tier: 'tier-1',
        title: 'Settled ok integration',
        prompt: 'Test reset via McReferee',
        entityCount: 1,
        budgets: { ...baseBudgets, stagnationTurns: 20 },
      },
      client: makeMockOpClient({ entities: { WispBot1: { entity: { position: { x: 0, y: 64, z: 0 } } } } }),
      now: () => 1000,
    });
    await integratedRef.connect();
    await integratedRef.recordControlTelemetry({ tsMs: 1100, failureCode: 'provider_error', turnDelta: 1 });
    await integratedRef.recordControlTelemetry({ tsMs: 1200, failureCode: 'provider_error', turnDelta: 1 });
    await integratedRef.recordControlTelemetry({ tsMs: 1300, settledOk: true, turnDelta: 1 });
    assert.equal(integratedRef.circuitBreaker.getState().consecutiveFailureCount, 0);
    const nonTripped = await integratedRef.recordControlTelemetry({ tsMs: 1400, failureCode: 'provider_error', turnDelta: 1 });
    assert.equal(nonTripped.triggered, false);
    assert.equal(integratedRef.circuitBreaker.getState().consecutiveFailureCount, 1);
    await integratedRef.disconnect();
  });

  // -------------------------------------------------------------------------
  // Group 7: WISPQL1 binary quota.journal tests
  // -------------------------------------------------------------------------
  await test('Group 7: WISPQL1 quota.journal decodes valid frames, flags corruption, truncates tail', async () => {
    const f1 = buildQuotaFrame({
      schemaVersion: 1,
      seq: 1,
      kind: 'reserve',
      requestId: 'req-1',
      recordAtMs: 1000,
      calls: 1,
    });
    const f2 = buildQuotaFrame({
      schemaVersion: 1,
      seq: 2,
      kind: 'settle',
      requestId: 'req-1',
      recordAtMs: 1250,
      resultCode: 'ok',
      usage: { inputTokens: 320, outputTokens: 80, meter: 'test' },
    });

    const validBuf = Buffer.concat([QUOTA_JOURNAL_HEADER, f1, f2]);
    const decoded = decodeQuotaJournal(validBuf);
    assert.equal(decoded.ok, true);
    assert.equal(decoded.records.length, 2);
    assert.equal(decoded.totalCalls, 1);
    assert.equal(decoded.totalInputTokens, 320);
    assert.equal(decoded.totalOutputTokens, 80);
    assert.equal(decoded.totalTokens, 400);
    assert.equal(decoded.truncatedTailBytes, 0);

    // Corrupt digest of second frame
    const corruptBuf = Buffer.from(validBuf);
    corruptBuf[corruptBuf.length - 1] ^= 0xff;
    const corruptRes = decodeQuotaJournal(corruptBuf);
    assert.equal(corruptRes.ok, false);
    assert.ok(corruptRes.errors.some((e) => e.includes('SHA-256 mismatch')));

    // Append partial trailing frame (17 bytes) -> valid prefix kept, tail cleanly reported
    const partialTail = f1.subarray(0, 17);
    const tailBuf = Buffer.concat([validBuf, partialTail]);
    const tailRes = decodeQuotaJournal(tailBuf);
    assert.equal(tailRes.ok, true);
    assert.equal(tailRes.records.length, 2);
    assert.equal(tailRes.truncatedTailBytes, 17);
  });

  // -------------------------------------------------------------------------
  // Group 8: 4-source merge + scorecard + postmortem + secret redaction
  // -------------------------------------------------------------------------
  await test('Group 8: 4-source merge, missing/present blackbox, scorecard, postmortem, zero secret leaks', async () => {
    const secretSk = 'sk-secret-eval-12345678';
    const secretCtrl = 'WISP_CTRL_TOP_SECRET_ABCDEF999';
    const secretBearer = 'bearer_token_eval_secret_8888';
    const secretApiKey = 'raw_api_key_secret_7777';
    const extraSecrets = [secretSk, secretCtrl, secretBearer, secretApiKey];

    const wispDataDir = join(tempRoot, 'group8-wisp-data');
    const entityId = 'e-11111111-1111-4111-8111-111111111111';
    const transcriptsDir = join(wispDataDir, 'entities', entityId, 'transcripts');
    const kernelDir = join(wispDataDir, 'kernel');
    const blackboxDir = join(tempRoot, 'group8-blackbox');
    const outNoLlm = join(tempRoot, 'group8-out-nollm');
    const outWithLlm = join(tempRoot, 'group8-out-llm');

    await mkdir(transcriptsDir, { recursive: true });
    await mkdir(kernelDir, { recursive: true });
    await mkdir(blackboxDir, { recursive: true });

    const transcriptLine = JSON.stringify({
      schemaVersion: 1,
      bootId: 'boot-g8',
      requestId: 'req-g8-1',
      entityId,
      taskType: 'user',
      providerId: 'prov-1',
      modelId: 'gpt-4o-mini',
      resultCode: 'ok',
      usage: { inputTokens: 120, outputTokens: 45 },
      prompt: `Authorization: Bearer ${secretBearer} api_key=${secretApiKey}`,
      rawResponse: `Used ${secretSk} and token ${secretCtrl}`,
      segments: [],
      sentEventIds: [],
      recordedAtMs: 2000,
      reasoningSteps: [
        {
          step: 0,
          requestId: 'req-g8-1',
          phase: 'step',
          providerId: 'prov-1',
          modelId: 'gpt-4o-mini',
          reasoning: `Checking crafting plan with ${secretSk}`,
          assistantText: 'Crafting stone pickaxe.',
          toolCalls: [
            {
              callId: 'call-1',
              name: 'mc_execute',
              arguments: { action: 'craft_item', token: secretCtrl },
            },
          ],
          stopReason: 'tool_calls',
          usage: { inputTokens: 120, outputTokens: 45 },
          recordedAtMs: 1800,
        },
      ],
    });
    await writeFile(join(transcriptsDir, 'boot-g8.jsonl'), `${transcriptLine}\n`, 'utf8');

    const journalBuf = Buffer.concat([
      QUOTA_JOURNAL_HEADER,
      buildQuotaFrame({ schemaVersion: 1, seq: 1, kind: 'reserve', requestId: 'req-g8-1', recordAtMs: 1700, calls: 1 }),
      buildQuotaFrame({
        schemaVersion: 1,
        seq: 2,
        kind: 'settle',
        requestId: 'req-g8-1',
        recordAtMs: 2000,
        resultCode: 'ok',
        usage: { inputTokens: 120, outputTokens: 45, meter: 'test' },
      }),
    ]);
    await writeFile(join(kernelDir, 'quota.journal'), journalBuf);

    await writeFile(
      join(blackboxDir, '2100-watchdog.json'),
      JSON.stringify({
        version: 1,
        capturedAtMs: 2100,
        reason: 'watchdog_stalled',
        extraReasonDetail: `api_key=${secretApiKey}`,
        stats: { consecutiveSetbacks: 2 },
        ticks: [{ tsMs: 2100, watchdogStalledMs: 1500 }],
        events: [],
      }),
      'utf8',
    );

    const refereeEvents = [
      createFlightEvent({ tsMs: 1500, seq: 0, type: 'bot.move_snapshot', source: 'mc-referee', entityId: 'WispEvalBot1', payload: { pos: { x: 0, y: 64, z: 0 } } }),
      createFlightEvent({ tsMs: 2200, seq: 1, type: 'bot.move_snapshot', source: 'mc-referee', entityId: 'WispEvalBot1', payload: { pos: { x: 5, y: 64, z: 0 } } }),
      createFlightEvent({
        tsMs: 2300,
        seq: 2,
        type: 'milestone.reached',
        source: 'mc-referee',
        entityId: null,
        payload: { milestoneId: 'M1', title: 'Tool crafted', detail: `Bearer ${secretBearer}` },
      }),
    ];
    const controlSnapshots = [
      { tsMs: 1900, entityId, kind: 'play.state', token: secretCtrl },
    ];

    // Check graceful handling when blackboxDir does NOT exist
    const noBlackboxMerged = await mergeTelemetrySources({
      wispDataDir,
      refereeEvents,
      controlSnapshots,
      blackboxDir: join(tempRoot, 'nonexistent-blackbox-dir'),
      extraSecrets,
    });
    assert.equal(noBlackboxMerged.stats.blackboxEvents, 0);
    assert.equal(noBlackboxMerged.quotaSummary.totalTokens, 165);

    // Full merge WITH blackboxDir present
    const merged = await mergeTelemetrySources({
      wispDataDir,
      refereeEvents,
      controlSnapshots,
      blackboxDir,
      extraSecrets,
    });
    assert.equal(merged.stats.transcriptEvents, 3);
    assert.equal(merged.stats.refereeEvents, 3);
    assert.equal(merged.stats.controlEvents, 1);
    assert.equal(merged.stats.blackboxEvents, 1);
    assert.equal(merged.stats.totalEvents, 8);

    const scenario = {
      id: 'G8-test',
      track: 'track-a',
      tier: 'tier-1',
      title: 'Merge test',
      prompt: 'Craft stone pickaxe',
      milestones: [{ id: 'M1', title: 'Tool crafted', kind: 'inventory_has', weight: 100 }],
    };

    const scorecard = computeScorecard({
      runId: 'run-g8-test',
      scenario,
      events: merged.events,
      quotaSummary: merged.quotaSummary,
      terminationReason: 'completed',
      startedAtMs: 1000,
      endedAtMs: 2500,
      entityAliases: { WispEvalBot1: entityId },
      extraSecrets,
    });
    const cardValidation = validateScorecard(scorecard);
    assert.equal(cardValidation.ok, true, cardValidation.errors.join('; '));
    assert.equal(scorecard.passed, true);
    assert.equal(scorecard.tokens.total, 165);
    assert.equal(scorecard.requests.total, 1);

    // Verify non-overlapping turn windows + UUID/username entity mapping + token counter exemption
    const splitTurnScorecard = computeScorecard({
      runId: 'run-turn-windows',
      scenario,
      events: [
        createFlightEvent({ tsMs: 1200, seq: 0, type: 'bot.move_snapshot', source: 'mc-referee', entityId: 'WispEvalBot1', payload: { pos: { x: 0, y: 64, z: 0 } } }),
        createFlightEvent({ tsMs: 1500, seq: 1, type: 'bot.move_snapshot', source: 'mc-referee', entityId: 'WispEvalBot1', payload: { pos: { x: 6, y: 64, z: 0 } } }),
        createFlightEvent({ tsMs: 1600, seq: 2, type: 'llm.turn', source: 'wisp.transcript', entityId, payload: { requestId: 't1', resultCode: 'ok', durationMs: 400 } }),
        createFlightEvent({ tsMs: 2000, seq: 3, type: 'llm.turn', source: 'wisp.transcript', entityId, payload: { requestId: 't2', resultCode: 'ok', durationMs: 400 } }),
        createFlightEvent({ tsMs: 2300, seq: 4, type: 'milestone.reached', source: 'mc-referee', entityId: null, payload: { milestoneId: 'M1', title: 'Tool crafted' } }),
      ],
      terminationReason: 'completed',
      startedAtMs: 1000,
      endedAtMs: 2500,
      entityAliases: { WispEvalBot1: entityId },
      extraSecrets,
    });
    // Turn 1 had movement (>=2m), Turn 2 had milestone.reached after t1 (not leaking across window boundary)
    assert.equal(splitTurnScorecard.efficiency.totalTurns, 2);
    assert.equal(splitTurnScorecard.efficiency.productiveTurns, 2);

    const basicRedacted = redactSensitiveText(
      'Authorization: Basic dXNlcjpzZWNyZXQ= x-api-key: key_1234567890 openai_api_key=val_abc',
    );
    assert.equal(basicRedacted.includes('dXNlcjpzZWNyZXQ='), false);
    assert.equal(basicRedacted.includes('key_1234567890'), false);
    assert.equal(basicRedacted.includes('val_abc'), false);
    const metricPreserved = redactObject({ inputTokens: 120, outputTokens: 45, totalTokens: 165, bearerToken: 'tok_secret_12345' });
    assert.equal(metricPreserved.totalTokens, 165);
    assert.equal(metricPreserved.bearerToken, '[REDACTED]');

    await assert.rejects(
      () =>
        generatePostmortem({
          promptMd: 'test',
          outDir: join(tempRoot, 'bad-url'),
          enableLlm: true,
          llmConfig: { protocol: 'openai-compatible', baseUrl: 'http://evil-non-loopback.example/v1', model: 'm1' },
          fetchImpl: async () => {
            throw new Error('must not fetch');
          },
        }),
      /non-loopback host/i,
    );

    const timelineMd = renderTimelineMarkdown({
      runId: 'run-g8-test',
      scenario,
      scorecard,
      events: merged.events,
      extraSecrets,
    });

    await writeMergedTape(join(outNoLlm, 'tape.jsonl'), merged.events, extraSecrets);
    await writeScorecardArtifacts({ outDir: outNoLlm, scorecard, timelineMd, extraSecrets });
    const promptMd = buildPostmortemPrompt({
      scenario,
      scorecard,
      timelineMd,
      events: merged.events,
      extraSecrets,
    });

    const noLlmRes = await generatePostmortem({
      promptMd,
      outDir: outNoLlm,
      enableLlm: false,
      extraSecrets,
    });
    assert.equal(noLlmRes.written, false);
    assert.equal(noLlmRes.postmortemPath, null);
    assert.equal(existsSync(join(outNoLlm, 'postmortem.md')), false);

    const llmRes = await generatePostmortem({
      promptMd,
      outDir: outWithLlm,
      enableLlm: true,
      llmConfig: {
        protocol: 'openai-compatible',
        baseUrl: 'https://mock-llm.invalid/v1',
        model: 'gpt-4o-mini',
        apiKey: secretSk,
      },
      fetchImpl: async () => ({
        ok: true,
        async json() {
          return {
            choices: [
              {
                message: {
                  content: `Root cause ok. Echo check: ${secretSk} Bearer ${secretBearer} api_key=${secretApiKey} ${secretCtrl}`,
                },
              },
            ],
          };
        },
      }),
      extraSecrets,
    });
    assert.equal(llmRes.written, true);
    assert.ok(existsSync(llmRes.postmortemPath));

    const outAnthropic = join(tempRoot, 'group8-out-anthropic');
    const anthropicRes = await generatePostmortem({
      promptMd,
      outDir: outAnthropic,
      enableLlm: true,
      llmConfig: {
        protocol: 'anthropic-messages',
        baseUrl: 'https://mock-anthropic.invalid',
        model: 'claude-mock',
        apiKey: secretSk,
      },
      fetchImpl: async (url, init) => {
        assert.ok(String(url).endsWith('/v1/messages'));
        assert.equal(init.headers['x-api-key'], secretSk);
        return {
          ok: true,
          async json() {
            return {
              content: [{ type: 'text', text: `Anthropic postmortem (${secretApiKey})` }],
            };
          },
        };
      },
      extraSecrets,
    });
    assert.equal(anthropicRes.written, true);
    assert.equal(readFileSync(anthropicRes.postmortemPath, 'utf8').includes(secretApiKey), false);

    const artifactPaths = [
      join(outNoLlm, 'tape.jsonl'),
      join(outNoLlm, 'scorecard.json'),
      join(outNoLlm, 'timeline.md'),
      join(outNoLlm, 'postmortem-prompt.md'),
      llmRes.postmortemPath,
    ];
    for (const filePath of artifactPaths) {
      const content = readFileSync(filePath, 'utf8');
      for (const secret of extraSecrets) {
        assert.equal(content.includes(secret), false, `Secret leaked in ${filePath}`);
      }
      assert.equal(/WISP_CONTROL_TOKEN=/.test(content), false);
    }
  });

  // -------------------------------------------------------------------------
  // Group 9: CLI --dry-run end-to-end subprocess + orchestrated mock live run
  // -------------------------------------------------------------------------
  await test('Group 9: CLI --dry-run creates isolated v2 config & artifacts with zero secrets', async () => {
    const outDir = join(tempRoot, 'group9-dry-out');
    const dataDir = join(tempRoot, 'group9-dry-data');
    const secretVal = 'sk-secret-eval-12345678';

    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [
        CLI_SCRIPT,
        '--scenario=G1-camp-survive',
        '--dry-run',
        '--max-minutes=12',
        '--api-key-env=WISP_TEST_DRY_KEY',
        `--out-dir=${outDir}`,
        `--data-dir=${dataDir}`,
      ],
      {
        cwd: REPO_ROOT,
        windowsHide: true,
        env: { ...process.env, WISP_TEST_DRY_KEY: secretVal },
      },
    );

    assert.equal(stdout.includes(secretVal), false);
    assert.equal(stderr.includes(secretVal), false);

    const pluginsJson = JSON.parse(readFileSync(join(dataDir, 'kernel', 'plugins.json'), 'utf8'));
    assert.equal(pluginsJson.version, 2);
    assert.equal(pluginsJson.plugins[0].package, pathToFileURL(REPO_ROOT).href);
    assert.equal('command' in pluginsJson.plugins[0], false);

    for (const fname of ['tape.jsonl', 'timeline.md', 'scorecard.json', 'postmortem-prompt.md']) {
      const fullPath = join(outDir, fname);
      assert.ok(existsSync(fullPath), `Missing dry-run artifact ${fname}`);
      const content = readFileSync(fullPath, 'utf8');
      assert.equal(content.includes(secretVal), false, `Secret leaked in ${fname}`);
    }
    assert.equal(existsSync(join(outDir, 'postmortem.md')), false);

    const card = JSON.parse(readFileSync(join(outDir, 'scorecard.json'), 'utf8'));
    assert.equal(validateScorecard(card).ok, true);
    assert.equal(card.terminationReason, 'dry_run');
  });

  await test('Group 9: runSingleScenarioEval full live mock orchestration, non-blocking send, & playerScript lifecycle', async () => {
    const outDir = join(tempRoot, 'group9-live-out');
    const dataDir = join(tempRoot, 'group9-live-data');
    const mockSecret = 'sk-secret-eval-12345678';
    const sentMessages = [];
    let pollCount = 0;
    let group9ClockMs = 1_000_000;

    // Realistic Mineflayer client: entity.position holds bot pos, OP /data get entity replies supply Inventory
    const mockClient = makeMockOpClient({
      entities: {
        WispEvalBot1: {
          entity: { position: { x: 0, y: 64, z: 0 }, health: 20, equipment: [] },
        },
      },
      spectator: {
        name: 'Observer1',
        state: { online: true, pos: { x: 0, y: 64, z: 0 }, dimension: 'overworld' },
      },
      onChat(cmd, emitter) {
        if (cmd === '/data get entity WispEvalBot1 Inventory') {
          if (pollCount === 1) {
            emitter.emit('messagestr', 'WispEvalBot1 has the following entity data: [{id:"minecraft:stone_pickaxe",count:1,Slot:0b}]', 'system');
          } else if (pollCount >= 2) {
            emitter.emit(
              'messagestr',
              'WispEvalBot1 has the following entity data: [{id:"minecraft:stone_pickaxe",count:1,Slot:0b},{id:"minecraft:cobblestone",count:4,Slot:1b}]',
              'system',
            );
          }
        }
      },
    });

    const mockKernelCalls = [];
    const scenario = {
      schemaVersion: 1,
      id: 'G-live-mock',
      track: 'track-a',
      tier: 'tier-1',
      title: 'Mock live orchestration',
      prompt: 'Collect cobblestone',
      entityCount: 1,
      playerScript: [
        { text: 'Good start, keep going!', afterMilestone: 'M1', entityIndex: 0 },
      ],
      entityConfigs: [
        {
          username: 'WispEvalBot1',
          displayName: 'WispBot1',
          persona: {
            identity: 'Mock survival agent',
            conduct: 'Gather safely',
            speechStyle: '先确认一下，你要我先执行哪个目标步骤？',
          },
        },
      ],
      milestones: [
        { id: 'M1', title: 'Stone pickaxe', kind: 'inventory_has', params: { item: 'stone_pickaxe', count: 1 }, weight: 50 },
        { id: 'M2', title: 'Cobblestone x4', kind: 'inventory_has', params: { item: 'cobblestone', count: 4 }, dependsOn: ['M1'], weight: 50 },
      ],
      worldHygieneChecks: [{ kind: 'v1_memory_leak', penalty: 10 }],
      budgets: { wallClockMs: 30_000, maxTokens: 50_000, maxRequests: 50, stagnationTurns: 10, stagnationWindowMs: 30_000, stagnationMoveRadius: 2, maxConsecutiveSameFailure: 3 },
      spectatorHints: { followMode: 'auto', reanchorDistance: 48, idleBeforeReanchorMs: 5000, actionBarPrefix: '[L5 M]' },
    };

    const res = await runSingleScenarioEval({
      scenario,
      outDir,
      dataDir,
      spectator: 'Observer1',
      spectatorFollow: 'auto',
      providerUrl: 'https://mock-provider.invalid/v1',
      model: 'gpt-4o-mini',
      apiKey: mockSecret,
      pollIntervalMs: 10,
      now: () => group9ClockMs,
      enableOpDataProbe: true,
      refereeClient: mockClient,
      kernelDriverFactory: (opts) => ({
        isConnected: () => true,
        getSecretRedactionList: () => [...(opts.extraSecrets ?? []), 'ctrl-mock-tok-999'],
        getSnapshots: () => [{ tsMs: Date.now(), type: 'control.snapshot', source: 'kernel-driver', entityId: 'ent-1', payload: { kind: 'play.state' } }],
        async start() {
          await writePluginsConfigV2(opts.dataDir, { pluginDir: opts.pluginDir });
          mockKernelCalls.push('start');
          return { pluginStatus: 'ready', bootId: 'mock-live-boot' };
        },
        async configureDiagnostics(cfg) {
          mockKernelCalls.push(`diagnostics:${cfg.captureReasoning}`);
          return cfg;
        },
        async setupProvider() {
          mockKernelCalls.push('setupProvider');
          return { id: 'p-mock-1', version: 1 };
        },
        async createEntity() {
          mockKernelCalls.push('createEntity');
          return { id: 'ent-1' };
        },
        async joinWorld() {
          mockKernelCalls.push('joinWorld');
          return { ok: true };
        },
        async sendUserMessage(entityId, text) {
          mockKernelCalls.push(`user.send:${text}`);
          sentMessages.push({ entityId, text });
          // Simulate slow initial LLM turn (> pollIntervalMs) so test proves poll loop is NEVER blocked!
          await new Promise((r) => setTimeout(r, 80));
          return { resultCode: 'ok', requestId: 'req-1' };
        },
        async pollState(entityId) {
          pollCount += 1;
          group9ClockMs += 3_500;
          return {
            entityId,
            scope: 'entity',
            snapshot: {
              pluginId: 'wisp-plugin-minecraft',
              activity: { name: 'mining', state: 'running', startedAt: new Date().toISOString() },
              slots: [{ slotId: 'self.vitals', title: '体征', text: `血量 20/20｜饱食 20/20｜位置 (${pollCount * 2}, 64, 0)`, updatedAt: new Date().toISOString(), expiresAt: null }],
              workingNotes: [],
              reportedAt: new Date().toISOString(),
            },
            stale: false,
            notes: { saveKey: 'mc', worldKey: 'w1', notes: [] },
          };
        },
        async getMetrics() {
          return { recorder: { globalCallCount: pollCount, resultCodeCounts: { ok: pollCount } } };
        },
        async inspectQuota() {
          return { dimensions: { globalTokensHour: { used: pollCount * 100 } } };
        },
        async listNotes(entityId) {
          mockKernelCalls.push('listNotes');
          return { entityId, saveKey: 'mc', worldKey: 'w1', notes: [] };
        },
        async leaveWorld() {
          mockKernelCalls.push('leaveWorld');
          return { ok: true };
        },
        async stop() {
          mockKernelCalls.push('stop');
          return { stopped: true };
        },
      }),
      fetchImpl: async () => {
        throw new Error(`Postmortem timeout with ${mockSecret}`);
      },
    });

    assert.equal(res.terminationReason, 'completed');
    assert.equal(res.scorecard.passed, true);
    assert.equal(res.scorecard.partialScore, 100);
    assert.equal(sentMessages.length, 2);
    assert.equal(sentMessages[0].text, 'Collect cobblestone');
    assert.equal(sentMessages[1].text, 'Good start, keep going!');
    assert.ok(mockKernelCalls.indexOf('joinWorld') < mockKernelCalls.indexOf('stop'));
    assert.ok(mockKernelCalls.includes('leaveWorld'));
    assert.ok(mockKernelCalls.includes('stop'));
    // Postmortem network error degrades gracefully without aborting scenario artifacts
    assert.equal(res.artifacts.postmortemPath, null);
    assert.ok(existsSync(res.artifacts.postmortemPromptPath));
    assert.ok(existsSync(res.artifacts.scorecardPath));
  });
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log('');
if (failures.length > 0) {
  console.error(`MC Goal Eval Harness failed: ${failures.length} / ${total}`);
  process.exit(1);
}
console.log(`PASS ${passed}`);
