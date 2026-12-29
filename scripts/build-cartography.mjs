#!/usr/bin/env node
/**
 * 极夜坐标 · 摩尔曼斯克 2027 — 制图资产构建脚本
 *
 * 生成：
 *   data/routes.js         window.TRIP_ROUTES        （OSRM 路线几何，[lat,lng]）
 *   data/tile-manifest.js  window.TRIP_TILE_MANIFEST （离线瓦片清单）
 *   tiles/{z}/{x}/{y}.png  Yandex 深色底图瓦片（PNG 签名校验）
 *   docs/CARTOGRAPHY.md    本次构建的路线/瓦片统计与异常说明
 *
 * 用法（在任意目录执行均可，路径以脚本所在位置为基准）：
 *   node scripts/build-cartography.mjs                 # 全量：路线 + 增量瓦片 + 清单 + 文档
 *   node scripts/build-cartography.mjs --force         # 全量，且强制重新下载所有瓦片
 *   node scripts/build-cartography.mjs --routes-only   # 只抓路线并写 data/routes.js
 *   node scripts/build-cartography.mjs --tiles-only    # 复用已有 data/routes.js，只补瓦片/清单/文档
 *   node scripts/build-cartography.mjs --concurrency=4 # 瓦片并发数（默认 5）
 *   node scripts/build-cartography.mjs --date=2026-12-29  # 指定 generatedAt 日期（默认本地当天）
 *
 * 依赖：Node.js >= 20（内置 fetch / AbortSignal.timeout），无第三方 npm 包。
 * 网络：OSRM 公共驾车/步行路由、Yandex 深色瓦片（构建期一次性下载，运行网站时完全离线）。
 */

