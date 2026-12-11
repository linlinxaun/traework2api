# TraeWork2API（Node.js + Electron 原生窗口版）

把 TraeWork 的可用模型和签到能力，包装成一个**本地运行的 OpenAI / Anthropic 兼容网关**，并自带一个深色管理界面。
全部逻辑跑在本机，不依赖 Python、不需要 WebView2、不弹浏览器页面 —— 双击就是一个原生窗口。

> 本项目由同作者的 Python（FastAPI + PyInstaller）版本迁移而来，接口、数据表、密文格式与旧版完全兼容，
> 可以直接复用旧版 `data/` 目录里的账号和用量记录。

---

## 功能

**网关**
- OpenAI 兼容：`GET /v1/models`、`POST /v1/chat/completions`（流式 / 非流式、tools、reasoning、usage）
- Anthropic 兼容：`POST /v1/messages`、`POST /v1/messages/count_tokens`
- 双鉴权：`Authorization: Bearer <key>` 与 `x-api-key: <key>` 都支持
- 多账号轮换：积分阈值自动换号、手动切换、令牌自动刷新
- 用量统计：按模型 / 账号 / 状态码 / 时间区间筛选，支持导出 CSV

**管理界面（Electron 原生窗口）**
- 概览：网关状态、账号/模型/请求统计、近 24 小时请求趋势、路由分布、告警、最近日志
- 账号：每个账号一张 **320×320 方形磁贴**，积分条、状态徽章、切换/刷新/测积分/删除
- 原生模型：每个模型一张 **208×208 方形磁贴**，**点磁贴即复制模型 ID**
- 签到日历：按日汇总的签到记录、连续天数、自动签到开关
- 记录、设置：SPA 页面

**启动体验**
- 启动即显示窗口（内联启动页），服务就绪后自动切到管理界面
- 打开 EXE 会自动对全部启用账号执行一次「立即签到」
- 服务跑在独立的 Node 子进程里，主进程只管窗口 —— 启动约 1–3 秒，且不会拖慢 UI

---

## 下载 / 安装

只提供 Windows 安装版，到 Releases 页面下载即可（无需登录）：

