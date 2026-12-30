# BiliToy Hub — API 契约（v2，站点 SSO；给启动器客户端）

本文档是 `server.py` 实际实现的精确契约，供启动器对接与联调验证。更完整的说明见 [`README.md`](README.md)。

## 0. 基址与身份来源

| 用途 | 基址（无结尾斜杠） |
| --- | --- |
| Toy Hub API（本机直连） | `http://127.0.0.1:8788` |
| Toy Hub API（部署，Caddy 前缀） | `https://skylin.xin/project/toy-hub` |
| 站点邮箱账户 API（chat-app，站点根） | `https://skylin.xin`（本机 `http://127.0.0.1:8080`） |

- Toy Hub 路径：`{toyhub_base}/api/...`。下文写 `/api/...` 时都拼在 Toy Hub 基址后面。
- Caddy 的 `handle_path /project/toy-hub*` 会剥掉前缀，后端看到的仍是 `/api/...`。
- **Toy Hub 不再提供邮箱注册 / 登录 / 登出。** 它们是 chat-app 的站点根接口：

  | 方法 | 站点根路径（chat-app） | 请求 | 响应 |
  | --- | --- | --- | --- |
  | POST | `/api/auth/register` | `{email, nickname?, password}`（chat-app 可能接受可选 `code`；密码注册即可） | `{ok:true, token, user}`（并设置 `skylin_sso` Cookie） |
  | POST | `/api/auth/login` | `{email, password}` | `{ok:true, token, user}`（并设置 Cookie） |
  | POST | `/api/auth/logout` | — | `{ok:true}`，清 Cookie |
  | GET | `/api/auth/me` | — | `{user:{id,email,nickname,username,...}}` |

  `token` 是站点 SSO 令牌；`user.id` 是 chat-app 的数字 id。重复邮箱等错误由 chat-app 以 `{ok:false,error}` 返回（例如 `409`）。
- Toy Hub 自己的 `POST /api/auth/register|login|logout` 已移除（`404`）。Toy Hub 只保留统一的 `GET /api/auth/me`。
- `web` 前端：`/api/auth/register|login|logout` 走站点根绝对路径；Toy Hub 的 `api/...` 走当前页面的相对路径（前缀安全）。

### 凭证

| 凭证 | 取得方式 | 用法 | 生命周期 |
| --- | --- | --- | --- |
| 站点 SSO 令牌 | chat-app 的 `/api/auth/register` 或 `/api/auth/login` 返回的 `token` | `Authorization: Bearer <token>` | 由 chat-app 决定；每次请求由 Toy Hub 交给 chat-app 校验 |
| `skylin_sso` Cookie | chat-app 登录 / 注册时设置（HttpOnly，`Domain=.skylin.xin`） | 浏览器自动携带；Toy Hub 提取并转发给 chat-app | 由 chat-app 决定 |
| `bili_token` | Toy Hub 的 `POST /api/bili/login` / `POST /api/bili/link` | `Authorization: Bearer <bili_token>` 或 `X-Bili-Token: <bili_token>` | 稳定；直到被 `DELETE /api/bili/link/<mid>` 解绑 |
| `toyhub_bili` Cookie | 网页 B 站登录（`/api/bili/web/login`、`/sms/login`、`/qrcode/poll` 成功） | 浏览器自动携带；Toy Hub 按 `bili_links.bili_token` 识别 | 180 天（HttpOnly；退出 B 站登录会清除） |

解析优先级（命中即停止，均不匹配则 `401`）：

1. `Authorization: Bearer <token>`：先查 Toy Hub 的 `bili_links.bili_token`；不是 B 站令牌则交给 chat-app 校验为站点令牌。
2. `X-Bili-Token: <token>`：只按 B 站令牌处理。
3. `Cookie: toyhub_bili=<value>`：按 `bili_links.bili_token` 识别 B 站身份。
4. `Cookie: skylin_sso=<value>`：交给 chat-app 校验。
5. 无凭证 → `401`。

- 站点身份校验调用 `GET {TOY_HUB_AUTH_BASE}/api/auth/me`（默认 `http://127.0.0.1:8080`），转发 `Authorization: Bearer` 或 `Cookie: skylin_sso=...`。chat-app 返回 `400/401/403` → Toy Hub `401`；不可达 / 超时 / `5xx` → Toy Hub `503`。
- Toy Hub 不保存邮箱密码，也没有自己的邮箱会话表。仅有 `bili_token` / `toyhub_bili` 时不能用于绑定 / 解绑；但如果浏览器同时带有有效 `skylin_sso` Cookie，`require_site_auth` 接口会按站点账户处理（已合并会话可解绑）。

