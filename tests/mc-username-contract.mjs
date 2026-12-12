#!/usr/bin/env node
/**
 * Minecraft 用户名规则声明与连接配置合法性收敛（离线层）。
 *
 * 守四件事：
 *
 *   1. `McGameAdapter` 声明了面向慢脑 LLM 的规则提示，且提示里**不含任何地址或旧身份值**。
 *   2. `validateUsername` 按 MC 标准规则（3–16 位 `[A-Za-z0-9_]`）判定，
 *      拒绝中文、空格、连字符、过短、超长与控制字符。
 *   3. `validateMcConfig` 在协议层收敛：超长、含空白/控制字符、字符集外一律拒绝，
 *      同时保留对既有夹具用户名（含 `-`）的兼容。
 *   4. 身份 Schema 仍只要求 `username`，且未使用 `compileSchema` 不支持的 `pattern`。
 *
 * 用法：node tests/mc-username-contract.mjs
 */

import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distUrl = (rel) => pathToFileURL(resolve(REPO_ROOT, 'dist', rel)).href;

let checks = 0;
let failures = 0;

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL  ${name} — ${err.message}`);
  }
}

const { McGameAdapter, MC_USERNAME_RULE_HINT, MC_USERNAME_RE, MC_IDENTITY_SCHEMA } = await import(
  distUrl('adapter.js')
);
const indexExports = await import(distUrl('index.js'));
const { validateMcConfig } = await import(distUrl('connection/bot-session.js'));

/** 造一份合法的 MC 连接配置，按需覆盖字段。 */
function makeConfig(overrides = {}) {
  return {
    host: '127.0.0.1',
    port: 25565,
    username: 'Arona',
    offlineMode: true,
    viewDistance: 32,
    ...overrides,
  };
}

/**
 * 用一个最小 ctx 真实实例化适配器。
 *
 * 不能用 `Object.create(proto)`：类字段在构造函数里初始化，
 * 只拿原型会得到 `undefined`，测试就会假绿。
 * 这里不会建连（没调 join），所以只需 dataDir 与 gate。
 */
async function withAdapter(fn, config = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mc-username-'));
  const ctx = { kernel: { dataDir, gate: { phase: 'running', running: true } } };
  const adapter = new McGameAdapter(ctx, config);
  try {
    return await fn(adapter);
  } finally {
    await adapter.dispose?.();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 1. 规则提示与校验器
// ---------------------------------------------------------------------------

await check('适配器暴露了非空、无首尾空白的规则提示', async () => {
  await withAdapter((adapter) => {
    const hint = adapter.usernameRuleHint;
    assert.strictEqual(typeof hint, 'string');
    assert.ok(hint.trim() !== '', '规则提示不能为空');
    assert.strictEqual(hint, hint.trim(), '规则提示不得含首尾空白');
    assert.strictEqual(hint, MC_USERNAME_RULE_HINT);
  });
});

await check('规则提示是纯静态文本，不含地址、旧身份值与测试夹具名', async () => {
  // 规则里的 `Arona` / `Arona_01` 是示例名，不属于身份实值；
  // 这里只查真正的敏感内容：地址、端口、旧哈希用户名与夹具用户名。
  for (const leak of ['127.0.0.1', '25565', 'wisp-dig', 'Wispd5ec22b7', 'test-bot', 'plana_a']) {
    assert.ok(!MC_USERNAME_RULE_HINT.includes(leak), `规则提示不得包含 ${leak}`);
  }
});

await check('validateUsername 接受标准 MC 用户名', async () => {
  await withAdapter((adapter) => {
    for (const ok of ['Arona', 'Arona_01', 'abc', 'A'.repeat(16), '___', 'XYZ_123']) {
      const verdict = adapter.validateUsername(ok);
      assert.strictEqual(verdict.ok, true, `「${ok}」应合法`);
    }
  });
});

await check('validateUsername 拒绝中文、空格、连字符、过短、超长与控制字符', async () => {
  await withAdapter((adapter) => {
    const bad = ['阿罗娜', 'Aro na', 'Arona-01', 'ab', 'A'.repeat(17), 'Ar\u0000na', 'Ar\nona', ''];
    for (const value of bad) {
      const verdict = adapter.validateUsername(value);
      assert.strictEqual(verdict.ok, false, `「${value}」应被拒`);
      assert.strictEqual(typeof verdict.reason, 'string');
      assert.ok(verdict.reason.trim() !== '', '拒绝时必须给出原因');
    }
  });
});

await check('validateUsername 的拒绝原因里带出可执行的命名规则', async () => {
  await withAdapter((adapter) => {
    const verdict = adapter.validateUsername('阿罗娜');
    assert.strictEqual(verdict.ok, false);
    assert.ok(/3[–-]16/.test(verdict.reason), `原因应说明长度区间，实际：${verdict.reason}`);
    assert.ok(verdict.reason.includes('下划线'), `原因应说明字符集，实际：${verdict.reason}`);
  });
});

await check('导出正则与 MC 标准一致', async () => {
  assert.ok(MC_USERNAME_RE.test('Arona'));
  assert.ok(!MC_USERNAME_RE.test('阿罗娜'));
  assert.ok(!MC_USERNAME_RE.test('ab'));
});

await check('身份 Schema 仍只要求 username，且未使用不支持的 pattern 关键字', async () => {
  assert.deepStrictEqual(MC_IDENTITY_SCHEMA.required, ['username']);
  assert.strictEqual(MC_IDENTITY_SCHEMA.additionalProperties, false);
  const prop = MC_IDENTITY_SCHEMA.properties.username;
  assert.strictEqual(prop.type, 'string');
  assert.strictEqual(prop.minLength, 1);
  assert.strictEqual(prop.maxLength, 16, 'MC_IDENTITY_SCHEMA maxLength 须对齐 MC 16 字符上限');
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(prop, 'pattern'),
    false,
    'compileSchema 不支持 pattern',
  );
});

await check('包入口 dist/index.js 统一 re-export MC_USERNAME_RULE_HINT 与 MC_USERNAME_RE', async () => {
  assert.strictEqual(indexExports.MC_USERNAME_RULE_HINT, MC_USERNAME_RULE_HINT);
  assert.strictEqual(indexExports.MC_USERNAME_RE, MC_USERNAME_RE);
});

await check('validateUsername 与 validateMcConfig 在非字符串运行时入参下安全返回 ok:false', async () => {
  await withAdapter((adapter) => {
    for (const bad of [null, undefined, 123, {}]) {
      const v = adapter.validateUsername(bad);
      assert.strictEqual(v.ok, false);
      assert.strictEqual(typeof v.reason, 'string');
      const c = validateMcConfig(makeConfig({ username: bad }));
      assert.strictEqual(c.ok, false);
      assert.strictEqual(typeof c.reason, 'string');
    }
  });
});

await check('adapter.join 在 identity/config 校验拦截超长与非法字符时绝不调用 botFactory', async () => {
  let factoryCalls = 0;
  await withAdapter(
    async (adapter) => {
      const scope = { entityId: 'ent-username-test' };
      const address = { host: '127.0.0.1', port: 25565 };

      const tooLong = await adapter.join(scope, {
        address,
        identity: { username: 'A'.repeat(17) },
      });
      assert.strictEqual(tooLong.ok, false);
      assert.strictEqual(tooLong.reason, 'identity-invalid');

      const badChars = await adapter.join(scope, {
        address,
        identity: { username: '阿罗娜' },
      });
      assert.strictEqual(badChars.ok, false);
      assert.strictEqual(badChars.reason, 'profile-invalid');

      const hasSpace = await adapter.join(scope, {
        address,
        identity: { username: 'Aro na' },
      });
      assert.strictEqual(hasSpace.ok, false);
      assert.strictEqual(hasSpace.reason, 'profile-invalid');

      assert.strictEqual(factoryCalls, 0, '非法用户名必须在握手/botFactory 之前被拦截');
    },
    {
      botFactory: () => {
        factoryCalls += 1;
        throw new Error('不应到达 botFactory');
      },
    },
  );
});

// ---------------------------------------------------------------------------
// 2. validateMcConfig 协议层收敛
// ---------------------------------------------------------------------------

await check('validateMcConfig 接受既有夹具里的合法用户名（含连字符）', async () => {
  for (const name of ['Arona', 'plana_a', 'wisp-dig-61955', 'test-bot', 'A'.repeat(16)]) {
    const r = validateMcConfig(makeConfig({ username: name }));
    assert.strictEqual(r.ok, true, `「${name}」应通过协议层校验：${JSON.stringify(r)}`);
  }
});

await check('validateMcConfig 拒绝空用户名、超长、空白、控制字符与字符集外内容', async () => {
  const bad = ['', 'A'.repeat(17), 'Aro na', 'Aro\tna', 'Ar\u0000na', '阿罗娜', 'Aro.na', 'Aro/na'];
  for (const name of bad) {
    const r = validateMcConfig(makeConfig({ username: name }));
    assert.strictEqual(r.ok, false, `「${JSON.stringify(name)}」应被拒`);
    assert.strictEqual(typeof r.reason, 'string');
  }
});

await check('validateMcConfig 现有约束保持不变（host / port / offlineMode / viewDistance）', async () => {
  assert.strictEqual(validateMcConfig(makeConfig({ host: '' })).ok, false);
  assert.strictEqual(validateMcConfig(makeConfig({ port: 0 })).ok, false);
  assert.strictEqual(validateMcConfig(makeConfig({ port: 70000 })).ok, false);
  assert.strictEqual(validateMcConfig(makeConfig({ offlineMode: false })).ok, false);
  assert.strictEqual(validateMcConfig(makeConfig({ viewDistance: 0 })).ok, false);
  assert.strictEqual(validateMcConfig(makeConfig({ viewDistance: 200 })).ok, false);
});

console.log('');
if (failures > 0) {
  console.error(`${failures} / ${checks} 项失败`);
  process.exit(1);
}
console.log(`${checks} 项通过`);
