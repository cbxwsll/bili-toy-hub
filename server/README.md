# BiliToy Hub 服务端

Bilibili Toy 网页启动器与自托管配套服务：公开 Toy 广场、网页内运行 Toy、站点统一账户登录、可选 B 站登录（验证码 / 密码 / 二维码）、收藏、云存档、B 站账号独立登录与绑定合并，以及可选的支持作者页面。

**没有任何使用门槛**：不需要邮箱验证码，不要求关注 / 点赞 / 投币 / 收藏 / 充电，也没有任何验证或任务解锁步骤。支持作者永远只是可选项。

- 进入网页第一屏就是公开的 **Toy 广场**：实时读取 B 站 Toy 公开接口，按分类 / 搜索 / 推荐 / 每周分页浏览；「进入游戏」由**网页启动器**承载（服务端代理 Toy 内页与资源、注入 `window.toy` 适配层、改写支持判定），「B 站打开」是备选；浏览与游客游玩不需要登录。
- 网页端提供可选 B 站账号登录：默认短信验证码，也可切换密码或二维码；Toy Hub 只保存真实 B 站公开资料，密码 / 验证码 / B 站 SESSDATA 都不落库；登录状态由 HttpOnly 会话 Cookie 保留 180 天。
- 仅使用 Python 3 标准库（`http.server`、`sqlite3`、`secrets`、`urllib` 等），**零 pip 依赖**。
- 邮箱身份完全交给**站点统一账户中心（chat-app）**：Toy Hub 不保存密码，也没有自己的邮箱会话表。
- 前后端同源；前端资源与 Toy Hub API 使用相对 URL（可挂在反向代理前缀下），站点登录 / 注册 / 登出故意使用站点根绝对路径 `/api/auth/*`。
- 默认只监听 `127.0.0.1:8788`。
- 启动器对接用的精确接口契约见 [`API.md`](API.md)；部署配置见 `ecosystem.config.cjs`（pm2）与 `Caddyfile.snippet`（Caddy）。

---

## 1. 快速开始（本机）

要求 Python **3.9+**（标准库自带 SQLite 3.24+，支持 upsert）。

```powershell
cd D:\server\bili-toy-hub\server
.\run_local.ps1
# 或者：
python server.py
```

- API 基础地址：<http://127.0.0.1:8788>（`GET /` 是控制台页面）。
- `run_local.ps1` 依次尝试：`$env:TOY_HUB_PYTHON` → PATH 上的 `python` / `python3` → `py -3` → DSH 自带运行时（`%DSH_HOME%\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe`，以及 `%USERPROFILE%\.dsh\...` 下的同一路径）。参数：`-Port 8788`、`-DataDir D:\toyhub-data`、`-BindHost 127.0.0.1`；启动前打印 URL。
- 本机直连时 `GET /api/health`、`/api/support`、`/api/bili/login`、`/api/bili/link` 等均可用；但**网页上的“登录 / 注册”会请求站点根 `/api/auth/*`**。本机直连 8788 时这些路径没有 chat-app，(web) 登录会提示“站点账户接口不可用”。要让本机页面登录，需要像部署环境一样把 `/api/auth/*` 和 `/project/toy-hub/*` 放在同一个源下（见第 2 节 / 生产环境的 Caddy），或直接用启动器 / curl 带令牌调用 Toy Hub API。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TOY_HUB_HOST` | `127.0.0.1` | 绑定地址；对外暴露请放在 HTTPS 反向代理后 |
| `TOY_HUB_PORT` | `8788` | HTTP 端口 |
| `TOY_HUB_DATA` | `<server>/data` | 数据目录；数据库为 `<目录>/toyhub.db` |
| `TOY_HUB_SUPPORT` | `<server>/support.json` | 支持页配置文件路径（可选） |
| `TOY_HUB_AUTH_BASE` | `http://127.0.0.1:8080` | 站点统一账户中心（chat-app）基址；Toy Hub 通过 `<该地址>/api/auth/me` 校验邮箱身份 |
| `TOY_HUB_BILI_BASE` | `https://api.bilibili.com` | 可选：Toy 广场代理访问的 B 站公开接口基址；测试 / 镜像时覆盖 |
| `TOY_HUB_PLAY_BASE` | `https://www.bilibilitoy.com` | 可选：Toy 内页 / 资源代理上游基址；测试 / 镜像时覆盖 |
| `TOY_HUB_WEB_BASE` | `https://www.bilibili.com` | 可选：读取 Toy 外壳页以解析真实内页构建号的基址；测试 / 镜像时覆盖 |
| `TOY_HUB_PASSPORT_BASE` | `https://passport.bilibili.com` | 可选：B 站网页登录（极验 / RSA 密码）上游基址；测试 / 镜像时覆盖 |

### 数据路径