### owner_key（数据归属）

- 站点邮箱用户：`u:<chat-app user id>`（例如 `u:101`）。
- 独立 B 站身份：`b:<mid>`（例如 `b:900001`）。
- 收藏与云存档按 `owner_key` 隔离；`bili_links` 的每一行把 `mid` 指向一个 `owner_key`。
- 绑定合并：`b:<mid>` 的数据并入 `u:<id>`，`bili_links.owner_key` 改为 `u:<id>`；**原 `bili_token` 继续有效并解析到站点账户**。
- 已绑定到另一个站点账户的 `mid` → `409`；站点账户之间不会自动合并。

### 通用约定

- UTF-8 JSON；`Content-Type: application/json`；请求体必须带 `Content-Length`（不支持 chunked）。
- 时间：ISO 8601 UTC，精确到秒（`2026-12-29T14:49:10Z`）。
- 成功都有 `"ok": true`；失败统一 `{"ok": false, "error": "中文说明"}`（不返回堆栈 / 密码哈希）。
- `mid`：请求可传数字或字符串，服务端规范化为字符串，`^[A-Za-z0-9_-]{1,64}$`。
- `level`：`0`–`100` 整数（数字或数字字符串），缺省 `0`。
- `toy_id`：URL 路径的一段（percent-encoding）；1–128 字符，不含 `/`、`\`、控制字符，首尾空白会被去掉。
- CORS：所有 `/api` 响应带 `Access-Control-Allow-Origin: *`；`OPTIONS` 预检 `204`，允许 `GET, POST, PUT, DELETE, OPTIONS` 与 `Authorization, Content-Type, X-Bili-Token`。
- 收藏 / 云存档 / 解绑（不存在或不属于别人时按规则）等 `DELETE` 为幂等或按下文返回。

---

## 1. Toy Hub 公开接口

| 方法 | 路径 | 响应 |
| --- | --- | --- |
| GET | `/api/health` | `{"ok":true,"name":"BiliToy Hub","version":"2.0.0","time":"2026-12-29T14:49:10Z"}` |
| GET | `/api/stats` | `{"ok":true,"users":3,"favorites":4,"cloud_saves":3,"bili_links":2}`；`users` = Toy Hub 见过的站点账户数（缓存）+ `owner_key` 以 `b:` 开头的 B 站链接数 |
| GET | `/api/support` | `{"ok":true,"webpage":"https://skylin.xin/","project_url":"","bilibili":"https://space.bilibili.com/3493273855330891/","message":"关注、点赞、投币、收藏都只是支持，不是使用条件。"}` |
| GET | `/api/toys` | 公开 Toy 广场代理（实时读取 B 站）；见下文 |
| GET | `/api/bili/web/captcha` | 公开：B 站极验参数 `{ok, gt, challenge, token, type}` |
| POST | `/api/bili/web/sms/send` | 公开：发送 B 站登录短信（极验）；返回 `captcha_key` |
| POST | `/api/bili/web/sms/login` | 公开：短信验证码登录；见 3.4 |
| POST | `/api/bili/web/login` | 公开：B 站密码 + 极验登录；见 3.4 |
| GET | `/api/bili/web/qrcode` | 公开：生成 B 站登录二维码 `{ok, url, qrcode_key}` |
| GET | `/api/bili/web/qrcode/poll?qrcode_key=...` | 公开：查询扫码状态；成功时设置登录 Cookie；见 3.4 |
| POST | `/api/bili/web/logout` | 清除 `toyhub_bili` Cookie |

### 网页运行器路由（非 `/api`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/play/<slug>/<toy_id>-v<version>/` | 网页启动器外壳：同源 iframe 承载 `/index.html`，并带 iframe sandbox。 |
| GET | `/play/<slug>/<toy_id>-v<version>/index.html` | 代理 Bilibili Toy 内页；移除官方 SDK / 顶层跳回脚本，注入 `play-shim.js` 与 `window.__TOY_WEB__`。 |
| GET | `/play/<slug>/<toy_id>-v<version>/assets/...` | 代理 Toy 资源（可解压上游 gzip）；不会转发用户 Cookie。 |
| GET | `/play/<slug>/<toy_id>-v<version>/__toyhub/play-shim.js` | Toy Hub 网页适配层（`window.toy`、支持判定改写、账号存储、齿轮、收藏 / 云存档同步、B 站登录弹窗）。 |