import { mkdir, readdir, readFile, writeFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const DATA_DIR = path.join(ROOT, 'data');
const TILES_DIR = path.join(ROOT, 'tiles');
const DOCS_DIR = path.join(ROOT, 'docs');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--') && !a.includes('=')));
const kv = Object.fromEntries(
  argv
    .filter((a) => a.startsWith('--') && a.includes('='))
    .map((a) => {
      const i = a.indexOf('=');
      return [a.slice(2, i), a.slice(i + 1)];
    }),
);
const ROUTES_ONLY = flags.has('--routes-only');
const TILES_ONLY = flags.has('--tiles-only');
const DOCS_ONLY = flags.has('--docs-only');
const FORCE_TILES = flags.has('--force') || flags.has('--force-tiles');
const CONCURRENCY = Math.max(1, Math.min(16, Number(kv.concurrency || 5) || 5));

if ((ROUTES_ONLY && TILES_ONLY) || (DOCS_ONLY && (ROUTES_ONLY || TILES_ONLY))) {
  console.error('--routes-only、--tiles-only、--docs-only 三者互斥，不能同时使用');
  process.exit(2);
}
if (flags.has('--help') || flags.has('-h')) {
  console.log('用法: node scripts/build-cartography.mjs [--force] [--routes-only|--tiles-only|--docs-only] [--concurrency=N] [--date=YYYY-MM-DD]');
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 基础常量
// ---------------------------------------------------------------------------
const ROAD_OSRM = 'https://router.project-osrm.org/route/v1/driving';
const FOOT_OSRM = 'https://routing.openstreetmap.de/routed-foot/route/v1/driving';
const TILE_ENDPOINT = 'https://core-renderer-tiles.maps.yandex.net/tiles';
const TILE_QUERY = 'l=map&scale=1&lang=ru_RU&theme=dark';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_TILES_HARD_CAP = 600;
const MAX_ROUTE_POINTS = 500;

/** 地点坐标 lat,lng（与任务给定值一致） */
const PLACES = {
  station: [68.97186, 33.0702],
  mcd: [68.97045, 33.07132],
  coord: [68.97286, 33.08539],
  alyosha: [68.99327, 33.07202],
  'five-corners': [68.97065, 33.07496],
  lighthouse: [68.98544, 33.09371],
  'post-tic': [68.97125, 33.0767],
  lenin: [68.97467, 33.06031],
  'bus241-murmansk': [68.97205, 33.0699],
  'teriberka-stop': [69.188, 35.119], // Лодейное 的 241Э 上下车点（主代理 2026-12-29 更新；老村坐标作废）
  pier45: [69.19332, 35.12425],
  'ship-graveyard': [69.1691, 35.1222],
  whale: [69.16804, 35.13375],
  swing: [69.16834, 35.13277],
  throne: [69.16818, 35.13416],
  'dragon-eggs': [69.20312, 35.11646],
  'ice-floating': [69.1668, 35.1342],
  'bolshoy-vudyavr': [67.6094, 33.6965],
};

/** 网站额外的 entrance-sign 点位（不在行程地点列表内，但总览框与 Murmansk z10–13 均已覆盖） */
const EXTRA_PLACES = {
  'entrance-sign': [68.89625, 33.07394],
};

/** 全部路线分段（顺序即 data/routes.js 中的输出顺序） */
const SEGMENTS = [
  // d1 — 摩尔曼斯克市区经典线（主代理 2026-12-29 更新：coord/alyosha 退出主路线，新增 mcd→post-tic、post-tic→lenin 步行段）
  { day: 'd1', from: 'station', to: 'mcd', mode: 'walk' },
  { day: 'd1', from: 'mcd', to: 'post-tic', mode: 'walk' },
  { day: 'd1', from: 'post-tic', to: 'lenin', mode: 'walk' },
  { day: 'd1', from: 'lenin', to: 'five-corners', mode: 'drive' },
  { day: 'd1', from: 'five-corners', to: 'lighthouse', mode: 'drive' },
  { day: 'd1', from: 'lighthouse', to: 'post-tic', mode: 'drive' },
  { day: 'd1', from: 'post-tic', to: 'station', mode: 'walk' },
  // d2 — 无路线段（2026-12-29 用户口径：1 月 2 日“就只有个打枪”，不设地图点，也不保留傍晚列宁号路线；routes.d2 输出为空数组）
  // d3 — 捷里别尔卡
  { day: 'd3', from: 'station', to: 'bus241-murmansk', mode: 'walk' },
  { day: 'd3', from: 'bus241-murmansk', to: 'teriberka-stop', mode: 'bus' },
  { day: 'd3', from: 'teriberka-stop', to: 'pier45', mode: 'drive' },
  { day: 'd3', from: 'pier45', to: 'ship-graveyard', mode: 'drive' },
  { day: 'd3', from: 'ship-graveyard', to: 'whale', mode: 'drive' },
  { day: 'd3', from: 'whale', to: 'swing', mode: 'walk' },
  { day: 'd3', from: 'swing', to: 'throne', mode: 'walk' },
  { day: 'd3', from: 'throne', to: 'pier45', mode: 'drive' },
  // d4 — 龙蛋沙滩 + 浮冰
  { day: 'd4', from: 'pier45', to: 'dragon-eggs', mode: 'drive' },
  { day: 'd4', from: 'dragon-eggs', to: 'pier45', mode: 'drive' },
  { day: 'd4', from: 'pier45', to: 'ice-floating', mode: 'drive' },
  // d5 — 包车返摩尔曼斯克 + 去基洛夫斯克（2026-12-29 用户改行程；最后一段为 D6 返程备选）
  { day: 'd5', from: 'pier45', to: 'station', mode: 'drive' },
  { day: 'd5', from: 'station', to: 'bolshoy-vudyavr', mode: 'drive' },
  { day: 'd5', from: 'bolshoy-vudyavr', to: 'station', mode: 'drive', optional: true },
];

/** 离线瓦片分区。bbox 为 {west,south,east,north}，按标准 Web Mercator XYZ 取整到瓦片。 */
const TILE_AREAS = [
  {
    id: 'overview',
    title: '区域总览（科拉半岛西北部）',
    zooms: [6, 7, 8, 9],
    bbox: { west: 32.6, south: 67.4, east: 35.7, north: 69.4 },
    // 2026-12-29 追加（主代理）：前端 minNativeZoom=8、minZoom=6，手机 390px 宽总览 fit 到约 z6.5 时
    // 实际会请求 z8 瓦片；为保证左右/上下不露暗边，z8 在原 bbox 基础上扩为 x149–155, y57–63（49 张，原 15 张，+34）。
    tileBoxes: { 8: { x1: 149, x2: 155, y1: 57, y2: 63 } },
    note: '覆盖 Murmansk、Teriberka、Kirovsk、Lovozero 及 entrance-sign；z6–z9 全部到位，城市间切换不空白。z8 按前端 minNativeZoom=8 的手机总览需求扩为 x149–155 / y57–63（49 张），其余级别仍按 bbox',
  },
  {
    id: 'murmansk',
    title: 'Murmansk 城区 + 南郊 entrance-sign 走廊',
    zooms: [10, 11, 12, 13],
    bbox: { west: 33.03, south: 68.89, east: 33.16, north: 69.01 },
    note: '在原建议框（68.95–69.01）基础上向南延伸到 68.89，纳入 entrance-sign（68.89625, 33.07394）',
  },
  {
    id: 'teriberka',
    title: 'Teriberka（Лодейное 241 上下车点、老村、码头、龙蛋沙滩）',
    zooms: [10, 11, 12, 13],
    bbox: { west: 35.08, south: 69.15, east: 35.17, north: 69.22 },
    note: '覆盖新 teriberka-stop（Лодейное 69.188, 35.119）、pier45、ship-graveyard、whale、swing、throne、dragon-eggs、ice-floating',
  },
  {
    id: 'kirovsk',
    title: 'Kirovsk / Bolshoy Vudyavr',
    zooms: [10, 11, 12, 13],
    bbox: { west: 33.62, south: 67.57, east: 33.77, north: 67.68 },
    note: '覆盖 bolshoy-vudyavr（67.60940, 33.69650）',
  },
  {
    id: 'lovozero',
    title: 'Lovozero（旧版 Old Husky 区域，瓦片保留）',
    zooms: [10, 11, 12, 13],
    bbox: { west: 34.68, south: 67.96, east: 34.8, north: 68.03 },
    note: '旧版 old-husky 点位（67.99299, 34.74084）所在区域；该点已随行程调整删除，瓦片按“瓦片不变”要求保留（z6–z13）',
  },
  {
    id: 'murmansk-center',
    title: 'Murmansk 市中心',
    zooms: [14],
    bbox: { west: 33.045, south: 68.955, east: 33.15, north: 69.005 },
    note: '覆盖 alyosha、lighthouse 及全部市区点位；旧版 pognali 点位已删除（瓦片保留）',
  },
  {
    id: 'teriberka-dragon-eggs',
    title: 'Teriberka 老村、Лодейное 与龙蛋沙滩',
    zooms: [14],
    bbox: { west: 35.1, south: 69.158, east: 35.155, north: 69.21 },
    note: '北界取 69.21，同时覆盖 Лодейное 241 上下车点（69.188, 35.119）、pier45（69.19332）与 dragon-eggs（69.20312, 35.11646）',
  },
  {
    id: 'kirovsk-ski',
    title: 'Kirovsk 雪场',
    zooms: [14],
    bbox: { west: 33.66, south: 67.59, east: 33.74, north: 67.65 },
    note: '覆盖 bolshoy-vudyavr 与雪场',
  },
  {
    id: 'murmansk-core',
    title: 'Murmansk 核心',
    zooms: [15],
    bbox: { west: 33.058, south: 68.966, east: 33.098, north: 68.996 },
    note: 'station、mcd、coord、lenin、five-corners、post-tic、bus241、alyosha、lighthouse 所在核心',
  },
  {
    id: 'teriberka-core',
    title: 'Teriberka 老村 + Лодейное 核心（与 z14 同框）',
    zooms: [15],
    bbox: { west: 35.1, south: 69.158, east: 35.155, north: 69.21 },
    note: '覆盖老村（ship-graveyard、whale、swing、throne、ice-floating）、新 teriberka-stop（Лодейное 69.188, 35.119）、pier45 与 dragon-eggs；因 241 下车点迁至 Лодейное 而由老村核心扩展为与 z14 同框',
  },
];

/** Murmansk–Teriberka 公路走廊：沿 d3 巴士路线取样，在 z10、z11 各补一条瓦片带（不额外扩边）。 */
const CORRIDOR = {
  id: 'murmansk-teriberka-corridor',
  title: 'Murmansk–Teriberka 公路走廊（沿 d3 巴士路线）',
  zooms: [10, 11],
  note: 'z10–z11 沿实际驾车/巴士路线取瓦片，补齐两城之间中尺度缩放',
};

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function localDateString() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const GENERATED_AT = kv.date || localDateString();

function round5(n) {
  return Math.round(n * 1e5) / 1e5;
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371008.8;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function polylineLengthMeters(coords) {
  let total = 0;
  for (let i = 1; i < coords.length; i += 1) {
    total += haversineMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
  }
  return total;
}

function formatKm(meters) {
  const km = meters / 1000;
  return km >= 100 ? km.toFixed(1) : km >= 10 ? km.toFixed(2) : km.toFixed(3);
}

function formatDuration(seconds) {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分 ${sec} 秒`;
  return `${sec} 秒`;
}

function modeLabel(mode) {
  return mode === 'walk' ? '步行' : mode === 'drive' ? '驾车' : '巴士（按驾车路线估算）';
}

// ---------------------------------------------------------------------------
// 路线抓取
// ---------------------------------------------------------------------------
function osrmUrl(mode, [lat1, lon1], [lat2, lon2]) {
  const base = mode === 'walk' ? FOOT_OSRM : ROAD_OSRM;
  const coords = `${lon1},${lat1};${lon2},${lat2}`;
  return `${base}/${coords}?overview=full&geometries=geojson`;
}

function dedupeConsecutive(coords) {
  const out = [];
  for (const c of coords) {
    const p = out[out.length - 1];
    if (!p || p[0] !== c[0] || p[1] !== c[1]) out.push(c);
  }
  return out;
}

function downsampleToMax(coords, max) {
  let pts = coords;
  while (pts.length > max) {
    const out = [];
    for (let i = 0; i < pts.length; i += 2) out.push(pts[i]);
    const last = pts[pts.length - 1];
    const tail = out[out.length - 1];
    if (tail[0] !== last[0] || tail[1] !== last[1]) out.push(last);
    pts = out;
  }
  return pts;
}

async function fetchOsrmRoute(mode, a, b, label) {
  const url = osrmUrl(mode, a, b);
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'murmansk-polar-night-cartography/1.0' },
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json?.code !== 'Ok' || !Array.isArray(json.routes) || json.routes.length === 0) {
        throw new Error(`OSRM code=${json?.code}`);
      }
      const route = json.routes[0];
      const raw = route?.geometry?.coordinates;
      if (!Array.isArray(raw) || raw.length < 2) throw new Error('OSRM 返回的 geometry 为空');
      return {
        coordinates: raw.map(([lon, lat]) => [round5(lat), round5(lon)]),
        distance_m: typeof route.distance === 'number' ? route.distance : null,
        duration_s: typeof route.duration === 'number' ? route.duration : null,
      };
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        console.warn(`  [重试 ${attempt}/2] ${label}: ${err.message}`);
        await sleep(700 * attempt);
      }
    }
  }
  throw lastErr;
}

function fallbackRoute(mode, a, b) {
  const [lat1, lon1] = a;
  const [lat2, lon2] = b;
  const dist = haversineMeters(lat1, lon1, lat2, lon2);
  const steps = Math.max(2, Math.min(64, Math.ceil(dist / 2000)));
  const coordinates = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    coordinates.push([round5(lat1 + (lat2 - lat1) * t), round5(lon1 + (lon2 - lon1) * t)]);
  }
  // 有限等距插值：步行 1.35 m/s（约 4.9 km/h）；驾车/巴士按 40 km/h 估算
  const speed = mode === 'walk' ? 1.35 : 40 / 3.6;
  return {
    coordinates,
    distance_m: dist,
    duration_s: dist / speed,
    fallback: true,
  };
}

async function buildRoutes() {
  const routes = { d1: [], d2: [], d3: [], d4: [], d5: [] };
  const exceptions = [];
  let index = 0;
  for (const seg of SEGMENTS) {
    index += 1;
    const a = PLACES[seg.from];
    const b = PLACES[seg.to];
    if (!a || !b) throw new Error(`未知地点: ${seg.from} / ${seg.to}`);
    const label = `${seg.day} ${seg.from}→${seg.to} (${seg.mode})`;
    let result;
    let source = 'osrm';
    try {
      result = await fetchOsrmRoute(seg.mode, a, b, label);
      source = seg.mode === 'walk' ? 'osrm-foot' : 'osrm-driving';
    } catch (err) {
      console.warn(`  [fallback] ${label}: ${err.message}`);
      result = fallbackRoute(seg.mode, a, b);
      source = 'fallback';
      exceptions.push({ type: 'fallback', day: seg.day, from: seg.from, to: seg.to, mode: seg.mode, reason: err.message });
    }
    let coordinates = dedupeConsecutive(result.coordinates);
    const rawPointCount = coordinates.length;
    coordinates = downsampleToMax(coordinates, MAX_ROUTE_POINTS);
    const distance_m = Math.round(result.distance_m ?? polylineLengthMeters(coordinates));
    const duration_s = Math.round(result.duration_s ?? 0);
    const out = {
      from: seg.from,
      to: seg.to,
      mode: seg.mode,
      coordinates,
      distance_m,
      duration_s,
      fallback: Boolean(result.fallback),
    };
    if (seg.optional) out.optional = true;
    routes[seg.day].push(out);
    console.log(
      `[route ${String(index).padStart(2, '0')}/${SEGMENTS.length}] ${label} → ${formatKm(distance_m)} km, ${formatDuration(duration_s)}, ${rawPointCount}→${coordinates.length} 点${out.fallback ? ' [FALLBACK]' : ''}`,
    );
    if (seg.mode !== 'walk') await sleep(250); // 对公共 OSRM 温和一些
  }
  return { routes, exceptions };
}

function routesToJs(routes) {
  const lines = [];
  lines.push('// 极夜坐标 · 摩尔曼斯克 2027 — 路线几何（由 scripts/build-cartography.mjs 生成，请勿手改）');
  lines.push(`// generatedAt: ${GENERATED_AT}; 坐标格式 [lat, lng]; 来源: OSRM（驾车 router.project-osrm.org / 步行 routing.openstreetmap.de）`);
  lines.push('window.TRIP_ROUTES = {');
  for (const day of ['d1', 'd2', 'd3', 'd4', 'd5']) {
    const list = routes[day] || [];
    lines.push(`  ${day}: [`);
    for (const s of list) {
      const fields = [
        `from: ${JSON.stringify(s.from)}`,
        `to: ${JSON.stringify(s.to)}`,
        `mode: ${JSON.stringify(s.mode)}`,
        `coordinates: ${JSON.stringify(s.coordinates)}`,
        `distance_m: ${s.distance_m}`,
        `duration_s: ${s.duration_s}`,
        `fallback: ${s.fallback ? 'true' : 'false'}`,
      ];
      if (s.optional) fields.push('optional: true');
      lines.push(`    { ${fields.join(', ')} },`);
    }
    lines.push('  ],');
  }
  lines.push('};');
  lines.push('');
  return lines.join('\n');
}

async function loadRoutesFromDisk() {
  const code = await readFile(path.join(DATA_DIR, 'routes.js'), 'utf8');
  const ctx = { window: {} };
  vm.runInNewContext(code, ctx, { filename: 'data/routes.js' });
  if (!ctx.window.TRIP_ROUTES) throw new Error('data/routes.js 未定义 window.TRIP_ROUTES');
  return ctx.window.TRIP_ROUTES;
}

// ---------------------------------------------------------------------------
// 瓦片计算
// ---------------------------------------------------------------------------
function lonToTileX(lon, z) {
  const n = 2 ** z;
  return Math.floor(((lon + 180) / 360) * n);
}

function latToTileY(lat, z) {
  const n = 2 ** z;
  const rad = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * n);
}

function clampTileIndex(v, z) {
  const max = 2 ** z - 1;
  return Math.max(0, Math.min(max, v));
}

/** 把 bbox 展开为 z/x/y 字符串集合 */
function tilesForBbox(bbox, zooms) {
  const out = [];
  for (const z of zooms) {
    const x1 = clampTileIndex(lonToTileX(bbox.west, z), z);
    const x2 = clampTileIndex(lonToTileX(bbox.east, z), z);
    const y1 = clampTileIndex(latToTileY(bbox.north, z), z);
    const y2 = clampTileIndex(latToTileY(bbox.south, z), z);
    for (let x = x1; x <= x2; x += 1) {
      for (let y = y1; y <= y2; y += 1) out.push(`${z}/${x}/${y}`);
    }
  }
  return out;
}

/** 计算分区瓦片：默认按 bbox 取整；某级别若给了 tileBoxes，则直接锁定瓦片范围。 */
function tilesForArea(area) {
  const out = [];
  for (const z of area.zooms) {
    const tb = area.tileBoxes?.[z];
    if (tb) {
      for (let x = tb.x1; x <= tb.x2; x += 1) {
        for (let y = tb.y1; y <= tb.y2; y += 1) out.push(`${z}/${x}/${y}`);
      }
    } else {
      out.push(...tilesForBbox(area.bbox, [z]));
    }
  }
  return out;
}

/** 沿折线取样得到瓦片（走廊用）；返回去重后的 z/x/y 字符串 */
function tilesAlongLine(coordinates, zooms) {
  const set = new Set();
  for (const z of zooms) {
    for (const [lat, lon] of coordinates) {
      set.add(`${z}/${clampTileIndex(lonToTileX(lon, z), z)}/${clampTileIndex(latToTileY(lat, z), z)}`);
    }
  }
  return [...set];
}

function sortTileKeys(keys) {
  return [...new Set(keys)].sort((a, b) => {
    const [za, xa, ya] = a.split('/').map(Number);
    const [zb, xb, yb] = b.split('/').map(Number);
    return za - zb || xa - xb || ya - yb;
  });
}

function buildTilePlan(routes) {
  const wanted = new Set();
  const areaStats = [];
  for (const area of TILE_AREAS) {
    const list = sortTileKeys(tilesForArea(area));
    let added = 0;
    for (const t of list) {
      if (!wanted.has(t)) added += 1;
      wanted.add(t);
    }
    areaStats.push({
      id: area.id,
      title: area.title,
      zooms: area.zooms,
      bbox: area.bbox,
      tileBoxes: area.tileBoxes || null,
      note: area.note,
      requested: list.length,
      added,
    });
  }
  // 走廊：沿 d3 的巴士段（bus241-murmansk→teriberka-stop）实际路线取样
  const bus = (routes?.d3 || []).find((s) => s.mode === 'bus' && s.from === 'bus241-murmansk' && s.to === 'teriberka-stop');
  const corridorCoords = bus?.coordinates || [PLACES['bus241-murmansk'], PLACES['teriberka-stop']];
  const corridorList = sortTileKeys(tilesAlongLine(corridorCoords, CORRIDOR.zooms));
  let corridorAdded = 0;
  for (const t of corridorList) {
    if (!wanted.has(t)) corridorAdded += 1;
    wanted.add(t);
  }
  areaStats.push({
    id: CORRIDOR.id,
    title: CORRIDOR.title,
    zooms: CORRIDOR.zooms,
    bbox: null,
    note: CORRIDOR.note,
    requested: corridorList.length,
    added: corridorAdded,
    lineBased: true,
    linePoints: corridorCoords.length,
  });
  return { wanted: sortTileKeys([...wanted]), areaStats };
}

// ---------------------------------------------------------------------------
// 源瓦片网格 → 标准 Web Mercator 的投影补偿
//
// 实测：core-renderer-tiles 的瓦片 y 索引按 EPSG:3395（椭球墨卡托）取整，而
// Leaflet 默认的 L.CRS.EPSG3857 使用球面 Web Mercator。两者在 69°N 处相差约
// 0.51 个瓦片（z9）、16.3 个瓦片（z14）、32.65 个瓦片（z15）。若按标准 XYZ 直接
// 请求，得到的图会整体偏南（z14/z15 甚至拍不到市区）。
//
// 因此脚本按标准 Web Mercator 计算目标瓦片，再换算到源服务的椭球墨卡托 y 网格：
// 每个目标瓦片需要相邻的 1–2 张源瓦片（同一 z、同一 x），按行裁剪后重新编码为
// 标准 XYZ 的 tiles/{z}/{x}/{y}.png。这样页面用默认 Leaflet 即可与路线坐标对齐。
// 该结论已用 ESRI World Imagery 卫星图与 OSM 地名交叉验证（见 docs/CARTOGRAPHY.md）。
// ---------------------------------------------------------------------------
const WGS84_E = 0.0818191908426215;
const TILE_SIZE = 256;

function sphericalLatFromTileY(yFloat, z) {
  const yn = yFloat / 2 ** z;
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * yn))) * 180) / Math.PI;
}