| 路径 | 内容 |
| --- | --- |
| `data/toyhub.db` | SQLite 数据库（另有 `-wal` / `-shm` 伴随文件） |
| `web/` | 静态前端：`index.html`、`styles.css`、`app.js`、`bili-login.html`、`bili-login.js`、`play-shim.js`；Toy 内页由 `/play/...` 代理 |
| `support.json` | 可选的支持链接配置（由 `support.json.example` 复制，不纳入版本控制） |
| `ecosystem.config.cjs` | pm2 进程配置（部署用） |
| `Caddyfile.snippet` | Caddy 反向代理片段（部署用） |
| `smoke_test.py` | 端到端冒烟测试（标准库，自带假的站点账户中心） |
| `API.md` | 给启动器客户端 / 联调用的精确 API 契约 |

数据库结构版本为 **2**（`PRAGMA user_version = 2`，按 `owner_key` 存数据）。此前“Toy Hub 自建邮箱账户”的本地数据库不会被迁移：首次启动检测到旧结构时会重建表（未生产部署过旧模型）。

---

## 2. 部署（`/project/toy-hub/` 前缀 + Caddy + pm2 + 站点 SSO）

文件已经准备好，**不会自动部署**。服务器上的推荐布局：

```text
/projects/bili-toy-hub/server/   本目录内容（server.py、web/、support.json、ecosystem.config.cjs ...）
/projects/bili-toy-hub/data/     TOY_HUB_DATA（SQLite 数据库，首次启动自动创建）
/projects/bili-toy-hub/logs/     pm2 日志目录（先 mkdir -p /projects/bili-toy-hub/logs）
```

1. 把本目录复制 / 上传到 `/projects/bili-toy-hub/server/`，按需创建 `logs/` 并放置 `support.json`。
2. 启动（`ecosystem.config.cjs` 已设置 `name=bili-toy-hub`、`script=python3`、`args=server.py`、`cwd=/projects/bili-toy-hub/server`、`TOY_HUB_HOST=127.0.0.1`、`TOY_HUB_PORT=8788`、`TOY_HUB_DATA=/projects/bili-toy-hub/data`、`TOY_HUB_AUTH_BASE=http://127.0.0.1:8080`、`max_memory_restart=280M`、日志文件）：

   ```bash
   cd /projects/bili-toy-hub/server
   pm2 start ecosystem.config.cjs
   pm2 save
   ```

   如果 pm2 找不到 `python3`，把 `script` 改成绝对路径（如 `/usr/bin/python3`）。
3. 在现有的 `skylin.xin` site block 中、与其他 `/project/...` 路由并列，加入以下内容（详见 `Caddyfile.snippet`）：

   ```caddyfile
   redir /project/toy-hub /project/toy-hub/ 308

   handle_path /project/toy-hub* {
       reverse_proxy 127.0.0.1:8788
   }
   ```

   - `handle_path` 会先剥掉 `/project/toy-hub` 再转发，后端仍收到 `/`、`/styles.css`、`/api/...`。
   - 站点根 `/api/auth/*` 继续由原有 chat-app（`127.0.0.1:8080`）处理，**不要**把这些路径路由到 Toy Hub，也不要给 Toy Hub 单独建 site block。
   - 前端 `index.html` 用相对资源 `styles.css` / `app.js`；Toy Hub API 全部经 `apiUrl()` 去掉开头 `/`（相对当前页面目录）；只有站点账户接口用绝对路径（`siteAuthUrl()` → `/api/auth/register|login|logout`）。因此在 `https://skylin.xin/project/toy-hub/` 下，Toy Hub 请求自动落到 `/project/toy-hub/api/...`，站点登录落到 `/api/auth/...`。
   - **公开 URL 必须带结尾斜杠**（`redir` 负责把不带斜杠的地址 308 过去），否则浏览器会把相对资源解析到 `/project/` 下。
   - chat-app 的 `skylin_sso` Cookie 需为 `Domain=.skylin.xin`（HttpOnly），这样浏览器才会在访问 `/project/toy-hub/` 时也发送它；Toy Hub 只提取并转发该 Cookie（或 `Authorization: Bearer`）给 `TOY_HUB_AUTH_BASE/api/auth/me`。
4. 启动器调用前缀地址时，基址写 `https://skylin.xin/project/toy-hub`（**不要**带结尾斜杠），再接 `/api/...`；站点账户（邮箱）接口在站点根 `https://skylin.xin/api/auth/...`。本机调试仍可直接用 `http://127.0.0.1:8788`。

最终启动命令：

```bash
# 本机 Windows
cd D:\server\bili-toy-hub\server; .\run_local.ps1
# 服务器（pm2，部署布局 /projects/bili-toy-hub）
cd /projects/bili-toy-hub/server && pm2 start ecosystem.config.cjs
# 直接运行
python3 server.py          # Windows: python server.py
```

服务端读取的环境变量名：`TOY_HUB_HOST`、`TOY_HUB_PORT`、`TOY_HUB_DATA`、`TOY_HUB_AUTH_BASE`，以及可选的 `TOY_HUB_SUPPORT`。

---

## 3. 账户与身份模型（站点 SSO）

Toy Hub **不再保存邮箱密码、邮箱验证码或自己的邮箱会话**。它只有两类身份：

