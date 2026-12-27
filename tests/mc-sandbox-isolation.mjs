/**
 * T0.3 沙箱隔离、硬中断与 15 个内置行动脚本端到端测试。
 *
 * 覆盖：
 *   1. 同步死循环 `while (true) {}` 经 `stop({ hard: true })` 硬中断（目标 <20ms，CI 安全线 <50ms）且主事件循环不卡顿；
 *   2. 越权脚本静态拦截与 VM 纵深防御（require / process / import / constructor.constructor / Function / eval / >32KiB / 混淆逃逸）；
 *   3. `checkAllowed()` 返回 `{ ok: false, reason: 'halted' }` 立即阻断原语执行；
 *   4. 单次原语超时与整体脚本超时保护；
 *   5. 15 个内置脚本（含 P0-1/P0-2 新增与升级脚本）通过静默规则/元信息校验，核心脚本在真实 Worker 线程 + 假原语桥上全链路跑通。
 */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  StaticValidator,
  WorkerScriptRunner,
  validateScriptStatic,
} from '../dist/sandbox/index.js';
import {
  BEHAVIOR_API_REFERENCE,
  BUILTIN_BEHAVIOR_METAS,
  BUILTIN_BEHAVIOR_NAMES,
  loadBuiltinBehaviors,
} from '../dist/builtin-behaviors/index.js';