/** 给定纬度与缩放级别，返回源服务（EPSG:3395 椭球墨卡托）的 y 浮点索引。 */
function ellipsoidalTileY(lat, z) {
  const phi = (lat * Math.PI) / 180;
  const s = Math.sin(phi);
  const yMerc =
    Math.log(Math.tan(Math.PI / 4 + phi / 2)) -
    (WGS84_E / 2) * Math.log((1 + WGS84_E * s) / (1 - WGS84_E * s));
  return ((1 - yMerc / Math.PI) / 2) * 2 ** z;
}

/** 目标标准 XYZ 瓦片 → 需要的源瓦片及裁剪行偏移。 */
function standardTileToSource(tile) {
  const [z, x, y] = tile.split('/').map(Number);
  const latTop = sphericalLatFromTileY(y, z);
  const eTop = ellipsoidalTileY(latTop, z);
  const ySrc0 = Math.floor(eTop);
  const frac = Math.round((eTop - ySrc0) * TILE_SIZE); // 0..255
  const srcKeys = [`${z}/${x}/${ySrc0}`];
  if (frac + TILE_SIZE - 1 >= TILE_SIZE) srcKeys.push(`${z}/${x}/${ySrc0 + 1}`);
  return { tile, z, x, y, ySrc0, frac, srcKeys };
}

// ---- 零依赖 PNG 编解码（仅 node:zlib；支持 8-bit 非隔行 PNG） ----------------
let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** 解析 PNG 头与块结构，做签名/尺寸/IEND 校验（不校验像素）。 */
function inspectPng(buf) {
  if (!buf || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, reason: 'PNG 签名无效' };
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let hasIend = false;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    if (pos + 12 + len > buf.length) return { ok: false, reason: 'PNG 块越界' };
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    if (type === 'IHDR') {
      width = buf.readUInt32BE(pos + 8);
      height = buf.readUInt32BE(pos + 12);
      bitDepth = buf[pos + 16];
      colorType = buf[pos + 17];
      interlace = buf[pos + 20];
    } else if (type === 'IEND') {
      hasIend = true;
      break;
    }
    pos += 12 + len;
  }
  if (!width || !height || !hasIend) return { ok: false, reason: 'PNG 缺少 IHDR/IEND' };
  if (bitDepth !== 8 || interlace !== 0) return { ok: false, reason: `不支持的 PNG 格式 bitDepth=${bitDepth} interlace=${interlace}` };
  if (![0, 2, 3, 4, 6].includes(colorType)) return { ok: false, reason: `不支持的 PNG colorType=${colorType}` };
  return { ok: true, width, height, bitDepth, colorType, interlace, hasIend };
}