| 身份 | `owner_key` | 创建 / 登录方式 | 凭证 |
| --- | --- | --- | --- |
| 站点邮箱用户 | `u:<chat-app user id>` | 站点根 `POST /api/auth/register` / `POST /api/auth/login`（chat-app） | chat-app 的 SSO `token`（Bearer）或 `skylin_sso` Cookie，由 Toy Hub 交给 chat-app 校验 |
| 独立 B 站身份 | `b:<mid>` | Toy Hub `POST /api/bili/login`（启动器断言身份） | Toy Hub 签发的稳定 `bili_token` |

- 两类身份默认相互独立，各自拥有收藏与云存档。
- 用站点账号调用 `POST /api/bili/link` 绑定 `mid` 后，若该 `mid` 还是独立 B 站身份，就把 `b:<mid>` 的数据并入 `u:<id>`，`bili_links.owner_key` 改为 `u:<id>`；**旧 `bili_token` 继续有效**，并从此解析到站点账户。
- 若 `mid` 已属于**另一个站点账户**，返回 `409`，不自动合并邮箱账号。
- 一个站点账户可以绑定多个 B 站账号。

### 3.1 校验站点身份

Toy Hub 对每个使用 SSO 凭证的请求调用：

```http
GET {TOY_HUB_AUTH_BASE}/api/auth/me
Authorization: Bearer <token>          # 请求带 Bearer 时
# 或
Cookie: skylin_sso=<cookie value>       # 请求只带 skylin_sso Cookie 时
```

- chat-app 返回 `2xx` 且带 `user.id` → 视为有效，`owner_key = u:<user.id>`；`user` 原样透传并补上 `nickname` / `display_name`。
- chat-app 返回 `400/401/403` → 视为未登录（Toy Hub 返回 `401`）。
- chat-app 不可达、超时（6 秒）、`5xx` 或返回异常 → Toy Hub 返回 **`503`**（`站点账户服务暂不可用，请稍后重试`）。Toy Hub 不缓存“已登录”状态，也不存在本地会话兜底。
- 通过 SSO 见过的用户会写入 `email_users` 缓存（仅 `user_id` / `email` / `nickname` / 更新时间），用于合并后由 `bili_token` 返回站点账户的昵称邮箱，或在 chat-app 暂时不可用时让已合并的 B 站令牌继续可用。

### 3.2 统一的 `GET /api/auth/me`

这个接口由 Toy Hub 自己实现（不是盲代理）。凭证解析顺序：

1. `Authorization: Bearer <token>`：先查 `bili_links.bili_token`；命中则用 B 站身份；未命中则交给 chat-app 校验（SSO 会话令牌）。
2. `X-Bili-Token: <token>`：只按 B 站令牌处理。
3. `Cookie: skylin_sso=<...>`：交给 chat-app 校验。
4. 都没有 → `401`。

响应（两种形态）：

```json
{
  "ok": true,
  "auth_kind": "email",
  "via": "sso_bearer",
  "owner_key": "u:101",
  "user": { "id": 101, "email": "alpha@example.com", "nickname": "Alpha", "username": "user101", "display_name": "Alpha" },
  "bili_links": [ { "mid": "900001", "uname": "BiliSoloBound", "face": "", "level": 6, "created_at": "2026-12-29T15:00:00Z" } ],
  "favorites_count": 3,
  "cloud_count": 4
}
```

```json
{
  "ok": true,
  "auth_kind": "bili",
  "via": "bili_token",
  "owner_key": "b:900001",
  "user": { "mid": "900001", "uname": "BiliSolo", "face": "", "level": 5, "created_at": "2026-12-29T15:00:00Z", "display_name": "BiliSolo" },
  "bili_links": [ { "mid": "900001", "uname": "BiliSolo", "face": "", "level": 5, "created_at": "2026-12-29T15:00:00Z" } ],
  "favorites_count": 0,
  "cloud_count": 0
}
```

- `auth_kind` 表示解析到的身份类型：`email` = 已归属某个站点账户（包括已被合并的 B 站令牌），`bili` = 独立的 B 站身份。
- `via` 是本次实际使用的凭证来源：`sso_bearer` / `sso_cookie` / `bili_token`。
- 已被合并的 B 站令牌调用时：`via: "bili_token"`、`auth_kind: "email"`、`owner_key: "u:<id>"`，`user` 为站点账户。
- `user.nickname`、`user.display_name` 对站点用户均存在；独立 B 站身份的 `user` 以 `mid/uname/face/level/...` 标识，没有 `id/email`。

### 3.3 B 站登录（`POST /api/bili/login`，公开，启动器断言）

- `mid` 不存在：创建独立 B 站身份（`owner_key = b:<mid>`，`display_name = uname`），签发新的稳定 `bili_token`。
- `mid` 已存在：更新 `uname` / `face` / `level`，**返回原来的 `token`**；如果它已被合并，`user` 是所属站点账户（`auth_kind: "email"`），否则是 B 站身份（`auth_kind: "bili"`）。
- 响应：`{ok, token, user, bili, auth_kind, owner_key}`。

