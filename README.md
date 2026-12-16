# 附近公交线网（nearby-bus）

定位或在地图上选点，看清指定半径内所有公交站、经过的线路及走向，每条线路用不重复的颜色并排叠在真实地图上。

纯静态前端（原生 ESM，无构建步骤），底图用本地打包的 MapLibre GL JS，数据来自 OpenStreetMap 的 Overpass API。

## 运行

```bash
node scripts/serve.mjs          # 默认 http://localhost:5173/
# 或
npm start
```

零依赖，Node 18+ 即可。定位功能要求安全上下文：`http://localhost` 可以，`file://` 不行。

打开后先显示内置的昆明 · 南屏街 500 m 快照（`data/demo-data.js`），不联网也能看。

## 移动端与 PWA

已支持安装为 PWA（桌面 / 手机主屏幕），窄屏下界面自动变为「上方地图 + 底部抽屉」：

- **Android Chrome / Edge**：点面板右上角的「安装」按钮，或浏览器菜单里的「安装应用 / 添加到主屏幕」。
- **iOS Safari**：点面板右上角的「安装」按钮会提示「分享 → 添加到主屏幕」；iOS 没有 `beforeinstallprompt`，按提示手动添加即可。
- **桌面 Chrome / Edge**：地址栏安装图标或面板里的「安装」按钮。
- **安装条件**：需要 HTTPS 或 `localhost`（浏览器对 Service Worker、定位都要求安全上下文；手机通过局域网 `http://192.168.x.x` 访问时两者不可用，需部署到 HTTPS 或做端口转发/隧道）。
- **移动端适配**：按钮 44px、选择框 42px（字号 16px 避免 iOS 聚焦放大）、列表行 ≥ 48px、地图控件 42px；适配刘海/底部安全区（`env(safe-area-inset-*)`）、`100dvh` 动态视口、禁用双击缩放延迟与下拉刷新；触屏隐藏跟随鼠标的悬停提示，点按直接选中。
- **离线能力**（`sw.js`）：
  - 安装时预缓存应用外壳（HTML/CSS/JS/MapLibre/示例数据/图标，约 2.4 MB），断网也能打开并查看内置示例。
  - 页面导航「联网优先、离线回退缓存」，同源静态资源「缓存优先 + 后台静默更新」，联网时总能拿到新版本。
  - 底图样式、瓦片、字体等跨域 GET 进入运行时缓存（上限 260 条，约 15–30 MB），去过的地方断网也能显示底图。
  - 已下载的城市数据本来就在 IndexedDB 里，离线时切换半径 / 选点仍可本地筛选；只有首次下载或手动「更新数据」需要联网。Overpass 是 POST 请求，不经过 Service Worker 缓存。
  - 发版更新：改动较大时把 `sw.js` 里的 `VERSION` 加一，旧缓存会在激活时自动清理。

> 注意：首次访问时 Service Worker 在页面加载后才接管，所以「第一次打开就立刻断网刷新」尚无缓存；再联网刷新一次即可完全离线。手机真机定位需要 HTTPS，桌面 `localhost` 可直接用。

## 功能

- **三种定位方式**：浏览器定位、地图选点、6 个快捷地点（昆明 / 北京 / 上海 / 广州 / 成都 / 重庆）。
- **半径切换**：300 m / 500 m / 1000 m。
- **线路不重复配色**：OKLCH 候选色做最远点采样，再把「共路段或共站点」的线路视作冲突邻居，按感知色差做距离惩罚着色（贪心 + 两两交换局部搜索）。结果确定，刷新不变；相邻线路色差足够大。
- **共线并排显示**：几何相同的共线路段按方向加权计算横向错位（`line-translate`），最多错开 13.8 px，不再一条盖住另一条；不共线的线路留在真实位置。
- **交互**：悬停线路 / 站点出提示并高亮；点击线路看方向、按行驶顺序的停靠站、OSM 来源关系；点击站点看经过线路「辐射」；Esc 或点空白取消。
- **线路详情**：合并同一编号的上下行与多条 route 关系，方向与停靠站去重；同名的双向站台在列表里合并计数。
- **底图回退**：OpenFreeMap Positron → CARTO 浅色栅格 → OSM 栅格，前面的挂了自动换下一个。

## 数据如何缓存

「一次拉下整座城市，之后只在需要时更新」：

| 场景 | 行为 |
| --- | --- |
| 页面首次打开 | 加载内置示例快照（`data/demo-data.js`），零网络请求 |
| 中心点落在 6 个城市城区 bbox 内，且本机没有该城市数据 | 一次请求下载全市公交站 + 公交线路关系（含完整路径几何），存入 IndexedDB `cities`，**不设过期时间** |
| 之后切半径 / 地图选点 / 定位 / 切回该城市 | 从 IndexedDB 读整城数据，在本地按当前中心和半径裁剪，**不再请求 Overpass** |
| 再次打开页面 | 启动时从 IndexedDB 恢复上次下载的城市数据并替换示例，零请求 |
| 点右上角「更新数据」（强制刷新） | 城市范围内：重新下载整座城市并覆盖缓存；范围外：忽略缓存按点重查 |
| 页脚数据超过 7 天 | 日期后附「N 天前，可点刷新更新」提示 |

