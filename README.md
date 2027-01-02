# BiliToy Hub / TOY // HUB

> **⚠️ 教育目的声明（请务必阅读）**
>
> 本项目的全部代码、文档与构建物**仅供学习、研究、教育目的使用**。禁止商业用途；禁止用于违反哔哩哔哩用户协议、著作权或其他法律法规的行为。使用本工具产生的一切后果由使用者自行承担。
>
> 本项目不是哔哩哔哩官方项目，与哔哩哔哩没有任何隶属或合作关系。

[![License: MIT](https://img.shields.io/badge/license-MIT-5be1ff.svg)](LICENSE)

**仓库**：<https://github.com/cbxwsll/bili-toy-hub>  
**Toy Hub 网页**：<https://skylin.xin/project/toy-hub/>（已部署）  
**作者 B 站空间**：<https://space.bilibili.com/3493273855330891/>

一个面向 B 站 Toy（站内网页互动作品）的**网页启动器** + 自托管配套服务，同时保留传统 Windows 启动器：

- 搜索、分类浏览、打开 Toy；
- 网页端 Toy 广场：进入页面就能看到 B 站全部公开 Toy（分页 / 分类 / 搜索 / 推荐 / 每周），不登录也能浏览并进入游戏；
- **网页本身就是启动器**：Toy 内页和资源由服务端代理到本域名，运行在网页启动器外壳里；支持判定改写、真实 B 站资料、收藏和云存档都在网页内完成，不依赖 Windows 程序；
- 网页端可选 B 站登录：默认短信验证码，也可切换密码或二维码；登录状态保存在 Toy Hub 的 HttpOnly 会话 Cookie（180 天）。密码 / 验证码只用于这一次向 B 站换取登录态，不保存密码、短信验证码或 B 站 SESSDATA Cookie；
- 作品右上角齿轮：逐项改写本机前端读取到的**关注 / 点赞 / 投币 / 收藏 / 充电**判定；
- 真实读取 B 站账号资料；未登录时不会伪造登录信息。网页启动器不提供 B 站身份令牌（`getIdentityToken`），其余常见 SDK 能力见下方说明；
- 收藏、Toy Hub 账号、云存档副本；邮箱账号使用站点统一账号，B 站账号可独立存在并主动联合；
- 启动时可选推荐（可关闭；**永远不会因为未关注 / 未三连 / 未登录而阻止使用**）；
- 首次进入必须阅读免责与使用说明，尤其注明 Toy 官方云存档与本项目无关。

## 最重要的两条

### 1. 使用门槛：没有

本项目的网页启动器、Toy Hub 网页、Windows 启动器、收藏、云存档、账号功能都**不要求**你关注 UP 主、点赞、投币、收藏或充电。支持作者永远只是可选项。

作品自己可能设置关注 / 三连 / 充电门槛；网页启动器 / Windows 启动器的齿轮只在本机前端改写作品读取到的判定，**不会**修改 B 站服务器上的账号、关注、投币或充电状态。请勿用它规避付费或违反平台规则。

### 2. Toy 自身的官方云存档与本项目无关

**Toy 自身的官方云存档由哔哩哔哩及作品作者提供，与本项目无关。**  
网页启动器与 Windows 启动器齿轮里的“Toy 云存档”只是由你主动触发的、对作品官方 SDK 云存档数据的可选备份 / 恢复副本；本项目不对 Toy 云存档的完整性、可用性或丢失负责。相关疑问请不要联系本项目作者。

## 如何制作 B 站 Toy（参考）

本项目不是 Toy 发布平台；以下是官方公开流程的摘要，具体以平台最新页面为准：

1. 在 [Toy 发布平台](https://www.bilibili.com/toy/publish/) 登录并申请 Toy 权限；还没权限时，可在 [Toy 介绍页](https://www.bilibili.com/toy/intro) 关注官方账号（[哔哩哔哩Toy](https://space.bilibili.com/1211412540)）并按页面指引申请。权限通常在若干工作日内审核。
2. 准备纯前端作品：入口 `index.html` 放在 ZIP 根目录，入口文件不超过 1MB，整个包默认不超过 50MB（更大的包需在“创作者设置”申请）；平台只发布白名单内的文件后缀。
3. 进入发布平台上传 ZIP、填写标题 / 封面 / 图标 / 分类 / 访问 slug 与可见性（公开、链接可见、密码可见），提交审核；正常审核约 10 分钟。
4. 发布后可在“发布记录 → 管理 → 视频绑定”绑定**本人发布的视频**：一个 Toy 可绑定多个视频，一个视频只能绑定一个 Toy；绑定后 Toy 会出现在视频详情页下方，是获取视频流量的前提。绑定/解绑也可通过官方 `toy` CLI 的 `video bind` / `video unbind` 操作。
5. SDK / CLI 文档和入口在发布平台顶部；要读取关注、三连（点赞 / 投币 / 收藏）、充电等能力，需要账号已开通对应权限。官方创作者仓库见 [bilibili/toy](https://github.com/bilibili/toy)。

## 仓库结构

```text
bili-toy-hub/
├─ launcher/            # Windows 启动器（C# WinForms + WebView2）
│  ├─ web/              # 搜索页、齿轮注入脚本、权限弹窗
│  ├─ tests/            # 注入层 Node 单测
│  └─ ToyLauncher.csproj
├─ server/              # Toy Hub 服务端（Python 标准库 + SQLite）
│  ├─ web/              # Toy Hub 网页
│  ├─ server.py
│  ├─ API.md            # 接口契约
│  ├─ ecosystem.config.cjs
│  └─ Caddyfile.snippet
├─ start_launcher.bat
├─ start_local.ps1
├─ HANDOFF.md           # 迁移与交接记录
└─ LICENSE
```

## 功能

### 网页启动器

- 点「进入游戏」后，Toy 内页在网页启动器外壳的 iframe 中运行；不再跳转到 B 站官方页面；
- 右上角齿轮逐项控制关注 / 点赞 / 投币 / 收藏 / 充电、视频归属校验与深度兜底；
- 可选登录 B 站：默认短信验证码，可切换密码 / 二维码；登录后作品可读取真实昵称、头像、等级，支持判定改写照常生效；
- 「B 站账号 / 绑定」页面可登录、退出或切换 B 站账号；先登录站点账号再登录 B 站账号会自动合并；
- 收藏、云存档同步按钮在网页启动器设置面板里；云存档与排行榜默认保存在本机浏览器；
- 不依赖 B 站 Toy 发布权限，不读取也不修改 B 站服务器上的三连 / 充电状态；
- 适配桌面与移动端浏览器（Toy 本身的分辨率、陀螺仪、摄像头等能力仍由作品和浏览器决定）；
- 已知未实现：`getIdentityToken`、`getQrCode`、LLM、年度报告、部分 B 站专用会员能力；这些能力会以不支持返回。

### Windows 启动器（保留）

- 搜索 / 推荐 / 每周精选 / 分类 / 最近在玩；
- 卡片星标收藏；未登录时仅本机保存，登录 Toy Hub 后同步并合并；
- 任意 http/https 链接 / 本地镜像 / 第三方 Toy 页面同样可打开；
- 打开作品后，右上角齿轮控制本作判定：
  - 关注 UP 主
  - 点赞
  - 投币
  - 收藏
  - 充电解锁
  - 视频归属校验
  - 深度兜底（扫描作品自身缓存的解锁位）
- 账号资料始终来自真实 B 站数据；`getUserProfile` / `getIdentityToken` 被 Toy 调用时会弹出允许 / 拒绝确认；
- 云存档按钮读取 / 写入作品官方 SDK 的云存储（`getCloudStorage` / `setCloudStorage`），副本上传到 Toy Hub；
- 首次使用免责声明；右上角 GitHub 图标。

### Toy Hub 服务端

- 邮箱身份来自站点统一账号中心（`chat-app`，`/api/auth/*`），Toy Hub 不保存邮箱密码或邮箱会话；
- B 站身份独立（`b:<mid>`），可由站点账号主动绑定 / 联合（合并为 `u:<chat-app user id>`）；
- 联合后，邮箱令牌与 B 站令牌都解析到同一个账户，收藏 / 云存档数据合并；
- 收藏同步、云存档副本（JSON ≤ 1MB）、可见性统计；
- 公开 Toy 广场首页：进入 `/project/toy-hub/` 第一屏就是 Toy 广场；服务端通过 `GET /api/toys` 实时代理 B 站公开接口，避免浏览器 CORS，无需凭证；
- 管理页 / 支持页 / 首次访问免责声明 / GitHub 图标；
- 支持配置可热更新（`support.json`）；**没有任何关注 / 三连 / 充电验证门禁**。
- 网页端「进入游戏」由网页启动器承载，不再依赖 `bilitoy://` 或 Windows 程序；网页端 B 站登录默认使用短信验证码 + 极验，也可切换密码或二维码；
- 网页端只保存真实 B 站公开资料，不保存 B 站 SESSDATA；B 站账号可以独立存在，也可以与站点账号合并；

## 账号说明

| 身份 | 由谁提供 | 说明 |
| --- | --- | --- |
| 邮箱账号 | `skylin.xin` 站点统一账号中心（chat-app） | 注册 / 登录走站点 `/api/auth/*`；Toy Hub 通过 `TOY_HUB_AUTH_BASE` 校验会话；页面不要求邮箱验证码 |
| B 站账号 | 网页端 B 站登录（短信验证码 / 密码 / 二维码，`/api/bili/web/*`）或 Windows 启动器断言（`/api/bili/login`） | 可独立存在；先登录站点账号再登录 B 站会自动合并，也可由站点账号主动绑定；绑定后两种方式进入同一个账户 |

绑定规则：

- 一个 B 站账号只能属于一个邮箱账户；
- 绑定时，B 站独立账户的收藏 / 云存档合并到邮箱账户；同 toy 冲突时邮箱账户 / 较新的数据优先；
- 联合后，邮箱令牌和 B 站令牌都有效，指向同一个账户；
- 若 B 站账号已属于另一个邮箱账户，返回 409，不会自动合并两个邮箱账户。

## 快速开始

### 0. 直接用网页（推荐）

打开 <https://skylin.xin/project/toy-hub/>，点击任意 Toy 的「进入游戏」。需要真实 B 站资料时，点右上角的「B 站账号 / 绑定」登录一次即可。页面右上角的齿轮可开关支持判定改写。

### 1. 启动器

要求：Windows 10/11、Microsoft Edge WebView2 Runtime（Win11 自带）、.NET 10 WindowsDesktop Runtime。

```powershell
cd launcher
dotnet build ToyLauncher.csproj -c Release
.\bin\Release\net10.0-windows\BiliToyLauncher.exe
```

也可以运行仓库根目录的 `start_launcher.bat`（会尝试自动构建）。

启动器默认连接公开 Toy Hub：

```text
https://skylin.xin/project/toy-hub
```

可在 Toy Hub 面板里修改 Hub 地址。账号登录地址按站点根自动推导：公开部署时邮箱登录请求发送到 `https://skylin.xin/api/auth/*`。

### 2. Toy Hub 服务端

本地开发：

```powershell
cd server
.\run_local.ps1
# 或：python server.py
```

默认监听 `127.0.0.1:8788`。直接访问本地 `:8788` 时，邮箱登录需要同源存在站点账号中心（`/api/auth/*`）；公开部署时由 Caddy 提供该路由。

公开部署（pm2 + Caddy）：

当前公开部署：<https://skylin.xin/project/toy-hub/>（pm2 进程 `bili-toy-hub`，监听 `127.0.0.1:8788`，Caddy 路由 `/project/toy-hub*`）。

```bash
mkdir -p /projects/bili-toy-hub/{server,data,logs}
cd /projects/bili-toy-hub/server
pm2 start ecosystem.config.cjs
pm2 save
```

`ecosystem.config.cjs` 读取：

- `TOY_HUB_HOST=127.0.0.1`
- `TOY_HUB_PORT=8788`
- `TOY_HUB_DATA=/projects/bili-toy-hub/data`
- `TOY_HUB_AUTH_BASE=http://127.0.0.1:8080`（站点统一账号中心）

Caddy 路由见 `server/Caddyfile.snippet`；`/api/auth/*` 必须继续由站点账号中心处理。详见 [server/README.md](server/README.md) 与 [server/API.md](server/API.md)。

## 首次使用提示

启动器与 Toy Hub 网页首次进入时都会显示免责声明，内容包括：

- 仅供学习 / 教育目的；
- 不修改 B 站服务器状态，齿轮只影响本机前端判定；
- **Toy 官方云存档由 B 站 / 作者提供，与本项目无关**；
- 支持行为（关注 / 点赞 / 投币 / 收藏 / 充电）不是使用条件；
- 使用风险由使用者自行承担。

该提示是一次性的阅读确认，不是功能门槛。网页底部“免责声明（教育目的）”可再次打开。

## 数据与隐私

- 启动器把 WebView2 登录态保存在程序旁的 `data/WebView2/`，Toy Hub 会话保存在 `data/hub.json`；不会上传 B 站 Cookie；
- 启动器只向 Toy Hub 提交：你主动绑定的 B 站 `mid` / 昵称 / 头像 / 等级、收藏信息、你主动备份的 Toy 官方 SDK 云存档副本；
- 网页端 B 站登录时，密码只在当前请求中经 HTTPS 发送到 Toy Hub，再由服务端转发给 B 站登录接口；Toy Hub 不保存密码，也不保存 B 站的 SESSDATA Cookie。登录成功后只保留 B 站公开资料和一个 HttpOnly 的 Toy Hub 会话 Cookie；
- Toy Hub 不保存邮箱密码或邮箱会话；邮箱身份由站点账号中心提供；
- Toy Hub 数据库默认在 `server/data/toyhub.db`，公开部署时为 `/projects/bili-toy-hub/data/toyhub.db`。

## 已知限制

- 齿轮只影响前端；作品若把解锁结果缓存到自己的状态对象，可打开“深度兜底”，但个别作品仍可能需要刷新页面或重新检测；
- 不同作品的缓存 / 检测方式不同，无法保证对每个新作品 100% 生效；
- 云存档副本依赖作品自身提供官方 SDK 云存储接口；作品未提供时齿轮会提示无法备份；
- 网页启动器无法提供 B 站的 `getIdentityToken` 等服务端身份能力，也不能绕过 B 站本身的登录风控；触发 B 站手机验证时会提示稍后重试或先用游客模式；
- 部分 Toy 在 B 站被登录 / 水印限制：如果公开的非版本化入口存在，网页启动器会以「兼容模式」运行并在齿轮面板标注；如果版本化入口 302 跳转到公开构建（例如 `fx-simple`），会直接使用跳转后的构建；两者都没有时显示「在 B 站打开」说明页，不伪造 B 站登录态；
- 部分作品按横屏或桌面操作设计，手机浏览器不会自动横屏；需要按作品提示旋转手机，个别作品在手机上仍可能无法完整操作；
- 大型 3D / 音源类作品首次进入需要下载数十 MB 贴图或音频，耗时受服务器出口带宽限制（本项目服务器约 5Mbps）；之后同一地址会走浏览器长期缓存，重新进入通常很快；
- 本地直接启动 Toy Hub 时邮箱登录需要同源账号中心；公开部署（Caddy）是完整形态；
- 邮箱 / 密码找回、改昵称等由站点账号中心负责，不在 Toy Hub 内；
- 本项目不提供任何绕过付费、伪造登录、修改 B 站服务器数据或批量刷量的功能。

## 开发与测试

```powershell
# 注入层单测
$env:ELECTRON_RUN_AS_NODE='1'
& 'C:\Path\To\DSH\DeepSeek Harness.exe' launcher\tests\test-inject.cjs

# 服务端 API 烟测（使用临时假 auth，不会碰真实账号库）
cd server
python smoke_test.py
```

当前 `server/smoke_test.py` 为 **175 passed, 0 failed**，覆盖 Toy 广场代理、真实内页构建号解析、版本化入口跳转构建解析、兼容入口回退、外壳加载提示、gzip 透传、内容哈希资源缓存、`.hdr` 压缩、B 站验证码 / 密码 / 二维码登录、会话合并、账号绑定 / 解绑等。

## 致谢

- Toy SDK 方法 / 返回结构研究参考了社区项目：[Bilibili-NoToyKidnapping](https://github.com/Transcriptase730/Bilibili-NoToyKidnapping)、[BiliToyBypass](https://github.com/yumiao-dev/BiliToyBypass)、[bilibili-toy](https://github.com/imba97/bilibili-toy)；
- 二维码渲染使用仓库内附带的 `qrcode` v1.5.1（MIT，见 `server/web/qrcode.LICENSE.txt`）；
- 服务端网页与启动器界面仿照 `skylin.xin` 主页的编辑排版风格；
- WebView2 由 Microsoft Edge 提供；Toy SDK、Toy 内容与 B 站账号数据的所有权归哔哩哔哩及对应作者所有。

## 许可

[MIT](LICENSE)。使用前请再次阅读上方“教育目的声明”和“Toy 官方云存档”两项。