### 3.4 绑定 / 合并（`POST /api/bili/link`，需要站点账户认证）

只能使用 chat-app 的 SSO 凭证（Bearer SSO 令牌或 `skylin_sso` Cookie）；**任何 `bili_token`（包括已合并的）调用都返回 `403`**。

| `mid` 当前状态 | 结果 |
| --- | --- |
| 未关联 | 关联到当前站点账户 `u:<id>`，生成新 `bili_token` |
| 已关联到当前站点账户 | 更新 `uname/face/level`，返回原 `bili_token` |
| 已关联到独立 B 站身份 `b:<mid>` | **合并**进当前站点账户（见下），保留原 `bili_token` |
| 已关联到另一个站点账户 | `409`，不改动任何数据 |

合并事务（原子）：

1. **收藏**：取并集；相同 `toy_id` 保留站点账户（目标）的一条。
2. **云存档**：取并集；相同 `toy_id` 保留 `updated_at` 更新的一份；时间相同保留站点账户的。
3. `bili_links.owner_key` 从 `b:<mid>` 改为 `u:<id>`（原 `bili_token` 随链接一起转过去）。
4. 删除源 `b:<mid>` 的收藏与云存档行（已并入目标）。

### 3.5 解绑（`DELETE /api/bili/link/<mid>`，需要站点账户认证）

- 只能解绑当前站点账户自己的关联；别人的 `mid` → `409`；不存在 → 幂等 `{ok:true}`。
- 解绑立即吊销该 `mid` 的 `bili_token`（再用 → `401`）；站点账户及其余数据不受影响。
- 解绑后再次 `POST /api/bili/login` 会创建一个新的独立 `b:<mid>` 身份（新令牌，不会继承已并入站点账户的数据）。
- 只有 B 站令牌（没有站点 Cookie / SSO 令牌）时不能调用解绑；已合并的浏览器会话同时携带站点 Cookie 时，可以按站点身份解绑。要停用独立的 B 站身份，可直接退出 B 站登录。

### 3.6 站点账号登录 / 注册 / 登出（chat-app）

- **注册**：`POST /api/auth/register`（站点根，chat-app）`{email, nickname, password}`。前端表单收集邮箱、密码、昵称（可选）；昵称为空时由邮箱 `@` 前部分截取最多 20 字符派生；密码至少 6 位。**页面没有邮箱验证码输入，也不发送验证码。**
- **登录**：`POST /api/auth/login`（站点根，chat-app）`{email, password}`；顶栏与账户页显示 `user.nickname`。
- **登出**：`POST /api/auth/logout`（站点根，chat-app），清除共享的 `skylin_sso` Cookie。
- 登录 / 注册成功后，前端把返回的 SSO `token` 仅保留在内存中并优先作为 Bearer 发给 Toy Hub；刷新页面后回退到 `skylin_sso` Cookie 由 Toy Hub 校验。两者都不会写入 `localStorage`。
- Toy Hub 自己的 `POST /api/auth/register|login|logout` 已移除（返回 `404`）；只有 `GET /api/auth/me` 保留在 Toy Hub。

### 3.7 网页 B 站登录（`/api/bili/web/*`，可选；默认短信验证码）

- `GET /api/bili/web/captcha`：服务端读取 `passport.bilibili.com/x/passport-login/captcha`，只返回 `gt/challenge/token`；前端加载极验组件。
- 短信验证码（默认）：`POST /api/bili/web/sms/send` 发送短信（需要极验），返回 `captcha_key`；`POST /api/bili/web/sms/login` 提交 `{cid,tel,code,captcha_key}`。手机号、短信验证码都不落库。
- 密码：`POST /api/bili/web/login` 提交 `{username, password, token, challenge, validate, seccode}`。服务端读取 B 站 RSA 公钥，把 `hash + password` 用 PKCS#1 v1.5 加密后向 B 站提交；密码不落库，B 站 `SESSDATA/bili_jct` 等 Cookie 也不落库。
- 二维码：`GET /api/bili/web/qrcode` 生成二维码内容 / key；前端按 2 秒左右轮询 `GET /api/bili/web/qrcode/poll?qrcode_key=...`，状态为 `pending / scanned / expired / success`。只有 `success` 才建立 Toy Hub 会话。
- 登录成功后调用 B 站 `nav` 取得真实公开资料（`mid/uname/face/level`），写入 `bili_links`，并由 Toy Hub 设置 `toyhub_bili` HttpOnly Cookie（180 天）；页面请求可通过该 Cookie 识别身份。
- 若浏览器同时带有有效的站点账号 Cookie，会自动把该 B 站身份合并进站点账号；也可以先以 B 站身份独立使用，再到 Toy Hub 账户页登录站点账号并绑定。
- B 站返回 `status=2`（手机号 / 安全验证）时返回 `403`；账号密码错误、验证码错误、短信发送过频等返回可读错误。Toy Hub 不绕过 B 站风控。
- 网页启动器读取 `GET /api/auth/me` 的 `bili` 字段作为真实账号资料；`getIdentityToken` 不在网页端提供，也不会伪造。