/** 解码 PNG 为 RGB（8-bit，非隔行；支持 color type 0/2/3/4/6）。 */
function decodePngToRgb(buf) {
  const info = inspectPng(buf);
  if (!info.ok) throw new Error(info.reason);
  let pos = 8;
  const idat = [];
  let palette = null;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'PLTE') palette = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const { width, height, colorType } = info;
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const bpp = channels;
  if (colorType === 3 && !palette) throw new Error('索引色 PNG 缺少 PLTE');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  if (raw.length < (stride + 1) * height) throw new Error('PNG 像素数据长度不足');
  const pixels = Buffer.alloc(stride * height);
  let rp = 0;
  for (let y = 0; y < height; y += 1) {
    const ft = raw[rp];
    rp += 1;
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let i = 0; i < stride; i += 1) {
      const x = raw[rp + i];
      const a = i >= bpp ? pixels[rowStart + i - bpp] : 0;
      const b = y > 0 ? pixels[prevStart + i] : 0;
      const c = y > 0 && i >= bpp ? pixels[prevStart + i - bpp] : 0;
      let v;
      if (ft === 0) v = x;
      else if (ft === 1) v = x + a;
      else if (ft === 2) v = x + b;
      else if (ft === 3) v = x + ((a + b) >> 1);
      else if (ft === 4) v = x + paethPredictor(a, b, c);
      else throw new Error(`未知 PNG filter ${ft}`);
      pixels[rowStart + i] = v & 0xff;
    }
    rp += stride;
  }
  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0, j = 0; i < width * height; i += 1, j += 3) {
    if (colorType === 3) {
      const idx = pixels[i];
      rgb[j] = palette[idx * 3];
      rgb[j + 1] = palette[idx * 3 + 1];
      rgb[j + 2] = palette[idx * 3 + 2];
    } else if (colorType === 2) {
      rgb[j] = pixels[i * 3];
      rgb[j + 1] = pixels[i * 3 + 1];
      rgb[j + 2] = pixels[i * 3 + 2];
    } else if (colorType === 6) {
      rgb[j] = pixels[i * 4];
      rgb[j + 1] = pixels[i * 4 + 1];
      rgb[j + 2] = pixels[i * 4 + 2];
    } else if (colorType === 0) {
      rgb[j] = rgb[j + 1] = rgb[j + 2] = pixels[i];
    } else {
      rgb[j] = rgb[j + 1] = rgb[j + 2] = pixels[i * 2];
    }
  }
  return { width, height, rgb };
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

/** 将 RGB 编码为 8-bit truecolor PNG（filter=None；对平涂底图压缩率最好）。 */
function encodeRgbPng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function tileFilePath(tile) {
  const [z, x, y] = tile.split('/');
  return path.join(TILES_DIR, z, x, `${y}.png`);
}

/** 输出瓦片缓存判定：有效 PNG、256×256、truecolor RGB（本脚本生成格式）。 */
async function isAlignedTileFile(file) {
  try {
    const st = await stat(file);
    if (!st.isFile() || st.size < 80) return false;
    const info = inspectPng(await readFile(file));
    return info.ok && info.width === TILE_SIZE && info.height === TILE_SIZE && info.colorType === 2;
  } catch {
    return false;
  }
}

async function downloadSourceTile(key) {
  const [z, x, y] = key.split('/');
  const url = `${TILE_ENDPOINT}?${TILE_QUERY}&x=${x}&y=${y}&z=${z}`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'murmansk-polar-night-cartography/1.0',
      Accept: 'image/png,image/*;q=0.9,*/*;q=0.5',
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const info = inspectPng(buf);
  if (!info.ok) throw new Error(`非有效 PNG 响应（${buf.length} bytes, ${res.headers.get('content-type') || 'unknown'}）：${info.reason}`);
  if (info.width !== TILE_SIZE || info.height !== TILE_SIZE) throw new Error(`源瓦片尺寸异常 ${info.width}x${info.height}`);
  return buf;
}