let checks = 0;
let failures = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function check(name, fn) {
  checks += 1;
  const t0 = performance.now();
  try {
    await fn();
    console.log(`  PASS ${name}  (${(performance.now() - t0).toFixed(0)}ms)`);
  } catch (err) {
    failures += 1;
    console.log(
      `  FAIL ${name}  (${(performance.now() - t0).toFixed(0)}ms): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function makeFakeBridge(overrides = {}) {
  const calls = [];
  const defaultSense = {
    observe: async (args) => {
      calls.push({ ns: 'sense', method: 'observe', args });
      return {
        position: { x: 10, y: 64, z: 20 },
        entities: [{ handle: 'p1', name: 'Alex', kind: 'player', distance: 5 }],
        nearbyBlocks: [{ name: 'oak_log', position: { x: 12, y: 64, z: 20 } }],
      };
    },
    findPlayer: async (args) => {
      calls.push({ ns: 'sense', method: 'findPlayer', args });
      return {
        found: true,
        handle: 'player-1',
        name: args?.name ?? 'Steve',
        position: { x: 15, y: 64, z: 20 },
        distance: 5,
      };
    },
    findEntity: async (args) => {
      calls.push({ ns: 'sense', method: 'findEntity', args });
      return { found: false };
    },
    findBlock: async (args) => {
      calls.push({ ns: 'sense', method: 'findBlock', args });
      return {
        found: true,
        name: args?.blockName ?? 'oak_log',
        position: { x: 14, y: 64, z: 20 },
        distance: 4.2,
      };
    },
    vitals: async (args) => {
      calls.push({ ns: 'sense', method: 'vitals', args });
      return { health: 20, food: 18, position: { x: 10, y: 64, z: 20 } };
    },
    findSafeSpot: async (args) => {
      calls.push({ ns: 'sense', method: 'findSafeSpot', args });
      return { found: false };
    },
  };

  const defaultActions = {
    moveNear: async (args) => {
      calls.push({ ns: 'actions', method: 'moveNear', args });
      return { ok: true, outcome: 'success', reached: true };
    },
    follow: async (args) => {
      calls.push({ ns: 'actions', method: 'follow', args });
      return { ok: true, outcome: 'success' };
    },
    lookAt: async (args) => {
      calls.push({ ns: 'actions', method: 'lookAt', args });
      return { ok: true, outcome: 'success' };
    },
    stepBack: async (args) => {
      calls.push({ ns: 'actions', method: 'stepBack', args });
      return { ok: true, outcome: 'success' };
    },
    dig: async (args) => {
      calls.push({ ns: 'actions', method: 'dig', args });
      return { ok: true, outcome: 'success', before: 'oak_log', after: 'air' };
    },
    place: async (args) => {
      calls.push({ ns: 'actions', method: 'place', args });
      return { ok: true, outcome: 'success' };
    },
    equip: async (args) => {
      calls.push({ ns: 'actions', method: 'equip', args });
      return { ok: true, outcome: 'success' };
    },
    stopMove: async (args) => {
      calls.push({ ns: 'actions', method: 'stopMove', args });
      return { ok: true, outcome: 'success' };
    },
    emote: async (args) => {
      calls.push({ ns: 'actions', method: 'emote', args });
      return { ok: true, outcome: 'success' };
    },
    escapePit: async (args) => {
      calls.push({ ns: 'actions', method: 'escapePit', args });
      return { ok: false, outcome: 'failure', reason: 'not_trapped' };
    },
  };

  const bridge = {
    sense: { ...defaultSense, ...(overrides.sense ?? {}) },
    actions: { ...defaultActions, ...(overrides.actions ?? {}) },
    ...(overrides.checkAllowed !== undefined ? { checkAllowed: overrides.checkAllowed } : {}),
    ...(overrides.onLog !== undefined ? { onLog: overrides.onLog } : {}),
  };

  return { bridge, calls };
}

const runner = new WorkerScriptRunner();
const staticValidator = new StaticValidator();

console.log('=== MC Worker 沙箱隔离与内置脚本测试 ===');

// ---- 1. 同步死循环硬终止 + 主事件循环保持响应 ----

await check('while(true){} 同步死循环可被 stop({ hard: true }) 在 <50ms 内强杀且不卡住主事件循环', async () => {
  const spinCode = `
    export const meta = {
      name: 'spin_forever',
      description: 'Intentionally spins forever to test hard worker termination.',
      params: {},
    };
    export async function run(api) {
      api.log('entering_spin');
      while (true) {}
    }
  `;

  let resolveSpinning;
  const spinningPromise = new Promise((resolve) => {
    resolveSpinning = resolve;
  });

  const { bridge } = makeFakeBridge();
  const handle = runner.start(spinCode, {}, bridge, {
    timeoutMs: 10_000,
    onLog: (entry) => {
      if (entry.message === 'entering_spin') {
        resolveSpinning();
      }
    },
  });

  await spinningPromise;

  // 在 Worker 满载死循环期间验证主线程事件循环完全畅通
  const tickStart = performance.now();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const tickElapsed = performance.now() - tickStart;
  assert.ok(
    tickElapsed < 100,
    `主事件循环在 Worker 死循环期间应保持响应（预期 <100ms，实测 ${tickElapsed.toFixed(2)}ms）`,
  );

  // 执行硬停并计时
  const t0 = performance.now();
  const res = await handle.stop({ hard: true, reason: 'halt' });
  const stopMs = performance.now() - t0;

  console.log(
    `    [metric] hard terminate while(true){}: ${stopMs.toFixed(2)}ms (main-loop 10ms tick=${tickElapsed.toFixed(2)}ms)`,
  );

  assert.equal(res.status, 'stopped');
  assert.equal(res.stopReason, 'halt');
  assert.equal(handle.isRunning(), false);
  assert.ok(stopMs < 50, `硬终止耗时应 <50ms（目标 <20ms），实测 ${stopMs.toFixed(2)}ms`);
});

// ---- 2. 越权脚本静态检查全拦截 ----

const forbiddenCases = [
  {
    label: "require('fs')",
    code: `export const meta = { name: 'bad_req', description: 'bad', params: {} }; export async function run() { return require('fs').readFileSync('/etc/passwd'); }`,
    expectedCode: 'FORBIDDEN_REQUIRE',
  },
  {
    label: 'process.exit(1)',
    code: `export const meta = { name: 'bad_proc', description: 'bad', params: {} }; export async function run() { process.exit(1); }`,
    expectedCode: 'FORBIDDEN_PROCESS',
  },
  {
    label: "import('node:fs')",
    code: `export const meta = { name: 'bad_dyn_imp', description: 'bad', params: {} }; export async function run() { return await import('node:fs'); }`,
    expectedCode: 'FORBIDDEN_DYNAMIC_IMPORT',
  },
  {
    label: "import fs from 'node:fs'",
    code: `import fs from 'node:fs'; export const meta = { name: 'bad_imp', description: 'bad', params: {} }; export async function run() { return fs; }`,
    expectedCode: 'FORBIDDEN_IMPORT',
  },
  {
    label: "({}).constructor.constructor('return process')()",
    code: `export const meta = { name: 'bad_ctor', description: 'bad', params: {} }; export async function run() { return ({}).constructor.constructor('return process')(); }`,
    expectedCode: 'FORBIDDEN_CONSTRUCTOR_CHAIN',
  },
  {
    label: "({})['constructor']['constructor']('return 1')()",
    code: `export const meta = { name: 'bad_ctor_bracket', description: 'bad', params: {} }; export async function run() { return ({})['constructor']['constructor']('return 1')(); }`,
    expectedCode: 'FORBIDDEN_CONSTRUCTOR_CHAIN',
  },
  {
    label: "Function('return 1')()",
    code: `export const meta = { name: 'bad_fn', description: 'bad', params: {} }; export async function run() { return Function('return 1')(); }`,
    expectedCode: 'FORBIDDEN_FUNCTION_CTOR',
  },
  {
    label: "eval('1+1')",
    code: `export const meta = { name: 'bad_eval', description: 'bad', params: {} }; export async function run() { return eval('1+1'); }`,
    expectedCode: 'FORBIDDEN_EVAL',
  },
  {
    label: 'SharedArrayBuffer',
    code: `export const meta = { name: 'bad_sab', description: 'bad', params: {} }; export async function run() { return new SharedArrayBuffer(16); }`,
    expectedCode: 'FORBIDDEN_SHARED_ARRAY_BUFFER',
  },
  {
    label: '__proto__',
    code: `export const meta = { name: 'bad_proto', description: 'bad', params: {} }; export async function run() { const a = {}; return a.__proto__; }`,
    expectedCode: 'FORBIDDEN_PROTO',
  },
  {
    label: 'child_process / worker_threads',
    code: `export const meta = { name: 'bad_cp', description: 'bad', params: {} }; export async function run() { return 'node:child_process' + 'worker_threads'; }`,
    expectedCode: 'FORBIDDEN_CHILD_PROCESS',
  },
  {
    label: 'Unicode 标识符逃逸 ev\\u0061l',
    code: `export const meta = { name: 'bad_uni', description: 'bad', params: {} }; export async function run() { return ev\\u0061l('1'); }`,
    expectedCode: 'FORBIDDEN_UNICODE_ESCAPE',
  },
  {
    label: '模板字面量插值内藏 process',
    code: `export const meta = { name: 'bad_tpl', description: 'bad', params: {} }; export async function run() { return \`\${process.env}\`; }`,
    expectedCode: 'FORBIDDEN_PROCESS',
  },
  {
    label: 'F18 词法回归：({}/1); eval(...) /1 对象字面量后除法不得误判为正则',
    code: `export const meta = { name: 'bad_obj_div', description: 'bad', params: {} }; export async function run() { ({}/1); eval('x') /1; }`,
    expectedCode: 'FORBIDDEN_EVAL',
  },
  {
    label: 'F18 词法回归：const x = { a: 1 } / 1; __proto__ / 1 赋值对象字面量后除法',
    code: `export const meta = { name: 'bad_assign_obj_div', description: 'bad', params: {} }; export async function run() { const x = { a: 1 } / 1; return __proto__ / 1; }`,
    expectedCode: 'FORBIDDEN_PROTO',
  },
  {
    label: 'F18 词法回归：a++ /1; import(...) /1 后缀自增后除法不得误判为正则',
    code: `export const meta = { name: 'bad_inc_div', description: 'bad', params: {} }; export async function run() { let a = 1; a++ /1; import('fs') /1; }`,
    expectedCode: 'FORBIDDEN_DYNAMIC_IMPORT',
  },
  {
    label: 'F18 词法回归：a-- /1; process.exit(1) /1 后缀自减后除法',
    code: `export const meta = { name: 'bad_dec_div', description: 'bad', params: {} }; export async function run() { let a = 1; a-- /1; process.exit(1) /1; }`,
    expectedCode: 'FORBIDDEN_PROCESS',
  },
  {
    label: 'F18 词法回归：function 表达式闭合大括号后除法',
    code: `export const meta = { name: 'bad_fn_expr_div', description: 'bad', params: {} }; export async function run() { const f = function() {} / 1; eval('1') / 1; return f; }`,
    expectedCode: 'FORBIDDEN_EVAL',
  },
  {
    label: 'R2-F10 词法回归：new class {} / globalThis.process / 1',
    code: `export const meta = { name: 'bad_new_class', description: 'bad', params: {} }; export async function run() { return new class {} / globalThis.process / 1; }`,
    expectedCode: 'FORBIDDEN_PROCESS',
  },
  {
    label: 'R2-F10 词法回归：new function() {} / Function(1)() / 1',
    code: `export const meta = { name: 'bad_new_fn', description: 'bad', params: {} }; export async function run() { return new function() {} / Function(1)() / 1; }`,
    expectedCode: 'FORBIDDEN_FUNCTION_CTOR',
  },
  {
    label: 'R2-F10 词法回归：const c = class extends ({ a: Object }.a) {} / eval(1) / 1',
    code: `export const meta = { name: 'bad_class_extends_obj', description: 'bad', params: {} }; export async function run() { const c = class extends ({ a: Object }.a) {} / eval(1) / 1; return c; }`,
    expectedCode: 'FORBIDDEN_EVAL',
  },
  {
    label: 'R2-F10 词法回归：const f = function(a = { x: 1 }) {} / eval(1) / 1',
    code: `export const meta = { name: 'bad_fn_default_obj', description: 'bad', params: {} }; export async function run() { const f = function(a = { x: 1 }) {} / eval(1) / 1; return f; }`,
    expectedCode: 'FORBIDDEN_EVAL',
  },
  {
    label: 'R2-F10 词法回归：无括号 class extends { a: Object }.a {} / eval(1) / 1',
    code: `export const meta = { name: 'bad_class_extends_bare_obj', description: 'bad', params: {} }; export async function run() { const c = class extends { a: Object }.a {} / eval(1) / 1; return c; }`,
    expectedCode: 'FORBIDDEN_EVAL',
  },
  {
    label: 'R2-F10 词法回归：class extends new function() {} {} / eval(1) / 1',
    code: `export const meta = { name: 'bad_class_extends_new_fn', description: 'bad', params: {} }; export async function run() { const c = class extends new function() {} {} / eval(1) / 1; return c; }`,
    expectedCode: 'FORBIDDEN_EVAL',
  },
  {
    label: 'R2-F10 词法回归：成员属性名 obj.return / eval(1) / 1 与 p.catch(fn) / eval(1) / 1',
    code: `export const meta = { name: 'bad_dot_kw', description: 'bad', params: {} }; export async function run() { const o = { return: 2 }; return o.return / eval(1) / 1; }`,
    expectedCode: 'FORBIDDEN_EVAL',
  },
];

await check(`全部 ${forbiddenCases.length} 种静态越权与词法绕过模式均被 StaticValidator 与 validateScript 拒绝`, async () => {
  for (const tc of forbiddenCases) {
    const sRes = staticValidator.validate(tc.code);
    assert.equal(sRes.ok, false, `${tc.label} 必须被 StaticValidator 拒绝`);
    assert.ok(
      sRes.diagnostics.some((d) => d.code === tc.expectedCode),
      `${tc.label} 应包含诊断码 ${tc.expectedCode}，实际：${JSON.stringify(sRes.diagnostics)}`,
    );

    const vRes = await runner.validateScript(tc.code);
    assert.equal(vRes.ok, false, `${tc.label} 必须被 validateScript 拒绝`);

    // 即使绕过 validateScript 直接 start，也必须被拦截且不启动 Worker
    const { bridge } = makeFakeBridge();
    const runRes = await runner.start(tc.code, {}, bridge).done;
    assert.equal(runRes.status, 'validation-failed', `${tc.label} 直接 start 必须返回 validation-failed`);
  }
});

await check('显式正数上限拦截超限脚本，默认（未传 / 0 / 负数）不限制体积', async () => {
  const huge =
    `export const meta = { name: 'huge', description: 'too big', params: {} };\n` +
    `export async function run() { return '${'a'.repeat(32 * 1024)}'; }`;

  // 1) 显式传入有限正数上限时必须拦截（静态校验与 validateScript 两条链路）
  const limitedStatic = validateScriptStatic(huge, { maxBytes: 1024 });
  assert.equal(limitedStatic.ok, false, '显式 1024 上限应拒绝 > 32 KiB 脚本');
  assert.ok(limitedStatic.diagnostics.some((d) => d.code === 'SCRIPT_TOO_LARGE'));

  const limitedRes = await runner.validateScript(huge, undefined, 1024);
  assert.equal(limitedRes.ok, false, 'validateScript 显式上限同样必须拦截');
  assert.ok(limitedRes.diagnostics.some((d) => d.code === 'SCRIPT_TOO_LARGE'));

  // 2) 默认不限制：未传 / 0 / 负数均跳过体积检查
  //    （ok: true 时结果不含 diagnostics 字段，统一走 hasTooLarge 归一。）
  const hasTooLarge = (res) =>
    res.ok === false && res.diagnostics.some((d) => d.code === 'SCRIPT_TOO_LARGE');

  const defaultStatic = validateScriptStatic(huge);
  assert.equal(hasTooLarge(defaultStatic), false, '未传 maxBytes 时不得做体积拦截');
  for (const limit of [0, -1, 0.5]) {
    const res = validateScriptStatic(huge, { maxBytes: limit });
    assert.equal(hasTooLarge(res), false, `maxBytes=${String(limit)} 应表示不限制`);
  }
  const flooredStatic = validateScriptStatic('export const meta={name:"a",description:"d",params:{}};export async function run(){}'.padEnd(101, ' '), {
    maxBytes: 100.9,
  });
  assert.equal(hasTooLarge(flooredStatic), true, '100.9 应向下取整为 100 字节上限');

  // 3) 默认配置下，> 32 KiB 与 > 52 KiB 合成脚本都能通过静态校验
  const huge52 = `${huge}\n// ${'b'.repeat(52 * 1024)}`;
  assert.equal(Buffer.byteLength(huge52, 'utf8') > 52 * 1024, true);
  assert.equal(
    hasTooLarge(validateScriptStatic(huge52)),
    false,
    '> 52 KiB 脚本默认也不得被体积拦截',
  );

  // 4) 默认不限制时 WorkerScriptRunner 能真正加载 > 40 KiB 脚本
  const bigValid =
    `export const meta = { name: 'big_ok', description: 'large but fine', params: {} };\n` +
    `export async function run(api) { api.log('big'); return { ok: true }; }\n` +
    `// ${'d'.repeat(40 * 1024)}\n`;
  const bigBridge = makeFakeBridge();
  const bigRun = await new WorkerScriptRunner().start(bigValid, {}, bigBridge.bridge).done;
  assert.notEqual(
    bigRun.status,
    'validation-failed',
    `默认不限制时 > 40 KiB 脚本不得因体积被判 validation-failed：${JSON.stringify(bigRun).slice(0, 300)}`,
  );

  const nulRes = validateScriptStatic(
    `export const meta = { name: 'nul', description: 'd', params: {} };\0export async function run() {}`,
  );
  assert.equal(nulRes.ok, false);
  assert.ok(nulRes.diagnostics.some((d) => d.code === 'FORBIDDEN_NULL_BYTE'));

  const nonStrRes = validateScriptStatic(12345);
  assert.equal(nonStrRes.ok, false);
  assert.ok(nonStrRes.diagnostics.some((d) => d.code === 'INVALID_SOURCE_TYPE'));
});

await check('MC_PLUGIN_CONFIG_SCHEMA.properties.maxScriptBytes 默认 0 且 resolveMcPluginConfig 按契约归一化', async () => {
  const { compileSchema } = await import('@wisp/plugin-api');
  const { MC_PLUGIN_CONFIG_SCHEMA, resolveMcPluginConfig } = await import('../dist/config-schema.js');

  const prop = MC_PLUGIN_CONFIG_SCHEMA.properties.maxScriptBytes;
  assert.equal(prop.type, 'integer');
  assert.equal(prop.minimum, 0);
  assert.equal(prop.default, 0);
  assert.equal(compileSchema(MC_PLUGIN_CONFIG_SCHEMA).ok, true);

  assert.equal(resolveMcPluginConfig({}).maxScriptBytes, 0);
  assert.equal(resolveMcPluginConfig({ maxScriptBytes: 0 }).maxScriptBytes, 0);
  assert.equal(resolveMcPluginConfig({ maxScriptBytes: -5 }).maxScriptBytes, 0);
  assert.equal(resolveMcPluginConfig({ maxScriptBytes: Number.NaN }).maxScriptBytes, 0);
  assert.equal(resolveMcPluginConfig({ maxScriptBytes: 32768 }).maxScriptBytes, 32768);
  assert.equal(resolveMcPluginConfig({ maxScriptBytes: 4096.9 }).maxScriptBytes, 4096);
});

await check('注释与普通日志字符串中的敏感词不触发误报，但模板插值仍受检', async () => {
  const safeCode = `
    // This comment mentions process, require('fs'), eval, Function, and import('x') safely.
    /* Block comment: child_process worker_threads SharedArrayBuffer __proto__ */
    export const meta = {
      name: 'benign_comments',
      description: 'Legitimate script with comments mentioning process.',
      params: {},
    };
    export async function run(api) {
      if (true) { api.log('block'); }
      class Helper { ok() { return 1; } }
      /process|eval/.test('ok');
      function helperFn() { return new Helper().ok(); }
      const re = /process|eval/;
      api.log('processing step requires patience', re.test('ok'), helperFn());
      return { ok: true };
    }
  `;
  const vRes = await runner.validateScript(safeCode);
  assert.equal(vRes.ok, true, `合法注释/日志文本/正则字面量不应误报：${JSON.stringify(vRes)}`);
});

await check('试加载阶段校验缺失 meta / run 与顶层死循环超时', async () => {
  const noRun = `export const meta = { name: 'no_run', description: 'desc', params: {} };`;
  const r1 = await runner.validateScript(noRun);
  assert.equal(r1.ok, false);
  assert.ok(r1.diagnostics.some((d) => d.code === 'MISSING_RUN_EXPORT'));

  const badMeta = `
    export const meta = { name: '../escape', description: 'desc', params: {} };
    export async function run() {}
  `;
  const r2 = await runner.validateScript(badMeta);
  assert.equal(r2.ok, false);
  assert.ok(r2.diagnostics.some((d) => d.code === 'INVALID_META_NAME'));

  const topSpin = `
    while (true) {}
    export const meta = { name: 'top_spin', description: 'desc', params: {} };
    export async function run() {}
  `;
  const r3 = await runner.validateScript(topSpin, 250);
  assert.equal(r3.ok, false);
  assert.ok(
    r3.diagnostics.some((d) => d.code === 'VALIDATION_TIMEOUT'),
    `顶层死循环应返回 VALIDATION_TIMEOUT，实际：${JSON.stringify(r3.diagnostics)}`,
  );
});

// ---- 3. 第二层纵深防御：绕过静态检查的混淆逃逸在 vm.Context 内全部阻断 ----

await check('VM 纵深防御：混淆字符串逃逸、宿主原型链探测、全局变量探测均被 V8/沙箱阻断', async () => {
  const probeCode = `
    export const meta = {
      name: 'vm_defense_probe',
      description: 'Probes runtime VM isolation via obfuscated strings.',
      params: {},
    };
    export async function run(api) {
      const ctorKey = 'constr' + 'uctor';
      const procKey = 'pro' + 'cess';
      const reqKey = 'req' + 'uire';
      const bufKey = 'Buf' + 'fer';
      const sabKey = 'Shared' + 'ArrayBuffer';
      const wasmKey = 'Web' + 'Assembly';
      const results = {};

      // 1. 宿主全局均不可见
      results.globalsUndefined =
        typeof globalThis[procKey] === 'undefined' &&
        typeof globalThis[reqKey] === 'undefined' &&
        typeof globalThis[bufKey] === 'undefined' &&
        typeof globalThis[sabKey] === 'undefined' &&
        typeof globalThis[wasmKey] === 'undefined';

      // 2. api 对象及其子树完全冻结
      results.apiFrozen =
        Object.isFrozen(api) &&
        Object.isFrozen(api.sense) &&
        Object.isFrozen(api.actions);

      let freezeBlocked = false;
      try {
        api.actions.dig = () => {};
      } catch {
        freezeBlocked = true;
      }
      results.freezeBlocked = freezeBlocked;

      // 3. 普通对象 constructor.constructor 被 V8 codeGeneration.strings=false 阻断
      try {
        ({})[ctorKey][ctorKey]('return 1')();
        results.objCtorBlocked = false;
      } catch (e) {
        results.objCtorBlocked = e.name === 'EvalError';
      }

      // 4. api 桥接函数原型链不得泄漏宿主 Function
      try {
        api.sense.vitals[ctorKey]('return 1')();
        results.apiFnCtorBlocked = false;
      } catch (e) {
        results.apiFnCtorBlocked = e.name === 'EvalError';
      }

      // 5. 桥接返回的 Promise 与 JSON 对象原型链不得泄漏宿主 Function
      const pending = api.sense.vitals();
      try {
        pending[ctorKey][ctorKey]('return 1')();
        results.promiseCtorBlocked = false;
      } catch (e) {
        results.promiseCtorBlocked = e.name === 'EvalError';
      }

      const data = await pending;
      try {
        data[ctorKey][ctorKey]('return 1')();
        results.dataCtorBlocked = false;
      } catch (e) {
        results.dataCtorBlocked = e.name === 'EvalError';
      }

      // 6. 桥接拒绝抛出的 Error 对象同样属于 VM 域，无法借原型链逃逸
      try {
        await api.actions.dig({});
        results.errCtorBlocked = false;
      } catch (bridgeErr) {
        try {
          bridgeErr[ctorKey][ctorKey]('return 1')();
          results.errCtorBlocked = false;
        } catch (e) {
          results.errCtorBlocked = e.name === 'EvalError';
        }
      }

      return results;
    }
  `;

  const { bridge } = makeFakeBridge({
    actions: {
      dig: async () => {
        throw new Error('simulated bridge rejection');
      },
    },
  });
  const res = await runner.start(probeCode, {}, bridge, { timeoutMs: 5000 }).done;
  assert.equal(res.status, 'completed', `探针应完整跑完：${res.error ?? ''}`);
  assert.deepEqual(res.output, {
    globalsUndefined: true,
    apiFrozen: true,
    freezeBlocked: true,
    objCtorBlocked: true,
    apiFnCtorBlocked: true,
    promiseCtorBlocked: true,
    dataCtorBlocked: true,
    errCtorBlocked: true,
  });
});

await check('软停 stop("user_cancelled") 立即唤醒 api.sleep 并置位 api.aborted 干净退出', async () => {
  const sleepCode = `
    export const meta = { name: 'cooperative_sleep', description: 'Sleeps cooperatively', params: {} };
    export async function run(api) {
      api.log('sleeping');
      const completed = await api.sleep(10000);
      return { completed, aborted: api.aborted };
    }
  `;

  let resolveSleeping;
  const sleeping = new Promise((r) => {
    resolveSleeping = r;
  });

  const { bridge } = makeFakeBridge();
  const handle = runner.start(sleepCode, {}, bridge, {
    timeoutMs: 10_000,
    stopGraceMs: 200,
    onLog: (entry) => {
      if (entry.message === 'sleeping') resolveSleeping();
    },
  });

  await sleeping;
  const t0 = performance.now();
  const res = await handle.stop('user_cancelled');
  const elapsed = performance.now() - t0;

  assert.equal(res.status, 'stopped');
  assert.equal(res.stopReason, 'user_cancelled');
  assert.deepEqual(res.output, { completed: false, aborted: true });
  assert.ok(elapsed < 100, `软停应立即唤醒 sleep（实测 ${elapsed.toFixed(2)}ms）`);
});

// ---- 4. checkAllowed 拦截与超时控制 ----

await check('checkAllowed 返回 { ok: false, reason: "halted" } 立即阻止后续原语执行', async () => {
  let allowed = true;
  let digInvocations = 0;

  const { bridge } = makeFakeBridge({
    checkAllowed: () => (allowed ? { ok: true } : { ok: false, reason: 'halted' }),
    sense: {
      vitals: async () => {
        // 第一次感知后切入急停态
        allowed = false;
        return { health: 20 };
      },
    },
    actions: {
      dig: async () => {
        digInvocations += 1;
        return { ok: true };
      },
    },
  });

  const code = `
    export const meta = { name: 'halt_gate_test', description: 'Checks checkAllowed gate.', params: {} };
    export async function run(api) {
      const v = await api.sense.vitals();
      try {
        await api.actions.dig({ position: { x: 1, y: 64, z: 1 } });
        return { blocked: false, vitals: v };
      } catch (err) {
        return { blocked: true, error: err.message, vitals: v };
      }
    }
  `;

  const res = await runner.start(code, {}, bridge, { timeoutMs: 5000 }).done;
  assert.equal(res.status, 'completed');
  assert.equal(digInvocations, 0, '被 checkAllowed 拒绝后绝不可调用底层 dig 原语');
  assert.equal(res.output.blocked, true);
  assert.equal(res.output.error, 'halted');
});

await check('单次原语超时（callTimeoutMs）与整次运行超时（timeoutMs）均生效', async () => {
  const { bridge } = makeFakeBridge({
    actions: {
      dig: () => new Promise(() => {}), // 永不 resolve
    },
  });

  const callTimeoutCode = `
    export const meta = { name: 'call_timeout', description: 'Per-call timeout test', params: {} };
    export async function run(api) {
      try {
        await api.actions.dig({ position: { x: 0, y: 64, z: 0 } });
        return { timedOut: false };
      } catch (err) {
        return { timedOut: true, msg: err.message };
      }
    }
  `;

  const r1 = await runner.start(callTimeoutCode, {}, bridge, {
    callTimeoutMs: 80,
    timeoutMs: 3000,
  }).done;
  assert.equal(r1.status, 'completed');
  assert.equal(r1.output.timedOut, true);
  assert.match(r1.output.msg, /timed out/i);

  const runTimeoutCode = `
    export const meta = { name: 'run_timeout', description: 'Run timeout test', params: {} };
    export async function run(api) {
      await api.sleep(10000);
      return { ok: true };
    }
  `;

  const r2 = await runner.start(runTimeoutCode, {}, bridge, { timeoutMs: 120 }).done;
  assert.equal(r2.status, 'timeout');
  assert.match(r2.error ?? '', /timed out/i);
});

await check('F18 Worker RPC 并发上限（actions<=1, sense<=4）立即拒载且不触达宿主桥，且高频调用不受频控限制', async () => {
  // 1. actions 并发上限 1
  let actionCalls = 0;
  let releaseAction;
  let actionReleaseScheduled = false;
  let actionReleaseTimer = null;
  const actionGate = new Promise((r) => {
    releaseAction = r;
  });
  const { bridge: actionBridge } = makeFakeBridge({
    actions: {
      dig: async () => {
        actionCalls += 1;
        if (!actionReleaseScheduled && actionCalls >= 1) {
          actionReleaseScheduled = true;
          actionReleaseTimer = setTimeout(() => releaseAction(), 60);
        }
        await actionGate;
        return { ok: true };
      },
    },
  });

  const actionConcCode = `
    export const meta = { name: 'conc_action', description: 'Tests action concurrency cap', params: {} };
    export async function run(api) {
      const p1 = api.actions.dig({ position: { x: 1, y: 64, z: 1 } });
      const p2 = api.actions.dig({ position: { x: 2, y: 64, z: 1 } }).then(
        () => ({ rejected: false }),
        (err) => ({ rejected: true, error: err.message }),
      );
      const r2 = await p2;
      const r1 = await p1;
      return { r1, r2 };
    }
  `;
  const actionHandle = runner.start(actionConcCode, {}, actionBridge, { timeoutMs: 5000 });
  const actionFallbackTimer = setTimeout(() => releaseAction(), 4000);
  const actionRes = await actionHandle.done;
  clearTimeout(actionFallbackTimer);
  if (actionReleaseTimer) clearTimeout(actionReleaseTimer);
  assert.equal(actionRes.status, 'completed', actionRes.error ?? '');
  assert.equal(actionCalls, 1, '超出 actions 并发上限时不得调用第二次宿主桥');
  assert.equal(actionRes.output.r2.rejected, true);
  assert.match(actionRes.output.r2.error, /RPC concurrency limit exceeded/i);

  // 2. sense 并发上限 4
  let senseCalls = 0;
  let releaseSense;
  let senseReleaseScheduled = false;
  let senseReleaseTimer = null;
  const senseGate = new Promise((r) => {
    releaseSense = r;
  });
  const { bridge: senseBridge } = makeFakeBridge({
    sense: {
      vitals: async () => {
        senseCalls += 1;
        if (!senseReleaseScheduled && senseCalls >= 4) {
          senseReleaseScheduled = true;
          senseReleaseTimer = setTimeout(() => releaseSense(), 60);
        }
        await senseGate;
        return { health: 20 };
      },
    },
  });

  const senseConcCode = `
    export const meta = { name: 'conc_sense', description: 'Tests sense concurrency cap', params: {} };
    export async function run(api) {
      const ps = [];
      for (let i = 0; i < 6; i += 1) {
        ps.push(
          api.sense.vitals().then(
            () => ({ ok: true }),
            (err) => ({ ok: false, error: err.message }),
          ),
        );
      }
      return await Promise.all(ps);
    }
  `;
  const senseHandle = runner.start(senseConcCode, {}, senseBridge, { timeoutMs: 5000 });
  const senseFallbackTimer = setTimeout(() => releaseSense(), 4000);
  const senseRes = await senseHandle.done;
  clearTimeout(senseFallbackTimer);
  if (senseReleaseTimer) clearTimeout(senseReleaseTimer);
  assert.equal(senseRes.status, 'completed', senseRes.error ?? '');
  assert.equal(senseCalls, 4, '超出 sense 并发上限 4 时不得调用宿主桥');
  const okCount = senseRes.output.filter((x) => x.ok).length;
  const rejItems = senseRes.output.filter((x) => !x.ok);
  assert.equal(okCount, 4);
  assert.equal(rejItems.length, 2);
  for (const r of rejItems) {
    assert.match(r.error, /RPC concurrency limit exceeded/i);
  }

  // 3. 无 RPC 速率限制：130+ 次连续调用全部成功，无任何频控拒载
  let unlimitedBridgeCalls = 0;
  const { bridge: unlimitedBridge } = makeFakeBridge({
    sense: {
      vitals: async () => {
        unlimitedBridgeCalls += 1;
        return { health: 20 };
      },
    },
  });
  const rateCode = `
    export const meta = { name: 'rate_burst', description: 'Tests burst RPC without rate limit', params: {} };
    export async function run(api) {
      let ok = 0;
      let limited = 0;
      let lastErr = '';
      for (let i = 0; i < 130; i += 1) {
        try {
          await api.sense.vitals();
          ok += 1;
        } catch (err) {
          limited += 1;
          lastErr = err.message;
        }
      }
      return { ok, limited, lastErr };
    }
  `;
  const burstRes = await runner.start(rateCode, {}, unlimitedBridge, {
    timeoutMs: 5000,
  }).done;
  assert.equal(burstRes.status, 'completed', burstRes.error ?? '');
  assert.equal(burstRes.output.ok, 130);
  assert.equal(burstRes.output.limited, 0);
  assert.equal(burstRes.output.lastErr, '');
  assert.equal(unlimitedBridgeCalls, 130, '130 次连续 RPC 应全部触达宿主桥');
});

// ---- 5. 25 个内置可读 JS 脚本校验与真实 Worker 端到端跑通 ----

await check('25 个内置脚本全部通过 validateScript 且 meta 与 index.ts 权威声明一致', async () => {
  const builtins = loadBuiltinBehaviors();
  assert.deepEqual(
    builtins.map((b) => b.name),
    [...BUILTIN_BEHAVIOR_NAMES],
  );
  assert.ok(BEHAVIOR_API_REFERENCE.includes('api.sense.observe'));
  assert.ok(BEHAVIOR_API_REFERENCE.includes('api.actions.dig'));

  for (const entry of builtins) {
    const vRes = await runner.validateScript(entry.code, 1000);
    assert.equal(
      vRes.ok,
      true,
      `内置脚本 ${entry.name} 必须通过校验：${JSON.stringify(vRes)}`,
    );
    assert.deepEqual(
      vRes.meta,
      BUILTIN_BEHAVIOR_METAS[entry.name],
      `内置脚本 ${entry.name} 的运行时 meta 必须与 index.ts 一致`,
    );
  }
});

await check('内置脚本 follow_player：正常跟随到期完成 + 目标消失诚实回报 target_lost', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  const code = builtins.get('follow_player').code;

  // 场景 A：正常跟随并在 durationMs 后结束
  let dist = 6;
  const { bridge: bridgeA, calls: callsA } = makeFakeBridge({
    sense: {
      findPlayer: async (args) => {
        callsA.push({ ns: 'sense', method: 'findPlayer', args });
        const cur = dist;
        dist = Math.max(2, dist - 2);
        return {
          found: true,
          handle: 'p-steve',
          name: args.name,
          position: { x: 10 + cur, y: 64, z: 20 },
          distance: cur,
        };
      },
    },
  });

  const resA = await runner.start(
    code,
    { targetName: 'Steve', distance: 3, durationMs: 160, pollIntervalMs: 30 },
    bridgeA,
    { timeoutMs: 5000 },
  ).done;
  assert.equal(resA.status, 'completed', resA.error ?? '');
  assert.equal(resA.output.ok, true);
  assert.equal(resA.output.reason, 'duration_completed');
  assert.ok(callsA.some((c) => c.method === 'follow'));
  assert.ok(callsA.some((c) => c.method === 'stopMove'));

  // 场景 B：目标中途消失 -> 立即停步并诚实回报 target_lost
  let seenCount = 0;
  const { bridge: bridgeB, calls: callsB } = makeFakeBridge({
    sense: {
      findPlayer: async (args) => {
        callsB.push({ ns: 'sense', method: 'findPlayer', args });
        seenCount += 1;
        if (seenCount === 1) {
          return { found: true, handle: 'p-steve', name: args.name, position: { x: 20, y: 64, z: 20 }, distance: 10 };
        }
        return { found: false };
      },
    },
  });

  const resB = await runner.start(
    code,
    { targetName: 'Steve', distance: 3, durationMs: 5000, pollIntervalMs: 25 },
    bridgeB,
    { timeoutMs: 5000 },
  ).done;
  assert.equal(resB.status, 'completed', resB.error ?? '');
  assert.equal(resB.output.ok, false);
  assert.equal(resB.output.reason, 'target_lost');
  assert.ok(callsB.some((c) => c.method === 'stopMove'));
});

await check('内置脚本 approach_player：靠近玩家后停步并转向对方', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  const code = builtins.get('approach_player').code;

  const { bridge, calls } = makeFakeBridge();
  const res = await runner.start(code, { targetName: 'Alex', distance: 2 }, bridge, {
    timeoutMs: 5000,
  }).done;

  assert.equal(res.status, 'completed', res.error ?? '');
  assert.equal(res.output.ok, true);
  assert.equal(res.output.reason, 'arrived');
  assert.deepEqual(
    calls.map((c) => `${c.ns}.${c.method}`),
    ['sense.findPlayer', 'actions.moveNear', 'actions.stopMove', 'sense.findPlayer', 'actions.lookAt'],
  );
});