---

## 4. API

基础地址：`http://127.0.0.1:8788`（部署时 `https://skylin.xin/project/toy-hub`）。请求与响应均为 UTF-8 JSON；时间字段是 ISO 8601 UTC（如 `2026-12-29T14:49:10Z`）。`{"ok":true}` 表示成功。**更精确的字段 / 错误 / 示例见 [`API.md`](API.md)。**

> 站点根 `POST /api/auth/register`、`POST /api/auth/login`、`POST /api/auth/logout` 以及 chat-app 自己的 `/api/auth/me` 属于 chat-app，不在本服务的 `/project/toy-hub/api` 下。

### 公开接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | `{ok, name:"BiliToy Hub", version:"2.0.0", time}` |
| GET | `/api/stats` | `{ok, users, favorites, cloud_saves, bili_links}`；`users` = Toy Hub 见过的站点账户数（`email_users` 缓存）+ 独立 B 站身份数（`owner_key` 以 `b:` 开头的链接数） |
| GET | `/api/support` | `{ok, webpage, project_url, bilibili, message}`，来自 `support.json` 或默认值 |
| GET | `/api/toys` | 公开 Toy 广场代理；`mode/category/keyword/page/page_size`，返回归一化 `items/total/has_more`，无需认证 |
| GET | `/api/bili/web/captcha` | 公开：获取 B 站极验参数 `gt/challenge/token` |
| POST | `/api/bili/web/sms/send` | 公开：发送 B 站登录短信（极验）；返回 `captcha_key` |
| POST | `/api/bili/web/sms/login` | 公开：短信验证码登录；成功后设置 HttpOnly 会话 Cookie |
| POST | `/api/bili/web/login` | 公开：B 站密码 + 极验登录，成功后设置 HttpOnly 会话 Cookie；见 3.7 |
| GET | `/api/bili/web/qrcode` | 公开：生成 B 站登录二维码内容与 key |
| GET | `/api/bili/web/qrcode/poll?qrcode_key=...` | 公开：查询扫码状态；成功时设置 HttpOnly 会话 Cookie |
| POST | `/api/bili/web/logout` | 清除 B 站网页会话 Cookie |
| POST | `/api/bili/login` | 启动器断言 B 站身份并取得稳定 `bili_token`，见 3.3 |

### 身份

