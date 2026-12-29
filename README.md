# 极夜坐标 · Polar Night Atlas 2027

> 摩尔曼斯克 · 捷里别尔卡 · 希比内｜2027.01.01 — 01.05
> 一个为这趟五日行程定制的互动地图网站：PC 与手机自适应、可安装到主屏幕、可离线使用。

**GitHub 仓库**：<https://github.com/lanseria/murmansk-polar-night>

![极夜坐标封面](icons/og-cover.png)

## 这个网站能做什么

- **互动地图**：真实路网路线（OSRM 预计算），按天着色；区分行车、步行与 241 路；支持缩放、全屏、总览与自动聚焦。
- **点位卡片**：每个地点都有中文说明、俄文名称、停留时间、现场贴士、坐标与「位置示意」标记；支持上一站/下一站、一键打开 Yandex / Google 地图、复制坐标。
- **完整行程**：D1–D5 每日时间线、贴士、提醒、D5 的 Plan A/B/C，以及「在地图中查看 / 地图定位」跳转。
- **行前核对**：6 张核对卡，重点确认 D5 包车是否直达基洛夫斯克、D2 11:30 打枪的接送与时长，以及阿廖沙封闭、极光护照线上办理、龙蛋自然公园许可与地标位置。
- **极光与天气**：在线时显示 Open-Meteo 当日温度/云量/风速与 NOAA 当前 KP；离线时自动隐藏实时数据并提示。
- **行前清单**：47 条预置清单 + 自定义条目，勾选进度保存在本机 `localStorage`，可随时继续。
- **给司机看**：6 张俄文地址卡（一键复制）与 8 句备用俄语。
- **离线可用**：Service Worker 预缓存页面、脚本、字体与 **526 张** 深色地图瓦片（约 5.4 MiB）；无网络时仍可查看行程、地图、清单与贴士。
- **PWA**：可添加到主屏幕；离线优先；无账号、无追踪、无第三方统计脚本。

## 快速预览

```powershell
# 在站点目录启动任意静态服务器
cd output/murmansk-polar-night
python -m http.server 8787 --bind 127.0.0.1
# 打开 http://127.0.0.1:8787/
```

> 直接双击 `index.html`（`file://`）也能浏览地图与行程，但 Service Worker、安装提示与部分剪贴板功能需要 `http(s)` 环境；离线能力请通过静态服务器或 Netlify 使用。

## 部署到 Netlify

站点是纯静态文件，**无需构建步骤**，`netlify.toml` 已配置发布目录为根目录、缓存头与安全头。

### 方式 A：从 GitHub 手动导入（推荐）

1. 打开 <https://app.netlify.com/start>，选择 **Import an existing project → GitHub**。
2. 选择仓库 `lanseria/murmansk-polar-night`。
3. 构建设置保持默认即可：**Build command 留空**，**Publish directory 填 `.`**（`netlify.toml` 里已写入 `publish = "."`，Netlify 通常会自动识别）。
4. 点击 **Deploy site**。之后每次 push 到 `main`，Netlify 会自动重新发布。
5. 首次上线后按下方「上线后验证」检查一遍；如修改了页面/数据/瓦片，先在本地重新运行 `node scripts/build-precache.mjs` 再 push，让 Service Worker 版本更新。

### 方式 B：已登录 Netlify CLI

```powershell
cd output/murmansk-polar-night
npx netlify-cli login            # 首次使用
npx netlify-cli deploy --dir . --prod --no-build
```

### 方式 C：Netlify Drop

打开 <https://app.netlify.com/drop>，把 `output/murmansk-polar-night/` 整个文件夹拖进去；或登录后：

```powershell
npx netlify-cli deploy --dir . --prod --no-build
```

### 方式 D：匿名部署（无需登录，需 60 分钟内认领）

```powershell
cd output/murmansk-polar-night
npx netlify-cli deploy --dir . --no-build --allow-anonymous
```

命令会输出线上地址、**Claim on Netlify** 链接与 `netlify claim --site <id> --token <drop-token>` 信息；请在 60 分钟内打开链接认领到自己的 Netlify 账号，否则匿名部署会过期。

### 上线后验证

1. 打开 `https://<your-site>.netlify.app/`，确认地图瓦片、行程与天气正常。
2. 手机浏览器打开同一地址，等待页面加载完后刷新一次，确认 Service Worker 已接管；可在「行前 → 离线与安装」查看安装方法。
3. 打开飞行模式刷新页面：应看到「离线模式 · 已加载预载地图与行程」、地图与行程仍可用。
4. 访问一个不存在的路径（如 `/abc`），应看到自定义 404 页。

> 说明：Netlify 的 `netlify.toml` 会让 `/sw.js` 不被长期缓存；每次更新站点内容后请重新运行 `node scripts/build-precache.mjs` 生成新的 SW 版本，确保离线用户拿到更新。

## 目录结构

