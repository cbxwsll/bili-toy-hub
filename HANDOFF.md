# BiliToy Hub 交接记录

本文件记录本轮从空工作区到可部署项目的关键决策与现状，方便后续接手。**不包含任何服务器密码、SSH 密钥或账号令牌。**

## 用户目标（按对话顺序）

1. 做一个 B 站 Toy 启动器：可搜索、打开作品、始终留在自己的玩具环境；
2. 模拟 B 站对关注 / 点赞 / 投币 / 收藏 / 充电的判定，但**不要伪造登录信息**；Toy 申请账号资料时弹窗确认；只有“支持”类判定可改写；
3. UI 模仿 `skylin.xin` 主页的编辑排版风格（奶油纸面、墨黑、衬线大标题、黑色药丸按钮、发丝细线）；
4. 同时做一个 Toy Hub 服务器网页，与启动器配套；
5. 收藏、云存档、邮箱 / B 站双账户可联合；**邮箱也接入服务器账户体系**；
6. 不做任何验证门禁；像 PCL2 一样偶尔推荐网页 / 邮箱登录，有邮箱就不再提示，求关注三连但**不强制**；
7. 账户：B 站独立、服务器独立，绑定 / 联合后任一种登录方式进入同一个账户；
8. 完成后开源；右上角 GitHub 图标跳转到项目；
9. 首次使用提示，尤其注明**教育目的**；
10. 明确 Toy 自身的官方云存档与本项目无关。

## 关键决策

- 启动器：C# WinForms + WebView2，直接加载真实 B 站 Toy 页面（保留官方 Toy 外壳），在文档创建时注入脚本接管 `window.toy`。
- 注入层：
  - 用 `Object.defineProperty` 接管 `window.toy`；包装 `getAuthorRelation` / `getVideoUserActions` / `getChargeUnlock` / `getAuthorVideos` / `isSupport` / `getAbilities`；
  - 保留真实方法，用真实数据合并被强制开启的字段；关闭开关时透传真实值；
  - `getUserProfile` / `getIdentityToken` 不伪造；Toy 调用时由顶层启动器框架弹出允许 / 拒绝弹窗；选择仅本次会话有效；
  - 云存档：齿轮读取作品官方 SDK 的 `getCloudStorage` / `setCloudStorage`，通过 C# 桥接上传 / 读取 Toy Hub 副本；不控制 B 站官方云存档；
  - `fetch` 兜底拦截 SDK 同类接口；`deep` 开关扫描作品内部缓存状态位。
- 启动器与 Toy Hub 网页统一为 `skylin.xin` 主页风格（奶油纸面 / 墨黑 / 红色点缀 / 衬线大标题）；启动器保留专属 topbar + 齿轮 + 权限弹窗 + 首次免责声明 + 右上角 GitHub 图标。
- 服务端：Python 标准库 + SQLite；`TOY_HUB_AUTH_BASE` 指向站点统一账号中心 chat-app（`/api/auth/*`）。
  - 邮箱身份 = chat-app 的站点用户（`u:<id>`），Toy Hub 不保存密码 / 邮箱会话；
  - B 站身份独立（`b:<mid>`），可 `POST /api/bili/login` 独立登录；
  - 绑定 / 联合：`POST /api/bili/link` 把 `b:<mid>` 合并到 `u:<id>`；两种令牌之后都指向同一个账户；两个不同邮箱账户之间不自动合并（409）；
  - 收藏 / 云存档按 `owner_key` 存储；合并时收藏并集，云存档同 toy 取较新，tie 取目标账户；
  - 第一次进入网页 / 启动器都有免责声明弹窗；GitHub 图标和 `project_url` 已接入；
  - 无任何“必须关注 / 三连 / 充电 / 验证才能使用”的逻辑。
- 部署：Toy Hub 挂在 `https://skylin.xin/project/toy-hub/`，Caddy `handle_path /project/toy-hub*` → `127.0.0.1:8788`；`/api/auth/*` 保持由站点 chat-app 处理；pm2 名 `bili-toy-hub`。
- 启动器默认 Hub：`https://skylin.xin/project/toy-hub`；账号登录基址由 `/project/...` 自动推导为 `https://skylin.xin`。
- 开源仓库：<https://github.com/cbxwsll/bili-toy-hub>。
- 作者 B 站空间：<https://space.bilibili.com/3493273855330891/>。

## 文件

- `launcher/`：C# 启动器；`web/inject.js` 是核心注入脚本；`tests/test-inject.cjs` 是注入逻辑单测；`HubClient.cs` 是 Toy Hub 客户端（登录 / 收藏 / 云存档 / B 站联合）。
- `server/`：`server.py`（HTTP + SQLite + Toy 广场 / 网页 Toy 代理 + B 站网页登录）、`web/`（Toy Hub 网页与网页启动器适配层）、`API.md`（接口）、`smoke_test.py`（150 项）、`ecosystem.config.cjs`、`Caddyfile.snippet`、`run_local.ps1`。
- `start_local.ps1` / `start_launcher.bat`：本地开发与启动入口。
- 公开部署相关：`server/Caddyfile.snippet`、`server/ecosystem.config.cjs`。