- 服务端会读取 `https://www.bilibili.com/toy/<slug>/index.html` 外壳，以其中 iframe 的真实构建号定位内页（公开 `version` 字段经常与内页构建号不同）；`TOY_HUB_WEB_BASE` 可覆盖外壳基址，`TOY_HUB_PLAY_BASE` 可覆盖内页 / 资源基址（默认 `https://www.bilibilitoy.com`）。Toy 元数据由 `TOY_HUB_BILI_BASE` 的 `/x/toy/detail` 读取。
- 对登录 / 水印限制的作品：若 `<TOY_HUB_PLAY_BASE>/toy/<slug>/index.html` 存在公开入口，则以兼容模式使用并在 `window.__TOY_WEB__.source=unversioned` 标记；否则显示说明页，提供「在 B 站打开」链接，而不是返回坏掉的 iframe。
- `/api/toys` 的每个 item 新增 `slug` 和 `play_path`（如 `play/SBTI/8339161393152-v1/`）。

- `support.json` 每次请求时读取（路径可用 `TOY_HUB_SUPPORT` 覆盖）；缺失 / 损坏 / 缺字段按字段回退默认值。`project_url` 默认为空字符串（占位字段，由部署方在 `support.json` 中填写真实仓库地址）。
- 服务端不检查任何关注 / 点赞 / 投币 / 充电状态；支持信息仅用于展示。

### `GET /api/toys`（公开，实时 Toy 广场代理）

浏览器不能直接跨域调用 `api.bilibili.com`，所以由 Toy Hub 服务端转发；**不会转发用户的 Cookie / 令牌**，也不读写任何用户数据。

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `category` | `category` / `search` / `recommend` / `weekly` |
| `category` | `ALL` | `ALL` / `GAME` / `INTERACTIVE_PLAY` / `TOOL` / `TEST` / `GUIDE` / `COLLECTION` / `OTHER`（仅 `category`） |
| `keyword` | — | 搜索关键词（仅 `search`，必填，≤ 80 字符） |
| `page` | `1` | 页码，1–1000 |
| `page_size` | `24` | 每页数量，1–48 |

成功响应示例：

```json
{
  "ok": true,
  "mode": "category",
  "category": "ALL",
  "keyword": "",
  "page": 1,
  "page_size": 24,
  "total": 18297,
  "has_more": true,
  "items": [
    {
      "id": 44557568041984,
      "title": "宇宙无敌超级霹雳咒术回战",
      "url": "https://www.bilibili.com/toy/3avpeuj9fIhdehr3/index.html",
      "poster_url": "https://i0.hdslb.com/bfs/static/toy/app/3avpeuj9fIhdehr3/poster_47237.jpg",
      "category": "GAME",
      "author": "超绝可爱无邪酱",
      "author_mid": 282585016,
      "author_face": "https://i1.hdslb.com/bfs/face/3c811ff4ff9bb0156efb827c8e9e917045c104b0.jpg",
      "play_count": 13666442,
      "version": 185,
      "slug": "3avpeuj9fIhdehr3",
      "play_path": "play/3avpeuj9fIhdehr3/44557568041984-v185/"
    }
  ],
  "fetched_at": "2026-12-30T05:11:10Z"
}
```

- `recommend`（每日推荐）的 `total` 为 `0`（上游没有总数），`has_more` 表示还可以继续翻页；`weekly`（每周精选）额外返回 `edition_no`。
- 上游基址默认 `https://api.bilibili.com`，可用 `TOY_HUB_BILI_BASE` 覆盖（测试 / 镜像）；上游不可达、HTTP 错误或 `code != 0` → `502 {"ok":false,"error":"…"}`；参数错误 → `400`。
- 数据每次请求实时读取；网页未登录进入即可浏览 Toy 广场并进入网页启动器，登录仅用于真实 B 站资料、收藏、云存档和账户。

---

## 2. 统一身份接口 `GET /api/auth/me`（Toy Hub 实现，非盲代理）

认证：任一凭证（见上）。响应示例：

### 2.1 站点邮箱用户（SSO Bearer 或 Cookie）

```json
{
  "ok": true,
  "auth_kind": "email",
  "via": "sso_bearer",
  "owner_key": "u:101",
  "user": {
    "id": 101,
    "email": "alpha@example.com",
    "nickname": "Alpha",
    "username": "user101",
    "display_name": "Alpha"
  },
  "bili_links": [
    { "mid": "900001", "uname": "BiliSoloBound", "face": "https://...", "level": 6, "created_at": "2026-12-29T15:00:00Z" }
  ],
  "favorites_count": 3,
  "cloud_count": 4
}
```

