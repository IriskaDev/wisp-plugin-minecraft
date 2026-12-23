/**
 * Built-in fast OpenCV + exact-depth visual detection patterns.
 *
 * Each built-in pattern serves two roles:
 *   1. Immediate zero-setup fast visual analysis via `mc_vision_cv(pattern="...")`.
 *   2. Live template code that the model can inspect via `mc_vision_pattern(action="get", name="...")`
 *      when designing its own task-specific OpenCV + depth patterns.
 */

export interface VisionPatternRecord {
  readonly name: string;
  readonly description: string;
  readonly code: string;
  readonly defaultParams: Readonly<Record<string, unknown>>;
  readonly builtin: boolean;
  readonly updatedAtMs: number;
}

export const BUILTIN_VISION_PATTERNS: readonly VisionPatternRecord[] = Object.freeze([
  {
    name: 'corridor_depth',
    description:
      '景深通道与障碍物快速扫描：将前方视野横向切分为多条纵带，识别最近障碍物方位/距离（格）、最宽可通行通道方向角与安全净距。',
    defaultParams: { cols: 9, nearLimit: 5.5, clearThreshold: 8.0 },
    builtin: true,
    updatedAtMs: 0,
    code: `function run(frame, cv, draw, params) {
  const cols = Math.max(5, Math.min(15, Math.round(Number(params.cols) || 9)));
  const nearLimit = Number(params.nearLimit) || 5.5;
  const clearThreshold = Number(params.clearThreshold) || 8.0;
  const bandTop = Math.floor(frame.height * 0.30);
  const bandH = Math.floor(frame.height * 0.45);
  const colW = frame.width / cols;

  // Detect close obstacle blobs via exact depth mask + OpenCV contours
  const nearMask = cv.depthMask(frame.depth, frame.width, frame.height, 0.3, nearLimit);
  const obstacles = cv.findContoursSummary(nearMask, { minArea: 140, maxCount: 8 }).map((b) => {
    const stats = frame.depthRegionStats(b.x, b.y, b.w, b.h);
    const world = frame.projectPixelToWorld(b.cx, b.cy);
    draw.rect(b.x, b.y, b.w, b.h, 'red', 2);
    if (stats.median !== null) {
      draw.text(b.x + 2, Math.max(4, b.y - 10), 'OBS ' + stats.median + 'B', 'red');
    }
    return {
      bbox: { x: b.x, y: b.y, w: b.w, h: b.h },
      medianDist: stats.median,
      minDist: stats.min,
      worldPos: world.hit ? { x: world.x, y: world.y, z: world.z } : null,
    };
  });

  const columns = [];
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  let nearestDist = 999;
  let nearestCol = -1;

  for (let i = 0; i < cols; i += 1) {
    const x0 = Math.floor(i * colW);
    const stats = frame.depthRegionStats(x0, bandTop, colW, bandH);
    const dist = stats.median === null ? 40 : stats.median;
    const clear = dist >= clearThreshold;
    columns.push({ col: i, medianDist: stats.median, minDist: stats.min, clear });
    if (dist < nearestDist) {
      nearestDist = dist;
      nearestCol = i;
    }
    if (clear) {
      if (curStart < 0) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestLen = curLen;
        bestStart = curStart;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  let recommendedTurnDeg = null;
  if (bestLen > 0) {
    const centerCol = bestStart + bestLen * 0.5;
    const normX = (centerCol / cols) * 2 - 1;
    recommendedTurnDeg = Number((normX * (frame.pose.fov * 0.5 * (frame.width / frame.height))).toFixed(1));
    const gx = Math.floor(bestStart * colW);
    const gw = Math.ceil(bestLen * colW);
    draw.rect(gx, bandTop, gw, bandH, 'lime', 2);
    draw.text(gx + 4, bandTop + 4, 'OPEN ' + recommendedTurnDeg + 'DEG', 'lime');
  }

  const centerStats = frame.depthRegionStats(
    frame.width * 0.4,
    frame.height * 0.35,
    frame.width * 0.2,
    frame.height * 0.3,
  );
  return {
    summary:
      bestLen > 0
        ? '前方存在可通行通道（宽 ' + bestLen + '/' + cols + ' 栏，建议偏角 ' + recommendedTurnDeg + '°），最近障碍约 ' + nearestDist.toFixed(1) + ' 格'
        : '前方较封闭，最近障碍约 ' + nearestDist.toFixed(1) + ' 格',
    centerMedianBlocks: centerStats.median,
    nearestObstacleBlocks: nearestDist < 999 ? Number(nearestDist.toFixed(2)) : null,
    nearestColumnIndex: nearestCol,
    openCorridorColumns: bestLen,
    recommendedTurnDeg,
    obstacles,
    columns,
  };
}`,
  },
  {
    name: 'building_outline_check',
    description:
      '建筑轮廓与结构验收：结合 OpenCV Canny + HoughLinesP 直线检测与景深分层，测算主结构边缘对齐度、估计真实宽高（格）及主要几何轮廓。',
    defaultParams: { minDist: 2.0, maxDist: 24.0, cannyLow: 55, cannyHigh: 150 },
    builtin: true,
    updatedAtMs: 0,
    code: `function run(frame, cv, draw, params) {
  const minDist = Number(params.minDist) || 2.0;
  const maxDist = Number(params.maxDist) || 24.0;
  const cannyLow = Number(params.cannyLow) || 55;
  const cannyHigh = Number(params.cannyHigh) || 150;

  const rgbaMat = cv.matFromRgba(frame.rgba, frame.width, frame.height);
  const gray = cv.mat();
  const blurred = cv.mat();
  const edges = cv.mat();
  cv.cvtColor(rgbaMat, gray, cv.COLOR_RGBA2GRAY);
  cv.GaussianBlur(gray, blurred, cv.size(3, 3), 0);
  cv.Canny(blurred, edges, cannyLow, cannyHigh);

  // Mask edges to foreground structure distance range
  const fgMask = cv.depthMask(frame.depth, frame.width, frame.height, minDist, maxDist);
  const fgEdges = cv.mat();
  cv.bitwise_and(edges, fgMask, fgEdges);

  const lines = cv.findLinesSummary(fgEdges, { threshold: 40, minLineLength: 22, maxLineGap: 8, maxCount: 40 });
  let horizontal = 0;
  let vertical = 0;
  let diagonal = 0;
  for (const l of lines) {
    const a = Math.abs(l.angleDeg);
    if (a <= 12 || a >= 168) {
      horizontal += 1;
      draw.line(l.x1, l.y1, l.x2, l.y2, 'cyan', 1);
    } else if (Math.abs(a - 90) <= 12) {
      vertical += 1;
      draw.line(l.x1, l.y1, l.x2, l.y2, 'yellow', 1);
    } else {
      diagonal += 1;
      draw.line(l.x1, l.y1, l.x2, l.y2, 'orange', 1);
    }
  }

  const fgContours = cv.findContoursSummary(fgMask, { minArea: 300, maxCount: 6 });
  let mainStructure = null;
  if (fgContours.length > 0) {
    const c = fgContours[0];
    const stats = frame.depthRegionStats(c.x, c.y, c.w, c.h);
    const pLeft = frame.projectPixelToWorld(c.x + 2, c.cy);
    const pRight = frame.projectPixelToWorld(c.x + c.w - 2, c.cy);
    const pTop = frame.projectPixelToWorld(c.cx, c.y + 2);
    const pBot = frame.projectPixelToWorld(c.cx, c.y + c.h - 2);
    const estWidthBlocks =
      pLeft.hit && pRight.hit
        ? Number(Math.hypot(pRight.x - pLeft.x, pRight.z - pLeft.z).toFixed(1))
        : null;
    const estHeightBlocks =
      pTop.hit && pBot.hit ? Number(Math.abs(pTop.y - pBot.y).toFixed(1)) : null;
    draw.rect(c.x, c.y, c.w, c.h, 'lime', 2);
    draw.text(
      c.x + 4,
      Math.max(4, c.y + 4),
      'STRUCT ' + (stats.median ?? '?') + 'B',
      'lime',
    );
    mainStructure = {
      bbox: { x: c.x, y: c.y, w: c.w, h: c.h },
      medianDistBlocks: stats.median,
      estWidthBlocks,
      estHeightBlocks,
    };
  }

  const totalLines = lines.length;
  const orthoRatio = totalLines > 0 ? Number(((horizontal + vertical) / totalLines).toFixed(2)) : 0;
  return {
    summary:
      '前景结构检测到 ' +
      totalLines +
      ' 条主边缘线（横 ' +
      horizontal +
      ' / 竖 ' +
      vertical +
      ' / 斜 ' +
      diagonal +
      '，正交规整度 ' +
      Math.round(orthoRatio * 100) +
      '%）',
    lineStats: { total: totalLines, horizontal, vertical, diagonal, orthoRatio },
    mainStructure,
    edgePixelCount: cv.countNonZero(fgEdges),
  };
}`,
  },
  {
    name: 'color_depth_locator',
    description:
      'HSV 颜色目标 + 景深三维定位：按指定颜色（如 red/orange/yellow/green/cyan/blue/purple/white 或自定义 hsvLower/hsvUpper）找出画面中所有色块并反算精确格距与三维坐标 (x,y,z)。',
    defaultParams: { color: 'yellow', minArea: 40, maxDist: 36 },
    builtin: true,
    updatedAtMs: 0,
    code: `function run(frame, cv, draw, params) {
  const presets = {
    red: [[0, 110, 70], [12, 255, 255]],
    orange: [[10, 120, 90], [24, 255, 255]],
    yellow: [[22, 110, 100], [38, 255, 255]],
    green: [[38, 70, 50], [85, 255, 255]],
    cyan: [[85, 90, 70], [105, 255, 255]],
    blue: [[102, 90, 60], [132, 255, 255]],
    purple: [[130, 80, 60], [165, 255, 255]],
    white: [[0, 0, 210], [180, 35, 255]],
  };
  const colorName = String(params.color || 'yellow').toLowerCase();
  const preset = presets[colorName] || presets.yellow;
  const lower = Array.isArray(params.hsvLower) ? params.hsvLower : preset[0];
  const upper = Array.isArray(params.hsvUpper) ? params.hsvUpper : preset[1];
  const minArea = Math.max(8, Number(params.minArea) || 40);
  const maxDist = Number(params.maxDist) || 36;

  const rgbaMat = cv.matFromRgba(frame.rgba, frame.width, frame.height);
  const rawMask = cv.hsvMask(rgbaMat, lower, upper);
  const dMask = cv.depthMask(frame.depth, frame.width, frame.height, 0.2, maxDist);
  const combined = cv.mat();
  cv.bitwise_and(rawMask, dMask, combined);

  const kernel = cv.getStructuringElement(cv.MORPH_RECT, cv.size(3, 3));
  const cleaned = cv.mat();
  cv.morphologyEx(combined, cleaned, cv.MORPH_OPEN, kernel);

  const blobs = cv.findContoursSummary(cleaned, { minArea, maxCount: 12 }).map((b) => {
    const stats = frame.depthRegionStats(b.x, b.y, b.w, b.h);
    const world = frame.projectPixelToWorld(b.cx, b.cy);
    draw.rect(b.x, b.y, b.w, b.h, 'yellow', 2);
    const label = colorName.toUpperCase() + ' ' + (stats.median !== null ? stats.median + 'B' : '?');
    draw.text(b.x + 2, Math.max(4, b.y - 10), label, 'yellow');
    return {
      bbox: { x: b.x, y: b.y, w: b.w, h: b.h },
      areaPx: b.area,
      medianDistBlocks: stats.median,
      worldPos: world.hit ? { x: world.x, y: world.y, z: world.z } : null,
    };
  });

  return {
    color: colorName,
    matchCount: blobs.length,
    summary:
      blobs.length > 0
        ? '识别到 ' + blobs.length + ' 处 ' + colorName + ' 目标，最近约 ' + (blobs[0].medianDistBlocks ?? '?') + ' 格'
        : '画面内未识别到明显的 ' + colorName + ' 目标',
    matches: blobs,
  };
}`,
  },
  {
    name: 'scene_change_diff',
    description:
      '帧间变化检测（RGB 差分 + 景深差分）：对比上一帧与当前帧，快速发现视野内新出现/移动的实体或刚被修改的方块区域及其精确距离。',
    defaultParams: { rgbDiffThreshold: 28, depthDeltaBlocks: 0.7, minArea: 80 },
    builtin: true,
    updatedAtMs: 0,
    code: `function run(frame, cv, draw, params) {
  if (!frame.prevRgba || !frame.prevDepth) {
    return {
      hasPreviousFrame: false,
      summary: '尚无上一帧视觉缓存，本次已记录基准帧；下一次调用即可对比变化。',
      changedRegions: [],
    };
  }
  const rgbThresh = Number(params.rgbDiffThreshold) || 28;
  const depthDelta = Number(params.depthDeltaBlocks) || 0.7;
  const minArea = Math.max(16, Number(params.minArea) || 80);

  const curRgba = cv.matFromRgba(frame.rgba, frame.width, frame.height);
  const prevRgba = cv.matFromRgba(frame.prevRgba, frame.width, frame.height);
  const curGray = cv.mat();
  const prevGray = cv.mat();
  const diff = cv.mat();
  const rgbMask = cv.mat();
  cv.cvtColor(curRgba, curGray, cv.COLOR_RGBA2GRAY);
  cv.cvtColor(prevRgba, prevGray, cv.COLOR_RGBA2GRAY);
  cv.absdiff(curGray, prevGray, diff);
  cv.threshold(diff, rgbMask, rgbThresh, 255, cv.THRESH_BINARY);

  // Depth delta mask catches geometric changes even when colors are similar
  const dDiffMask = cv.mat(frame.height, frame.width, cv.CV_8UC1);
  const out = dDiffMask.data;
  const len = frame.width * frame.height;
  for (let i = 0; i < len; i += 1) {
    const a = frame.depth[i];
    const b = frame.prevDepth[i];
    const changed =
      (Number.isFinite(a) !== Number.isFinite(b)) ||
      (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) >= depthDelta);
    out[i] = changed ? 255 : 0;
  }

  const merged = cv.mat();
  cv.bitwise_or(rgbMask, dDiffMask, merged);
  const changedPixels = cv.countNonZero(merged);
  const changeRatio = Number((changedPixels / Math.max(1, len)).toFixed(4));

  const regions = cv.findContoursSummary(merged, { minArea, maxCount: 8 }).map((b) => {
    const stats = frame.depthRegionStats(b.x, b.y, b.w, b.h);
    const world = frame.projectPixelToWorld(b.cx, b.cy);
    draw.rect(b.x, b.y, b.w, b.h, 'magenta', 2);
    draw.text(b.x + 2, Math.max(4, b.y - 10), 'CHG ' + (stats.median ?? '?') + 'B', 'magenta');
    return {
      bbox: { x: b.x, y: b.y, w: b.w, h: b.h },
      areaPx: b.area,
      medianDistBlocks: stats.median,
      worldPos: world.hit ? { x: world.x, y: world.y, z: world.z } : null,
    };
  });

  return {
    hasPreviousFrame: true,
    changeRatio,
    changedRegionCount: regions.length,
    summary:
      regions.length > 0
        ? '检测到 ' + regions.length + ' 处明显画面/景深变化（变化面积占比 ' + (changeRatio * 100).toFixed(1) + '%）'
        : '画面与上一帧基本一致（变化面积占比 ' + (changeRatio * 100).toFixed(1) + '%）',
    changedRegions: regions,
  };
}`,
  },
]);