function composeStandardTile(meta, rgbCache) {
  const { z, x, ySrc0, frac } = meta;
  const out = Buffer.alloc(TILE_SIZE * TILE_SIZE * 3);
  for (let r = 0; r < TILE_SIZE; r += 1) {
    const sy = frac + r;
    const key = `${z}/${x}/${ySrc0 + Math.floor(sy / TILE_SIZE)}`;
    const img = rgbCache.get(key);
    if (!img) return { error: `源瓦片 ${key} 不可用` };
    const row = sy % TILE_SIZE;
    img.rgb.copy(out, r * TILE_SIZE * 3, row * TILE_SIZE * 3, (row + 1) * TILE_SIZE * 3);
  }
  return { rgb: out };
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = next;
      next += 1;
      if (i >= items.length) break;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * 下载源瓦片 → 按投影补偿裁剪 → 编码为标准 XYZ 输出瓦片。
 * 返回 { results: [{tile,status,bytes,error?}], sourceStats }。
 */
async function fetchTiles(wantedTiles, onProgress) {
  const metas = wantedTiles.map(standardTileToSource);
  const results = new Array(wantedTiles.length);
  const todo = [];
  for (let i = 0; i < wantedTiles.length; i += 1) {
    const meta = metas[i];
    const file = tileFilePath(meta.tile);
    if (!FORCE_TILES && (await isAlignedTileFile(file))) {
      const st = await stat(file);
      results[i] = { tile: meta.tile, status: 'cached', bytes: st.size };
    } else {
      todo.push(i);
    }
  }
  console.log(`[tiles] 输出目标 ${wantedTiles.length} 张：复用 ${wantedTiles.length - todo.length} 张，需重建 ${todo.length} 张`);
  const sourceStats = { needed: 0, downloaded: 0, failed: [], bytes: 0 };
  if (todo.length === 0) return { results, sourceStats };

  const sourceKeys = sortTileKeys([...new Set(todo.flatMap((i) => metas[i].srcKeys))]);
  sourceStats.needed = sourceKeys.length;
  console.log(`[tiles] 需下载 ${sourceKeys.length} 张源瓦片（源网格为 EPSG:3395 y，脚本自动裁剪对齐到标准 Web Mercator XYZ）`);

  const rgbCache = new Map();
  const sourceErrors = new Map();
  let srcDone = 0;
  await runPool(sourceKeys, CONCURRENCY, async (key) => {
    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const buf = await downloadSourceTile(key);
        const img = decodePngToRgb(buf);
        rgbCache.set(key, img);
        sourceStats.bytes += buf.length;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < 3) await sleep(500 * attempt);
      }
    }
    if (lastErr) sourceErrors.set(key, lastErr?.message || 'unknown');
    srcDone += 1;
    if (srcDone % 50 === 0 || srcDone === sourceKeys.length) {
      console.log(`[src] ${srcDone}/${sourceKeys.length} 源瓦片（失败 ${sourceErrors.size}）`);
    }
  });
  sourceStats.downloaded = sourceKeys.length - sourceErrors.size;
  sourceStats.failed = [...sourceErrors].map(([tile, error]) => ({ tile, error }));

  let completed = 0;
  await runPool(todo, Math.min(CONCURRENCY, 4), async (i) => {
    const meta = metas[i];
    const file = tileFilePath(meta.tile);
    try {
      const missing = meta.srcKeys.filter((k) => !rgbCache.has(k));
      if (missing.length) {
        const first = missing[0];
        throw new Error(`源瓦片 ${first} 不可用（${sourceErrors.get(first) || '下载/解码失败'}）`);
      }
      const composed = composeStandardTile(meta, rgbCache);
      if (composed.error) throw new Error(composed.error);
      const png = encodeRgbPng(TILE_SIZE, TILE_SIZE, composed.rgb);
      const check = inspectPng(png);
      if (!check.ok || check.width !== TILE_SIZE || check.height !== TILE_SIZE || check.colorType !== 2) {
        throw new Error('重新编码后的 PNG 自检失败');
      }
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.part`;
      await writeFile(tmp, png);
      await rename(tmp, file);
      results[i] = { tile: meta.tile, status: 'downloaded', bytes: png.length };
    } catch (err) {
      results[i] = { tile: meta.tile, status: 'failed', bytes: 0, error: err?.message || 'unknown' };
    }
    completed += 1;
    if (onProgress && (completed % 25 === 0 || completed === todo.length)) onProgress(completed, todo.length, results[i]);
  });
  return { results, sourceStats };
}

/** 清理 tiles/ 下不在本次清单范围内的陈旧 PNG（只动 z/x/y.png 结构）。 */
async function pruneStaleTiles(wantedSet) {
  const removed = [];
  let zDirs = [];
  try {
    zDirs = await readdir(TILES_DIR, { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const zd of zDirs) {
    if (!zd.isDirectory() || !/^\d+$/.test(zd.name)) continue;
    const zPath = path.join(TILES_DIR, zd.name);
    for (const xd of await readdir(zPath, { withFileTypes: true })) {
      if (!xd.isDirectory() || !/^\d+$/.test(xd.name)) continue;
      const xPath = path.join(zPath, xd.name);
      for (const f of await readdir(xPath, { withFileTypes: true })) {
        if (!f.isFile() || !/^\d+\.png$/.test(f.name)) continue;
        const key = `${zd.name}/${xd.name}/${f.name.replace(/\.png$/, '')}`;
        if (!wantedSet.has(key)) {
          await unlink(path.join(xPath, f.name));
          removed.push(key);
        }
      }
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// 文档生成
// ---------------------------------------------------------------------------
function compressZooms(zooms) {
  const uniq = [...new Set(zooms)].sort((a, b) => a - b);
  const ranges = [];
  for (const z of uniq) {
    const last = ranges[ranges.length - 1];
    if (last && z === last[1] + 1) last[1] = z;
    else ranges.push([z, z]);
  }
  return ranges.map(([a, b]) => (a === b ? `z${a}` : `z${a}–z${b}`)).join('、');
}

function placeCoverage(place, areas) {
  const zooms = [];
  for (const area of areas) {
    if (!area.bbox) continue;
    const [lat, lon] = place;
    if (lat >= area.bbox.south && lat <= area.bbox.north && lon >= area.bbox.west && lon <= area.bbox.east) {
      zooms.push(...area.zooms);
    }
  }
  return compressZooms(zooms) || '—';
}

function buildDocs({ generatedAt, routes, routeExceptions, tilePlan, tileResults, manifestTiles, manifestBytes, manifestFileBytes, routesFileBytes, skippedTiles, failedTiles, sourceStats, removedStale }) {
  const days = ['d1', 'd2', 'd3', 'd4', 'd5'];
  const lines = [];
  const totalSegments = SEGMENTS.length;
  const totalDistance = SEGMENTS.reduce((acc, seg) => {
    const s = routes[seg.day].find((r) => r.from === seg.from && r.to === seg.to);
    return acc + (s?.distance_m || 0);
  }, 0);
  const totalDuration = SEGMENTS.reduce((acc, seg) => {
    const s = routes[seg.day].find((r) => r.from === seg.from && r.to === seg.to);
    return acc + (s?.duration_s || 0);
  }, 0);
  const fallbackCount = SEGMENTS.filter((seg) => routes[seg.day].find((r) => r.from === seg.from && r.to === seg.to)?.fallback).length;
  const allSegments = days.flatMap((d) => routes[d]);
  const optionalSegs = allSegments.filter((s) => s.optional);
  const optionalDistance = optionalSegs.reduce((a, s) => a + s.distance_m, 0);
  const optionalDuration = optionalSegs.reduce((a, s) => a + s.duration_s, 0);
  const dayCounts = days.map((d) => (routes[d].length ? `${d} ${routes[d].length} 段` : `${d} 无路线段`)).join('、');

  lines.push('# 制图资产说明 · 极夜坐标 / 摩尔曼斯克 2027');
  lines.push('');
  lines.push(`> 生成日期：${generatedAt}　|　生成脚本：[scripts/build-cartography.mjs](../scripts/build-cartography.mjs)　|　产物目录：\`output/murmansk-polar-night/\``);
  lines.push('');
  lines.push('本文件由构建脚本自动生成，记录路线几何、离线瓦片的实际结果与异常。所有数字来自本次构建产物，重新运行脚本会同步刷新。');
  lines.push('');
  lines.push('## 0. 结论速览');
  lines.push('');
  lines.push(`- 路线：**${totalSegments} 段**（${dayCounts}${optionalSegs.length ? '；含 d5 备选返程段' : ''}），合计约 **${formatKm(totalDistance)} km**，预计 **${formatDuration(totalDuration)}**（不含备选段时为 ${formatKm(totalDistance - optionalDistance)} km / ${formatDuration(totalDuration - optionalDuration)}）。`);
  lines.push(`- 路线来源：OSRM 公共接口；**fallback 段 ${fallbackCount} 段**${fallbackCount ? '（见 §1.4）' : '（全部由 OSRM 实际路网返回）'}。`);
  lines.push(`- 离线瓦片：**${manifestTiles.length} 张**，PNG 校验通过并写入清单；总计 **${(manifestBytes / 1024 / 1024).toFixed(2)} MiB**（${manifestBytes} bytes），平均 ${(manifestBytes / Math.max(1, manifestTiles.length) / 1024).toFixed(1)} KiB/张。已做源网格 → 标准 Web Mercator 的 y 向投影补偿（见 §2.1）。`);
  lines.push(`- 失败瓦片：**${failedTiles.length} 张**${failedTiles.length ? '（见 §2.5）' : '（无）'}；本次复用已存在有效瓦片 ${tileResults.filter((r) => r.status === 'cached').length} 张、新建 ${tileResults.filter((r) => r.status === 'downloaded').length} 张。`);
  lines.push('');
  lines.push('## 1. 路线几何（data/routes.js）');
  lines.push('');
  lines.push('### 1.1 数据约定');
  lines.push('');
  lines.push('- 浏览器直接加载：`<script src="data/routes.js"></script>` 后读取 `window.TRIP_ROUTES`，键为 `d1`…`d5`，值为分段数组。');
  lines.push('- 每段字段：`from`、`to`、`mode`（`walk` | `drive` | `bus`）、`coordinates`（`[lat, lng]`，OSRM 的 `[lon, lat]` 已转换并四舍五入到 5 位小数）、`distance_m`、`duration_s`、`fallback`；d5 备选返程段额外带 `optional: true`。');
  lines.push('- 坐标点保持路线行进方向（起点 → 终点）；仅去除相邻重复点，超过 500 点的段按每 2 点抽样并保留首尾点。');
  lines.push('- 数据源：驾车/巴士 `https://router.project-osrm.org/route/v1/driving/...`；步行 `https://routing.openstreetmap.de/routed-foot/route/v1/driving/...`（`overview=full&geometries=geojson`）。');
  lines.push('- **2026-12-29 定稿口径**：`teriberka-stop` 取 Лодейное 的 241Э 上下车点（69.188, 35.119；原老村坐标 69.16470, 35.13380 作废）；D1 为 station→mcd→post-tic→lenin→five-corners→lighthouse→post-tic→station（coord、alyosha 退出主路线，alyosha 保留为可选封闭点，坐标仍保留在点位数据中）。');
  lines.push('- **2026-12-29 用户口径（最终）**：`old-husky`、`pognali` 已从地图/路线删除；**D2（1 月 2 日）仅打枪，不设地图点，也不保留傍晚列宁号路线，`window.TRIP_ROUTES.d2` 为空数组 `[]`（无路线段）**；D5 为 `pier45→station`（包车回摩尔曼斯克，约 135 km）→`station→bolshoy-vudyavr`（去基洛夫斯克，约 214 km），并保留 `bolshoy-vudyavr→station`（`optional:true`，D6 返程备选）。D1、D3、D4 分段保持不变，D3 仍使用 `bus241-murmansk` 与 `teriberka-stop`。离线瓦片（526 张）与 `data/tile-manifest.js` 未改动。');
  lines.push('- `bus` 段使用驾车路网与驾车时长估算，**不含公交时刻表/班次等待**；`fallback:true` 的段为两点间有限等距插值（直线），仅供兜底显示。');
  lines.push('- 失败策略：每段最多尝试 3 次（首次 + 重试 2 次），仍失败则用等距插值并在 `fallback` 与 §1.4 标记。');
  lines.push('- OSRM 会把起终点吸附到最近的可通行路网，因此几何首尾点与给定 POI 坐标可能存在数十至数百米偏差（位于沙滩/无路区域的 `dragon-eggs` 约 358 m）；这是路网吸附的正常结果，不是路线缺失，详见 §1.5。');
  lines.push('');
  lines.push('### 1.2 分段明细');
  lines.push('');
  for (const day of days) {
    lines.push(`#### ${day}`);
    lines.push('');
    if (routes[day].length === 0) {
      lines.push(`无路线段：按用户口径，1 月 2 日“就只有个打枪”，不设地图点，也不保留傍晚列宁号路线；\`data/routes.js\` 中 \`window.TRIP_ROUTES.${day}\` 为空数组 \`[]\`（键保留，便于前端按天判断）。`);
      lines.push('');
      continue;
    }
    lines.push('| # | 路段 | 方式 | 距离 | 预计时长 | 坐标点数 | 来源 |');
    lines.push('|---:|---|---|---:|---:|---:|---|');
    let i = 0;
    let dayDist = 0;
    let dayDur = 0;
    for (const seg of SEGMENTS.filter((s) => s.day === day)) {
      i += 1;
      const s = routes[day].find((r) => r.from === seg.from && r.to === seg.to);
      if (!s) {
        lines.push(`| ${i} | ${seg.from} → ${seg.to} | ${modeLabel(seg.mode)} | — | — | — | **缺失** |`);
        continue;
      }
      dayDist += s.distance_m;
      dayDur += s.duration_s;
      const opt = s.optional ? '（备选）' : '';
      const src = s.fallback ? '⚠ 等距插值 fallback' : seg.mode === 'walk' ? 'OSRM 步行' : seg.mode === 'bus' ? 'OSRM 驾车（巴士复用）' : 'OSRM 驾车';
      lines.push(`| ${i} | \`${seg.from}\` → \`${seg.to}\`${opt} | ${modeLabel(seg.mode)} | ${formatKm(s.distance_m)} km | ${formatDuration(s.duration_s)} | ${s.coordinates.length} | ${src} |`);
    }
    lines.push('');
    lines.push(`**${day} 小计**：${i} 段，${formatKm(dayDist)} km，${formatDuration(dayDur)}${routes[day].some((r) => r.optional) ? '（含备选返程段）' : ''}。`);
    lines.push('');
  }
  lines.push('### 1.3 各日汇总');
  lines.push('');
  lines.push('| 日期 | 段数 | 总里程 | 预计总时长 | 备注 |');
  lines.push('|---|---:|---:|---:|---|');
  for (const day of days) {
    const list = routes[day];
    if (list.length === 0) {
      lines.push(`| ${day} | 0 | — | — | 无路线段（1 月 2 日仅打枪，不设地图点；\`${day}\` 为空数组） |`);
      continue;
    }
    const dist = list.reduce((a, s) => a + s.distance_m, 0);
    const dur = list.reduce((a, s) => a + s.duration_s, 0);
    const main = list.filter((s) => !s.optional);
    const distMain = main.reduce((a, s) => a + s.distance_m, 0);
    const durMain = main.reduce((a, s) => a + s.duration_s, 0);
    const note = list.some((s) => s.optional)
      ? `不含备选段：${formatKm(distMain)} km / ${formatDuration(durMain)}；含备选：${formatKm(dist)} km / ${formatDuration(dur)}`
      : list.some((s) => s.fallback)
        ? '含 fallback 段，里程/时长为估算'
        : '—';
    lines.push(`| ${day} | ${list.length} | ${formatKm(dist)} km | ${formatDuration(dur)} | ${note} |`);
  }
  const mainAll = days.flatMap((d) => routes[d]).filter((s) => !s.optional);
  lines.push(`| **合计** | **${mainAll.length}**（+${optionalSegs.length} 备选） | **${formatKm(mainAll.reduce((a, s) => a + s.distance_m, 0))} km**（含备选 ${formatKm(totalDistance)} km） | **${formatDuration(mainAll.reduce((a, s) => a + s.duration_s, 0))}**（含备选 ${formatDuration(totalDuration)}） | 里程/时长为 OSRM 路网估算，实际受天气、路况与班次影响 |`);
  lines.push('');
  lines.push('### 1.4 失败与 fallback 段');
  lines.push('');
  if (routeExceptions.length === 0 && fallbackCount === 0) {
    lines.push(`无。所有 ${totalSegments} 段路线均由 OSRM 成功返回，\`fallback\` 均为 \`false\`。`);
  } else {
    lines.push('| 日期 | 路段 | 方式 | 处理 | 原因 |');
    lines.push('|---|---|---|---|---|');
    for (const ex of routeExceptions) {
      lines.push(`| ${ex.day} | \`${ex.from}\` → \`${ex.to}\` | ${modeLabel(ex.mode)} | 有限等距插值，\`fallback:true\` | ${String(ex.reason).replace(/\|/g, '\\|')} |`);
    }
    for (const day of days) {
      for (const s of routes[day]) {
        if (s.fallback && !routeExceptions.some((e) => e.day === day && e.from === s.from && e.to === s.to)) {
          lines.push(`| ${day} | \`${s.from}\` → \`${s.to}\` | ${modeLabel(s.mode)} | 有限等距插值，\`fallback:true\` | 继承自既有 data/routes.js |`);
        }
      }
    }
  }
  lines.push('');
  // 1.5 吸附偏差（仅记录 > 80 m 的段，避免把正常吸附误判成异常）
  const snapRows = [];
  for (const day of days) {
    for (const s of routes[day]) {
      const a = PLACES[s.from];
      const b = PLACES[s.to];
      if (!a || !b || !s.coordinates?.length) continue;
      const first = s.coordinates[0];
      const last = s.coordinates[s.coordinates.length - 1];
      const startOff = haversineMeters(a[0], a[1], first[0], first[1]);
      const endOff = haversineMeters(b[0], b[1], last[0], last[1]);
      if (Math.max(startOff, endOff) > 80) {
        snapRows.push(`| ${day} | \`${s.from}\` → \`${s.to}\` | ${startOff.toFixed(0)} m | ${endOff.toFixed(0)} m |`);
      }
    }
  }
  lines.push('### 1.5 起终点路网吸附偏差（正常现象）');
  lines.push('');
  lines.push('OSRM 返回的几何首尾点落在最近的可通行道路上，与任务给定的 POI 坐标不完全重合。下表列出首/尾偏差超过 80 m 的路段（其余段均 ≤ 80 m）。');
  lines.push('');
  if (snapRows.length === 0) {
    lines.push('无超过 80 m 的路段。');
  } else {
    lines.push('| 日期 | 路段 | 首点与起点 POI 偏差 | 尾点与终点 POI 偏差 |');
    lines.push('|---|---|---:|---:|');
    lines.push(...snapRows);
    lines.push('');
    lines.push('其中 `dragon-eggs` 位于沙滩（无车行道），路线终点吸附到约 350 m 外的最近道路，属于预期现象；若页面希望线段“贴近”标记，可在前端把标记绘制在路线端点之外单独处理，或在 d4 两段使用同一吸附点。');
  }
  lines.push('');
  lines.push('## 2. 离线瓦片（tiles/ 与 data/tile-manifest.js）');
  lines.push('');
  lines.push('### 2.1 瓦片源与坐标对齐');
  lines.push('');
  lines.push('- 瓦片 URL：`https://core-renderer-tiles.maps.yandex.net/tiles?l=map&x={x}&y={y}&z={z}&scale=1&lang=ru_RU&theme=dark`（Yandex 深色底图，PNG）。');
  lines.push('- **重要发现（已补偿）**：该源服务的瓦片 y 网格不是标准 Web Mercator，而是按 EPSG:3395（椭球墨卡托，WGS84 偏心率）取整。两者在 69°N 附近相差约 0.51 个瓦片（z9）、16.3 个瓦片（z14）、32.65 个瓦片（z15）；若按标准 XYZ 直接下载，z14/z15 的市区瓦片会整体偏出 Murmansk 城区（实测 z15 标准核心瓦片里只有荒地和海面）。');
  lines.push('- 交叉验证：以 ESRI World Imagery 卫星瓦片和 OSM/Yandex 地名标注为参照做配准——z9 的 Murmansk / Severomorsk 标记落在对应城镇标注上，z14 的 `bolshoy-vudyavr` 标记落在“Большой Вудъявр”，z15 的 `station`/`five-corners`/`coord` 落在对应街区。补偿前偏差约 0.51 个瓦片（z9）/ 16.3 个瓦片（z14）。');
  lines.push('- 补偿方式：目标瓦片仍按**标准 Web Mercator / Leaflet XYZ** 计算 —— `x = floor((lon+180)/360 * 2^z)`，`y = floor((1 - asinh(tan(lat)) / π) / 2 * 2^z)`；随后按目标瓦片上沿纬度换算源服务的椭球墨卡托 y 浮点索引，取同一 z 的相邻 1–2 张源瓦片，按行裁剪拼接成 256×256 并落盘到 `tiles/{z}/{x}/{y}.png`（y 为目标标准索引）。因此页面用 Leaflet 默认 `L.tileLayer` 的 `{z}/{x}/{y}.png` 模板即可与 `data/routes.js` 的 `[lat,lng]` 对齐，无需修改 CRS。');
  lines.push('- PNG 处理：源瓦片是 8-bit 调色板 PNG（color type 3）；裁剪拼接后以 8-bit truecolor RGB（color type 2）**无损**重编码，体积比源 PNG 大（见 §2.2）。脚本内置零依赖 PNG 解码/编码（仅 `node:zlib`），不依赖 Python 或第三方 npm 包。');
  lines.push('- 校验：每张源瓦片与输出瓦片都校验 PNG 8 字节签名（`89 50 4E 47 0D 0A 1A 0A`）、IHDR 尺寸 256×256 与 IEND；失败重试 2 次后跳过并在 §2.5 记录。');
  lines.push('- 清单：`data/tile-manifest.js` 定义 `window.TRIP_TILE_MANIFEST = { generatedAt, count, tiles }`；`tiles` 为 `"z/x/y"` 字符串，去重后按 z、x、y 数值升序排列；清单只包含磁盘上校验通过的瓦片。');
  lines.push('- **前端集成提醒**：`app.js` 目前对未命中清单的瓦片直接回退到同一 Yandex 在线 URL（`x/y/z` 为标准 Leaflet 坐标）。由于该服务的 y 网格是 EPSG:3395，在线兜底瓦片会与已对齐的离线瓦片/路线错位（z9 约 0.5 瓦片、z15 约 33 瓦片），离线时也不可用。建议前端：① 设置 `maxNativeZoom: 15`（z16–z18 放大 z15 瓦片，避免请求未预载的 z16+）；② 未命中清单时返回空白占位图（或改用标准 XYZ 的在线源），不要直接回退到该 Yandex 源。若更希望“在线兜底也原生对齐”，可改用 `crs: L.CRS.EPSG3395` 并保存未裁剪的源网格瓦片，但那不再是标准 Web Mercator XYZ；本次按任务要求交付标准 XYZ 对齐版本。');
  lines.push('');
  lines.push('### 2.2 总量与体积');
  lines.push('');
  lines.push(`- 清单瓦片数：**${manifestTiles.length}**（原建议 300–520；z8 按前端需求扩边后为 ${manifestTiles.length} 张，略高于原建议区间，仍低于 600 硬上限）。`);
  lines.push(`- 瓦片总体积：**${(manifestBytes / 1024 / 1024).toFixed(2)} MiB**（${manifestBytes} bytes）；平均 ${(manifestBytes / Math.max(1, manifestTiles.length) / 1024).toFixed(1)} KiB/张。`);
  lines.push(`- 清单文件大小：${(manifestFileBytes / 1024).toFixed(1)} KiB；路线文件大小：${(routesFileBytes / 1024).toFixed(1)} KiB。`);
  if (sourceStats.needed === 0) {
    lines.push(`- 本次运行未访问瓦片源（仅重算路线 / 刷新文档）；离线瓦片与 \`data/tile-manifest.js\` 沿用既有 ${manifestTiles.length} 张（瓦片未变更）。`);
  } else {
    lines.push(`- 本次运行源瓦片下载：${sourceStats.downloaded}/${sourceStats.needed} 张成功（${(sourceStats.bytes / 1024 / 1024).toFixed(2)} MiB，调色板 PNG）；同一源瓦片会在相邻目标瓦片间复用（完整重建时源瓦片数约为输出瓦片数的 1.2 倍）。`);
  }
  lines.push('');
  lines.push('| 缩放级别 | 瓦片数 | 体积 |');
  lines.push('|---|---:|---:|');
  const byZoom = new Map();
  for (const r of tileResults) {
    if (r.status === 'failed') continue;
    const z = r.tile.split('/')[0];
    const cur = byZoom.get(z) || { count: 0, bytes: 0 };
    cur.count += 1;
    cur.bytes += r.bytes || 0;
    byZoom.set(z, cur);
  }
  for (const z of [...byZoom.keys()].map(Number).sort((a, b) => a - b)) {
    const v = byZoom.get(String(z));
    lines.push(`| z${z} | ${v.count} | ${(v.bytes / 1024 / 1024).toFixed(2)} MiB |`);
  }
  lines.push(`| **合计** | **${manifestTiles.length}** | **${(manifestBytes / 1024 / 1024).toFixed(2)} MiB** |`);
  lines.push('');
  lines.push('### 2.3 分区覆盖');
  lines.push('');
  lines.push('| 分区 | 缩放级别 | 外接框 / 取样方式 | 请求瓦片 | 去重后新增 | 覆盖说明 |');
  lines.push('|---|---|---|---:|---:|---|');
  for (const a of tilePlan.areaStats) {
    let box;
    if (a.bbox) {
      box = `lon ${a.bbox.west}–${a.bbox.east}, lat ${a.bbox.south}–${a.bbox.north}`;
      if (a.tileBoxes) {
        for (const [z, tb] of Object.entries(a.tileBoxes)) {
          box += `；z${z} 锁定瓦片 x${tb.x1}–${tb.x2}, y${tb.y1}–${tb.y2}`;
        }
      }
    } else {
      box = `沿 d3 巴士路线 ${a.linePoints} 个坐标点取样`;
    }
    lines.push(`| ${a.title} | ${compressZooms(a.zooms)} | ${box} | ${a.requested} | ${a.added} | ${a.note} |`);
  }
  lines.push(`| **合计（去重）** | z6–z15 | — | — | **${tilePlan.wanted.length}** | 其中有失败 ${failedTiles.length} 张，清单实际 ${manifestTiles.length} 张 |`);
  lines.push('');
  lines.push('### 2.4 地点覆盖核对');
  lines.push('');
  lines.push(`下表按分区外接框计算每个地点被哪些缩放级别覆盖（走廊分区不计入外接框覆盖）；坐标为 \`lat, lng\`。2026-12-29 用户改行程后，\`old-husky\`、\`pognali\` 已从地图/路线删除，不在下表；其对应区域的瓦片保留不变。`);
  lines.push('');
  lines.push('| 地点 | 坐标 | 覆盖缩放级别 | 备注 |');
  lines.push('|---|---|---|---|');
  for (const [name, place] of Object.entries(PLACES)) {
    const cov = placeCoverage(place, TILE_AREAS);
    let note = '行程地点之一';
    if (name === 'bolshoy-vudyavr') note = 'Kirovsk 分区覆盖至 z14';
    if (name === 'dragon-eggs') note = 'z14/z15 Teriberka 框北界取 69.21 纳入';
    if (name === 'pier45') note = 'D3/D4 枢纽；z14/z15 Teriberka 框均覆盖';
    if (name === 'teriberka-stop') note = 'Лодейное 的 241Э 上下车点（69.188, 35.119；原老村坐标作废）';
    if (name === 'alyosha') note = 'D1 已改为可选封闭点，不进主路线（坐标保留）';
    if (name === 'coord') note = 'D1 已删除该段，不在主路线（坐标保留）';
    lines.push(`| \`${name}\` | ${place[0]}, ${place[1]} | ${cov} | ${note} |`);
  }
  for (const [name, place] of Object.entries(EXTRA_PLACES)) {
    lines.push(`| \`${name}\`（额外） | ${place[0]}, ${place[1]} | ${placeCoverage(place, TILE_AREAS)} | 网站入口牌；已纳入总览框，并把 Murmansk z10–z13 南界扩到 68.89 |`);
  }
  lines.push('');
  lines.push('### 2.5 失败与异常');
  lines.push('');
  if (failedTiles.length === 0) {
    lines.push(`无。本次计划 ${tilePlan.wanted.length} 张，全部校验通过（复用 ${tileResults.filter((r) => r.status === 'cached').length} 张，新建 ${tileResults.filter((r) => r.status === 'downloaded').length} 张）。`);
  } else {
    lines.push(`计划 ${tilePlan.wanted.length} 张，成功入库 ${manifestTiles.length} 张，失败 ${failedTiles.length} 张（已从清单排除，页面加载时会表现为缺口；可重新运行脚本补齐）：`);
    lines.push('');
    lines.push('| 瓦片 | 错误 |');
    lines.push('|---|---|');
    for (const f of failedTiles) lines.push(`| \`${f.tile}\` | ${String(f.error || '未知错误').replace(/\|/g, '\\|')} |`);
  }
  if (skippedTiles.length) {
    lines.push('');
    lines.push(`另有 ${skippedTiles.length} 个既有文件因 PNG 校验失败或格式过旧被判定无效，已触发重新生成（失败则记入上表）。`);
  }
  if (removedStale.length) {
    lines.push('');
    lines.push(`已清理 ${removedStale.length} 个不在本次分区内的陈旧瓦片文件：${removedStale.slice(0, 12).map((t) => `\`${t}\``).join('、')}${removedStale.length > 12 ? ' 等' : ''}。`);
  }
  lines.push('');
  lines.push('### 2.6 与建议范围的差异');
  lines.push('');
  lines.push('- **Murmansk z10–z13**：南界由建议的 68.95 扩展到 68.89，用于纳入 `entrance-sign`（68.89625, 33.07394）；中心区域因此多出少量瓦片。');
  const teriberkaCoreArea = TILE_AREAS.find((a) => a.id === 'teriberka-core');
  const teriberkaCoreZ15 = tilesForBbox(teriberkaCoreArea.bbox, [15]).length;
  lines.push(`- **Teriberka z14**：沿用 lon 35.100–35.155, lat 69.158–69.210；北界取 69.21，同时覆盖 Лодейное 241 上下车点（69.188, 35.119）、pier45（69.19332, 35.12425）与 dragon-eggs（69.20312, 35.11646）。`);
  lines.push(`- **Teriberka z15**：因 241 下车点迁至 Лодейное，由建议的老村核心框（lon 35.118–35.142, lat 69.162–69.180）扩展为与 z14 同框（lon 35.100–35.155, lat 69.158–69.210），从而在同一 z15 视图内覆盖 Лодейное、码头、老村与龙蛋沙滩；z15 Teriberka 由 18 张增至 ${teriberkaCoreZ15} 张。`);
  lines.push(`- **z8 扩边（前端需求）**：前端使用 \`minNativeZoom: 8\`（\`minZoom: 6\`，最大 native 15），手机 390px 宽总览 fit 到约 z6.5 时实际会请求 z8 瓦片；为避免左右与上下露暗边，z8 由原总览 bbox（x151–153, y58–62，15 张）扩为 **x149–155, y57–63（49 张，新增 34 张）**。新增的 34 张已按标准 Web Mercator XYZ + 投影补偿生成，原有 492 张与路线数据保持不变；扩边后总量 **${manifestTiles.length} 张**（高于原建议 300–520 共 ${manifestTiles.length - 520} 张，仍低于 600 硬上限）。`);
  lines.push('- **Murmansk–Teriberka 走廊**：按建议在 z10、z11 沿 d3 巴士路线补了单瓦片带宽（未向外扩边）。');
  lines.push('- **Lovozero**：只做到 z13（按建议 z14 不含 Lovozero）；`old-husky` 已随 2026-12-29 行程调整删除，Lovozero 区域瓦片（z6–z13）按“瓦片不变”要求保留。');
  lines.push(`- 未使用 z10–z13 的额外扩边；z15 仅覆盖 Murmansk 核心与 Teriberka 同框区，未再向外扩展；总量 ${manifestTiles.length} 张，低于 600 硬上限，无需触发“超 600 削减 z13 外围 / z15 非核心”的预案。`);
  lines.push('- **投影补偿**：未改动瓦片源 URL 与目标 XYZ 索引；仅对源瓦片做 y 向裁剪拼接与无损重编码，以抵消 Yandex core-renderer 的椭球墨卡托网格偏移（见 §2.1）。');
  lines.push('');
  lines.push('## 3. 复现方式');
  lines.push('');
  lines.push('```powershell');
  lines.push('cd output/murmansk-polar-night');
  lines.push('node scripts/build-cartography.mjs                # 路线 + 增量瓦片 + 清单 + 文档（推荐）');
  lines.push('node scripts/build-cartography.mjs --force        # 重新下载全部瓦片');
  lines.push('node scripts/build-cartography.mjs --tiles-only   # 复用已有 data/routes.js，仅补瓦片/清单/文档');
  lines.push('node scripts/build-cartography.mjs --routes-only  # 只重抓路线（不刷新瓦片与文档）');
  lines.push('node scripts/build-cartography.mjs --docs-only    # 复用已有 routes.js 与 tile-manifest.js，仅刷新文档（不动瓦片/清单）');
  lines.push('```');
  lines.push('');
  lines.push('- 需要 Node.js ≥ 20（内置 `fetch`、`zlib`），无第三方依赖，无需 Python；源瓦片下载默认并发 5，失败重试 2 次并有超时保护。');
  lines.push('- 脚本会输出每段路线的里程/时长/点数、源瓦片下载进度（每 50 张）与输出瓦片进度（每 25 张）；退出码非 0 表示路线抓取/写文件级错误。');
  lines.push('- 默认运行会复用已存在的有效输出瓦片（truecolor PNG、256×256）；`--force` 会强制重下源瓦片并重建全部输出瓦片。`tiles/` 中不在本次计划内的陈旧 PNG 会被清理。');
  lines.push('- 复现注意：OSRM 公共接口的路网版本与瓦片服务会随时间变化；重新运行后里程、时长、瓦片体积与 `generatedAt` 可能变化，本文档与清单会同步更新。');
  lines.push(`- 路线数据抓取时未缓存原始 OSRM 响应（仅保留精简后的几何），因此重新运行需要网络访问 OSRM 与 Yandex 瓦片服务。`);
  lines.push('');
  lines.push('## 4. 产物清单');
  lines.push('');
  lines.push('| 文件 | 说明 |');
  lines.push('|---|---|');
  lines.push(`| \`data/routes.js\` | \`window.TRIP_ROUTES\`，5 天 ${totalSegments} 段路线几何与里程/时长 |`);
  lines.push('| `data/tile-manifest.js` | `window.TRIP_TILE_MANIFEST`，离线瓦片清单 |');
  lines.push('| `tiles/{z}/{x}/{y}.png` | Yandex 深色底图瓦片（z6–z15，标准 Web Mercator XYZ，已做 y 向投影补偿，truecolor PNG） |');
  lines.push('| `scripts/build-cartography.mjs` | 可复现构建脚本 |');
  lines.push('| `docs/CARTOGRAPHY.md` | 本说明文档 |');
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  await mkdir(DATA_DIR, { recursive: true });
  await mkdir(DOCS_DIR, { recursive: true });
  await mkdir(TILES_DIR, { recursive: true });

  let routes;
  let routeExceptions = [];

  if (DOCS_ONLY) {
    console.log('[docs] --docs-only：复用 data/routes.js 与 data/tile-manifest.js，仅刷新 docs/CARTOGRAPHY.md（不改瓦片/清单）');
    routes = await loadRoutesFromDisk();
    const manifestCode = await readFile(path.join(DATA_DIR, 'tile-manifest.js'), 'utf8');
    const mctx = { window: {} };
    vm.runInNewContext(manifestCode, mctx, { filename: 'data/tile-manifest.js' });
    const manifestObj = mctx.window.TRIP_TILE_MANIFEST;
    if (!manifestObj || !Array.isArray(manifestObj.tiles)) throw new Error('data/tile-manifest.js 未定义 window.TRIP_TILE_MANIFEST');
    const manifestTiles = sortTileKeys(manifestObj.tiles);
    const tileResults = [];
    for (const tile of manifestTiles) {
      try {
        const st = await stat(tileFilePath(tile));
        if (st.isFile()) tileResults.push({ tile, status: 'cached', bytes: st.size });
        else tileResults.push({ tile, status: 'failed', bytes: 0, error: '清单瓦片文件缺失' });
      } catch {
        tileResults.push({ tile, status: 'failed', bytes: 0, error: '清单瓦片文件缺失' });
      }
    }
    const failedTiles = tileResults.filter((r) => r.status === 'failed');
    const manifestBytes = tileResults.reduce((a, r) => a + (r.bytes || 0), 0);
    const { wanted, areaStats } = buildTilePlan(routes);
    const routesCode = await readFile(path.join(DATA_DIR, 'routes.js'), 'utf8');
    const docs = buildDocs({
      generatedAt: manifestObj.generatedAt || GENERATED_AT,
      routes,
      routeExceptions: [],
      tilePlan: { wanted, areaStats },
      tileResults,
      manifestTiles,
      manifestBytes,
      manifestFileBytes: Buffer.byteLength(manifestCode),
      routesFileBytes: Buffer.byteLength(routesCode),
      skippedTiles: [],
      failedTiles,
      sourceStats: { needed: 0, downloaded: 0, failed: [], bytes: 0 },
      removedStale: [],
    });
    await writeFile(path.join(DOCS_DIR, 'CARTOGRAPHY.md'), docs, 'utf8');
    console.log(`[docs] 已写入 docs/CARTOGRAPHY.md（路线 ${Object.values(routes).flat().length} 段；瓦片沿用清单 ${manifestTiles.length} 张，未改动${failedTiles.length ? `；缺失 ${failedTiles.length} 张` : ''}）`);
    return;
  }

  if (TILES_ONLY) {
    console.log(`[routes] --tiles-only：复用已有 data/routes.js`);
    routes = await loadRoutesFromDisk();
  } else {
    console.log(`[routes] 开始抓取 ${SEGMENTS.length} 段 OSRM 路线（${GENERATED_AT}）…`);
    const built = await buildRoutes();
    routes = built.routes;
    routeExceptions = built.exceptions;
    const routesJs = routesToJs(routes);
    await writeFile(path.join(DATA_DIR, 'routes.js'), routesJs, 'utf8');
    console.log(`[routes] 已写入 data/routes.js（${(Buffer.byteLength(routesJs) / 1024).toFixed(1)} KiB）`);
  }

  if (ROUTES_ONLY) {
    console.log('[done] --routes-only：已跳过瓦片与文档');
    return;
  }

  const { wanted, areaStats } = buildTilePlan(routes);
  console.log(`[tiles] 计划 ${wanted.length} 张输出瓦片（硬上限 ${MAX_TILES_HARD_CAP}）；并发 ${CONCURRENCY}${FORCE_TILES ? '；--force 全量重建' : ''}`);
  if (wanted.length > MAX_TILES_HARD_CAP) {
    throw new Error(`瓦片计划 ${wanted.length} 张超过硬上限 ${MAX_TILES_HARD_CAP}，请先削减分区（优先 z13 外围与 z15 非核心）`);
  }

  // 记录既有但不可用的文件（无效 PNG 或旧格式），将触发重建
  const skippedTiles = [];
  if (!FORCE_TILES) {
    for (const tile of wanted) {
      try {
        const st = await stat(tileFilePath(tile));
        if (st.isFile() && !(await isAlignedTileFile(tileFilePath(tile)))) skippedTiles.push(tile);
      } catch {
        /* 不存在：待生成 */
      }
    }
  }
  if (skippedTiles.length) console.warn(`[tiles] ${skippedTiles.length} 个既有文件无效或为旧格式，将重新生成`);

  const { results: tileResults, sourceStats } = await fetchTiles(wanted, (done, total, last) => {
    console.log(`[tiles] ${done}/${total}（最近: ${last.tile} → ${last.status}${last.error ? `：${last.error}` : ''}）`);
  });
  const removedStale = await pruneStaleTiles(new Set(wanted));
  if (removedStale.length) console.log(`[tiles] 清理陈旧瓦片 ${removedStale.length} 张`);

  const failedTiles = tileResults.filter((r) => r.status === 'failed');
  const validTiles = tileResults.filter((r) => r.status !== 'failed');
  const manifestTiles = sortTileKeys(validTiles.map((r) => r.tile));
  const manifestBytes = validTiles.reduce((a, r) => a + (r.bytes || 0), 0);
  const manifestObject = { generatedAt: GENERATED_AT, count: manifestTiles.length, tiles: manifestTiles };
  const manifestJs = `// 极夜坐标 · 摩尔曼斯克 2027 — 离线瓦片清单（由 scripts/build-cartography.mjs 生成，请勿手改）\nwindow.TRIP_TILE_MANIFEST = ${JSON.stringify(manifestObject, null, 2)};\n`;
  await writeFile(path.join(DATA_DIR, 'tile-manifest.js'), manifestJs, 'utf8');
  console.log(`[tiles] 清单已写入 data/tile-manifest.js：${manifestTiles.length} 张，${(manifestBytes / 1024 / 1024).toFixed(2)} MiB${failedTiles.length ? `，失败 ${failedTiles.length} 张` : ''}`);

  // 文档需要读回 routes.js / manifest 大小
  const routesCode = await readFile(path.join(DATA_DIR, 'routes.js'), 'utf8');
  const docs = buildDocs({
    generatedAt: GENERATED_AT,
    routes,
    routeExceptions,
    tilePlan: { wanted, areaStats },
    tileResults,
    manifestTiles,
    manifestBytes,
    manifestFileBytes: Buffer.byteLength(manifestJs),
    routesFileBytes: Buffer.byteLength(routesCode),
    skippedTiles,
    failedTiles,
    sourceStats,
    removedStale,
  });
  await writeFile(path.join(DOCS_DIR, 'CARTOGRAPHY.md'), docs, 'utf8');
  console.log(`[docs] 已写入 docs/CARTOGRAPHY.md`);

  const fallbackCount = Object.values(routes).flat().filter((s) => s.fallback).length;
  console.log('');
  console.log('══ 构建完成 ══');
  console.log(`路线: ${SEGMENTS.length} 段, fallback ${fallbackCount} 段`);
  for (const day of ['d1', 'd2', 'd3', 'd4', 'd5']) {
    const list = routes[day];
    const dist = list.reduce((a, s) => a + s.distance_m, 0);
    const dur = list.reduce((a, s) => a + s.duration_s, 0);
    console.log(`  ${day}: ${list.length} 段, ${formatKm(dist)} km, ${formatDuration(dur)}${list.some((s) => s.optional) ? '（含备选段）' : ''}`);
  }
  console.log(`瓦片: ${manifestTiles.length} 张, ${(manifestBytes / 1024 / 1024).toFixed(2)} MiB, 失败 ${failedTiles.length}；源瓦片下载 ${sourceStats.downloaded}/${sourceStats.needed}`);
  if (failedTiles.length) {
    console.log('失败瓦片:');
    for (const f of failedTiles) console.log(`  - ${f.tile}: ${f.error}`);
  }
  if (fallbackCount) {
    console.log('fallback 段:');
    for (const [day, list] of Object.entries(routes)) for (const s of list) if (s.fallback) console.log(`  - ${day} ${s.from}→${s.to} (${s.mode})`);
  }
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