- `user` 是 chat-app 返回的用户对象（保留其全部字段），并补上 `nickname` / `display_name`。
- `via` 为 `sso_bearer` 或 `sso_cookie`。`bili_links` 按 `created_at` 升序。
- `favorites_count` / `cloud_count` 是该 `owner_key` 的计数。

### 2.2 独立 B 站身份（`bili_token`，未合并）

```json
{
  "ok": true,
  "auth_kind": "bili",
  "via": "bili_token",
  "owner_key": "b:900001",
  "user": {
    "mid": "900001",
    "uname": "BiliSolo",
    "face": "https://...",
    "level": 5,
    "created_at": "2026-12-29T15:00:00Z",
    "display_name": "BiliSolo"
  },
  "bili_links": [
    { "mid": "900001", "uname": "BiliSolo", "face": "https://...", "level": 5, "created_at": "2026-12-29T15:00:00Z" }
  ],
  "favorites_count": 0,
  "cloud_count": 0
}
```

独立 B 站身份没有 `id` / `email`；用 `user.mid`、`user.uname` 识别。没有 `password` 等字段。

### 2.3 已被合并的 B 站令牌

用 `bili_token` 调用时，若它已经被站点账户绑定：

```json
{
  "ok": true,
  "auth_kind": "email",
  "via": "bili_token",
  "owner_key": "u:101",
  "user": { "id": 101, "email": "alpha@example.com", "nickname": "Alpha", "display_name": "Alpha" },
  "bili_links": [ { "mid": "900001", "uname": "BiliSoloBound", "face": "https://...", "level": 6, "created_at": "2026-12-29T15:00:00Z" } ],
  "favorites_count": 3,
  "cloud_count": 4
}
```

要点：`auth_kind` 是**解析到的身份类型**（`email` = 已归属站点账户，包括合并后的 B 站令牌；`bili` = 独立 B 站身份）；`via` 表示本次实际使用的凭证。`owner_key` 决定数据归属。合并后的 B 站令牌的 `user` 来自 Toy Hub 的 `email_users` 缓存（绑定时写入）。

除上述字段外，响应还包含 `bili`：当前凭证对应的 B 站公开资料（`mid/uname/face/level/created_at`）。仅站点账号、尚未关联 B 站时为 `null`；`via` 可能为 `bili_cookie`（网页 B 站登录 Cookie）。

---

## 3. B 站身份接口

### 3.1 `POST /api/bili/login`（公开，启动器断言）

请求：

```json
{ "mid": 900001, "uname": "BiliSolo", "face": "https://i0.hdslb.com/bfs/face/x.jpg", "level": 5 }
```

`mid`、`uname` 必填；`face`、`level` 可选。成功 `200`：

```json
{
  "ok": true,
  "token": "稳定 bili_token",
  "user": { "mid": "900001", "uname": "BiliSolo", "face": "https://...", "level": 5, "created_at": "2026-12-29T15:00:00Z", "display_name": "BiliSolo" },
  "bili": { "mid": "900001", "uname": "BiliSolo", "face": "https://...", "level": 5, "created_at": "2026-12-29T15:00:00Z" },
  "auth_kind": "bili",
  "owner_key": "b:900001"
}
```

- 首次登录某 `mid`：创建独立 B 站身份（`owner_key=b:<mid>`），返回新令牌。
- 再次登录：返回**同一个 `token`**；更新 `uname/face/level`。
- 若该 `mid` 已合并到站点账户：返回同一个 `token`，但 `user` 是站点账户（`id/email/nickname/...`），`auth_kind: "email"`，`owner_key: "u:<id>"`。
- 错误：`400` 参数不合法。此接口不会返回 `409`。

### 3.2 `POST /api/bili/link`（**仅站点账户认证**：SSO Bearer 或 `skylin_sso` Cookie）

请求：`{ "mid": ..., "uname": "...", "face": "...", "level": ... }`。成功 `200`：

```json
{
  "ok": true,
  "bili": { "mid": "900001", "uname": "BiliSoloBound", "face": "https://...", "level": 6, "created_at": "2026-12-29T15:00:00Z" },
  "bili_token": "该 mid 的稳定 bili_token",
  "owner_key": "u:101"
}
```