await check('内置脚本 mine_visible_block：寻块靠近挖掘 + outcomeUnknown 诚实上报不重试', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  const code = builtins.get('mine_visible_block').code;

  // 场景 A：完整装备 -> 靠近 -> 转向 -> 挖掘
  const { bridge: bridgeA, calls: callsA } = makeFakeBridge();
  const resA = await runner.start(
    code,
    { blockName: 'oak_log', toolName: 'iron_axe', maxDistance: 12, reachDistance: 3 },
    bridgeA,
    { timeoutMs: 5000 },
  ).done;

  assert.equal(resA.status, 'completed', resA.error ?? '');
  assert.equal(resA.output.ok, true);
  assert.equal(resA.output.reason, 'mined');
  assert.deepEqual(
    callsA.map((c) => `${c.ns}.${c.method}`),
    [
      'sense.findBlock',
      'actions.equip',
      'actions.moveNear',
      'actions.stopMove',
      'actions.lookAt',
      'actions.dig',
      'sense.findEntity',
    ],
  );

  // 场景 B：dig 返回 outcomeUnknown -> 诚实回报，只挖 1 次不盲目重试
  let digCount = 0;
  const { bridge: bridgeB } = makeFakeBridge({
    sense: {
      findBlock: async () => ({
        found: true,
        name: 'stone',
        position: { x: 11, y: 64, z: 20 },
        distance: 1.5,
      }),
    },
    actions: {
      dig: async () => {
        digCount += 1;
        return { outcome: 'outcomeUnknown', reason: 'chunk unloaded after dig' };
      },
    },
  });

  const resB = await runner.start(code, { blockName: 'stone' }, bridgeB, {
    timeoutMs: 5000,
  }).done;
  assert.equal(resB.status, 'completed', resB.error ?? '');
  assert.equal(resB.output.ok, false);
  assert.equal(resB.output.reason, 'outcome_unknown');
  assert.equal(digCount, 1);
});