| 方法 | 路径 | 认证 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/auth/me` | SSO 或 Bili | 统一身份接口，见 3.2 |
| POST | `/api/bili/link` | **仅站点账户** | 绑定 / 合并，见 3.4 |
| DELETE | `/api/bili/link/<mid>` | **仅站点账户** | 解绑并吊销令牌，见 3.5 |

### 收藏（SSO 或 Bili 令牌均可）

| 方法 | 路径 | 请求 / 响应 |
| --- | --- | --- |
| GET | `/api/favorites` | `{ok, items:[{toy_id,title,url,poster,category,author,version,created_at}]}`，最新在前 |
| PUT | `/api/favorites/<toy_id>` | `{title, url, poster?, category?, author?, version?}` → `{ok, item:{...}}`（upsert；更新保留 `created_at`） |
| DELETE | `/api/favorites/<toy_id>` | `{ok:true}`（幂等） |

`title`、`url` 必填非空；其余可选，缺省为空字符串。数据按当前身份的 `owner_key` 隔离。`toy_id` 1–128 字符，不要包含 `/`、`\` 或控制字符；在 URL 中做 percent-encoding。

### 云存档（SSO 或 Bili 令牌均可）

| 方法 | 路径 | 请求 / 响应 |
| --- | --- | --- |
| GET | `/api/cloud` | `{ok, items:[{toy_id,title,size,updated_at}]}`，最近更新在前 |
| GET | `/api/cloud/<toy_id>` | `{ok, item:{toy_id,title,data,updated_at}}`；`data` 为原始 JSON 值；不存在 → `404` |
| PUT | `/api/cloud/<toy_id>` | `{title?, data}` → `{ok, item:{toy_id,title,updated_at}}` |
| DELETE | `/api/cloud/<toy_id>` | `{ok:true}`（幂等） |

- `data` 可为任意 JSON 值（对象 / 数组 / 字符串 / 数字 / 布尔 / `null`），必须出现 `data` 键。
- 以紧凑 UTF-8 JSON 序列化后的字节数计，超过 **1 MiB（1,048,576 字节）** 返回 `413`；请求体硬上限 2 MiB。
- `title` 省略或为空：新建用 `toy_id`，更新保留原标题。

### 认证优先级与通用约定

1. `Authorization: Bearer <token>`：先尝试 Toy Hub 的 `bili_token`，否则交给 chat-app 校验为站点会话令牌（token 无效 → `401`，chat-app 不可用 → `503`；不会回退到 Cookie）。
2. `X-Bili-Token: <token>`：仅按 B 站令牌校验。
3. `Cookie: skylin_sso=<value>`：交给 chat-app 校验。
4. 都没有 → `401`。

- 错误统一 `{"ok":false,"error":"中文说明"}`；不会返回堆栈或密码哈希。`500` 只返回“服务器内部错误”，细节写到服务端 stderr。
- 状态码：`400` 参数不合法；`401` 未登录 / 凭证无效 / 已过期 / 已解绑；`403` 用 B 站令牌做绑定 / 解绑；`404` 路径或云存档不存在；`405` 方法不允许；`409` 冲突（`mid` 属于其他站点账户、解绑别人的 `mid`、聊天注册邮箱已存在发生在 chat-app 侧）；`413` 过大；`503` 站点账户服务不可用。
- CORS：所有 `/api` 响应带 `Access-Control-Allow-Origin: *`；`OPTIONS` 预检返回 `204`，允许 `GET, POST, PUT, DELETE, OPTIONS` 与请求头 `Authorization, Content-Type, X-Bili-Token`（不发送 `Access-Control-Allow-Credentials`）。
- 静态文件只从 `web/` 提供，路径穿越返回 `404`；页面带 CSP（脚本仅允许同源）。
- 请求体需要带 `Content-Length`（标准 JSON 客户端默认如此；不支持 `Transfer-Encoding: chunked`）。
- 注册 / 登录 / 登出 / 重复邮箱 `409` 等由 chat-app 负责；Toy Hub 不再有自己的账号密码流程。

---

## 5. Web 控制台

- `#/overview`：统计卡片（收藏 / 云存档 / 已绑定 B 站账号）、快捷入口、公开节点统计、支持作者摘要。
- `#/favorites`：收藏卡片（标题、作者、分类、打开链接、移除），空状态。
- `#/cloud`：云存档列表（标题、大小、更新时间），查看 JSON 弹窗、下载 JSON、移除，空状态。
- `#/account`：站点 / B 站账户信息、退出登录、已绑定 B 站账号列表（头像、昵称、mid、等级）、合并规则说明、B 站独立登录时的“登录站点账号并绑定”、解绑。
- `#/support`：支持文案与链接按钮，反复说明支持完全可选。
- `/bili-login.html`：网页 B 站登录 / 绑定页面，默认短信验证码，也可切换密码或二维码；短信 / 密码方式含极验验证码。
- `/play/<slug>/<id>-v<version>/`：网页启动器外壳（同源 iframe 承载 Toy 内页）；右上角有账号 / 登录 / 齿轮。
- `/play/.../index.html`：服务端代理的 Toy 内页，注入网页适配层；右上角齿轮可逐项开关支持判定，设置面板内有收藏与云存档同步按钮。
- 网页运行器会先读 B 站 Toy 外壳，按其中 iframe 的真实构建号取内页；公开 `version` 与内页构建号不一致时也不会 404。登录 / 水印限制的作品会先跟随公开版本化入口的 302 跳转定位真实构建（例如 `fx-simple` 从 `-v9` 跳到 `-v51748`），再尝试公开的非版本化入口；没有公开入口则显示说明页与「在 B 站打开」。

未登录时显示公开 Toy 广场，也可进入站点账号登录 / 注册卡片，带“无需邮箱验证码；这是自托管个人服务”的提示。注册表单字段为邮箱、昵称（可选）、密码；昵称留空时由邮箱前缀生成（≤20 字符）。顶栏有品牌、连接状态点、昵称与登录 / 退出按钮。收藏与云存档可由网页启动器或 Windows 启动器写入；网页端提供查看、打开 / 下载与移除。

样式：`skylin.xin` 主页的编辑排版风格（奶油纸面、墨黑、红色点缀、衬线大标题、黑色药丸按钮、发丝细线）。Toy 内页为代理的 B 站内容，会加载作品自身的资源。

---

## 6. 配置支持链接

```powershell
Copy-Item support.json.example support.json
```

`support.json` 示例：

```json
{
  "webpage": "https://skylin.xin/",
  "project_url": "https://github.com/cbxwsll/bili-toy-hub",
  "bilibili": "https://space.bilibili.com/3493273855330891/",
  "message": "关注、点赞、投币、收藏都只是支持，不是使用条件。"
}
```

| 字段 | 默认值（`/api/support` 未配置时） | 说明 |
| --- | --- | --- |
| `webpage` | `https://skylin.xin/` | 作者主页 / 支持页按钮；**不要填 `./`**，否则按钮会跳回 Toy Hub 自身。可以按部署改为作者的真实站点首页或任意 `http(s)` 地址 |
| `project_url` | `""` | 项目主页（GitHub 等）。示例里已填真实仓库；为空或非法协议时页面隐藏该按钮 |
| `bilibili` | `https://space.bilibili.com/3493273855330891/` | 作者的 B 站空间；页面显示“B 站主页 / 前往 B 站”按钮 |
| `message` | `关注、点赞、投币、收藏都只是支持，不是使用条件。` | 支持页与概览页展示的支持文案（可多行） |