| `mid` 状态 | 结果 |
| --- | --- |
| 未关联 | 关联到当前站点账户，返回新 `bili_token` |
| 已关联到当前站点账户 | 更新 `uname/face/level`，返回原 `bili_token` |
| 已关联到独立 B 站身份（`b:<mid>`，可能带数据） | **合并**该身份进当前站点账户，保留原 `bili_token` |
| 已关联到另一个站点账户（`u:<other>`） | `409`，不改动任何数据 |

合并规则（事务内原子执行）：

1. 收藏：并集；相同 `toy_id` 保留站点账户（目标）的一条。
2. 云存档：并集；相同 `toy_id` 保留 `updated_at` 更新的一份；时间相同保留站点账户的。
3. `bili_links.owner_key` 移到当前站点账户（原 `bili_token` 随之有效并解析到站点账户）。
4. 源 `b:<mid>` 的收藏 / 云存档行被删除（已并入）。

错误：`401` 未认证 / 凭证无效；`403` 使用任何 B 站令牌（包括已合并的）调用；`409` 该 `mid` 属于另一个站点账户；`400` 参数不合法；`503` 站点账户服务不可用。

### 3.3 `DELETE /api/bili/link/<mid>`（**仅站点账户认证**）

成功 `200`：`{ "ok": true }`。

- 只能解绑当前站点账户自己的关联；`mid` 不在任何关联中 → 幂等 `{ok:true}`；属于另一个站点账户 → `409`。
- 解绑立即吊销该 `mid` 的 `bili_token`（之后用该令牌 → `401`）；站点账户的其余 B 站关联与收藏 / 云存档数据不受影响。
- 仅有 B 站令牌（没有站点账户 Cookie / SSO 令牌）调用 → `403`；已合并的浏览器会话同时带有有效 `skylin_sso` 时按站点身份处理。

### 3.4 网页 B 站登录（验证码 / 密码 / 二维码，公开）

`GET /api/bili/web/captcha` 成功：

```json
{ "ok": true, "gt": "ac597a...", "challenge": "...", "token": "...", "type": "geetest" }
```

前端使用 `gt/challenge` 初始化极验。验证码与密码方式都需要带着极验结果提交；二维码方式不需要极验。

#### 验证码登录（页面默认）

1. 发送短信：`POST /api/bili/web/sms/send`

```json
{
  "cid": 1,
  "tel": "13800138000",
  "token": "captcha token",
  "challenge": "geetest challenge",
  "validate": "geetest validate",
  "seccode": "geetest seccode|jordan"
}
```

成功 `200`：`{"ok":true,"captcha_key":"..."}`。`cid` 是 B 站国家 / 地区列表中的 id（中国大陆为 1，香港为 5，澳门为 2，台湾为 3，日本为 10，韩国为 12，新加坡为 11，英国为 14，美国为 4，加拿大为 9）；`tel` 为 4–20 位数字。短信验证码有效期与发送间隔由 B 站决定。

2. 登录：`POST /api/bili/web/sms/login`

```json
{ "cid": 1, "tel": "13800138000", "code": "123456", "captcha_key": "..." }
```

成功返回与下方密码登录相同的 `auth_kind / owner_key / bili` 结构，并设置 Cookie。

#### 密码登录

`POST /api/bili/web/login`

```json
{
  "username": "手机号或邮箱",
  "password": "B 站密码（只在请求中传输）",
  "token": "captcha token",
  "challenge": "geetest challenge",
  "validate": "geetest validate",
  "seccode": "geetest seccode|jordan"
}
```

服务端用 B 站 `passport` 的 RSA 公钥加密 `hash + password` 后提交；密码不落库。成功：

```json
{
  "ok": true,
  "auth_kind": "bili",
  "owner_key": "b:777001",
  "bili": { "mid": "777001", "uname": "WebBili", "face": "https://...", "level": 4, "created_at": "2026-12-30T10:00:00Z" }
}
```

#### 二维码登录

1. `GET /api/bili/web/qrcode` → `{ok, url, qrcode_key}`；前端把 `url` 渲染为二维码。
2. 轮询 `GET /api/bili/web/qrcode/poll?qrcode_key=<key>`：

```json
{ "ok": true, "status": "pending" }       // 未扫码
{ "ok": true, "status": "scanned" }       // 已扫码，待手机确认
{ "ok": true, "status": "expired" }       // 已失效
{ "ok": true, "status": "success", "auth_kind": "bili", "owner_key": "b:777001", "bili": { ... } }
```

只有 `success` 才设置登录 Cookie；二维码有效期由 B 站决定（通常约 180 秒）。

#### 三种方式共用

