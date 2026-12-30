using System.Diagnostics;
using System.Text.Encodings.Web;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace ToyLauncher;

internal sealed class MainForm : Form
{
    // skylin.xin homepage paper/ink palette.
    private static readonly Color Background = Color.FromArgb(243, 238, 217);
    private static readonly Color TopBarBackground = Color.FromArgb(250, 245, 228);
    private static readonly Color TextColor = Color.FromArgb(20, 18, 16);
    private static readonly Color MutedColor = Color.FromArgb(107, 99, 84);
    private static readonly Color GoodColor = Color.FromArgb(63, 107, 63);
    private static readonly Color WarnColor = Color.FromArgb(179, 38, 30);

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private static readonly HashSet<string> Categories = new(StringComparer.OrdinalIgnoreCase)
    {
        "ALL", "GAME", "INTERACTIVE_PLAY", "TOOL", "TEST", "GUIDE", "COLLECTION", "OTHER"
    };

    private readonly WebView2 _dashboard = new();
    private readonly WebView2 _player = new();
    private readonly Panel _hostPanel = new();
    private readonly Panel _topBar = new();
    private readonly Button _backButton = new();
    private readonly Button _reloadButton = new();
    private readonly Label _titleLabel = new();
    private readonly Label _statusLabel = new();
    private readonly BiliApi _api = new();
    private readonly HubClient _hub;
    private readonly string? _selfTestUrl;
    private readonly string? _launchUrl;
    private readonly bool _selfTestMode;
    private readonly HashSet<string> _seenStatus = new(StringComparer.Ordinal);
    private readonly System.Windows.Forms.Timer _pendingLaunchTimer = new() { Interval = 500 };

    private CoreWebView2Environment? _environment;
    private bool _initialized;
    private bool _uiReady;
    private bool _selfTestFinishing;
    private System.Windows.Forms.Timer? _selfTestTimer;

    public MainForm(string? selfTestUrl, string? launchUrl = null)
    {
        _selfTestUrl = selfTestUrl;
        _launchUrl = launchUrl;
        _selfTestMode = !string.IsNullOrWhiteSpace(selfTestUrl);
        _hub = new HubClient(Path.Combine(AppPaths.DataDir, "hub.json"));

        InitializeUi();
    }

    private void InitializeUi()
    {
        Text = "sky林 · TOY HUB · BiliToy Launcher";
        StartPosition = FormStartPosition.CenterScreen;
        var workArea = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1280, 720);
        ClientSize = new Size(
            Math.Max(920, Math.Min(1380, workArea.Width - 48)),
            Math.Max(620, Math.Min(880, workArea.Height - 48)));
        MinimumSize = new Size(920, 620);
        BackColor = Background;
        DoubleBuffered = true;
        KeyPreview = false;

        _hostPanel.BackColor = Background;

        _player.Dock = DockStyle.Fill;
        _player.DefaultBackgroundColor = Background;
        _player.Visible = false;
        _dashboard.Dock = DockStyle.Fill;
        _dashboard.DefaultBackgroundColor = Background;
        _hostPanel.Controls.Add(_player);
        _hostPanel.Controls.Add(_dashboard);

        _topBar.BackColor = TopBarBackground;
        _topBar.Visible = false;

        _backButton.Text = "← 玩具广场";
        StyleToolbarButton(_backButton);
        _backButton.Click += (_, _) => ShowDashboardUi();

        _reloadButton.Text = "刷新";
        StyleToolbarButton(_reloadButton);
        _reloadButton.Click += (_, _) =>
        {
            try
            {
                _player.CoreWebView2?.Reload();
            }
            catch (Exception ex)
            {
                Logger.Error("Reload", ex);
            }
        };

        _titleLabel.AutoEllipsis = true;
        _titleLabel.Text = "玩具";
        _titleLabel.ForeColor = TextColor;
        _titleLabel.BackColor = Color.Transparent;
        _titleLabel.Font = new Font("Microsoft YaHei UI", 10.5F, FontStyle.Bold);
        _titleLabel.TextAlign = ContentAlignment.MiddleLeft;