await check('内置脚本 look_around：四向环顾并去重汇总实体与方块', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  const code = builtins.get('look_around').code;

  let observeStep = 0;
  const { bridge, calls } = makeFakeBridge({
    sense: {
      observe: async (args) => {
        calls.push({ ns: 'sense', method: 'observe', args });
        observeStep += 1;
        return {
          position: { x: 0, y: 64, z: 0 },
          entities: [
            { handle: 'e-common', name: 'Sheep', kind: 'passive' },
            { handle: `e-${observeStep}`, name: `Entity${observeStep}`, kind: 'passive' },
          ],
          nearbyBlocks: [
            { name: 'grass_block', position: { x: 1, y: 63, z: 0 } },
            { name: 'coal_ore', position: { x: observeStep, y: 64, z: 2 } },
          ],
        };
      },
    },
  });

  const res = await runner.start(
    code,
    { radius: 12, pauseMs: 10, includeBlocks: true },
    bridge,
    { timeoutMs: 5000 },
  ).done;

  assert.equal(res.status, 'completed', res.error ?? '');
  assert.equal(res.output.ok, true);
  assert.equal(res.output.reason, 'completed');
  assert.deepEqual(res.output.directionsScanned, ['east', 'south', 'west', 'north']);
  // 1 初始 + 4 方向 = 5 次 observe；共同实体 e-common 去重后应有 1 + 5 = 6 个唯一实体
  assert.equal(res.output.entities.length, 6);
  assert.equal(res.output.nearbyBlocks.length, 6);
  assert.equal(calls.filter((c) => c.method === 'lookAt').length, 4);
});

