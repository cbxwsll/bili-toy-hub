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

## 主要文件

| 文件 | 作用 |
| --- | --- |
| `MainForm.cs` | 窗口、WebView2、桥接、打开作品、权限 / Hub 请求处理 |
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