- 文件在**每次请求时读取**，改完刷新页面即可生效，不需要重启；JSON 损坏或字段缺失时按字段回退默认值。
- 可用 `TOY_HUB_SUPPORT` 指向其他位置的文件。
- 页面上的链接只接受 `http(s)`、站内绝对路径或相对路径（如 `./`）；`javascript:`、`data:` 等协议会被隐藏。
- `webpage`、`project_url`、`bilibili` 会分别在支持页 / 概览页变成按钮；页面与启动器逻辑都不检查任何“支持状态”。
- 首次访问免责声明弹窗与右上角 GitHub 图标已在页面中实现；支持 JSON 继续提供 `project_url` 与 B 站空间链接。

---

## 7. 测试

```powershell
cd D:\server\bili-toy-hub\server
python smoke_test.py
# 可选：换端口
$env:TOY_HUB_TEST_PORT = "8790"; python smoke_test.py
```

`smoke_test.py` 只用标准库：在测试进程内启动**假的站点账户中心**（实现 chat-app 的 `/api/auth/register|login|logout|me` 契约）和**假的 B 站 Toy 广场上游**（`/x/toy/plaza/*`），再用当前 Python 启动 `server.py`（测试端口默认 `8789`、临时数据目录、临时 `support.json`、`TOY_HUB_AUTH_BASE` / `TOY_HUB_BILI_BASE` 指向假上游），然后用 `urllib` 跑完整流程，最后停止服务并清理临时目录。失败时返回非零退出码并打印服务端日志尾部。

覆盖内容（最近一次：**175 项全部通过**）：

1. `/api/health`、静态资源、相对资源路径、`apiUrl`/`siteAuthUrl` 用法、CORS 预检、路径穿越；Toy Hub 不再提供 `/api/auth/register|login|logout`。
2. 假账户中心注册 / 重复邮箱 `409`；Toy Hub `/api/auth/me` 对 SSO Bearer、`skylin_sso` Cookie 的校验；无效 / 被吊销令牌返回 `401`。
3. 收藏的 upsert / 列表 / 删除 / 校验 / Unicode `toy_id` / Cookie 认证 / 不同站点账户隔离。
4. 云存档的写入 / 列表 / 详情 / 任意 JSON 值 / 超过 1 MB 拒绝 / 删除 / 默认标题。
5. 独立 B 站身份（`owner_key=b:<mid>`）：`/api/bili/login` 建号、稳定令牌、`X-Bili-Token`、重复登录、无数据串扰。
6. 绑定合并：站点 SSO Bearer 与 Cookie 均可绑定；收藏并集（站点账户优先）、云存档并集（较新者胜）、`bili_links.owner_key` 移动、合并后两枚令牌解析到同一 `user.id`、第二个站点账户 `409`、B 站令牌不能绑定 / 解绑。
7. 解绑：吊销被移除的 `bili_token`、其余关联与数据保留、幂等、别人的 `mid` → `409`、解绑后再 `/api/bili/login` 得到新的独立身份且不继承数据。
8. 支持配置热读取（`webpage/project_url/bilibili/message`）与坏 JSON 回退、公开统计与数据库一致、错误格式、密码哈希不泄露。
9. Toy 广场公开代理：默认分页、分类过滤、搜索、推荐、每周、数据归一化、CORS/no-store、上游传参、上游失败 `502`、非法分类 / 模式 / 空关键词 `400`；不需要登录。
9b. 网页 Toy 运行器：`/play/...` 外壳与加载提示、同源 iframe、从外壳解析真实内页构建号、版本化入口 302 跳转构建解析、内页代理、官方 SDK 移除、适配层注入、CSP、gzip 透传与降级解压、内容哈希资源 `immutable` 缓存、`.hdr` 等可压缩二进制、登录限制作品的公开入口回退、不可用说明页、路径穿越与缺失资源 `404`。
9c. 网页 B 站密码登录：极验参数、密码 RSA 加密提交、错误验证码 `401`、风控 `403`、HttpOnly 会话 Cookie、Toy Hub 登录态、退出清理、与站点账号自动合并、合并后可解绑。
9d. 网页 B 站短信 / 二维码登录：短信发送、错误手机号、错误验证码、短信登录会话、二维码生成、未扫 / 已扫 / 失效 / 成功四态、二维码会话。
10. 假账户中心停机后：SSO 请求返回 `503`；已合并 / 独立 B 站令牌仍可用（不依赖 chat-app）；此时绑定返回 `503`。

浏览器端（用 Caddy 风格代理 + 假 chat-app 的手工验证）也已跑通：在 `http://127.0.0.1:8794/project/toy-hub/` 下注册（空昵称派生）、登出、登录、`/api/auth/*` 走站点根、Toy Hub API 走前缀，收藏 / 云存档 / 合并数据与支持链接均正常。

---

## 8. 安全说明