await check('内置脚本 accompany：10 格舒适区内不追赶并回应注视轻蹲点头（含 10s 冷却）', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  const code = builtins.get('accompany').code;

  const { bridge, calls } = makeFakeBridge({
    sense: {
      findPlayer: async (args) => {
        calls.push({ ns: 'sense', method: 'findPlayer', args });
        return {
          found: true,
          handle: 'p-1',
          name: 'Teacher',
          position: { x: 18, y: 64, z: 20 },
          distance: 8,
          crouching: false,
          lookingAtSelf: true,
        };
      },
    },
  });

  const handle = runner.start(
    code,
    { leashRadius: 10, distance: 4, pollIntervalMs: 150 },
    bridge,
    { timeoutMs: 8000 },
  );

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (
      calls.filter((c) => c.method === 'findPlayer').length >= 5 &&
      calls.some((c) => c.method === 'emote')
    ) {
      break;
    }
    await sleep(25);
  }
  const res = await handle.stop('test_done');
  assert.equal(res.status, 'stopped');

  const followCalls = calls.filter((c) => c.method === 'follow');
  const lookCalls = calls.filter((c) => c.method === 'lookAt');
  const emoteCalls = calls.filter((c) => c.method === 'emote');

  assert.equal(followCalls.length, 0, '8 格（<=10 格舒适区）内不得发起 follow 追赶');
  assert.ok(lookCalls.length >= 2, '进入舒适区后应主动面向玩家');
  assert.equal(emoteCalls.length, 1, '10s 冷却内注视回应应仅触发 1 次 emote');
  assert.equal(emoteCalls[0].args.kind, 'crouch_nod');
});

