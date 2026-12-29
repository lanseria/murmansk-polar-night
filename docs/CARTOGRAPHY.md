# 制图资产说明 · 极夜坐标 / 摩尔曼斯克 2027

> 生成日期：2026-12-29　|　生成脚本：[scripts/build-cartography.mjs](../scripts/build-cartography.mjs)　|　产物目录：`output/murmansk-polar-night/`

本文件由构建脚本自动生成，记录路线几何、离线瓦片的实际结果与异常。所有数字来自本次构建产物，重新运行脚本会同步刷新。

## 0. 结论速览

- 路线：**21 段**（d1 7 段、d2 无路线段、d3 8 段、d4 3 段、d5 3 段；含 d5 备选返程段），合计约 **729.2 km**，预计 **11 小时 51 分**（不含备选段时为 512.9 km / 8 小时 30 分）。
- 路线来源：OSRM 公共接口；**fallback 段 0 段**（全部由 OSRM 实际路网返回）。
- 离线瓦片：**526 张**，PNG 校验通过并写入清单；总计 **5.42 MiB**（5680646 bytes），平均 10.5 KiB/张。已做源网格 → 标准 Web Mercator 的 y 向投影补偿（见 §2.1）。
- 失败瓦片：**0 张**（无）；本次复用已存在有效瓦片 526 张、新建 0 张。

## 1. 路线几何（data/routes.js）

### 1.1 数据约定

- 浏览器直接加载：`<script src="data/routes.js"></script>` 后读取 `window.TRIP_ROUTES`，键为 `d1`…`d5`，值为分段数组。
- 每段字段：`from`、`to`、`mode`（`walk` | `drive` | `bus`）、`coordinates`（`[lat, lng]`，OSRM 的 `[lon, lat]` 已转换并四舍五入到 5 位小数）、`distance_m`、`duration_s`、`fallback`；d5 备选返程段额外带 `optional: true`。
- 坐标点保持路线行进方向（起点 → 终点）；仅去除相邻重复点，超过 500 点的段按每 2 点抽样并保留首尾点。
- 数据源：驾车/巴士 `https://router.project-osrm.org/route/v1/driving/...`；步行 `https://routing.openstreetmap.de/routed-foot/route/v1/driving/...`（`overview=full&geometries=geojson`）。
- **2026-12-29 定稿口径**：`teriberka-stop` 取 Лодейное 的 241Э 上下车点（69.188, 35.119；原老村坐标 69.16470, 35.13380 作废）；D1 为 station→mcd→post-tic→lenin→five-corners→lighthouse→post-tic→station（coord、alyosha 退出主路线，alyosha 保留为可选封闭点，坐标仍保留在点位数据中）。
- **2026-12-29 用户口径（最终）**：`old-husky`、`pognali` 已从地图/路线删除；**D2（1 月 2 日）仅打枪，不设地图点，也不保留傍晚列宁号路线，`window.TRIP_ROUTES.d2` 为空数组 `[]`（无路线段）**；D5 为 `pier45→station`（包车回摩尔曼斯克，约 135 km）→`station→bolshoy-vudyavr`（去基洛夫斯克，约 214 km），并保留 `bolshoy-vudyavr→station`（`optional:true`，D6 返程备选）。D1、D3、D4 分段保持不变，D3 仍使用 `bus241-murmansk` 与 `teriberka-stop`。离线瓦片（526 张）与 `data/tile-manifest.js` 未改动。
- `bus` 段使用驾车路网与驾车时长估算，**不含公交时刻表/班次等待**；`fallback:true` 的段为两点间有限等距插值（直线），仅供兜底显示。
- 失败策略：每段最多尝试 3 次（首次 + 重试 2 次），仍失败则用等距插值并在 `fallback` 与 §1.4 标记。
- OSRM 会把起终点吸附到最近的可通行路网，因此几何首尾点与给定 POI 坐标可能存在数十至数百米偏差（位于沙滩/无路区域的 `dragon-eggs` 约 358 m）；这是路网吸附的正常结果，不是路线缺失，详见 §1.5。

### 1.2 分段明细

#### d1