- 响应同时设置 `Set-Cookie: toyhub_bili=<bili_token>; Path=/; Max-Age=15552000; HttpOnly; SameSite=Lax`。响应体不包含密码、`SESSDATA`、短信验证码或令牌明文。
- 若请求同时带有有效 `skylin_sso` Cookie，会自动合并到该站点账号；否则创建 / 复用独立 B 站身份（`b:<mid>`）。该 `mid` 已属于其他站点账号时返回 `409`，不会切换会话。
- 错误：`400` 参数 / 手机号 / 验证码格式错误；`401` 账号 / 密码 / 验证码 / 二维码 key 错误；`403` B 站要求手机号或安全校验；`409` B 站账号已属于其他站点账号；`429` 短信发送过于频繁；`502` B 站上游失败。
- `POST /api/bili/web/logout` → `{ok:true}` 并清除 `toyhub_bili` Cookie。

---

## 4. 收藏（站点 SSO 或 B 站令牌）

数据按当前身份的 `owner_key` 隔离。

### `GET /api/favorites`

```json
{
  "ok": true,
  "items": [
    { "toy_id": "toy-002", "title": "第二款", "url": "https://example.com/toy2", "poster": "", "category": "", "author": "作者二", "version": 0, "created_at": "2026-12-29T15:10:00Z" },
    { "toy_id": "toy-001", "title": "合成大西瓜 v2", "url": "https://www.bilibili.com/toy/watermelon", "poster": "", "category": "", "author": "", "version": 12, "created_at": "2026-12-29T15:08:00Z" }
  ]
}
```

排序 `created_at DESC, rowid DESC`。`poster/category/author` 缺省为空字符串；`version` 是 Toy 版本号（0 表示未知 / 由旧数据迁移）。

### `PUT /api/favorites/<toy_id>`

请求：`{ "title": "合成大西瓜", "url": "https://...", "poster": "https://...", "category": "休闲", "author": "测试作者", "version": 12 }`

- `title` 必填非空 ≤300；`url` 必填非空 ≤2048；`poster` ≤2048；`category` ≤80；`author` ≤120；均为字符串。`version` 可选非负整数；为 0 / 省略时服务端会尝试从 B 站 Toy detail 补全。
- upsert：覆盖字段，`created_at` 保留首次值。

成功 `200`：`{ "ok": true, "item": { "toy_id": "...", "title": "...", "url": "...", "poster": "...", "category": "...", "author": "...", "version": 12, "created_at": "..." } }`（`item` 与列表项字段一致，无 `updated_at`）。

### `DELETE /api/favorites/<toy_id>`

成功 `200`：`{ "ok": true }`（不存在也成功）。

---

## 5. 云存档（站点 SSO 或 B 站令牌）

### `GET /api/cloud`

```json
{ "ok": true, "items": [ { "toy_id": "toy-001", "title": "我的存档", "size": 48, "updated_at": "2026-12-29T15:20:00Z" } ] }
```

排序 `updated_at DESC, rowid DESC`；`size` 为紧凑 UTF-8 JSON 字节数。

### `GET /api/cloud/<toy_id>`

```json
{ "ok": true, "item": { "toy_id": "toy-001", "title": "我的存档", "data": { "version": 1, "score": 1200 }, "updated_at": "2026-12-29T15:20:00Z" } }
```

`data` 是写入时的原始 JSON 值。不存在 → `404`。

### `PUT /api/cloud/<toy_id>`

请求：`{ "title": "我的存档", "data": { ... } }`

- `data` 必须出现，可为任意 JSON 值（对象 / 数组 / 字符串 / 数字 / 布尔 / `null`）。
- `title` 可选 ≤120；省略 / 空：新建用 `toy_id`，更新保留原标题。
- 紧凑 UTF-8 序列化后超过 **1,048,576 字节** → `413`；整个请求体超过 2 MiB 也会 `413`。
- 非法 JSON / `NaN` / `Infinity` → `400`。

成功 `200`：`{ "ok": true, "item": { "toy_id": "...", "title": "...", "updated_at": "..." } }`。

### `DELETE /api/cloud/<toy_id>`

成功 `200`：`{ "ok": true }`；之后 `GET` 详情 → `404`。

---

## 6. 状态码一览