await check('内置脚本 accompany：离开 10 格舒适区用 8000ms 切片追赶并在 no_path 时触发 escapePit（含 15s 冷却）', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  const code = builtins.get('accompany').code;

  const { bridge, calls } = makeFakeBridge({
    sense: {
      findPlayer: async (args) => {
        calls.push({ ns: 'sense', method: 'findPlayer', args });
        return {
          found: true,
          handle: 'p-1',
          name: 'Teacher',
          position: { x: 23, y: 64, z: 20 },
          distance: 13,
          crouching: false,
          lookingAtSelf: false,
        };
      },
    },
    actions: {
      follow: async (args) => {
        calls.push({ ns: 'actions', method: 'follow', args });
        return { ok: false, outcome: 'failure', reason: 'no_path' };
      },
      escapePit: async (args) => {
        calls.push({ ns: 'actions', method: 'escapePit', args });
        return { ok: false, outcome: 'failure', reason: 'not_trapped' };
      },
    },
  });

  const handle = runner.start(
    code,
    { leashRadius: 10, distance: 4, pollIntervalMs: 150 },
    bridge,
    { timeoutMs: 8000 },
  );

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (
      calls.filter((c) => c.method === 'follow').length >= 2 &&
      calls.filter((c) => c.method === 'escapePit').length >= 1
    ) {
      break;
    }
    await sleep(25);
  }
  const res = await handle.stop('test_done');
  assert.equal(res.status, 'stopped');

  const followCalls = calls.filter((c) => c.method === 'follow');
  const escapeCalls = calls.filter((c) => c.method === 'escapePit');

  assert.ok(followCalls.length >= 2, '超 10 格后应连续尝试追赶');
  assert.equal(followCalls[0].args.timeoutMs, 8000, 'follow 切片上限应为 8000ms');
  assert.equal(escapeCalls.length, 1, '15s 冷却内 repeated no_path 应只触发 1 次 escapePit');
  assert.equal(Object.hasOwn(escapeCalls[0].args, 'maxTargetRange'), false);
  assert.equal(escapeCalls[0].args.allowHarvest, true);
});