**[⬇ 下载 TraeWork2API-Setup-1.0.0.exe](https://github.com/linlinxaun/traework2api/releases/latest/download/TraeWork2API-Setup-1.0.0.exe)**

- 安装包：`TraeWork2API-Setup-1.0.0.exe`（约 108 MB，NSIS 安装版，可选安装目录、建桌面与开始菜单快捷方式）
- 安装后从桌面 / 开始菜单启动，数据保存在 `%LOCALAPPDATA%\TraeWork2API\data`，**覆盖安装不会丢账号**
- 不提供绿色版 / 单文件 portable：portable 每次启动都要把 100MB+ 解压到临时目录，冷启 20 秒以上

---

## 开发

```bash
npm install

# 只跑 HTTP 服务（用系统浏览器访问 http://127.0.0.1:8080）
npm run server

# 跑完整桌面应用
npm start
```

开发模式下若 `node_modules` 里没有 Electron 的 dist（提示找不到 electron 可执行文件），
先执行 `node node_modules/electron/install.js`，或直接打包后运行 `dist\win-unpacked\TraeWork2API.exe`。

环境变量：

| 变量 | 说明 |
| --- | --- |
| `DATA_DIR` | 覆盖数据目录 |
| `WEB_DIR` | 覆盖前端静态目录 |
| `PORT` | 服务端口（默认 8080，被占用会自动顺延，最多 +20） |

---

## 打包

```bash
npm run build          # NSIS 安装版 + zip 绿色版，输出到 dist/
npm run build:portable # 单文件 portable（不推荐）
```

产物：

- `dist\TraeWork2API-Setup-<version>.exe` —— NSIS 安装包（发布到 Releases 供下载）
- `dist\TraeWork2API-<version>-win.zip` —— 绿色版（本仓库不发布）
- `dist\win-unpacked\` —— 免安装目录，启动最快，本地自测用

---

## 目录结构

```
traework2api/
├─ src/                     # 服务端（纯 Node，无框架）
│  ├─ server.js             # 启动入口：解析数据目录、监听端口、启动签到与模型刷新
│  ├─ api.js                # 路由表：/v1/* 与 /api/*
│  ├─ service.js            # 业务层：聊天主流程、重试、签到、换号、登录
│  ├─ upstream.js           # 上游 Trae 接口封装
│  ├─ store.js              # SQLite 持久化（node-sqlite3-wasm，免编译）
│  ├─ crypto.js             # AES-256-GCM，与 Python 版密文互通
│  ├─ anthropic.js          # Anthropic ↔ OpenAI 协议转换
│  └─ optimize.js           # 请求体压缩 / 提示词优化
├─ electron/
│  └─ main.js               # 主进程：窗口 + 启动页 + 拉起服务子进程
├─ web/                     # 前端静态资源（原生页面 + SPA 资源）
├─ build/                   # 打包图标
├─ installer/               # 本地构建产物（安装包走 Releases 分发，见 .gitignore）
├─ package.json
└─ package-lock.json
```

运行时数据（**不进仓库**）：

```
data/
├─ trae2api.db      # 账号、用量、设置（SQLite）
├─ secret.key       # 加密密钥
├─ gateway_key.txt  # 网关鉴权 key
├─ runtime.json     # 服务子进程写入的实际端口
└─ server.log      # 运行日志
```

安装版的数据目录是 `%LOCALAPPDATA%\TraeWork2API\data`；绿色版/便携版是 `exe 同级 data\`。

---

## 主要接口

**网关（需要鉴权）**
- `GET /v1/models`
- `POST /v1/chat/completions`
- `POST /v1/messages`
- `POST /v1/messages/count_tokens`

**管理（本地免鉴权）**
- `/api/dashboard`、`/api/system/info`
- `/api/accounts`、`/api/accounts/:uid/{switch,refresh,test}`
- `/api/models`、`/api/credits/*`
- `/api/checkin/{status,run,history}`
- `/api/usage*`、`/api/settings`、`/api/config`、`/api/mappings*`、`/api/login`
- `/health`

**页面**
- `/`（SPA 概览）、`/accounts`、`/models-page`、`/insights`、`/authorize`（登录回调）

---

## 修复记录

### 从 Python 版迁移时

1. `logger.log(...)` 不存在 → 启动自愈任务抛 TypeError 直接把进程带走（已补 `log` 别名）。
2. Anthropic 出错时把对象直接交给 `res.end` → `ERR_INVALID_ARG_TYPE`，401/400 一律变 500（已统一走 `json()`）。
3. `Reply` 增加对象体兜底 `JSON.stringify`。

### 启动与界面

4. **启动慢**：portable 单文件每次自解压 → 改用 NSIS 安装版 + zip；窗口先显示内联启动页，实测 1–3 秒可见。
5. **SQLite 写入全失败**：服务跑在 Electron 主进程时 `database is locked`（只有读能用）→ 服务改为
   `ELECTRON_RUN_AS_NODE=1` 的独立 Node 子进程，主进程只负责窗口。
6. **锁文件残留**：进程被强杀后 `trae2api.db.lock` 会让下次启动直接崩 → 打开失败时清锁重试，退出时删锁。
7. **打开即签到**：监听端口成功后立刻对全部启用账号签到一次，再刷新上游模型列表（都不阻塞窗口）。
8. **原生模型复制**：点磁贴复制模型 ID，`navigator.clipboard` 优先，失败回退 `textarea + execCommand`。
9. **覆盖安装丢数据**：安装版数据从安装目录搬到 `%LOCALAPPDATA%`，首次启动自动迁移旧数据。

### 数据展示

10. **签到记录显示错乱**：`checkin_history` 是「一个账号一天一行」，3 个账号就会出现 3 条
    「2026-12-12 +100」，和顶部「今日获得 300」自相矛盾 → `/api/checkin/history` 改为按日汇总，
    返回当天合计积分、参与账号数与「3 个账号 · 今日已签到」文案；周历、连续天数、今日积分同源计算。
11. **请求趋势横轴错位**：`/api/dashboard` 原来把「桶序号 0..23」当小时标签返回，前端又写死成
    `00 / 06 / 12 / 18 / 24`，整条横轴和真实时间差了好几个小时 → 后端改为返回真实本地钟点
    （`hour` / `label` / `ts`），前端按数据点生成 `06 / 12 / 18 / 00 / 现在` 刻度，并禁止标签换行。

---

## 许可

仅供个人学习与接口互操作使用，请遵守上游服务条款。MIT License。