| 状态码 | 含义 |
| --- | --- |
| 200 | 成功（所有成功的业务响应都是 200，包括注册在 chat-app 侧；Toy Hub 没有 201） |
| 204 | 仅 `OPTIONS` 预检 |
| 400 | 参数不合法、JSON 非法、缺少必填字段 |
| 401 | 未认证、凭证无效 / 过期 / 解绑 / 吊销、令牌错误 |
| 403 | 仅有 B 站令牌时调用 `/api/bili/link` 或 `DELETE /api/bili/link/<mid>`；B 站网页登录触发手机号 / 安全校验 |
| 404 | 接口不存在、云存档不存在、静态文件 / Toy 资源 / `/play` 路径不存在；Toy Hub 的 `/api/auth/register|login|logout` |
| 405 | 路径存在但方法不允许 |
| 409 | `mid` 已属于另一个站点账户；解绑别人的 `mid` |
| 413 | 云存档超过 1 MiB 或请求体超过 2 MiB |
| 429 | B 站短信发送过于频繁 / 验证码已发送 |
| 500 | 未预期错误（固定文案“服务器内部错误”） |
| 502 | B 站 Toy / passport 上游不可用、返回错误或资源无法读取 |
| 503 | 站点账户中心（chat-app）不可达 / 超时 / 异常；此时需要 SSO 校验的请求无法完成，但有效的 B 站令牌仍可用 |

---

## 7. 启动器对接流程（建议）

1. **B 站登录**：`POST {toyhub}/api/bili/login`（当前 `mid/uname/face/level`）→ 保存 `token`（`bili_token`）与可选的 `bili`。若 `auth_kind == "bili"`，这是独立的 B 站身份；若 `auth_kind == "email"`，该 B 站身份已被合并进站点账户（`owner_key: u:<id>`，`user.email` 非空）。
2. **站点（邮箱）登录**：调用 chat-app `POST {site}/api/auth/login` `{email, password}`（或 `register` `{email, nickname, password}`）→ 取得 SSO `token`。之后所有 Toy Hub 请求带 `Authorization: Bearer <sso_token>`。在网页上已登录的用户则使用 `skylin_sso` Cookie。
3. **绑定 / 合并**：用 SSO 令牌调用 `POST {toyhub}/api/bili/link`（`mid` + 当前 `uname/face/level`）。成功响应的 `bili_token` 即该 `mid` 的稳定 B 站令牌（旧值不变）；失败 `409` 表示该 `mid` 属于另一个站点账户——不要强制合并，提示用户先解绑或更换账号。
4. **统一账户**：合并后，用站点 SSO 令牌或该 `bili_token` 调 `GET {toyhub}/api/auth/me` 得到相同的 `user.id` / `owner_key` 与同一份收藏、云存档；`POST /api/bili/login` 对已合并 `mid` 返回同一个 `bili_token` 与站点 `user`。
5. **状态检查**：`GET {toyhub}/api/auth/me` 带当前令牌：`401` → 令牌无效 / 需重新登录；`503` → 站点账户服务暂不可用；`200` 按 `auth_kind` + `owner_key` 判断身份。
6. **解绑**：`DELETE {toyhub}/api/bili/link/<mid>` 必须使用站点 SSO 令牌；成功后旧 `bili_token` 立即失效。要重新使用该 B 站身份，再调 `/api/bili/login`（得到新的独立身份和令牌）。
7. **登出**：启动器丢弃本地令牌即可；站点 SSO 登出请调用 `POST {site}/api/auth/logout`（清 Cookie / 失效站点会话）。Toy Hub 没有 `/api/auth/logout`。
8. 令牌保管：`bili_token` 与站点 SSO 令牌都等同于登录凭据；不要写入日志或明文同步到不可信位置。Toy Hub 不提供刷新令牌，站点会话有效期由 chat-app 决定。

### 网页启动器流程

1. `GET /api/toys` 取 Toy（含 `play_path`），在浏览器打开 `{toyhub_base}/{play_path}`。
2. `/play/.../index.html` 注入的网页适配层会调用 `GET {toyhub_base}/api/auth/me`；有 `bili` 就是真实 B 站资料，没有则以游客继续（支持判定改写照常生效）。
3. 网页 B 站登录：页面默认走短信验证码（`GET /api/bili/web/captcha` → 极验 → `POST /api/bili/web/sms/send` → `POST /api/bili/web/sms/login`），也可切换密码（`POST /api/bili/web/login`）或二维码（`GET /api/bili/web/qrcode` + 轮询 `/qrcode/poll`）；成功后浏览器保存 `toyhub_bili` HttpOnly Cookie，随后刷新页面即可。
4. `/api/favorites`、`PUT /api/favorites/<toy_id>`、`/api/cloud/<toy_id>` 均可用会话 Cookie 调用；`toyhub_bili` 与站点 Cookie 同时存在且账号已合并时，请求按站点账户处理。
5. 默认短信验证码不需要扫码，也可切换二维码；如果 B 站返回风控 / 手机号验证，页面显示错误并允许继续以游客游玩。