| # | 路段 | 方式 | 距离 | 预计时长 | 坐标点数 | 来源 |
|---:|---|---|---:|---:|---:|---|
| 1 | `station` → `mcd` | 步行 | 0.230 km | 3 分 4 秒 | 19 | OSRM 步行 |
| 2 | `mcd` → `post-tic` | 步行 | 0.260 km | 3 分 28 秒 | 13 | OSRM 步行 |
| 3 | `post-tic` → `lenin` | 步行 | 1.002 km | 13 分 26 秒 | 52 | OSRM 步行 |
| 4 | `lenin` → `five-corners` | 驾车 | 1.622 km | 3 分 15 秒 | 76 | OSRM 驾车 |
| 5 | `five-corners` → `lighthouse` | 驾车 | 2.486 km | 4 分 10 秒 | 81 | OSRM 驾车 |
| 6 | `lighthouse` → `post-tic` | 驾车 | 3.755 km | 6 分 22 秒 | 127 | OSRM 驾车 |
| 7 | `post-tic` → `station` | 步行 | 0.364 km | 4 分 54 秒 | 23 | OSRM 步行 |

**d1 小计**：7 段，9.719 km，38 分 39 秒。

#### d2

无路线段：按用户口径，1 月 2 日“就只有个打枪”，不设地图点，也不保留傍晚列宁号路线；`data/routes.js` 中 `window.TRIP_ROUTES.d2` 为空数组 `[]`（键保留，便于前端按天判断）。

#### d3

| # | 路段 | 方式 | 距离 | 预计时长 | 坐标点数 | 来源 |
|---:|---|---|---:|---:|---:|---|
| 1 | `station` → `bus241-murmansk` | 步行 | 0.037 km | 30 秒 | 8 | OSRM 步行 |
| 2 | `bus241-murmansk` → `teriberka-stop` | 巴士（按驾车路线估算） | 133.9 km | 1 小时 58 分 | 286 | OSRM 驾车（巴士复用） |
| 3 | `teriberka-stop` → `pier45` | 驾车 | 0.621 km | 1 分 30 秒 | 22 | OSRM 驾车 |
| 4 | `pier45` → `ship-graveyard` | 驾车 | 3.191 km | 4 分 46 秒 | 85 | OSRM 驾车 |
| 5 | `ship-graveyard` → `whale` | 驾车 | 2.286 km | 4 分 47 秒 | 45 | OSRM 驾车 |
| 6 | `whale` → `swing` | 步行 | 0.035 km | 28 秒 | 4 | OSRM 步行 |
| 7 | `swing` → `throne` | 步行 | 0.034 km | 28 秒 | 4 | OSRM 步行 |
| 8 | `throne` → `pier45` | 驾车 | 5.404 km | 8 分 55 秒 | 127 | OSRM 驾车 |

**d3 小计**：8 段，145.5 km，2 小时 19 分。

#### d4

| # | 路段 | 方式 | 距离 | 预计时长 | 坐标点数 | 来源 |
|---:|---|---|---:|---:|---:|---|
| 1 | `pier45` → `dragon-eggs` | 驾车 | 0.929 km | 1 分 6 秒 | 35 | OSRM 驾车 |
| 2 | `dragon-eggs` → `pier45` | 驾车 | 0.929 km | 1 分 9 秒 | 35 | OSRM 驾车 |
| 3 | `pier45` → `ice-floating` | 驾车 | 5.283 km | 8 分 6 秒 | 121 | OSRM 驾车 |

**d4 小计**：3 段，7.141 km，10 分 21 秒。

#### d5

| # | 路段 | 方式 | 距离 | 预计时长 | 坐标点数 | 来源 |
|---:|---|---|---:|---:|---:|---|
| 1 | `pier45` → `station` | 驾车 | 136.2 km | 2 小时 0 分 | 311 | OSRM 驾车 |
| 2 | `station` → `bolshoy-vudyavr` | 驾车 | 214.3 km | 3 小时 20 分 | 305 | OSRM 驾车 |
| 3 | `bolshoy-vudyavr` → `station`（备选） | 驾车 | 216.3 km | 3 小时 21 分 | 316 | OSRM 驾车 |

**d5 小计**：3 段，566.8 km，8 小时 43 分（含备选返程段）。

### 1.3 各日汇总

| 日期 | 段数 | 总里程 | 预计总时长 | 备注 |
|---|---:|---:|---:|---|
| d1 | 7 | 9.719 km | 38 分 39 秒 | — |
| d2 | 0 | — | — | 无路线段（1 月 2 日仅打枪，不设地图点；`d2` 为空数组） |
| d3 | 8 | 145.5 km | 2 小时 19 分 | — |
| d4 | 3 | 7.141 km | 10 分 21 秒 | — |
| d5 | 3 | 566.8 km | 8 小时 43 分 | 不含备选段：350.5 km / 5 小时 21 分；含备选：566.8 km / 8 小时 43 分 |
| **合计** | **20**（+1 备选） | **512.9 km**（含备选 729.2 km） | **8 小时 30 分**（含备选 11 小时 51 分） | 里程/时长为 OSRM 路网估算，实际受天气、路况与班次影响 |