## 已验证

- `launcher/tests/test-inject.cjs`：27 项全部通过（真实账号数据 / 权限弹窗 / 关注三连充电开关 / 混合开关 / 云存档原方法）。
- `launcher`：`dotnet build -c Release` 通过（仅 WindowsBase 版本警告）。
- `server/smoke_test.py`：175 passed, 0 failed（追加真实构建号解析、版本化入口跳转构建解析、登录限制作品回退、外壳加载提示、gzip 透传、内容哈希资源长期缓存、`.hdr` 压缩、B 站短信 / 密码 / 二维码登录、会话合并、账户绑定入口等）。
- 网页端用 headless 浏览器通过 Caddy 风格前缀验证过注册 / 退出 / 登录 / 收藏 / 云存档 / 支持页 / 前缀资源（服务端版本 2.0.0 交付说明记录）。
- 公开部署已验证：`https://skylin.xin/project/toy-hub/` 返回 200，`/project/toy-hub` 308 到尾斜杠，`/api/health` 与 `/api/support` 正常，页面包含首次免责声明（`firstRunModal`）、GitHub 图标和页脚免责声明；站点 `/api/auth/me` 仍由 chat-app 处理（401）。
- Toy Hub 首次访问免责声明与 GitHub 图标已加入服务端网页；启动器首次免责声明、GitHub 图标、Hub 面板与云存档按钮已接入。
- 网页首屏已改为公开 Toy 广场：未登录进入即显示实时列表，支持分页、分类、搜索、每日推荐与每周精选，点击直达 B 站作品；登录只影响收藏 / 云存档 / 账户。
- 网页主按钮已改为「进入游戏」，由网页启动器承载：`/play/<slug>/<id>-v<version>/` 外壳 + 同源 iframe 代理 Toy 内页，服务端移除官方宿主 SDK、注入 `play-shim.js`，不再依赖 `bilitoy://` 或 Windows 启动器。
- 运行器不再把公开 `version` 当内页构建号：会读取 B 站 Toy 外壳中的 iframe 定位真实内页；登录 / 水印限制作品若版本化入口 302 到公开构建（如 `fx-simple` 的 `-v9` → `-v51748`）会跟随该跳转，再回退公开非版本化入口并在齿轮面板标注「兼容模式」；没有公开入口则显示说明页和「在 B 站打开」。全程不使用或保存 B 站 SESSDATA。
- Toy 资源代理会向 B 站请求 gzip，并在浏览器支持时直接透传压缩字节；HTML 仍解压后注入适配层再按需压缩。资源缓存从 300 秒延长到 86400 秒，避免首次进入时因未压缩大资源拖慢加载、触发作品自身的首屏超时。
- 带内容哈希的 Toy 静态资源使用 `Cache-Control: public, max-age=31536000, immutable`；其他资源 86400 秒。`.hdr` / `.gltf` / `.wasm` 等可压缩二进制在浏览器支持时也会 gzip（实测 `.hdr` 可压到约 79%）。大型 3D 作品首次进入仍受服务器约 5Mbps 出口带宽限制。
- 网页适配层提供 `window.toy` 的存储、作者、支持判定改写、齿轮、收藏 / 云存档同步；网页 B 站登录默认短信验证码，可切换密码 / 二维码，Toy Hub 以 HttpOnly Cookie 保留 180 天；密码、验证码与 B 站 SESSDATA 不落库。
- 移动端：外壳有加载提示；网页启动器在窄屏只保留齿轮按钮，登录 / 返回入口收进齿轮面板，并加安全区适配，避免顶部一整排按钮遮挡作品。
- 网页站内新增 `bili-login.html` / `bili-login.js` 和 Toy 广场的「B 站账号 / 绑定」入口；B 站独立登录时可在账户页登录站点账号并自动合并。
- 网页启动器暂不提供 `getIdentityToken` 等服务端身份能力；未实现能力返回不支持，不伪造。

## 仍需人工确认

- 用真实站点账号走一遍邮箱注册 / 登录 → 网页 B 站登录（需实际 B 站账号 / 极验）→ 收藏 / 云存档 / 解绑；
- 在真实手机浏览器上检查 `/play/...` 的视口、齿轮按钮、登录弹窗和极验；
- 启动器首次使用弹窗、GitHub 图标、Hub 面板在真实 WebView2 中的视觉检查（当前机器用工具拉起 GUI 进程不稳定，建议直接运行 `launcher\bin\Release\net10.0-windows\BiliToyLauncher.exe`）；
- 在仓库中确认无 `data/`、`bin/`、`obj/`、本地 SQLite、`hub.json`、`support.json`、任何密码 / 密钥 / Cookie；
- 把 GitHub 仓库设为 Public，并检查 LICENSE / README 的免责声明。

## 明确不做

- 不做任何关注 / 三连 / 充电的强制验证门禁；
- 不伪造登录信息、不修改 B 站服务器上的账号 / 互动 / 付费状态；
- 不提供绕过付费、刷量、批量操作或规避平台规则的功能；
- 不对 Toy 官方云存档的完整性、可用性或丢失负责。