### 示例（curl）

```bash
TOYHUB=http://127.0.0.1:8788          # 部署时: https://skylin.xin/project/toy-hub
SITE=https://skylin.xin               # 站点账户中心（chat-app）

# 1) B 站账号独立登录（首次会创建 owner_key=b:<mid> 的身份）
curl -s -X POST "$TOYHUB/api/bili/login" -H "Content-Type: application/json" \
  -d '{"mid":900001,"uname":"BiliSolo","level":5}'
# -> {"ok":true,"token":"<BILI_TOKEN>","user":{"mid":"900001",...},"auth_kind":"bili","owner_key":"b:900001",...}

# 2) 站点邮箱注册 / 登录（chat-app，站点根）
curl -s -X POST "$SITE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"email":"alpha@example.com","nickname":"Alpha","password":"secret123"}'
# -> {"ok":true,"token":"<SSO_TOKEN>","user":{"id":101,"email":"alpha@example.com","nickname":"Alpha",...}}

# 3) 用站点令牌把 B 站账号绑定进来（独立 B 站身份会被合并）
curl -s -X POST "$TOYHUB/api/bili/link" -H "Content-Type: application/json" \
  -H "Authorization: Bearer <SSO_TOKEN>" \
  -d '{"mid":900001,"uname":"BiliSoloBound","level":6}'
# -> {"ok":true,"bili":{...},"bili_token":"<BILI_TOKEN>","owner_key":"u:101"}

# 4) 统一身份自检：两种令牌得到同一 user.id / owner_key
curl -s "$TOYHUB/api/auth/me" -H "Authorization: Bearer <SSO_TOKEN>"
curl -s "$TOYHUB/api/auth/me" -H "Authorization: Bearer <BILI_TOKEN>"
# 前者 auth_kind=email, via=sso_bearer；后者 auth_kind=email, via=bili_token, owner_key=u:101

# 5) 收藏 / 云存档（任一有效令牌）
curl -s -X PUT "$TOYHUB/api/favorites/toy-001" -H "Content-Type: application/json" \
  -H "Authorization: Bearer <BILI_TOKEN>" \
  -d '{"title":"合成大西瓜","url":"https://www.bilibili.com/"}'
curl -s -X PUT "$TOYHUB/api/cloud/toy-001" -H "Content-Type: application/json" \
  -H "Authorization: Bearer <SSO_TOKEN>" \
  -d '{"title":"我的存档","data":{"score":1200}}'

# 6) 另一个站点账户绑定同一 mid -> 409
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$TOYHUB/api/bili/link" \
  -H "Content-Type: application/json" -H "Authorization: Bearer <OTHER_SSO_TOKEN>" \
  -d '{"mid":900001,"uname":"Hijack"}'

# 7) 解绑（必须站点令牌；旧 BILI_TOKEN 随即 401）
curl -s -X DELETE "$TOYHUB/api/bili/link/900001" -H "Authorization: Bearer <SSO_TOKEN>"
```

### 兼容性提示（相比 v1）

| v1（旧的本地邮箱账户模型） | v2（站点 SSO） |
| --- | --- |
| Toy Hub `POST /api/auth/register`（email/password/display_name） | **已移除**；改用站点根 chat-app `POST /api/auth/register` `{email, nickname, password}` |
| Toy Hub `POST /api/auth/login` 返回 Toy Hub `token` | **已移除**；站点根 `POST /api/auth/login` 返回 SSO `token`，可直接作为 Toy Hub Bearer |
| Toy Hub `POST /api/auth/logout` | **已移除**；使用站点根 `POST /api/auth/logout` |
| `GET /api/auth/me` → `{ok,user,bili_links,...}` | 仍可用，新增 `auth_kind` / `via` / `owner_key`；独立 B 站身份 `user` 为 `{mid,uname,face,level,...}` |
| `POST /api/bili/link` 用 Toy Hub 邮箱会话令牌 | 用站点 SSO 令牌或 `skylin_sso` Cookie；B 站令牌不可用于绑定 / 解绑 |
| 响应 `user.id` 为 Toy Hub 自增 id | 站点用户 `user.id` 为 chat-app 数字 id；`owner_key` 为 `u:<id>` 或 `b:<mid>` |
| `bili_token` 合并后语义相同 | 不变；合并后仍有效并解析到站点账户 |