### 1.4 失败与 fallback 段

无。所有 21 段路线均由 OSRM 成功返回，`fallback` 均为 `false`。

### 1.5 起终点路网吸附偏差（正常现象）

OSRM 返回的几何首尾点落在最近的可通行道路上，与任务给定的 POI 坐标不完全重合。下表列出首/尾偏差超过 80 m 的路段（其余段均 ≤ 80 m）。

| 日期 | 路段 | 首点与起点 POI 偏差 | 尾点与终点 POI 偏差 |
|---|---|---:|---:|
| d1 | `lenin` → `five-corners` | 97 m | 54 m |
| d3 | `bus241-murmansk` → `teriberka-stop` | 65 m | 137 m |
| d3 | `teriberka-stop` → `pier45` | 137 m | 13 m |
| d4 | `pier45` → `dragon-eggs` | 13 m | 357 m |
| d4 | `dragon-eggs` → `pier45` | 357 m | 13 m |

其中 `dragon-eggs` 位于沙滩（无车行道），路线终点吸附到约 350 m 外的最近道路，属于预期现象；若页面希望线段“贴近”标记，可在前端把标记绘制在路线端点之外单独处理，或在 d4 两段使用同一吸附点。

## 2. 离线瓦片（tiles/ 与 data/tile-manifest.js）

### 2.1 瓦片源与坐标对齐

- 瓦片 URL：`https://core-renderer-tiles.maps.yandex.net/tiles?l=map&x={x}&y={y}&z={z}&scale=1&lang=ru_RU&theme=dark`（Yandex 深色底图，PNG）。
- **重要发现（已补偿）**：该源服务的瓦片 y 网格不是标准 Web Mercator，而是按 EPSG:3395（椭球墨卡托，WGS84 偏心率）取整。两者在 69°N 附近相差约 0.51 个瓦片（z9）、16.3 个瓦片（z14）、32.65 个瓦片（z15）；若按标准 XYZ 直接下载，z14/z15 的市区瓦片会整体偏出 Murmansk 城区（实测 z15 标准核心瓦片里只有荒地和海面）。
- 交叉验证：以 ESRI World Imagery 卫星瓦片和 OSM/Yandex 地名标注为参照做配准——z9 的 Murmansk / Severomorsk 标记落在对应城镇标注上，z14 的 `bolshoy-vudyavr` 标记落在“Большой Вудъявр”，z15 的 `station`/`five-corners`/`coord` 落在对应街区。补偿前偏差约 0.51 个瓦片（z9）/ 16.3 个瓦片（z14）。
- 补偿方式：目标瓦片仍按**标准 Web Mercator / Leaflet XYZ** 计算 —— `x = floor((lon+180)/360 * 2^z)`，`y = floor((1 - asinh(tan(lat)) / π) / 2 * 2^z)`；随后按目标瓦片上沿纬度换算源服务的椭球墨卡托 y 浮点索引，取同一 z 的相邻 1–2 张源瓦片，按行裁剪拼接成 256×256 并落盘到 `tiles/{z}/{x}/{y}.png`（y 为目标标准索引）。因此页面用 Leaflet 默认 `L.tileLayer` 的 `{z}/{x}/{y}.png` 模板即可与 `data/routes.js` 的 `[lat,lng]` 对齐，无需修改 CRS。
- PNG 处理：源瓦片是 8-bit 调色板 PNG（color type 3）；裁剪拼接后以 8-bit truecolor RGB（color type 2）**无损**重编码，体积比源 PNG 大（见 §2.2）。脚本内置零依赖 PNG 解码/编码（仅 `node:zlib`），不依赖 Python 或第三方 npm 包。
- 校验：每张源瓦片与输出瓦片都校验 PNG 8 字节签名（`89 50 4E 47 0D 0A 1A 0A`）、IHDR 尺寸 256×256 与 IEND；失败重试 2 次后跳过并在 §2.5 记录。
- 清单：`data/tile-manifest.js` 定义 `window.TRIP_TILE_MANIFEST = { generatedAt, count, tiles }`；`tiles` 为 `"z/x/y"` 字符串，去重后按 z、x、y 数值升序排列；清单只包含磁盘上校验通过的瓦片。
- **前端集成提醒**：`app.js` 目前对未命中清单的瓦片直接回退到同一 Yandex 在线 URL（`x/y/z` 为标准 Leaflet 坐标）。由于该服务的 y 网格是 EPSG:3395，在线兜底瓦片会与已对齐的离线瓦片/路线错位（z9 约 0.5 瓦片、z15 约 33 瓦片），离线时也不可用。建议前端：① 设置 `maxNativeZoom: 15`（z16–z18 放大 z15 瓦片，避免请求未预载的 z16+）；② 未命中清单时返回空白占位图（或改用标准 XYZ 的在线源），不要直接回退到该 Yandex 源。若更希望“在线兜底也原生对齐”，可改用 `crs: L.CRS.EPSG3395` 并保存未裁剪的源网格瓦片，但那不再是标准 Web Mercator XYZ；本次按任务要求交付标准 XYZ 对齐版本。

