---
name: mc-parametric-js
description: Wisp 沙箱 generate(input) 参数化 JS 模块化建模指南：PAL 字典、put() 去重缓冲、input.kit 全部几何助手速查与局部精修流程。
---

# 沙箱参数化 JS 模块化建模最佳实践

写整洁模块化的 `generate(input)` 脚本能大幅减少坐标算错、校验返工与推理耗时。

## 1. 推荐脚本骨架（先分阶段函数，再统一输出）
```js
function generate(input) {
  const PAL = {
    base: 'stone_bricks',
    frame: 'oak_log',
    wall: 'birch_planks',
    roofStair: 'spruce_stairs',
    roofSlab: 'spruce_slab',
    floor: 'oak_planks',
    glass: 'glass_pane',
    light: 'lantern',
  };

  // 用 Map 按 "x,y,z" 自动去重，后写覆盖前写（方便先填墙再挖窗洞/门洞）
  const map = new Map();
  const put = (x, y, z, itemName, role, props) => {
    const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
    const blk = { x: ix, y: iy, z: iz, itemName, role };
    if (props) Object.assign(blk, props);
    map.set(`${ix},${iy},${iz}`, blk);
  };
  const putAll = (arr) => {
    for (const b of arr) put(b.x, b.y, b.z, b.itemName, b.role, b);
  };
  const carve = (x, y, z) => map.delete(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`);

  const reservedAir = [];
  const clearAir = (x, y, z, reason) =>
    reservedAir.push({ x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), reason: reason || 'terrain_clear' });

  // 按阶段构筑：1) 基础 -> 2) 框架 -> 3) 墙与开洞 -> 4) 屋顶 -> 5) 装饰与照明 -> 6) 室内
  // ...
  return { label: '建筑标题', blocks: [...map.values()], reservedAir };
}
```

## 2. `input.kit` 确定性几何助手速查（全部零悬浮、自动补全朝向/轴向）
- `input.kit.flipFacing(facing, axis)`：返回沿 `x` 或 `z` 轴镜像后的 `facing`。
- `input.kit.mirrorX(blocks, cx, opts)` / `input.kit.mirrorZ(blocks, cz, opts)`：镜像方块并自动翻转 `facing`（奇宽 `cx` 传整数，偶宽传 `.5`）。
- `input.kit.fillBox(x0, y0, z0, x1, y1, z1, itemName, opts)`：填充实心或空心盒（`opts: { hollow, role, facing, half, axis, face }`）。
- `input.kit.columnToGround(x, yTop, z, itemName, opts)`：柱脚/桥墩自动向下延展直到 `input.terrain.riverbedAt(x, z)` 实土（`opts: { maxDepth, minY, role, axis }`）。
- `input.kit.diffAgainstExisting(nextBlocks)`：改建/翻修时对比 `input.existingBlueprint` 自动生成待拆 `reservedAir`。
- **`input.kit.frameBox(x0, y0, z0, x1, y1, z1, itemName, opts)`**：一键生成四角立柱（`axis: "y"`）+ 顶梁（可选 `includeBottom: true` 底梁、`midPillars` 中段柱），默认 `role: "wall"`。
- **`input.kit.gableRoof({ x0, x1, z0, z1, yBase, ridgeAxis, stairItem, slabItem?, gableItem?, backingItem?, overhang?, cornice? })`**：一键生成真斜坡双坡人字顶 + 内侧正交托底 + 1 格挑檐 + 山墙倒扣装饰楼梯 + 山墙三角封板 + 半砖屋脊（0 搓衣板、0 悬空）。
- **`input.kit.pyramidRoof({ x0, x1, z0, z1, yBase, stairItem, slabItem?, backingItem?, overhang? })`**：一键生成四角攒尖凉亭顶 + 四向正确朝向 + 每层内圈正交托底（0 悬空）。
- **`input.kit.archSpan({ x0, x1, z0, z1, yBase, rise, spanAxis, deckItem, archItem?, stairItem?, slabItem?, role? })`**：一键生成平滑拱桥桥面 + 弧形拱券 + 拱腹倒扣楼梯柔化。

## 3. 地形读取 API（`input.terrain`）
- `surfaceAt(x, z)`：地面最高实心/水体表面 Y
- `riverbedAt(x, z)`：水下河床实土 Y（陆地等同 `surfaceAt`）
- `waterSurfaceAt(x, z)`：水面 Y（无水返回 `null`）
- `blockAt(x, y, z)` / `propsAt(x, y, z)`：精确方块名与属性
- `isProtected(x, y, z)` / `isNoTouch(x, y, z)` / `isWaterSource(x, y, z)`：禁拆保护判断（含 `noTouchZones` 禁动区）、显式禁动区判断与真水源判断
- `input.noTouchZones`：显式禁动区数组（`[{ label?, min, max }]`），严禁写入 `blocks` 或 `reservedAir`
- `input.neighborBlueprints`（含 `dominantMaterials`）/ `input.externalStructures` / `input.knownFacilities`：周边已留档蓝图、沙盘聚类出的非蓝图人造物/玩家建筑与已知工坊/庇护所/世界备忘清单，设计时请兼顾风格协调与安全间距

## 4. 高效迭代与省轮次技巧
- **第一稿就调 `input.kit` 搭骨架**，尽量一次性通过结构体检，省掉昂贵的整稿重写；
- 审图优先 **`mc_blueprint_camera(view="six_views", includeTerrain=true)`** 一次看齐顶/前后左右/等轴 6 个角度；
- 看到几格小问题（灯笼位置、窗下花盆、朝向微调、补柱脚）直接用 **`mc_blueprint_patch`** 增删改，不要重写整段 JS；
- `structureKind` 按题材显式传入：`'building' | 'pavilion' | 'bridge' | 'organic' | 'utility'`。