```
.
├── index.html                    # 页面壳、SVG 图标、视口与 PWA 元信息
├── styles.css                    # 设计系统、桌面/移动布局、地图覆盖层、打印样式
├── app.js                        # 路由、地图、点位卡、行程/贴士/清单、天气与 KP
├── data.js                       # 地点、5 天行程、清单、费用、地址、链接（核查后数据）
├── data/
│   ├── routes.js                 # 21 段 OSRM 路网路线（[lat,lng]，含 1 段备选；D2 无固定路线）
│   └── tile-manifest.js          # 526 张离线瓦片清单
├── tiles/                        # 离线深色地图瓦片（z6–z15，标准 Leaflet XYZ）
├── vendor/leaflet/               # Leaflet 1.9.4 + MarkerCluster 1.5.3（本地化）
├── assets/fonts/                 # Manrope Variable + Instrument Serif（本地化）
├── icons/                        # PWA / favicon / OG 封面
├── manifest.webmanifest          # PWA 清单
├── sw.js                         # 预缓存 Service Worker（由脚本生成）
├── netlify.toml                  # Netlify 发布与缓存/安全头
├── robots.txt                    # 个人行程，禁止搜索引擎索引
├── 404.html                      # 自定义 404
├── scripts/
│   ├── build-cartography.mjs     # 生成路线与离线瓦片（OSRM + Yandex；含 EPSG:3395 投影补偿）
│   └── build-precache.mjs        # 扫描站点文件生成 sw.js
└── docs/
    ├── FACTCHECK.md              # 43 条来源的事实核查报告（含修正表与核对清单）
    ├── CARTOGRAPHY.md            # 路线/瓦片技术细节、投影补偿、覆盖范围
    └── screens/                  # Playwright 视口与交互截图
```

## 地图与离线瓦片

- **底图**：Yandex 深色地图瓦片。Yandex 的 `core-renderer` 使用 EPSG:3395 椭球墨卡托网格，与 Leaflet 标准 Web Mercator XYZ 不一致；`scripts/build-cartography.mjs` 已做重投影裁剪，落盘的 `tiles/{z}/{x}/{y}.png` 是**标准 XYZ 对齐**的。
- **前端策略**：`minNativeZoom: 8`、`maxNativeZoom: 15`。低倍率（如手机总览 z6.5）时用 z8 瓦片缩小渲染，避免请求未覆盖的 z7 或出现地形色块；高倍率（z16–z17）放大 z15 瓦片，避免请求未预载的级别。未在清单中的区域返回透明占位，保留深色画布，**不会**混用未对齐的在线 Yandex 瓦片。
- **覆盖范围**：z6–z15 覆盖摩尔曼斯克、捷里别尔卡/Лодейное、老捷里四点位、龙蛋沙滩、基洛夫斯克、Lovozero 与主要公路走廊；z8 扩边覆盖手机总览全幅。总计 526 张，详见 `docs/CARTOGRAPHY.md`。
- **离线**：`sw.js` 由 `node scripts/build-precache.mjs` 生成；安装时先缓存应用壳，再分批 best-effort 缓存所有瓦片。导航请求网络优先、回退缓存；同源静态资源缓存优先。
- **在线兜底**：为保持几何一致，地图不直接混用在线 Yandex 瓦片；在线时外部导航按钮仍会打开 Yandex / Google 地图。

## 数据与核查说明（重要）

站内行程已按 **2026-12-29** 的公开信息核查结果与你最新的行程调整更新，完整核查证据（43 条来源）见 [`docs/FACTCHECK.md`](docs/FACTCHECK.md)。与原始行程相比的主要改动：

| 项目 | 原行程 | 站内处理 |
|---|---|---|
| 阿廖沙 | D1 11:00–12:00 入内 | 已确认 2026 春–2028-10 大修封闭；改为「列宁号外观 + 海滨远眺」，并保留封闭点作为可选标记 |
| D1 10:20 地标 | 「北极圈地标 + 城市经纬度」步行 | 原 `coord` 实为市政府；市区没有步行可达的北极圈标志。改为步行到 ТИЦ 咨询；南入口碑（约 10 km）作为可选打车点并说明碑文是港口坐标 |
| 极光护照 | 现场办、带照片 | 改为官网先填表/传 3×4 竖版白底照/付 1,900₽ → ТИЦ 领取；护照本身无章 |
| D2 活动 | 老哈士奇公园 + Pognali 雪地摩托 + 14:00 打枪 + 傍晚列宁号 | 按你的最新安排：**删除老哈士奇公园与雪地摩托**（地图点位、路线、费用、核对项一并移除），当天只保留 **11:30 开始** 的室外打枪；打枪无固定地图点位，D2 不再排列宁号、集章或超市等固定项目，其余时间全部留白（夜间可自行看极光） |
| D3 241Э | 08:00→13:00 约 5 小时 | 241Э 冬季时刻约 08:00→11:10（Лодейное 约 11:20）；住 45 号码头在 Лодейное 下车；1/3 班次电话确认 |
| D5 回程 | 12:00→17:00 241 路，17:00–20:00 滑雪 | 按你的最新安排改为**包车回程**，不再使用 241；页面按「12:00 左右出发、先回摩尔曼斯克，再转往基洛夫斯克」排版，并给出 Plan A（同一辆包车直达基洛夫斯克）/ Plan B（只回市区再转车）/ Plan C（不赶雪场）。雪场日场约 09:00–18:50、夜场 20:00–22:50，建议住基洛夫斯克，D6 返 |
| 龙蛋沙滩 | 门票约 1,000₽ | 外国人 1,000₽/天、俄公民 500₽；需提前在 oopt-murman.ru 办许可；园内禁私家车 |
| 浮冰漂浮 | 下水 40–45 分钟 | 保留你的说法并标注「以运营方为准」；补充常见约 5,000₽/人、总时长约 2h、48h 取消规则 |
| 45 号码头 | 「村中心以北 3 km」 | 实际位于 Лодейное；241Э 在 Лодейное 下车（约 11:20 到），往返更顺 |