- **默认只监听 `127.0.0.1`，使用明文 HTTP。** 对外服务时放在带 HTTPS 的反向代理后；CORS 为 `*` 是个人工具的取舍（未发送 `Allow-Credentials`，跨源脚本不能读取 Cookie 鉴权响应）。任何拿到 SSO 令牌或 B 站令牌的客户端都能代表对应身份，请妥善保管。
- **Toy Hub 不保存邮箱密码**；邮箱身份由 chat-app 校验。站点令牌每次请求都向 `<TOY_HUB_AUTH_BASE>/api/auth/me` 重新验证，没有本地会话可被伪造。chat-app 不可用时返回 `503`，不会误判为未登录或放行。
- **B 站身份可以由启动器断言，也可以由网页验证码 / 密码 / 二维码登录取得**：`/api/bili/login` 仍不校验 B 站身份，能调用它并知道某个 `mid` 的人可以取得该 `mid` 当前关联身份的令牌；网页登录 `/api/bili/web/*` 则向 B 站实际完成一次登录校验，但不保存密码、短信验证码或 B 站 Cookie。因此服务应部署在 HTTPS 与可信来源之后，不要把管理端口直接暴露到公网。
- **网页 B 站登录会经服务端转发一次密码 / 短信验证码**：只在用户明确提交时发生，服务端不落库；如不接受这一点，请使用游客模式或 Windows 启动器，不要使用网页 B 站登录。
- `bili_token` 为了让 `/api/bili/login` 反复返回同一令牌，按需求**明文存放在 `bili_links.bili_token`**；请保护 `data/toyhub.db`。解绑即吊销。仅有 B 站令牌时不能调用绑定 / 解绑；已合并的浏览器会话同时带有有效站点 Cookie 时按站点身份处理。
- `email_users` 只是 SSO 用户信息的缓存（id / email / nickname），不是本地账户表，没有密码或会话字段。
- 网页登录后仅在内存中保留 SSO 令牌，不写 `localStorage`；Cookie 为 `skylin_sso`（由 chat-app 设置，`Domain=.skylin.xin; HttpOnly`）。Toy Hub 只转发该 Cookie 的值。
- 页面输出全部转义；CSP 限制脚本仅同源，禁止被 iframe 嵌入；用户可控的收藏 / 头像 / 封面 / 支持链接只允许 `http(s)` 或站内相对路径。站点登录使用绝对路径 `/api/auth/*` 是刻意设计（与站点账户中心同源）。`bili-login.html` 与 `/play/...` 为了加载极验 / Toy 自身资源使用更宽的 CSP，属于显式例外。
- 没有速率限制、登录失败锁定；这些由 chat-app / 反向代理负责。Toy Hub 不发送邮件。
- 合并只发生在“独立 B 站身份 → 站点账户”方向，**站点账户之间永不自动合并**（`409`）。
- 备份：停服后复制 `data/toyhub.db`（或连同 `-wal` / `-shm`）；运行中可使用 SQLite 在线备份。不要只复制主库而忽略 WAL 文件。

---

## 9. 已知限制

- 网页登录 / 注册 / 登出依赖同一站点源下的 chat-app `/api/auth/*`；本机单独运行 Toy Hub（`:8788`）时这些路径不可用。API 仍可直接带令牌调用，测试使用 `smoke_test.py` 的假账户中心。
- `/api/bili/login` 的 B 站身份仍为“启动器断言”；网页 `/api/bili/web/*` 则会向 B 站实际完成一次短信 / 密码 / 二维码登录校验。网页端不提供 `getIdentityToken` 等服务端身份令牌，部分依赖该能力的 Toy 可能无法完整运行。
- 部分 Toy 被 B 站登录 / 水印限制；有公开非版本化入口时以兼容模式运行（`window.__TOY_WEB__.source=unversioned`），否则显示「在 B 站打开」说明页。
- 大型作品首次进入需要下载数十 MB 贴图或音频，速度受服务器出口带宽限制；内容哈希资源（如 `index-DXlNrcUW.js`）会返回一年 `immutable` 缓存，重复进入通常很快。服务器出口目前约 5Mbps，例如《极境骑行》首屏约 16MB，首次完整加载需要几十秒。
- 一个 `mid` 同时只能属于一个身份；解绑后的重新登录会得到新的独立身份（不继承已合并的数据）。
- 合并后，`bili_token` 返回的站点账户昵称 / 邮箱来自 `email_users` 缓存；若该站点账户长期未访问 Toy Hub 且缓存为空（正常绑定路径总会写入），邮箱 / 昵称可能为空。
- 网页启动器已提供收藏与云存档同步按钮；Windows 启动器仍可继续通过同一 API 写入。
- 单进程 SQLite（WAL）+ 线程服务器，适合个人 / 小规模使用；不支持 chunked 请求体。
- 没有找回密码、修改邮箱 / 昵称的 Toy Hub 页面（由站点账户中心负责）；没有刷新令牌机制，SSO 会话有效期由 chat-app 决定。
- 首次访问免责声明弹窗与右上角 GitHub 图标已实现；免责声明文案在 `web/index.html` 与 `web/first-run.js` 中。