### 2.2 总量与体积

- 清单瓦片数：**526**（原建议 300–520；z8 按前端需求扩边后为 526 张，略高于原建议区间，仍低于 600 硬上限）。
- 瓦片总体积：**5.42 MiB**（5680646 bytes）；平均 10.5 KiB/张。
- 清单文件大小：10.1 KiB；路线文件大小：43.4 KiB。
- 本次运行未访问瓦片源（仅重算路线 / 刷新文档）；离线瓦片与 `data/tile-manifest.js` 沿用既有 526 张（瓦片未变更）。

| 缩放级别 | 瓦片数 | 体积 |
|---|---:|---:|
| z6 | 4 | 0.08 MiB |
| z7 | 6 | 0.13 MiB |
| z8 | 49 | 0.61 MiB |
| z9 | 40 | 0.62 MiB |
| z10 | 21 | 0.33 MiB |
| z11 | 34 | 0.57 MiB |
| z12 | 42 | 0.44 MiB |
| z13 | 98 | 0.90 MiB |
| z14 | 106 | 0.91 MiB |
| z15 | 126 | 0.82 MiB |
| **合计** | **526** | **5.42 MiB** |

### 2.3 分区覆盖

| 分区 | 缩放级别 | 外接框 / 取样方式 | 请求瓦片 | 去重后新增 | 覆盖说明 |
|---|---|---|---:|---:|---|
| 区域总览（科拉半岛西北部） | z6–z9 | lon 32.6–35.7, lat 67.4–69.4；z8 锁定瓦片 x149–155, y57–63 | 99 | 99 | 覆盖 Murmansk、Teriberka、Kirovsk、Lovozero 及 entrance-sign；z6–z9 全部到位，城市间切换不空白。z8 按前端 minNativeZoom=8 的手机总览需求扩为 x149–155 / y57–63（49 张），其余级别仍按 bbox |
| Murmansk 城区 + 南郊 entrance-sign 走廊 | z10–z13 | lon 33.03–33.16, lat 68.89–69.01 | 61 | 61 | 在原建议框（68.95–69.01）基础上向南延伸到 68.89，纳入 entrance-sign（68.89625, 33.07394） |
| Teriberka（Лодейное 241 上下车点、老村、码头、龙蛋沙滩） | z10–z13 | lon 35.08–35.17, lat 69.15–69.22 | 29 | 29 | 覆盖新 teriberka-stop（Лодейное 69.188, 35.119）、pier45、ship-graveyard、whale、swing、throne、dragon-eggs、ice-floating |
| Kirovsk / Bolshoy Vudyavr | z10–z13 | lon 33.62–33.77, lat 67.57–67.68 | 57 | 57 | 覆盖 bolshoy-vudyavr（67.60940, 33.69650） |
| Lovozero（旧版 Old Husky 区域，瓦片保留） | z10–z13 | lon 34.68–34.8, lat 67.96–68.03 | 25 | 25 | 旧版 old-husky 点位（67.99299, 34.74084）所在区域；该点已随行程调整删除，瓦片按“瓦片不变”要求保留（z6–z13） |
| Murmansk 市中心 | z14 | lon 33.045–33.15, lat 68.955–69.005 | 42 | 42 | 覆盖 alyosha、lighthouse 及全部市区点位；旧版 pognali 点位已删除（瓦片保留） |
| Teriberka 老村、Лодейное 与龙蛋沙滩 | z14 | lon 35.1–35.155, lat 69.158–69.21 | 24 | 24 | 北界取 69.21，同时覆盖 Лодейное 241 上下车点（69.188, 35.119）、pier45（69.19332）与 dragon-eggs（69.20312, 35.11646） |
| Kirovsk 雪场 | z14 | lon 33.66–33.74, lat 67.59–67.65 | 40 | 40 | 覆盖 bolshoy-vudyavr 与雪场 |
| Murmansk 核心 | z15 | lon 33.058–33.098, lat 68.966–68.996 | 36 | 36 | station、mcd、coord、lenin、five-corners、post-tic、bus241、alyosha、lighthouse 所在核心 |
| Teriberka 老村 + Лодейное 核心（与 z14 同框） | z15 | lon 35.1–35.155, lat 69.158–69.21 | 90 | 90 | 覆盖老村（ship-graveyard、whale、swing、throne、ice-floating）、新 teriberka-stop（Лодейное 69.188, 35.119）、pier45 与 dragon-eggs；因 241 下车点迁至 Лодейное 而由老村核心扩展为与 z14 同框 |
| Murmansk–Teriberka 公路走廊（沿 d3 巴士路线） | z10–z11 | 沿 d3 巴士路线 286 个坐标点取样 | 31 | 23 | z10–z11 沿实际驾车/巴士路线取瓦片，补齐两城之间中尺度缩放 |
| **合计（去重）** | z6–z15 | — | — | **526** | 其中有失败 0 张，清单实际 526 张 |