await check('WorkerScriptRunner 按桥接真实能力过滤注入方法：省略可选方法时 typeof 为 undefined 且脚本不崩溃', async () => {
  const { bridge } = makeFakeBridge();
  const minimalBridge = {
    sense: {
      observe: bridge.sense.observe,
      findPlayer: bridge.sense.findPlayer,
      findEntity: bridge.sense.findEntity,
      findBlock: bridge.sense.findBlock,
      vitals: bridge.sense.vitals,
    },
    actions: {
      moveNear: bridge.actions.moveNear,
      follow: bridge.actions.follow,
      lookAt: bridge.actions.lookAt,
      stepBack: bridge.actions.stepBack,
      dig: bridge.actions.dig,
      place: bridge.actions.place,
      equip: bridge.actions.equip,
      stopMove: bridge.actions.stopMove,
    },
  };

  const probeCode = `
    export const meta = { name: 'compat_probe', description: 'check omitted optional methods', params: {} };
    export async function run(api) {
      return {
        hasFindSafeSpot: typeof api.sense.findSafeSpot,
        hasScanNaturalTree: typeof api.sense.scanNaturalTree,
        hasSocialContext: typeof api.sense.socialContext,
        hasWorldLedger: typeof api.sense.worldLedger,
        hasEmote: typeof api.actions.emote,
        hasEscapePit: typeof api.actions.escapePit,
        hasPillarScaffold: typeof api.actions.pillarScaffold,
        hasReclaimScaffolds: typeof api.actions.reclaimScaffolds,
        hasReclaimUtility: typeof api.actions.reclaimUtility,
        hasRecordBaseWorkshop: typeof api.actions.recordBaseWorkshop,
        hasNoteProgress: typeof api.actions.noteProgress,
      };
    }
  `;
  const probeRes = await runner.start(probeCode, {}, minimalBridge, { timeoutMs: 3000 }).done;
  assert.equal(probeRes.status, 'completed', probeRes.error ?? '');
  assert.deepEqual(probeRes.output, {
    hasFindSafeSpot: 'undefined',
    hasScanNaturalTree: 'undefined',
    hasSocialContext: 'undefined',
    hasWorldLedger: 'undefined',
    hasEmote: 'undefined',
    hasEscapePit: 'undefined',
    hasPillarScaffold: 'undefined',
    hasReclaimScaffolds: 'undefined',
    hasReclaimUtility: 'undefined',
    hasRecordBaseWorkshop: 'undefined',
    hasNoteProgress: 'undefined',
  });

  // accompany 在省略可选桥接且玩家近身注视下也可平滑降级不抛 Unknown primitive（确认跨过 comfortTicks>=2 分支）
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  const accompanyCode = builtins.get('accompany').code;
  let minFindCalls = 0;
  const h = runner.start(
    accompanyCode,
    { leashRadius: 10, distance: 4, pollIntervalMs: 120 },
    {
      ...minimalBridge,
      sense: {
        ...minimalBridge.sense,
        findPlayer: async () => {
          minFindCalls += 1;
          return {
            found: true,
            handle: 'p-min',
            name: 'MinPlayer',
            position: { x: 16, y: 64, z: 20 },
            distance: 6,
            lookingAtSelf: true,
            crouching: true,
          };
        },
      },
    },
    { timeoutMs: 5000 },
  );
  const minDeadline = Date.now() + 2500;
  while (Date.now() < minDeadline && minFindCalls < 4) {
    await sleep(25);
  }
  const stopRes = await h.stop('done');
  assert.equal(stopRes.status, 'stopped');
  assert.equal(stopRes.error, undefined);
  assert.ok(minFindCalls >= 4, `minimalBridge accompany 应进入 >=4 次轮询（实测 ${minFindCalls}）`);
});

await check('accompany & follow_player 遇 out_of_autonomy_radius 即时拒载按 pollIntervalMs 退避（不 20Hz 空转）', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  for (const name of ['accompany', 'follow_player']) {
    const code = builtins.get(name).code;
    let followCount = 0;
    const { bridge } = makeFakeBridge({
      sense: {
        findPlayer: async () => ({
          found: true,
          handle: 'p-far',
          name: 'Steve',
          position: { x: 60, y: 64, z: 20 },
          distance: 50,
          crouching: false,
          lookingAtSelf: false,
        }),
      },
      actions: {
        follow: async () => {
          followCount += 1;
          return { ok: false, outcome: 'failure', reason: 'out_of_autonomy_radius' };
        },
      },
    });
    const h = runner.start(
      code,
      { targetName: 'Steve', pollIntervalMs: 400, durationMs: 5000 },
      bridge,
      { timeoutMs: 5000 },
    );
    await sleep(600);
    await h.stop('done');
    assert.ok(followCount <= 3, `${name} 遇即时护栏拒绝 600ms 内不得超过 3 次调用（实际 ${followCount}）`);
  }

  // accommodate & follow_player：follow 返回 '跟随超时' 时均应走 50ms 快速续追，而不退回 pollIntervalMs=600ms
  for (const scriptName of ['accompany', 'follow_player']) {
    const scriptCode = builtins.get(scriptName).code;
    const followTimes = [];
    const { bridge: fastBridge } = makeFakeBridge({
      sense: {
        findPlayer: async () => ({
          found: true,
          handle: 'p-far',
          name: 'Teacher',
          position: { x: 25, y: 64, z: 20 },
          distance: 15,
          crouching: false,
          lookingAtSelf: false,
        }),
      },
      actions: {
        follow: async () => {
          followTimes.push(Date.now());
          return { ok: false, outcome: 'failure', reason: '跟随超时：相距 5.0 格，已走 10.0 格' };
        },
      },
    });
    const hFast = runner.start(
      scriptCode,
      { targetName: 'Teacher', leashRadius: 10, pollIntervalMs: 600, durationMs: 5000 },
      fastBridge,
      { timeoutMs: 4000 },
    );
    const fastDeadline = Date.now() + 1500;
    while (Date.now() < fastDeadline && followTimes.length < 2) {
      await sleep(20);
    }
    await hFast.stop('done');
    assert.ok(followTimes.length >= 2, `${scriptName} 跟随超时后应触发快速续追`);
    assert.ok(
      followTimes[1] - followTimes[0] < 250,
      `${scriptName} 跟随超时二次追赶间隔应 <250ms（实测 ${followTimes[1] - followTimes[0]}ms）`,
    );
  }
});

