# BiliToy Launcher

Windows 启动器（C# WinForms + WebView2）。

> 仅供学习 / 教育目的。Toy 自身的官方云存档由 B 站 / 作者提供，与本项目无关。

## 构建

要求 .NET 10 SDK / WindowsDesktop Runtime、Microsoft Edge WebView2 Runtime。

```powershell
dotnet build ToyLauncher.csproj -c Release
.\bin\Release\net10.0-windows\BiliToyLauncher.exe
```

运行目录需要带 `web/` 文件夹。程序旁的 `data/` 用于 WebView2 登录态、Hub 会话、日志与自测产物；**不要把它提交到仓库**。

## 默认配置

- Toy Hub：`https://skylin.xin/project/toy-hub`（可在 Hub 面板里修改）
- 站点账号登录基址：自动从 `/project/...` 推导为站点根；本地 `:8788` 时等于 Hub 基址

## 从网页 Toy 广场启动

- 网页上的「启动器启动」使用自定义协议：
  `bilitoy://open?url=<percent-encoded https://www.bilibili.com/toy/...>`
- 启动器首次运行会在当前用户注册该协议（`HKCU\Software\Classes\bilitoy`，无需管理员）；协议只接受 `bilibili.com` 下的 `/toy/` 链接。
- 启动器是单实例：如果已经开着，网页点击会把请求转发给现有窗口；否则启动新窗口。
- 打开前会先用启动器 WebView2 里已有的 B 站登录态读取账号资料（不会弹出 B 站登录要求）；未登录也会照常打开，Toy 的真实账号资料按未登录处理，**支持判定改写仍然生效**。
- 普通浏览器打开 Toy 时没有启动器注入；网页上保留了「B 站打开」作为未安装启动器时的备选。

## 主要文件

| 文件 | 作用 |
| --- | --- |
| `MainForm.cs` | 窗口、WebView2、桥接、打开作品、权限 / Hub 请求处理 |
| `Program.cs` | 单实例、`bilitoy://` 协议解析、`--open` / 自测入口 |
| `Protocol.cs` | `bilitoy://` 注册、B 站 Toy URL 校验、向已运行实例转发 |
| `HubClient.cs` | 站点账号登录 / 注册 / 状态、Toy Hub 收藏、云存档、B 站登录与联合 |
| `BiliApi.cs` | Toy 广场 / 搜索 / 推荐 / 每周接口 |
| `web/app.js` | 搜索页、收藏、云存档、Hub 面板、首次免责声明、支持提示 |
| `web/inject.js` | 注入真实 Toy 页面：接管 `window.toy`、齿轮、权限弹窗、云存档备份 / 恢复 |
| `tests/test-inject.cjs` | 注入层单元测试（Node / DSH Electron node 可运行） |

## 注意

- 账号资料不伪造；Toy 申请 `getUserProfile` / `getIdentityToken` 时由顶层框架弹窗确认。
- 齿轮只改写本机前端读取到的判定；不修改 B 站服务器状态。
- 没有关注 / 三连 / 充电验证门禁；支持行为只是可选项。
- Toy 官方云存档与本项目无关；这里的云存档只是用户主动触发的可选备份 / 恢复副本。