        _statusLabel.AutoEllipsis = true;
        _statusLabel.Text = "正在加载…";
        _statusLabel.ForeColor = MutedColor;
        _statusLabel.BackColor = Color.Transparent;
        _statusLabel.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular);
        _statusLabel.TextAlign = ContentAlignment.MiddleRight;

        _topBar.Controls.Add(_backButton);
        _topBar.Controls.Add(_reloadButton);
        _topBar.Controls.Add(_titleLabel);
        _topBar.Controls.Add(_statusLabel);

        Controls.Add(_hostPanel);
        Controls.Add(_topBar);

        Resize += (_, _) => LayoutChildren();
        Shown += OnShown;
        _pendingLaunchTimer.Tick += (_, _) => PickUpPendingLaunch();
        FormClosed += (_, _) =>
        {
            _selfTestTimer?.Stop();
            _pendingLaunchTimer.Stop();
        };

        _uiReady = true;
        LayoutChildren();
    }

    private static void StyleToolbarButton(Button button)
    {
        button.FlatStyle = FlatStyle.Flat;
        button.FlatAppearance.BorderSize = 0;
        button.FlatAppearance.MouseOverBackColor = Color.FromArgb(232, 224, 203);
        button.FlatAppearance.MouseDownBackColor = Color.FromArgb(214, 205, 181);
        button.BackColor = Color.FromArgb(250, 245, 228);
        button.ForeColor = TextColor;
        button.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular);
        button.Cursor = Cursors.Hand;
        button.TabStop = false;
    }

    private void LayoutChildren()
    {
        if (!_uiReady)
        {
            return;
        }

        var topHeight = _topBar.Visible ? 44 : 0;
        _topBar.Bounds = new Rectangle(0, 0, ClientSize.Width, 44);
        _hostPanel.Bounds = new Rectangle(0, topHeight, ClientSize.Width, Math.Max(0, ClientSize.Height - topHeight));

        if (!_topBar.Visible)
        {
            return;
        }

        _backButton.Bounds = new Rectangle(10, 7, 106, 30);
        _reloadButton.Bounds = new Rectangle(122, 7, 58, 30);

        const int statusWidth = 210;
        var titleLeft = 196;
        var titleWidth = Math.Max(120, _topBar.Width - titleLeft - statusWidth - 16);
        _titleLabel.Bounds = new Rectangle(titleLeft, 7, titleWidth, 30);
        _statusLabel.Bounds = new Rectangle(_topBar.Width - statusWidth - 12, 8, statusWidth, 28);
    }

    private async void OnShown(object? sender, EventArgs e)
    {
        if (_initialized)
        {
            return;
        }

        _initialized = true;
        Logger.Info("OnShown");
        await InitializeWebViewsAsync();
    }

    private async Task InitializeWebViewsAsync()
    {
        try
        {
            Logger.Info("InitWebViews start");
            Directory.CreateDirectory(AppPaths.DataDir);

            if (!File.Exists(Path.Combine(AppPaths.WebDir, "index.html")))
            {
                MessageBox.Show(this,
                    "找不到 web 目录。请把 web 文件夹和 BiliToyLauncher.exe 放在同一个目录后重试。",
                    "BiliToy Launcher", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            _environment = await CoreWebView2Environment.CreateAsync(
                null,
                Path.Combine(AppPaths.DataDir, "WebView2"));
            Logger.Info("WebView2 environment created");

            await _dashboard.EnsureCoreWebView2Async(_environment);
            Logger.Info("Dashboard WebView ready");
            await _player.EnsureCoreWebView2Async(_environment);
            Logger.Info("Player WebView ready");

            InitializeDashboard();
            await InitializePlayerAsync();
            Logger.Info("Inject script registered");

            if (_selfTestMode)
            {
                StartSelfTest();
            }
            else if (!string.IsNullOrWhiteSpace(_launchUrl))
            {
                await OpenToyWithAccountAsync(_launchUrl);
            }
            _pendingLaunchTimer.Start();
        }
        catch (Exception ex)
        {
            Logger.Error("InitializeWebViews", ex);
            MessageBox.Show(this,
                "WebView2 初始化失败。" + Environment.NewLine +
                "请确认已安装 Microsoft Edge WebView2 Runtime。" + Environment.NewLine + Environment.NewLine +
                ex.Message,
                "BiliToy Launcher", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void InitializeDashboard()
    {
        var core = _dashboard.CoreWebView2;
        core.Settings.IsWebMessageEnabled = true;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreDevToolsEnabled = true;

        core.SetVirtualHostNameToFolderMapping(
            "toylauncher.local",
            AppPaths.WebDir,
            CoreWebView2HostResourceAccessKind.Allow);

        core.WebMessageReceived += OnDashboardMessage;
        _dashboard.Source = new Uri("https://toylauncher.local/index.html");
    }

    private async Task InitializePlayerAsync()
    {
        var core = _player.CoreWebView2;
        core.Settings.IsWebMessageEnabled = true;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreDevToolsEnabled = true;

        core.WebMessageReceived += OnPlayerMessage;
        core.NavigationStarting += OnPlayerNavigationStarting;
        core.DocumentTitleChanged += OnPlayerDocumentTitleChanged;
        core.NewWindowRequested += OnNewWindowRequested;
        var script = await File.ReadAllTextAsync(Path.Combine(AppPaths.WebDir, "inject.js"));
        if (_selfTestMode)
        {
            script = "window.__BTL_SELFTEST__ = true;\n" + script;
        }

        await core.AddScriptToExecuteOnDocumentCreatedAsync(script);
    }

    private void StartSelfTest()
    {
        if (string.IsNullOrWhiteSpace(_selfTestUrl) || _player.CoreWebView2 is null)
        {
            return;
        }

        ShowPlayerUi("自动测试", "正在加载…");
        _player.CoreWebView2.Navigate(_selfTestUrl);
        Logger.Info("SELFTEST_START " + _selfTestUrl);

        _selfTestTimer = new System.Windows.Forms.Timer { Interval = 45000 };
        _selfTestTimer.Tick += async (_, _) =>
        {
            _selfTestTimer?.Stop();
            if (_selfTestFinishing)
            {
                return;
            }

            _selfTestFinishing = true;
            Logger.Error("SELFTEST_TIMEOUT status=" + _statusLabel.Text);
            try
            {
                await File.WriteAllTextAsync(
                    Path.Combine(AppPaths.DataDir, "selftest-timeout.txt"),
                    _statusLabel.Text + Environment.NewLine);
            }
            catch
            {
                // ignored
            }

            Close();
        };
        _selfTestTimer.Start();
    }

    private void ShowPlayerUi(string title, string status)
    {
        _titleLabel.Text = string.IsNullOrWhiteSpace(title) ? "玩具" : title;
        _statusLabel.Text = status;
        _statusLabel.ForeColor = MutedColor;
        _topBar.Visible = true;
        _dashboard.Visible = false;
        _player.Visible = true;
        LayoutChildren();
        Text = _titleLabel.Text + " · sky林 Toy 小站";
    }

    private void ShowDashboardUi()
    {
        _topBar.Visible = false;
        _player.Visible = false;
        _dashboard.Visible = true;
        LayoutChildren();
        Text = "sky林 · TOY HUB · BiliToy Launcher";
    }

    /// <summary>
    /// A Toy launched from the public Toy Hub web page. Read the launcher's
    /// existing Bilibili session first (no login prompt) so the injected
    /// account/support hooks can use it, then open the real Bilibili Toy page.
    /// </summary>
    private async Task OpenToyWithAccountAsync(string? url)
    {
        if (!LauncherProtocol.TryNormalizeToyUrl(url, out var toyUrl))
        {
            Logger.Error("OpenToyWithAccount invalid URL: " + (url ?? string.Empty));
            return;
        }

        try
        {
            var account = await GetAccountAsync();
            Logger.Info(
                "LAUNCH_ACCOUNT " +
                (account.isLogin ? account.uname + " (" + account.mid + ")" : "(not logged in)"));
        }
        catch (Exception ex)
        {
            Logger.Error("OpenToyWithAccount", ex);
        }

        OpenToy(toyUrl, string.Empty);
    }

    private async void PickUpPendingLaunch()
    {
        var file = LauncherProtocol.PendingLaunchFile;
        if (!File.Exists(file))
        {
            return;
        }

        string text;
        try
        {
            text = File.ReadAllText(file).Trim();
            File.Delete(file);
        }
        catch
        {
            return;
        }

        if (string.IsNullOrWhiteSpace(text))
        {
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = FormWindowState.Normal;
            }
            Activate();
            BringToFront();
            return;
        }

        await OpenToyWithAccountAsync(text);
    }

    private void OpenToy(string? url, string? title)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            SendBridge(_dashboard, new { type = "toast", message = "只支持 http / https 链接" });
            return;
        }

        if (_player.CoreWebView2 is null)
        {
            return;
        }

        var label = string.IsNullOrWhiteSpace(title) ? uri.Host : title;
        ShowPlayerUi(label, "正在加载…");
        _player.CoreWebView2.Navigate(uri.AbsoluteUri);
        Logger.Info("OpenToy " + uri.AbsoluteUri);
    }

    private async void OnDashboardMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var document = JsonDocument.Parse(e.WebMessageAsJson);
            var root = document.RootElement;
            var type = GetString(root, "type");

            switch (type)
            {
                case "boot":
                case "account":
                    await SendAccountAsync();
                    break;

                case "api":
                    _ = HandleApiAsync(root.Clone());
                    break;

                case "hub":
                    _ = HandleHubRequestAsync(root.Clone());
                    break;

                case "open":
                    OpenToy(GetString(root, "url"), GetString(root, "title"));
                    break;

                case "login":
                    OpenLogin();
                    break;

                case "openExternal":
                    OpenExternal(GetString(root, "url"));
                    break;
            }
        }
        catch (Exception ex)
        {
            Logger.Error("OnDashboardMessage", ex);
        }
    }

    private async Task HandleHubRequestAsync(JsonElement root)
    {
        var id = GetString(root, "id");
        var action = GetString(root, "action");
        var parameters = root.TryGetProperty("params", out var p) && p.ValueKind == JsonValueKind.Object
            ? p
            : default;

        try
        {
            object data;
            switch (action)
            {
                case "status":
                    data = await _hub.GetStatusAsync();
                    break;

                case "login":
                {
                    var email = GetString(parameters, "email").Trim();
                    var password = GetString(parameters, "password");
                    if (email.Length == 0 || password.Length == 0)
                    {
                        throw new HubException("请填写邮箱和密码");
                    }
                    data = await _hub.LoginAsync(email, password);
                    break;
                }

                case "register":
                {
                    var email = GetString(parameters, "email").Trim();
                    var password = GetString(parameters, "password");
                    var displayName = GetString(parameters, "displayName").Trim();
                    if (email.Length == 0 || password.Length == 0)
                    {
                        throw new HubException("请填写邮箱和密码");
                    }
                    data = await _hub.RegisterAsync(email, password, displayName);
                    break;
                }

                case "logout":
                    data = await _hub.LogoutAsync();
                    break;

                case "biliLogin":
                {
                    var account = await GetAccountAsync();
                    if (!account.isLogin)
                    {
                        throw new HubException("请先在启动器中登录 B 站账号");
                    }
                    data = await _hub.BilibiliLoginAsync(
                        account.mid,
                        string.IsNullOrWhiteSpace(account.uname) ? "B 站用户" : account.uname!,
                        account.face ?? "",
                        account.level);
                    break;
                }

                case "linkBili":
                {
                    var account = await GetAccountAsync();
                    if (!account.isLogin)
                    {
                        throw new HubException("请先在启动器中登录 B 站账号");
                    }
                    data = await _hub.LinkBilibiliAsync(
                        account.mid,
                        string.IsNullOrWhiteSpace(account.uname) ? "B 站用户" : account.uname!,
                        account.face ?? "",
                        account.level);
                    break;
                }

                case "favorites":
                    data = await _hub.ListFavoritesAsync();
                    break;

                case "favorite":
                {
                    var toyId = GetString(parameters, "toyId");
                    if (toyId.Length == 0)
                    {
                        throw new HubException("缺少作品 ID");
                    }
                    if (!parameters.TryGetProperty("toy", out var toy))
                    {
                        throw new HubException("缺少作品信息");
                    }
                    var favorite = parameters.TryGetProperty("favorite", out var fav) && fav.ValueKind == JsonValueKind.True;
                    data = await _hub.SetFavoriteAsync(toyId, toy.Clone(), favorite);
                    break;
                }

                case "cloud":
                    data = await _hub.ListCloudAsync();
                    break;

                case "cloudGet":
                {
                    var toyId = GetString(parameters, "toyId");
                    if (toyId.Length == 0)
                    {
                        throw new HubException("缺少作品 ID");
                    }
                    data = await _hub.GetCloudAsync(toyId);
                    break;
                }

                case "cloudDelete":
                {
                    var toyId = GetString(parameters, "toyId");
                    if (toyId.Length == 0)
                    {
                        throw new HubException("缺少作品 ID");
                    }
                    data = await _hub.DeleteCloudAsync(toyId);
                    break;
                }

                case "setBaseUrl":
                    data = await _hub.SetBaseUrlAsync(GetString(parameters, "url"));
                    break;

                case "support":
                    data = await _hub.GetSupportAsync();
                    break;

                case "openWeb":
                    OpenExternal(_hub.BaseUrl + "/");
                    data = new { opened = true };
                    break;

                default:
                    throw new HubException("未知的 Hub 操作");
            }

            SendBridge(_dashboard, new
            {
                type = "hubResult",
                id,
                ok = true,
                data
            });
        }
        catch (Exception ex)
        {
            Logger.Info("Hub " + action + " failed: " + ex.Message);
            SendBridge(_dashboard, new
            {
                type = "hubResult",
                id,
                ok = false,
                error = ex.Message
            });
        }
    }

    private async Task HandlePlayerHubRpcAsync(JsonElement root)
    {
        var id = GetString(root, "id");
        var action = GetString(root, "action");
        var payload = root.TryGetProperty("payload", out var payloadElement) && payloadElement.ValueKind == JsonValueKind.Object
            ? payloadElement
            : default;

        try
        {
            object data;
            switch (action)
            {
                case "cloudSave":
                {
                    var toyId = GetString(payload, "toyId");
                    if (toyId.Length == 0)
                    {
                        throw new HubException("缺少作品 ID");
                    }
                    if (!payload.TryGetProperty("data", out var saveData))
                    {
                        throw new HubException("没有可保存的数据");
                    }
                    var title = GetString(payload, "title", toyId);
                    data = await _hub.SaveCloudAsync(toyId, title, saveData.Clone());
                    break;
                }

                case "cloudLoad":
                {
                    var toyId = GetString(payload, "toyId");
                    if (toyId.Length == 0)
                    {
                        throw new HubException("缺少作品 ID");
                    }
                    data = await _hub.GetCloudAsync(toyId);
                    break;
                }

                case "cloudDelete":
                {
                    var toyId = GetString(payload, "toyId");
                    if (toyId.Length == 0)
                    {
                        throw new HubException("缺少作品 ID");
                    }
                    data = await _hub.DeleteCloudAsync(toyId);
                    break;
                }

                default:
                    throw new HubException("未知的云存档操作");
            }

            SendBridge(_player, new
            {
                type = "hubRpcResult",
                id,
                ok = true,
                data
            });
        }
        catch (Exception ex)
        {
            Logger.Info("Player hubRpc " + action + " failed: " + ex.Message);
            SendBridge(_player, new
            {
                type = "hubRpcResult",
                id,
                ok = false,
                error = ex.Message
            });
        }
    }

    private async Task HandleApiAsync(JsonElement root)
    {
        var id = GetString(root, "id");
        var action = GetString(root, "action");
        var parameters = root.TryGetProperty("params", out var p) && p.ValueKind == JsonValueKind.Object
            ? p
            : default;

        try
        {
            var page = Math.Clamp(GetInt(parameters, "pn", 1), 1, 1000);
            var pageSize = Math.Clamp(GetInt(parameters, "ps", 24), 1, 50);
            string raw;

            switch (action)
            {
                case "category":
                {
                    var category = GetString(parameters, "category", "ALL").ToUpperInvariant();
                    if (!Categories.Contains(category))
                    {
                        category = "ALL";
                    }

                    raw = await _api.CategoryAsync(category, page, pageSize);
                    break;
                }

                case "search":
                {
                    var keyword = GetString(parameters, "keyword").Trim();
                    if (keyword.Length == 0)
                    {
                        SendBridge(_dashboard, new { type = "apiResult", id, ok = false, error = "请输入搜索关键词" });
                        return;
                    }

                    raw = await _api.SearchAsync(keyword, page, pageSize);
                    break;
                }

                case "recommend":
                    raw = await _api.RecommendAsync(Math.Clamp(GetInt(parameters, "page", 1), 1, 1000));
                    break;

                case "weekly":
                    raw = await _api.WeeklyAsync();
                    break;

                default:
                    SendBridge(_dashboard, new { type = "apiResult", id, ok = false, error = "未知接口" });
                    return;
            }

            using var response = JsonDocument.Parse(raw);
            var rootResponse = response.RootElement;
            var code = GetInt(rootResponse, "code", -1);
            if (code != 0)
            {
                var message = GetString(rootResponse, "message", "接口返回错误");
                SendBridge(_dashboard, new
                {
                    type = "apiResult",
                    id,
                    ok = false,
                    error = $"{message} ({code})"
                });
                return;
            }

            if (!rootResponse.TryGetProperty("data", out var data))
            {
                SendBridge(_dashboard, new { type = "apiResult", id, ok = false, error = "接口没有返回数据" });
                return;
            }

            SendBridge(_dashboard, new
            {
                type = "apiResult",
                id,
                ok = true,
                data = data.Clone()
            });
        }
        catch (Exception ex)
        {
            Logger.Error("HandleApi " + action, ex);
            SendBridge(_dashboard, new
            {
                type = "apiResult",
                id,
                ok = false,
                error = ex.Message
            });
        }
    }

    private async Task SendAccountAsync()
    {
        var account = await GetAccountAsync();
        SendBridge(_dashboard, new { type = "account", account });
    }

    private async Task<AccountInfo> GetAccountAsync()
    {
        try
        {
            var core = _dashboard.CoreWebView2;
            if (core is null)
            {
                return new AccountInfo(false);
            }

            var cookies = await core.CookieManager.GetCookiesAsync("https://www.bilibili.com");
            var sessData = cookies.FirstOrDefault(c =>
                string.Equals(c.Name, "SESSDATA", StringComparison.Ordinal) && !string.IsNullOrEmpty(c.Value));

            if (sessData is null)
            {
                return new AccountInfo(false);
            }

            var cookieHeader = string.Join("; ", cookies.Select(c => c.Name + "=" + c.Value));
            var nav = await _api.GetNavAsync(cookieHeader);

            if (GetInt(nav, "code", -1) != 0 ||
                !nav.TryGetProperty("data", out var data) ||
                !data.TryGetProperty("isLogin", out var isLogin) ||
                !isLogin.GetBoolean())
            {
                return new AccountInfo(false);
            }

            var mid = data.TryGetProperty("mid", out var midElement) && midElement.TryGetInt64(out var midValue)
                ? midValue
                : 0;
            var uname = GetString(data, "uname");
            var face = GetString(data, "face");

            var level = 0;
            if (data.TryGetProperty("level_info", out var levelInfo) &&
                levelInfo.TryGetProperty("current_level", out var levelElement) &&
                levelElement.TryGetInt32(out var levelValue))
            {
                level = levelValue;
            }

            var vipStatus = 0;
            if (data.TryGetProperty("vip", out var vip) &&
                vip.TryGetProperty("status", out var vipElement) &&
                vipElement.TryGetInt32(out var vipValue))
            {
                vipStatus = vipValue;
            }

            return new AccountInfo(true, mid, uname, face, level, vipStatus);
        }
        catch (Exception ex)
        {
            Logger.Error("GetAccount", ex);
            return new AccountInfo(false);
        }
    }

    private void OpenLogin()
    {
        if (_environment is null)
        {
            return;
        }

        var form = new LoginForm(_environment)
        {
            Owner = this
        };

        form.FormClosed += async (_, _) =>
        {
            await Task.Delay(500);
            await SendAccountAsync();
        };

        form.Show(this);
    }

    private void OnPlayerNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (!_topBar.Visible)
        {
            return;
        }

        _statusLabel.Text = "正在加载…";
        _statusLabel.ForeColor = MutedColor;
    }

    private void OnPlayerDocumentTitleChanged(object? sender, object e)
    {
        try
        {
            if (!_topBar.Visible)
            {
                return;
            }

            var title = _player.CoreWebView2?.DocumentTitle;
            if (!string.IsNullOrWhiteSpace(title) && !title.Contains("bilibili", StringComparison.OrdinalIgnoreCase))
            {
                _titleLabel.Text = title.Trim();
        Text = _titleLabel.Text + " · sky林 Toy 小站";
            }
        }
        catch (Exception ex)
        {
            Logger.Error("DocumentTitleChanged", ex);
        }
    }

    private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        try
        {
            if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) &&
                uri.Host.EndsWith("bilibili.com", StringComparison.OrdinalIgnoreCase) &&
                uri.AbsolutePath.StartsWith("/toy/", StringComparison.OrdinalIgnoreCase))
            {
                e.Handled = true;
                OpenToy(e.Uri, "");
                return;
            }

            e.Handled = true;
            OpenExternal(e.Uri);
        }
        catch (Exception ex)
        {
            Logger.Error("NewWindowRequested", ex);
        }
    }

    private static void OpenExternal(string? url)
    {
        if (string.IsNullOrWhiteSpace(url))
        {
            return;
        }

        try
        {
            Process.Start(new ProcessStartInfo(url)
            {
                UseShellExecute = true
            });
        }
        catch (Exception ex)
        {
            Logger.Error("OpenExternal", ex);
        }
    }

    private async void OnPlayerMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            var raw = e.WebMessageAsJson;
            using var document = JsonDocument.Parse(raw);
            var root = document.RootElement;
            var type = GetString(root, "type");

            if (type == "toyStatus")
            {
                if (!root.TryGetProperty("toy", out var toy) || toy.ValueKind != JsonValueKind.Object)
                {
                    return;
                }

                var key = GetString(toy, "key");
                var hooked = toy.TryGetProperty("hooked", out var hookedElement) && hookedElement.GetBoolean();
                var patched = toy.TryGetProperty("patched", out var patchedElement) && patchedElement.GetBoolean();

                if (!hooked)
                {
                    return;
                }

                if (_seenStatus.Add(key + "|" + patched))
                {
                    Logger.Info("ToyStatus " + raw);
                }

                if (patched)
                {
                    _statusLabel.Text = "已接管 · 右上角齿轮";
                    _statusLabel.ForeColor = GoodColor;
                }
                else
                {
                    _statusLabel.Text = "检测到 SDK，但接管失败";
                    _statusLabel.ForeColor = WarnColor;
                }

                return;
            }

            if (type == "selftest")
            {
                await HandleSelfTestResultAsync(raw);
                return;
            }

            if (type == "hubRpc")
            {
                await HandlePlayerHubRpcAsync(root.Clone());
            }
        }
        catch (Exception ex)
        {
            Logger.Error("OnPlayerMessage", ex);
        }
    }

    private async Task HandleSelfTestResultAsync(string raw)
    {
        Logger.Info("SELFTEST_RESULT " + raw);

        if (!_selfTestMode || _selfTestFinishing)
        {
            return;
        }

        _selfTestFinishing = true;
        _selfTestTimer?.Stop();

        try
        {
            await File.WriteAllTextAsync(Path.Combine(AppPaths.DataDir, "selftest.json"), raw);
        }
        catch (Exception ex)
        {
            Logger.Error("Write selftest.json", ex);
        }

        await Task.Delay(1200);

        try
        {
            using var stream = File.Create(Path.Combine(AppPaths.DataDir, "selftest.png"));
            await _player.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, stream);
            Logger.Info("SELFTEST_SCREENSHOT " + Path.Combine(AppPaths.DataDir, "selftest.png"));
        }
        catch (Exception ex)
        {
            Logger.Error("CapturePreview", ex);
        }

        Logger.Info("SELFTEST_FINISHED");
        Close();
    }

    private static void SendBridge(WebView2 webView, object message)
    {
        try
        {
            if (webView.IsDisposed || webView.CoreWebView2 is null)
            {
                return;
            }

            if (webView.InvokeRequired)
            {
                webView.BeginInvoke(new Action(() => SendBridge(webView, message)));
                return;
            }

            webView.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(message, JsonOptions));
        }
        catch (Exception ex)
        {
            Logger.Error("SendBridge", ex);
        }
    }

    private static string GetString(JsonElement element, string name, string fallback = "")
    {
        if (element.ValueKind == JsonValueKind.Object &&
            element.TryGetProperty(name, out var value) &&
            value.ValueKind == JsonValueKind.String)
        {
            return value.GetString() ?? fallback;
        }

        return fallback;
    }

    private static int GetInt(JsonElement element, string name, int fallback)
    {
        if (element.ValueKind == JsonValueKind.Object &&
            element.TryGetProperty(name, out var value) &&
            value.TryGetInt32(out var number))
        {
            return number;
        }

        return fallback;
    }

    private sealed record AccountInfo(
        bool isLogin,
        long mid = 0,
        string? uname = null,
        string? face = null,
        int level = 0,
        int vipStatus = 0);
}