await check('内置脚本 accompany：10 格舒适区停留触发 findSafeSpot + moveNear 安全漫步', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  const code = builtins.get('accompany').code;
  const { bridge, calls } = makeFakeBridge({
    sense: {
      findPlayer: async () => ({
        found: true,
        handle: 'p-1',
        name: 'Teacher',
        position: { x: 16, y: 64, z: 20 },
        distance: 6,
        crouching: false,
        lookingAtSelf: false,
      }),
      findSafeSpot: async (args) => {
        calls.push({ ns: 'sense', method: 'findSafeSpot', args });
        return { found: true, position: { x: 14.5, y: 64, z: 22.5 } };
      },
    },
  });

  const handle = runner.start(
    code,
    { leashRadius: 10, distance: 4, pollIntervalMs: 150 },
    bridge,
    { timeoutMs: 9000 },
  );
  const deadline = Date.now() + 7500;
  while (Date.now() < deadline) {
    if (calls.some((c) => c.method === 'moveNear')) break;
    await sleep(50);
  }
  const res = await handle.stop('done');
  assert.equal(res.status, 'stopped');
  assert.ok(calls.some((c) => c.method === 'findSafeSpot'), '舒适区驻留后应调用 findSafeSpot');
  const moveCalls = calls.filter((c) => c.method === 'moveNear');
  assert.ok(moveCalls.length >= 1, 'findSafeSpot 返回有效点后应触发 moveNear 漫步');
  assert.deepEqual(moveCalls[0].args.position, { x: 14.5, y: 64, z: 22.5 });
});

await check('内置脚本 follow_player：8000ms 切片追赶与 no_path 触发 escapePit（含 15s 冷却）', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  const code = builtins.get('follow_player').code;
  const { bridge, calls } = makeFakeBridge({
    sense: {
      findPlayer: async () => ({
        found: true,
        handle: 'p-1',
        name: 'Steve',
        position: { x: 24, y: 64, z: 20 },
        distance: 14,
      }),
    },
    actions: {
      follow: async (args) => {
        calls.push({ ns: 'actions', method: 'follow', args });
        return { ok: false, outcome: 'failure', reason: 'no_path' };
      },
      escapePit: async (args) => {
        calls.push({ ns: 'actions', method: 'escapePit', args });
        return { ok: false, outcome: 'failure', reason: 'not_trapped' };
      },
    },
  });
  const handle = runner.start(
    code,
    { targetName: 'Steve', distance: 3, durationMs: 8000, pollIntervalMs: 150 },
    bridge,
    { timeoutMs: 8000 },
  );
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (
      calls.filter((c) => c.method === 'follow').length >= 2 &&
      calls.some((c) => c.method === 'escapePit')
    ) {
      break;
    }
    await sleep(25);
  }
  await handle.stop('done');
  const followCalls = calls.filter((c) => c.method === 'follow');
  const escCalls = calls.filter((c) => c.method === 'escapePit');
  assert.ok(followCalls.length >= 2);
  assert.ok(followCalls[0].args.timeoutMs <= 8000 && followCalls[0].args.timeoutMs > 6000);
  assert.equal(escCalls.length, 1);
  assert.equal(Object.hasOwn(escCalls[0].args, 'maxTargetRange'), false);
});

await check('高并发 validateScript 与瞬时退出 Worker 必须排空 MessagePort（零 VALIDATION_WORKER_EXIT）', async () => {
  const probeScript = `
    export const meta = { name: 'concurrent_probe', description: 'fast exit probe', params: {} };
    export async function run(api) {
      api.log('ping');
      return { ok: true };
    }
  `;

  const validateResults = await Promise.all(
    Array.from({ length: 24 }, () => runner.validateScript(probeScript)),
  );
  for (const res of validateResults) {
    assert.equal(res.ok, true, `validateScript 不得因 worker exit 竞态失败: ${JSON.stringify(res)}`);
    assert.equal(res.meta?.name, 'concurrent_probe');
  }

  const runResults = await Promise.all(
    Array.from({ length: 16 }, () => {
      const { bridge } = makeFakeBridge();
      return runner.start(probeScript, {}, bridge, { timeoutMs: 5000 }).done;
    }),
  );
  for (const res of runResults) {
    assert.equal(res.status, 'completed', res.error ?? '');
    assert.deepEqual(res.output, { ok: true });
    assert.equal(res.logs.length, 1);
  }
});

await check('内置脚本 approach_player：遇 obstacle_in_path 与 step_timeout 均应触发开门重试', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  const approachCode = builtins.get('approach_player').code;

  for (const failReason of ['obstacle_in_path', 'step_timeout']) {
    let moveAttempt = 0;
    let activateDoorCount = 0;
    let botPos = { x: 0, y: 64, z: 0 };
    const { bridge } = makeFakeBridge({
      sense: {
        vitals: async () => ({
          position: botPos,
        }),
        findPlayer: async () => ({
          found: true,
          name: 'player1',
          position: { x: 6, y: 64, z: 0 },
          distance: Math.abs(6 - botPos.x),
        }),
        findUtilityBlock: async (args) => {
          if (args?.kind === 'door') {
            return { found: true, position: { x: 3, y: 64, z: 0 }, distance: 3.0, open: false, interactable: true };
          }
          return { found: false };
        },
      },
      actions: {
        moveNear: async (args) => {
          if (Math.round(args.position.x) === 6) {
            moveAttempt += 1;
            if (moveAttempt === 1) {
              return { ok: false, outcome: 'failure', reason: failReason };
            }
            botPos = { x: 5, y: 64, z: 0 };
          }
          return { ok: true, outcome: 'success', reached: true };
        },
        activateBlock: async (args) => {
          if (args?.desiredState === 'open') {
            activateDoorCount += 1;
          }
          return { ok: true, outcome: 'success', open: true };
        },
      },
    });
    const h = runner.start(approachCode, { targetName: 'player1', distance: 2.0 }, bridge, { timeoutMs: 5000 });
    const res = await h.done;
    assert.equal(res.status, 'completed');
    assert.equal(activateDoorCount >= 1, true, `approach_player 遇 ${failReason} 应触发开门`);
    assert.equal(moveAttempt >= 2, true, `approach_player 遇 ${failReason} 开门后应再次尝试 moveNear`);
  }
});

await check('内置脚本 approach_player：require_dry_land_not_met 必须单次归一化为 target_not_dry_land 并硬停', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  const approachCode = builtins.get('approach_player').code;
  let moveNearCalls = 0;
  let capturedMoveArgs = null;
  const { bridge } = makeFakeBridge({
    sense: {
      vitals: async () => ({
        position: { x: 10, y: 64, z: 20 },
        inWater: true,
        onDryLand: false,
      }),
      findPlayer: async () => ({
        found: true,
        handle: 'p-water',
        name: 'Alex',
        position: { x: 20, y: 64, z: 20 },
        distance: 12,
        onDryLand: true,
        lineOfSight: true,
      }),
    },
    actions: {
      moveNear: async (args) => {
        moveNearCalls += 1;
        capturedMoveArgs = args;
        return { ok: false, outcome: 'failure', reason: 'require_dry_land_not_met' };
      },
    },
  });
  const res = await runner.start(
    approachCode,
    { targetName: 'Alex', distance: 2.5 },
    bridge,
    { timeoutMs: 5000 },
  ).done;
  assert.equal(res.status, 'completed', res.error ?? '');
  assert.equal(capturedMoveArgs?.requireDryLand, true);
  assert.equal(res.output?.ok, false);
  assert.equal(res.output?.reason, 'target_not_dry_land');
  assert.equal(moveNearCalls, 1);
});

console.log('');
if (failures > 0) {
  console.error(`FAIL ${failures} / ${checks}`);
  process.exit(1);
}
console.log(`PASS ${checks}`);