### 2.4 地点覆盖核对

下表按分区外接框计算每个地点被哪些缩放级别覆盖（走廊分区不计入外接框覆盖）；坐标为 `lat, lng`。2026-12-29 用户改行程后，`old-husky`、`pognali` 已从地图/路线删除，不在下表；其对应区域的瓦片保留不变。

| 地点 | 坐标 | 覆盖缩放级别 | 备注 |
|---|---|---|---|
| `station` | 68.97186, 33.0702 | z6–z15 | 行程地点之一 |
| `mcd` | 68.97045, 33.07132 | z6–z15 | 行程地点之一 |
| `coord` | 68.97286, 33.08539 | z6–z15 | D1 已删除该段，不在主路线（坐标保留） |
| `alyosha` | 68.99327, 33.07202 | z6–z15 | D1 已改为可选封闭点，不进主路线（坐标保留） |
| `five-corners` | 68.97065, 33.07496 | z6–z15 | 行程地点之一 |
| `lighthouse` | 68.98544, 33.09371 | z6–z15 | 行程地点之一 |
| `post-tic` | 68.97125, 33.0767 | z6–z15 | 行程地点之一 |
| `lenin` | 68.97467, 33.06031 | z6–z15 | 行程地点之一 |
| `bus241-murmansk` | 68.97205, 33.0699 | z6–z15 | 行程地点之一 |
| `teriberka-stop` | 69.188, 35.119 | z6–z15 | Лодейное 的 241Э 上下车点（69.188, 35.119；原老村坐标作废） |
| `pier45` | 69.19332, 35.12425 | z6–z15 | D3/D4 枢纽；z14/z15 Teriberka 框均覆盖 |
| `ship-graveyard` | 69.1691, 35.1222 | z6–z15 | 行程地点之一 |
| `whale` | 69.16804, 35.13375 | z6–z15 | 行程地点之一 |
| `swing` | 69.16834, 35.13277 | z6–z15 | 行程地点之一 |
| `throne` | 69.16818, 35.13416 | z6–z15 | 行程地点之一 |
| `dragon-eggs` | 69.20312, 35.11646 | z6–z15 | z14/z15 Teriberka 框北界取 69.21 纳入 |
| `ice-floating` | 69.1668, 35.1342 | z6–z15 | 行程地点之一 |
| `bolshoy-vudyavr` | 67.6094, 33.6965 | z6–z14 | Kirovsk 分区覆盖至 z14 |
| `entrance-sign`（额外） | 68.89625, 33.07394 | z6–z13 | 网站入口牌；已纳入总览框，并把 Murmansk z10–z13 南界扩到 68.89 |

### 2.5 失败与异常

无。本次计划 526 张，全部校验通过（复用 526 张，新建 0 张）。

### 2.6 与建议范围的差异

