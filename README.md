# TraeWork2API

把 TraeWork 账下的**可用模型清单**和**每日签到**能力，封装成一个跑在本机的 **OpenAI / Anthropic 双协议兼容网关**，并自带一个深色原生管理窗口。

所有逻辑都在你自己电脑上跑：不需要 Python 环境、不需要 WebView2、不会拉起浏览器页面，双击 exe 就是一个独立窗口。局域网里的其它程序（IDE 插件、聊天客户端、脚本、Agent 框架）只要把 `base_url` 指过来，就能直接调用上游模型。

> 本项目由同作者的 Python（FastAPI + PyInstaller）版本完整迁移而来。HTTP 接口、SQLite 表结构、密文格式与旧版一致，可以直接复用旧版 `data/` 目录里的账号与用量记录，账号不用重新登录。

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [功能](#功能)
- [下载 / 安装](#下载--安装)
- [快速上手](#快速上手)
- [接入客户端](#接入客户端)
- [界面说明](#界面说明)
- [目录结构](#目录结构)
- [数据与备份](#数据与备份)
- [开发](#开发)
- [打包](#打包)
- [接口清单](#接口清单)
- [常见问题](#常见问题)
- [性能数据](#性能数据)
- [修复记录](#修复记录)
- [免责声明](#免责声明)

---

## 它解决什么问题

上游只提供网页端 / 自家客户端，没有一个统一的、可以被第三方程序直接调用的接口。于是常见的麻烦是：

- IDE 里的 AI 插件、命令行工具、Agent 框架只认 OpenAI 或 Anthropic 协议，接不进来；
- 模型清单散落在网页里，想抄一个模型 ID 得手动选中复制；
- 每天要记得点签到，忘了就少积分；
- 多个账号换着用，得反复登录、手动切换，根本不知道哪个号还剩多少积分。

这个项目的做法很直接：在本机起一个 HTTP 服务，向下把上游的调用协议、鉴权、令牌刷新、账号轮换全部包掉；向上只暴露标准的 `/v1/chat/completions` 和 `/v1/messages`。客户端那边**只改一个 base_url**，别的都不用动。

---

## 功能

### 网关

- **OpenAI 兼容**：`GET /v1/models`、`POST /v1/chat/completions`
  - 流式（SSE）与非流式都支持
  - `tools` / `tool_choice` 函数调用、`reasoning` 推理字段、`usage` 用量回传
  - 图片输入（`image_url`）按上游能力透传
- **Anthropic 兼容**：`POST /v1/messages`、`POST /v1/messages/count_tokens`
  - 支持 `system`、`tools`、`max_tokens`、`stream`
  - 内部做 Anthropic ↔ OpenAI 协议互转，错误结构也按 Anthropic 规范返回
- **双鉴权**：`Authorization: Bearer <key>` 与 `x-api-key: <key>` 都能过，方便不同客户端
- **多账号轮换**：积分低于阈值自动换号、手动一键切换、令牌过期自动刷新
- **用量统计**：按模型 / 账号 / 状态码 / 时间区间筛选，可导出 CSV
- **请求优化**：可选请求体压缩与提示词优化，减少无效 token 消耗

### 管理界面（Electron 原生窗口）

- **概览**：网关状态、账号 / 模型 / 请求数统计、近 24 小时请求趋势（按真实钟点对齐）、路由分布、告警、最近日志
- **账号**：每个账号一张 **320×320 方形磁贴**，显示积分条、状态徽章，支持切换 / 刷新 / 测积分 / 删除
- **原生模型**：每个模型一张 **208×208 方形磁贴**，**点一下磁贴就复制模型 ID**，右上角有复制按钮
- **网关**（`/gateway`）：一张页面看全怎么接——OpenAI Base URL、Anthropic Base URL、本机与局域网地址、网关 Key 全部列出，每项一个复制按钮，照着填进客户端即可
- **签到日历**：按日汇总的签到记录、连续签到天数、自动签到开关
- **记录 / 设置**：用量明细、网关 key、端口、签到策略等

### 启动体验

- 窗口先显示内联启动页，服务就绪后自动切到管理界面，**不会出现白屏等待**
- 打开 exe 就会对全部启用账号**自动执行一次「立即签到」**，随后刷新上游模型列表，两件事都不阻塞窗口
- HTTP 服务跑在独立的 Node 子进程里，主进程只负责窗口 —— 服务再忙也不会把界面拖死
- 单实例锁：重复双击只会激活已有窗口，不会起第二个服务、抢同一个数据库

---

## 下载 / 安装

只提供 **Windows x64 安装版**，到 Releases 页面下载即可，无需登录 GitHub：

**[⬇ 下载 TraeWork2API-Setup-1.0.0.exe](https://github.com/linlinxaun/traework2api/releases/latest/download/TraeWork2API-Setup-1.0.0.exe)**

- 安装包约 **108 MB**，NSIS 安装器，可选安装目录，自动创建桌面与开始菜单快捷方式
- 安装后从桌面 / 开始菜单启动；数据保存在 `%LOCALAPPDATA%\TraeWork2API\data`
- **覆盖安装不会丢账号**（数据不在安装目录里，且首次启动会自动迁移旧位置的数据）
- 卸载时不会删数据目录，重装后账号和用量记录还在

> 不提供绿色版 / 单文件 portable。portable 每次启动都要把 100MB+ 自解压到临时目录，
> 冷启 20 秒以上，体验和安装版差距太大。需要免安装目录的话，打包后 `dist\win-unpacked\` 可以直接拷走用。

系统要求：Windows 10 1809 及以上 / Windows 11，64 位。

---

## 快速上手

1. 安装并启动，窗口自动打开，右下角能看到网关状态为「运行中」。
2. 打开「设置」，复制网关 Key（也可在数据目录的 `gateway_key.txt` 里看到）。
3. 记住地址：`http://127.0.0.1:8080`。端口被占用时会自动顺延，以窗口里显示的为准。
4. 在任意客户端里新建一个 OpenAI 兼容供应商：

   ```
   Base URL : http://127.0.0.1:8080/v1
   API Key  : <你的网关 Key>
   Model    : 到「原生模型」页点一下磁贴复制
   ```

5. 发一条消息验证。第一次请求会走账号令牌校验，日志里能看到完整上下游链路。

### curl 验证

```bash
# 模型清单
curl http://127.0.0.1:8080/v1/models \
  -H "Authorization: Bearer <你的网关 Key>"

# OpenAI 协议
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer <你的网关 Key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"<模型 ID>","messages":[{"role":"user","content":"你好"}],"stream":false}'

# Anthropic 协议
curl http://127.0.0.1:8080/v1/messages \
  -H "x-api-key: <你的网关 Key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"<模型 ID>","max_tokens":256,"messages":[{"role":"user","content":"你好"}]}'
```

### Python SDK

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8080/v1", api_key="<你的网关 Key>")

for chunk in client.chat.completions.create(
    model="<模型 ID>",
    messages=[{"role": "user", "content": "用一句话解释什么是反向代理"}],
    stream=True,
):
    print(chunk.choices[0].delta.content or "", end="")
```

### Node.js SDK

```js
import OpenAI from 'openai'

const client = new OpenAI({
  baseURL: 'http://127.0.0.1:8080/v1',
  apiKey: process.env.TRAEWORK_KEY,
})

const res = await client.chat.completions.create({
  model: '<模型 ID>',
  messages: [{ role: 'user', content: '你好' }],
})
console.log(res.choices[0].message.content)
```

---

## 接入客户端

只要客户端支持自定义 OpenAI / Anthropic 兼容端点，都能接。填法统一是「Base URL + Key + 模型 ID」三件事：

| 客户端类型 | 填什么 |
| --- | --- |
| Cherry Studio / ChatBox / LobeChat 等聊天客户端 | 供应商选 OpenAI 兼容，Base URL 填 `http://127.0.0.1:8080/v1` |
| VS Code / JetBrains 的 AI 插件 | 同上，部分插件要求 Base URL 不带 `/v1`，两种都试一下 |
| Cline / Roo Code / Continue 等编码 Agent | 同上，模型 ID 从「原生模型」页复制 |
| Claude Code 等 Anthropic 协议工具 | Base URL 填 `http://127.0.0.1:8080`，走 `x-api-key` |
| LangChain / LlamaIndex / Dify / n8n | 用 OpenAI 兼容节点，Base URL 同上 |
| 自己写的脚本 | 直接打 `/v1/chat/completions`，或 `/v1/messages` |

几点说明：

- **只在本机用**的话不用开防火墙。要让局域网其它设备访问，把 base_url 换成这台机器的内网 IP（如 `http://192.168.1.10:8080/v1`），并在系统防火墙放行该端口。
- 网关 Key 存在数据目录的 `gateway_key.txt`，也可以在「设置」里改；改完客户端要同步更新。
- 上游返回的错误会原样透出状态码和原因，客户端能正常显示「积分不足」「模型不可用」这类提示，而不是一律 500。

---

## 界面说明

- **概览**：一眼看今天的状态。请求趋势图横轴是真实本地钟点（如 `06 / 12 / 18 / 00 / 现在`），不是写死的刻度，所以凌晨启动也不会显示错位。
- **账号**：每个账号一张方形磁贴，磁贴里从上到下是账号名、积分条、状态徽章、操作按钮。积分条颜色随余量变化，一眼能看出哪个号快见底。
- **原生模型**：所有上游可用模型平铺成方形磁贴，鼠标移上去右上角出现复制按钮，点整张卡也能复制，复制成功有提示。列表会在启动时和点「刷新列表」时更新。
- **网关**：/gateway 专页，把「客户端该填什么」一次给全：OpenAI Base URL（`http://127.0.0.1:8080/v1`）、Anthropic Base URL（`http://127.0.0.1:8080`）、局域网地址（仅在 `HOST=0.0.0.0` 时有）、网关 Key，逐项可复制。
- **签到**：按日期汇总展示，一天一行。多个账号同一天签到会合并成「3 个账号 · 今日已签到 +300」，不会出现三行重复记录。

---

## 目录结构

```
traework2api/
├─ src/                     # 服务端（纯 Node 标准库，无 Web 框架）
│  ├─ server.js             # 启动入口：解析数据目录、监听端口、启动签到与模型刷新
│  ├─ api.js                # 路由表：/v1/* 与 /api/*
│  ├─ service.js            # 业务层：聊天主流程、重试、签到、换号、登录
│  ├─ upstream.js           # 上游 Trae 接口封装
│  ├─ store.js              # SQLite 持久化（node-sqlite3-wasm，免编译）
│  ├─ crypto.js             # AES-256-GCM，与 Python 版密文互通
│  ├─ anthropic.js          # Anthropic ↔ OpenAI 协议转换
│  └─ optimize.js           # 请求体压缩 / 提示词优化
├─ electron/
│  └─ main.js               # 主进程：窗口 + 启动页 + 拉起服务子进程 + 数据迁移
├─ web/                     # 前端静态资源（原生页面 + SPA 资源）
│  ├─ index.html            # SPA 外壳（概览 / 记录 / 设置）
│  ├─ accounts.html         # 账号页：方形磁贴
│  ├─ models.html           # 原生模型页：方形磁贴 + 点卡复制
│  ├─ gateway.html          # 网关页：Base URL / Key / 局域网地址，可复制
│  ├─ insights.html         # 用量页
│  └─ static/               # SPA bundle
├─ build/                   # 打包图标等构建资源
├─ installer/               # 本地构建产物（体积超限，不进仓库）
├─ package.json
└─ package-lock.json
```

---

## 数据与备份

运行时数据（**不进仓库**，已在 `.gitignore` 中排除）：

```
data/
├─ trae2api.db      # 账号、用量、设置（SQLite）
├─ secret.key       # 本地加密密钥
├─ gateway_key.txt  # 网关鉴权 Key
├─ runtime.json     # 服务子进程写入的实际端口
├─ server.log       # 服务日志
└─ server.stderr.log# 服务异常输出
```

数据目录位置：

| 安装形态 | 数据目录 |
| --- | --- |
| 安装版（推荐） | `%LOCALAPPDATA%\TraeWork2API\data` |
| 免安装目录 / 开发运行 | exe（或项目根）同级的 `data\` |

备份很简单：**退出程序后**把整个 `data` 文件夹复制走即可，恢复时原样放回。里面含账号凭据密文，别传给别人、别提交到代码仓库。

---

## 开发

```bash
npm install

# 只跑 HTTP 服务（用系统浏览器访问 http://127.0.0.1:8080）
npm run server

# 跑完整桌面应用
npm start
```

开发模式下如果提示找不到 electron 可执行文件（`node_modules` 里的 Electron 没下载 dist），
执行 `node node_modules/electron/install.js` 补齐，或者直接打包后运行 `dist\win-unpacked\TraeWork2API.exe`。

环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 服务端口，被占用时自动顺延，最多 +20 |
| `DATA_DIR` | 见上表 | 覆盖数据目录，方便多开或测试 |
| `WEB_DIR` | 自动探测 | 覆盖前端静态目录 |
| `ELECTRON_RUN_AS_NODE` | — | 由主进程注入，让 Electron 以纯 Node 方式跑服务子进程 |

技术选型说明：

- **不用 Express/Fastify**：服务只需要几十条路由，`node:http` + 一张路由表足够，少一层依赖、启动更快。
- **不用 better-sqlite3**：那是原生模块，要跟着 Electron 的 ABI 重编译，跨版本很痛苦。改用 `node-sqlite3-wasm`，纯 WASM，零编译，装完就能跑。
- **加密与旧版互通**：AES-256-GCM，密钥文件格式与 Python 版一致，所以可以直接接管旧数据。
- **服务独立进程**：Electron 主进程里跑 SQLite 会出现 `database is locked`（写全失败），所以服务拆成 `ELECTRON_RUN_AS_NODE=1` 的子进程，主进程通过 `runtime.json` 拿端口。这个设计同时解决了启动卡顿。

---

## 打包

```bash
npm run build           # NSIS 安装版 + zip，输出到 dist/
npm run build:portable  # 单文件 portable（不推荐）
```

产物：

- `dist\TraeWork2API-Setup-<version>.exe` —— NSIS 安装包，发布到 Releases 供下载
- `dist\TraeWork2API-<version>-win.zip` —— 免安装压缩包，本仓库不发布
- `dist\win-unpacked\` —— 免安装目录，启动最快，本地自测用

打包配置要点（`package.json` 的 `build` 段）：

- `nsis.oneClick=false`：允许用户选安装目录
- `nsis.deleteAppDataOnUninstall=false`：卸载不删数据
- `asarUnpack`：把 `node-sqlite3-wasm` 解出来，WASM 文件不能待在 asar 里
- `extraResources`：`web/` 原样拷进 `resources/web`，前端改动不用重新进 asar

> GitHub Release 单文件上限 100 MB，安装包约 108 MB，所以只能作为 Release 资源上传，不能提交进 git。

---

## 接口清单

**网关（需鉴权）**

- `GET /v1/models`
- `POST /v1/chat/completions`
- `POST /v1/messages`
- `POST /v1/messages/count_tokens`

**管理（本地，免鉴权）**

- 概览：`/api/dashboard`、`/api/system/info`
- 网关面板：`/api/system/gateway`（本机同源才返回地址与 Key）
- 账号：`/api/accounts`、`/api/accounts/:uid/{switch,refresh,test}`
- 模型：`/api/models`
- 积分：`/api/credits/*`
- 签到：`/api/checkin/{status,run,history}`
- 用量：`/api/usage`、`/api/usage/export`
- 其它：`/api/settings`、`/api/config`、`/api/mappings`、`/api/login`、`/health`

**页面**

- `/`（SPA 概览）、`/accounts`、`/models-page`、`/gateway`、`/insights`、`/authorize`（登录回调）

---

## 常见问题

**Q：端口 8080 被占了怎么办？**
不用管，服务会自动往后顺延（最多 +20），窗口标题栏和「设置」里显示的都是真实端口。也可以用 `PORT` 环境变量指定。

**Q：为什么打开就自动签到了？**
签到是白送的积分，且只有好处没有副作用，所以做成了启动即执行。不想这样就到「设置」里关掉自动签到（`checkin_on_start`）。

**Q：账号会掉线吗？**
令牌会自动刷新。真的失效时账号磁贴上会变成「失效」状态，重新登录一次即可，其它账号不受影响。

**Q：数据存在哪？换电脑怎么搬？**
见[数据与备份](#数据与备份)。退出程序后拷 `data` 整个目录，放到新机器相同位置即可。

**Q：为什么没有绿色版、没有 macOS 版？**
绿色版见上文说明（启动太慢）；当前只针对 Windows 打包，代码本身是跨平台的，需要的话自己改 `build` 配置打 mac/linux 包。

**Q：杀毒软件报毒？**
Electron 应用 + NSIS 安装器 + 未签名，是常见的误报来源。介意的话可以自己 `npm run build` 本地编译一份。

**Q：窗口白屏或一直停在启动页？**
先看 `data\server.log` 和 `data\server.stderr.log`。常见原因是数据库文件被另一个实例占用（确认没有重复启动），或 `node_modules` 里的 WASM 被安全软件拦了。

**Q：能不能给局域网 / 公网用？**
技术上把监听地址和防火墙放开就行，但**网关 Key 是唯一防线**，公网暴露风险自负。建议只在内网使用，或前面加一层带鉴权的反向代理。

---

## 性能数据

以下为作者本机实测（i5-8 代低压 U，机械硬盘环境偏差会更大）：

| 场景 | 窗口可见 | 服务就绪 |
| --- | --- | --- |
| 安装版 · 冷启（安装后首次） | ≈ 1.0–2.4 s | ≈ 2.9–3.3 s |
| 安装版 · 热启 | ≈ 0.8–1.5 s | ≈ 1.6–2.1 s |
| 免安装目录 `win-unpacked` | ≈ 0.8–1.5 s | ≈ 1.6–2.1 s |
| 旧单文件 portable（已弃用） | ≈ 19–28 s | 同左 |

---

## 修复记录

### 2026-12-13

- **流式请求中断会让服务子进程崩溃**：`upstream.js` 的 `close()` 里先 `getReader()` 锁住 body，再调用
  `body.cancel()` 抛 `ERR_INVALID_STATE (ReadableStream is locked)`，而 `cancel()` 返回的是 Promise，
  外层 `try/catch` 抓不到 rejection，未捕获异常直接把 Node 子进程带走，界面表现为黑屏卡死。
  现在只取消持有锁的 `reader`，没有 reader 时才回退到取消 body，并统一 `Promise.resolve(...).catch(() => {})`。
- **网关密钥接口的同源校验太弱**：`/api/system/key` 原来只在「带 Origin 且不是本机」时拒绝，跨站请求不带
  Origin 就能绕过。现在改为同时校验 `Sec-Fetch-Site` 与 `Host`，Host 必须是 `127.0.0.1 / localhost / ::1 / HOST`；
  新增的 `/api/system/gateway` 用同一套校验。
- **新增网关面板**：`/gateway` 页面 + `/api/system/gateway` 接口，一次给全 OpenAI / Anthropic Base URL、
  局域网地址与网关 Key，都带复制按钮；账号页、模型页、SPA 侧栏同步加了「网关」入口。
- **绿色版/开发版显示 0 个账号**：数据目录原来只认「exe 同级 `data\`」，换个目录运行就读到空库。
  现在同级没有 `trae2api.db`、而 `%LOCALAPPDATA%\TraeWork2API\data` 有时，直接复用共享目录。

### 从 Python 版迁移时

1. `logger.log(...)` 不存在 → 启动自愈任务抛 TypeError 直接把进程带走（已补 `log` 别名）。
2. Anthropic 出错时把对象直接交给 `res.end` → `ERR_INVALID_ARG_TYPE`，401/400 一律变 500（已统一走 `json()`）。
3. `Reply` 增加对象体兜底 `JSON.stringify`。

### 启动与界面

4. **启动慢**：portable 单文件每次自解压 → 改用 NSIS 安装版；窗口先显示内联启动页，实测 1–3 秒可见。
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

## 免责声明

仅供个人学习、研究与接口互操作使用。请遵守上游服务的用户协议与使用条款，不要用于商业转售、批量薅取或任何违反条款的用途。因使用本项目产生的一切后果由使用者自行承担，作者不对账号风险、服务中断或数据损失负责。

MIT License。