- **城市范围**见 `src/cities.js`：是主要城区的 bbox，不是行政区全境（远郊与跨城线路不在其中）。
- **城市范围外**：保留按点查询 + 6 小时 IndexedDB 缓存（`overpass` store，键为 `q:纬度,经度,半径`）。
- **紧凑存储**（`compactRaw`）：入库前只留绘制与列表需要的字段——站点只留坐标和名称，线路关系只留 `type/route/ref/name/from/to`，成员几何按 1e-5 度（约 1 m）取整并压成扁平整数的 `[lon,lat,lon,lat,…]` 数组；`buildModel` 同时兼容原始格式。实测体积约为原始 Overpass JSON 的 **41%**（昆明示例 662 KB → 272 KB）。
- **全城摘要**：下载时顺便统计全城站点数 / 合并线路数 / 路径关系数存进记录，页脚显示如「城市数据 · 昆明 · 全城 4,687 站 / 311 线 · 更新于 …」。
- **Overpass 镜像**：`maps.mail.ru`、`overpass-api.de`、`overpass.kumi.systems`、`overpass.private.coffee` 逐个体尝试、两轮重试；全市查询超时放宽到 260 s，响应里带 `remark` 错误或空结果不算成功，不把残缺数据写进缓存。
- IndexedDB 任何失败（隐私模式、配额不足）静默降级：功能仍可用，只是不落盘，城市下载后会提示「本次数据只在当前页面有效」。

## 目录结构

```
index.html              页面骨架（含 manifest / iOS 元信息 / 安装按钮）
styles.css              样式（深色玻璃面板 + 移动端底部抽屉 + 安全区适配）
manifest.webmanifest    PWA 清单（名称、独立窗口、图标、主题色）
sw.js                   Service Worker：应用外壳预缓存 + 底图瓦片运行时缓存
icons/                  192 / 512 / maskable 512 / apple-touch-icon 图标
vendor/                 本地打包的 MapLibre GL JS v6（mjs + worker + css）
data/
  demo-raw.json         内置示例原始 Overpass 响应（昆明 · 南屏街 500 m）
  demo-data.js          同上的 JS 包装，供 <script> 直接加载
src/
  main.js               主流程：状态、查询调度、城市/按点分支、渲染、事件
  pwa.js                Service Worker 注册与“安装到桌面”入口（含 iOS 指引）
  mapview.js            MapLibre 封装：每条线路独立源与图层（偏移）、手动像素级命中检测、提示回调
  transit.js            Overpass JSON → 模型（站点、合并线路、几何）；冲突图；紧凑存储与摘要
  colors.js             OKLCH 候选色 + 冲突图着色（确定、不重复、拉大相邻色差）
  offsets.js            共线并排偏移（候选网格 + 坐标下降，与输入顺序无关）
  overpass.js           Overpass 查询构造、镜像重试、按点查询与全市查询
  cities.js             6 个城市的城区 bbox 与查找
  cache.js              IndexedDB：按点缓存（6h TTL）与城市数据（长期保存）
scripts/
  serve.mjs             零依赖静态服务器
  fetch-snapshot.mjs    预取某个中心点 + 半径的快照 → data/demo-raw.json / demo-data.js
  test-model.mjs        纯逻辑测试（node scripts/test-model.mjs 或 npm test）
docs/                   界面截图
```

## 测试与脚本

```bash
npm test                                   # 模型、配色、偏移、紧凑存储、城市范围等断言
node scripts/serve.mjs                     # 本地服务
node scripts/fetch-snapshot.mjs 25.0365 102.713 500 "昆明 · 南屏街"   # 重新采一份内置示例
```

## 已知边界

- 并排偏移是每条线路一个全局常量偏移，不是按路段分段偏移：线路在共线路段错开，在它独行的路段也会带着同样偏移；极端密集走廊（超过约 5 条线完全共线）个别线路对仍可能贴得较近。
- 公共 Overpass 节点时快时慢，偶尔需要重试；全市下载体积较大（昆明城区约 13 MB 原始 JSON，下载需几十秒），浏览器里首次下载较慢属于预期。
- 浏览器 IndexedDB 配额因环境而异；存储失败会提示但不影响本次使用。
- PWA 的安装、Service Worker 与定位都要求 HTTPS（`localhost` 例外）。离线能力依赖至少一次联网访问完成 Service Worker 接管；底图瓦片运行时缓存限量 260 条（约 15–30 MB），离线时未缓存区域底图会空白，但线路与站点（来自示例或已缓存的城市数据）仍可显示与交互。
- OSM 数据的站点与线路完整度因城市而异；OSM 坐标为 WGS-84，与国内高德 / 腾讯地图（GCJ-02）底图直接叠加会有偏移，本项目的底图使用 OpenFreeMap / OSM，不受影响。
- 数据 © OpenStreetMap contributors，遵循 ODbL 许可；页面底部已保留署名。