**仍需你亲自确认的**（网页无法替你决定）：D2 打枪的酒店接送时间、体验时长、是否含弹药/护具/午餐、结束送回哪里；D5 包车的接车时间与地点、只回摩尔曼斯克还是直达基洛夫斯克、行李空间与价格、D6 返程；D3 的 241Э 1/3 班次（+7 (8152) 45-48-84）；雪场当日开放与夜场；自然公园与公路是否因风雪关闭。页面中所有「位置示意 / 片区」点位都不应当作精确门牌使用。

## 实时数据

- **天气**：Open-Meteo Forecast API（`daily=temperature_2m_max,temperature_2m_min,cloud_cover_mean,wind_speed_10m_max,weather_code`，时区 `Europe/Moscow`）。只请求 2027-01-01–01-05 的三地预报；接口不可用或离线时显示「天气暂不可用」，不影响其它功能。
- **KP**：NOAA SWPC `noaa-planetary-k-index.json`，显示最近一条 KP。KP 为全球指数，不代表当地云量；请以当地预报与现场天空为准。

## 更新与维护

1. **修改行程/点位**：直接编辑 `data.js` 中的 `places` / `days` / `checklist` 等。`places` 的 key 必须保留 `id` 字段（用于路线、标记与卡片关联）。地点若为片区示意，请设 `precision: 'approx'` 或 `'area'` 并写清提示；需要从主路线/自动取景中排除的加 `optional: true`。
2. **修改路线**：编辑 `scripts/build-cartography.mjs` 中 `PLACES` 与 `ROUTE_SEGMENTS` 后运行 `node scripts/build-cartography.mjs --routes-only`；或用 `--force` 重新生成全部。依赖公共 OSRM 服务。
3. **修改瓦片**：`node scripts/build-cartography.mjs --tiles-only` 重新拉取/覆盖缺失瓦片；网络需可访问 `core-renderer-tiles.maps.yandex.net`。仅建议个人行程离线使用。
4. **更新 SW**：每次改动页面、数据或瓦片后运行 `node scripts/build-precache.mjs`；版本号基于文件大小与修改时间自动生成。
5. **本地测试**：在站点目录 `python -m http.server 8787` 后访问 `http://127.0.0.1:8787/`；修改后请刷新两次以让新 Service Worker 接管。

## 已验证

使用 Playwright + 本机 Chrome 实测（详见 `docs/screens/` 与最终 QA 记录）：

- 1440×900 桌面、1024/768 平板、390×844 手机、360×800 小屏、844×390 横屏：无横向溢出。
- 地图：按天切换、总览、聚类点击放大、点位卡、上一站/下一站、路线与标记、键盘关闭、全屏。
- 行程：地点跳转、地图定位、Plan 卡片、D2 仅打枪与 D5 包车后的时间线。
- 贴士：目录滚动/高亮、地址复制、KP/天气实时加载。
- 清单：勾选、进度、自定义条目、两步重置、刷新后持久化。
- 离线：SW 缓存 28 个 shell 文件 + 526 张瓦片；断网重载后地图/路线/点位/行程/贴士/清单仍可用，天气与 KP 正确显示离线状态。
- 控制台 0 个 JS 错误；无 404。

> 手机端真机（尤其是 iOS Safari 的 100dvh、安全区、安装到主屏幕与触控手势）无法用模拟器完全替代；上线后请在真机打开一次并刷新以确认 SW 接管。

## 字体、库与素材

- 地图库：[Leaflet](https://leafletjs.com/) 1.9.4（BSD-2-Clause），[Leaflet.markercluster](https://github.com/Leaflet/Leaflet.markercluster) 1.5.3（MIT）。
- 字体：[Manrope](https://fonts.google.com/specimen/Manrope)（SIL OFL）与 [Instrument Serif](https://fonts.google.com/specimen/Instrument+Serif)（SIL OFL），通过 `@fontsource` 包本地化，无外部字体请求。
- 封面与图标：本项目用 SVG 原创生成。
- 地图底图：© Yandex Maps，离线瓦片仅用于本行程的个人离线查看；请勿公开再分发或商用。
- 路线：© OpenStreetMap contributors，OSRM 公共路由服务。
- 天气：Open-Meteo；KP：NOAA SWPC。

---

**给旅途中的你**：先看「行前」的 6 项核对，尤其是 D2 打枪的接送/时长，以及 D5 包车是否直达基洛夫斯克。其余的就交给极夜吧——愿云散、KP 高、手脚一直是暖的。