- **Murmansk z10–z13**：南界由建议的 68.95 扩展到 68.89，用于纳入 `entrance-sign`（68.89625, 33.07394）；中心区域因此多出少量瓦片。
- **Teriberka z14**：沿用 lon 35.100–35.155, lat 69.158–69.210；北界取 69.21，同时覆盖 Лодейное 241 上下车点（69.188, 35.119）、pier45（69.19332, 35.12425）与 dragon-eggs（69.20312, 35.11646）。
- **Teriberka z15**：因 241 下车点迁至 Лодейное，由建议的老村核心框（lon 35.118–35.142, lat 69.162–69.180）扩展为与 z14 同框（lon 35.100–35.155, lat 69.158–69.210），从而在同一 z15 视图内覆盖 Лодейное、码头、老村与龙蛋沙滩；z15 Teriberka 由 18 张增至 90 张。
- **z8 扩边（前端需求）**：前端使用 `minNativeZoom: 8`（`minZoom: 6`，最大 native 15），手机 390px 宽总览 fit 到约 z6.5 时实际会请求 z8 瓦片；为避免左右与上下露暗边，z8 由原总览 bbox（x151–153, y58–62，15 张）扩为 **x149–155, y57–63（49 张，新增 34 张）**。新增的 34 张已按标准 Web Mercator XYZ + 投影补偿生成，原有 492 张与路线数据保持不变；扩边后总量 **526 张**（高于原建议 300–520 共 6 张，仍低于 600 硬上限）。
- **Murmansk–Teriberka 走廊**：按建议在 z10、z11 沿 d3 巴士路线补了单瓦片带宽（未向外扩边）。
- **Lovozero**：只做到 z13（按建议 z14 不含 Lovozero）；`old-husky` 已随 2026-12-29 行程调整删除，Lovozero 区域瓦片（z6–z13）按“瓦片不变”要求保留。
- 未使用 z10–z13 的额外扩边；z15 仅覆盖 Murmansk 核心与 Teriberka 同框区，未再向外扩展；总量 526 张，低于 600 硬上限，无需触发“超 600 削减 z13 外围 / z15 非核心”的预案。
- **投影补偿**：未改动瓦片源 URL 与目标 XYZ 索引；仅对源瓦片做 y 向裁剪拼接与无损重编码，以抵消 Yandex core-renderer 的椭球墨卡托网格偏移（见 §2.1）。

## 3. 复现方式

```powershell
cd output/murmansk-polar-night
node scripts/build-cartography.mjs                # 路线 + 增量瓦片 + 清单 + 文档（推荐）
node scripts/build-cartography.mjs --force        # 重新下载全部瓦片
node scripts/build-cartography.mjs --tiles-only   # 复用已有 data/routes.js，仅补瓦片/清单/文档
node scripts/build-cartography.mjs --routes-only  # 只重抓路线（不刷新瓦片与文档）
node scripts/build-cartography.mjs --docs-only    # 复用已有 routes.js 与 tile-manifest.js，仅刷新文档（不动瓦片/清单）
```

- 需要 Node.js ≥ 20（内置 `fetch`、`zlib`），无第三方依赖，无需 Python；源瓦片下载默认并发 5，失败重试 2 次并有超时保护。
- 脚本会输出每段路线的里程/时长/点数、源瓦片下载进度（每 50 张）与输出瓦片进度（每 25 张）；退出码非 0 表示路线抓取/写文件级错误。
- 默认运行会复用已存在的有效输出瓦片（truecolor PNG、256×256）；`--force` 会强制重下源瓦片并重建全部输出瓦片。`tiles/` 中不在本次计划内的陈旧 PNG 会被清理。
- 复现注意：OSRM 公共接口的路网版本与瓦片服务会随时间变化；重新运行后里程、时长、瓦片体积与 `generatedAt` 可能变化，本文档与清单会同步更新。
- 路线数据抓取时未缓存原始 OSRM 响应（仅保留精简后的几何），因此重新运行需要网络访问 OSRM 与 Yandex 瓦片服务。

## 4. 产物清单

| 文件 | 说明 |
|---|---|
| `data/routes.js` | `window.TRIP_ROUTES`，5 天 21 段路线几何与里程/时长 |
| `data/tile-manifest.js` | `window.TRIP_TILE_MANIFEST`，离线瓦片清单 |
| `tiles/{z}/{x}/{y}.png` | Yandex 深色底图瓦片（z6–z15，标准 Web Mercator XYZ，已做 y 向投影补偿，truecolor PNG） |
| `scripts/build-cartography.mjs` | 可复现构建脚本 |
| `docs/CARTOGRAPHY.md` | 本说明文档 |
