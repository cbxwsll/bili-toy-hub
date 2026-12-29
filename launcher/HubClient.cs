using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace ToyLauncher;

internal sealed class HubException : Exception
{
    public HubException(string message) : base(message)
    {
    }
}

internal sealed class HubState
{
    public string BaseUrl { get; set; } = "https://skylin.xin/project/toy-hub";
    public string AuthBaseUrl { get; set; } = "";
    public string Token { get; set; } = "";
    public string Email { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public string BiliToken { get; set; } = "";
    public long BiliMid { get; set; }
    public string BiliUname { get; set; } = "";
    public string BiliFace { get; set; } = "";
    public int BiliLevel { get; set; }
}

internal sealed class HubClient
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    private readonly object _gate = new();
    private readonly HttpClient _http = new()
    {
        Timeout = TimeSpan.FromSeconds(20)
    };

    private readonly string _statePath;
    private HubState _state;
    private string? _pendingWarning;

    public HubClient(string statePath)
    {
        _statePath = statePath;
        _state = LoadState();
    }

    public string BaseUrl => _state.BaseUrl;

    public string AuthBaseUrl
    {
        get
        {
            if (!string.IsNullOrWhiteSpace(_state.AuthBaseUrl))
            {
                return _state.AuthBaseUrl.TrimEnd('/');
            }
            if (Uri.TryCreate(_state.BaseUrl, UriKind.Absolute, out var uri) &&
                uri.AbsolutePath.StartsWith("/project/", StringComparison.OrdinalIgnoreCase))
            {
                return uri.GetLeftPart(UriPartial.Authority);
            }
            return _state.BaseUrl;
        }
    }

    private HubState LoadState()
    {
        try
        {
            if (File.Exists(_statePath))
            {
                var json = File.ReadAllText(_statePath);
                var state = JsonSerializer.Deserialize<HubState>(json, JsonOptions);
                if (state is not null)
                {
                    NormalizeState(state);
                    return state;
                }
            }
        }
        catch (Exception ex)
        {
            Logger.Error("Hub state load", ex);
        }

        var fresh = new HubState();
        NormalizeState(fresh);
        return fresh;
    }

    private static void NormalizeState(HubState state)
    {
        var env = Environment.GetEnvironmentVariable("TOY_HUB_URL");
        var fallback = string.IsNullOrWhiteSpace(env) ? "https://skylin.xin/project/toy-hub" : env.Trim();
        if (string.IsNullOrWhiteSpace(state.BaseUrl))
        {
            state.BaseUrl = fallback;
        }
        state.BaseUrl = state.BaseUrl.Trim().TrimEnd('/');
        state.AuthBaseUrl ??= "";
        state.AuthBaseUrl = state.AuthBaseUrl.Trim().TrimEnd('/');
        state.Token ??= "";
        state.Email ??= "";
        state.DisplayName ??= "";
        state.BiliToken ??= "";
        state.BiliUname ??= "";
        state.BiliFace ??= "";
    }

    private void SaveState()
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_statePath)!);
            lock (_gate)
            {
                File.WriteAllText(_statePath, JsonSerializer.Serialize(_state, new JsonSerializerOptions
                {
                    WriteIndented = true,
                    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
                }));
            }
        }
        catch (Exception ex)
        {
            Logger.Error("Hub state save", ex);
        }
    }

    private void ClearSession()
    {
        _state.Token = "";
        _state.Email = "";
        _state.DisplayName = "";
        _state.BiliToken = "";
        _state.BiliMid = 0;
        _state.BiliUname = "";
        _state.BiliFace = "";
        _state.BiliLevel = 0;
        SaveState();
    }

    private async Task<JsonElement> SendAsync(
        HttpMethod method,
        string path,
        object? body = null,
        bool authenticated = false,
        string? baseUrlOverride = null)
    {
        var url = (baseUrlOverride ?? _state.BaseUrl).TrimEnd('/') + path;
        using var request = new HttpRequestMessage(method, url);

        if (authenticated)
        {
            if (string.IsNullOrWhiteSpace(_state.Token))
            {
                throw new HubException("还没有登录 Toy Hub");
            }
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _state.Token);
        }

        if (body is not null)
        {
            request.Content = new StringContent(
                JsonSerializer.Serialize(body, JsonOptions),
                Encoding.UTF8,
                "application/json");
        }

        HttpResponseMessage response;
        try
        {
            response = await _http.SendAsync(request);
        }
        catch (Exception ex)
        {
            throw new HubException("无法连接 Toy Hub：" + ex.Message);
        }

        using (response)
        {
            var text = await response.Content.ReadAsStringAsync();
            JsonElement root;
            try
            {
                using var document = JsonDocument.Parse(text);
                root = document.RootElement.Clone();
            }
            catch
            {
                throw new HubException($"Toy Hub 返回了无效数据 (HTTP {(int)response.StatusCode})");
            }

            var okProperty = root.TryGetProperty("ok", out var okElement)
                ? okElement.ValueKind != JsonValueKind.False
                : response.IsSuccessStatusCode;

            if (!response.IsSuccessStatusCode || !okProperty)
            {
                var message = root.TryGetProperty("error", out var errorElement) &&
                              errorElement.ValueKind == JsonValueKind.String
                    ? errorElement.GetString()
                    : null;

                if (response.StatusCode == HttpStatusCode.Unauthorized && authenticated)
                {
                    ClearSession();
                }

                throw new HubException(string.IsNullOrWhiteSpace(message)
                    ? $"Toy Hub 请求失败 (HTTP {(int)response.StatusCode})"
                    : message);
            }

            return root;
        }
    }

    private static string JsonString(JsonElement element, string name)
    {
        if (element.ValueKind == JsonValueKind.Object &&
            element.TryGetProperty(name, out var value) &&
            value.ValueKind == JsonValueKind.String)
        {
            return value.GetString() ?? "";
        }
        return "";
    }

    private static string NormalizeBaseUrl(string? value)
    {
        if (!Uri.TryCreate((value ?? "").Trim(), UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            throw new HubException("Hub 地址必须是 http / https 开头");
        }

        var builder = new UriBuilder(uri)
        {
            Query = "",
            Fragment = ""
        };
        return builder.Uri.ToString().TrimEnd('/');
    }

    private static string DeriveNickname(string email, string displayName)
    {
        var nickname = (displayName ?? "").Trim();
        if (nickname.Length == 0)
        {
            var local = (email ?? "").Trim();
            var at = local.IndexOf('@');
            if (at >= 0)
            {
                local = local[..at];
            }
            nickname = "用户_" + (local.Length > 8 ? local[..8] : local);
        }
        return nickname.Length > 20 ? nickname[..20] : nickname;
    }

    public async Task<object> GetStatusAsync()
    {
        var reachable = false;
        try
        {
            await SendAsync(HttpMethod.Get, "/api/health");
            reachable = true;
        }
        catch
        {
            reachable = false;
        }

        JsonElement? me = null;
        if (reachable && !string.IsNullOrWhiteSpace(_state.Token))
        {
            try
            {
                me = await SendAsync(HttpMethod.Get, "/api/auth/me", null, true);
            }
            catch (HubException ex)
            {
                Logger.Info("Hub status: " + ex.Message);
            }
        }

        var loggedIn = false;
        JsonElement? links = null;
        if (me is JsonElement root &&
            root.ValueKind == JsonValueKind.Object &&
            root.TryGetProperty("user", out _))
        {
            loggedIn = true;
            if (root.TryGetProperty("bili_links", out var linkElement))
            {
                links = linkElement.Clone();
            }

            if (root.TryGetProperty("user", out var userElement))
            {
                var email = JsonString(userElement, "email");
                var displayName = JsonString(userElement, "display_name");
                if (string.IsNullOrWhiteSpace(displayName))
                {
                    displayName = JsonString(userElement, "nickname");
                }
                if (string.IsNullOrWhiteSpace(displayName))
                {
                    displayName = JsonString(userElement, "uname");
                }
                var changed = false;

                if (!string.Equals(_state.Email, email, StringComparison.Ordinal))
                {
                    _state.Email = email;
                    changed = true;
                }
                if (!string.Equals(_state.DisplayName, displayName, StringComparison.Ordinal))
                {
                    _state.DisplayName = displayName;
                    changed = true;
                }
                if (changed)
                {
                    SaveState();
                }
            }
        }

        var warning = _pendingWarning;
        _pendingWarning = null;

        return new
        {
            reachable,
            loggedIn,
            authKind = loggedIn
                ? (me is JsonElement kindRoot &&
                   kindRoot.TryGetProperty("auth_kind", out var kindElement) &&
                   kindElement.ValueKind == JsonValueKind.String
                    ? (kindElement.GetString() ?? "email")
                    : (string.IsNullOrWhiteSpace(_state.Email) ? "bili" : "email"))
                : "none",
            baseUrl = _state.BaseUrl,
            email = _state.Email,
            displayName = _state.DisplayName,
            biliLinks = links,
            biliMid = _state.BiliMid,
            warning
        };
    }

    private async Task<JsonElement> LoginCoreAsync(string path, object body)
    {
        var root = await SendAsync(HttpMethod.Post, path, body, false, AuthBaseUrl);
        if (!root.TryGetProperty("token", out var tokenElement) ||
            tokenElement.ValueKind != JsonValueKind.String)
        {
            throw new HubException("Toy Hub 没有返回登录令牌");
        }

        _state.Token = tokenElement.GetString() ?? "";
        if (root.TryGetProperty("user", out var userElement))
        {
            _state.Email = JsonString(userElement, "email");
            var displayName = JsonString(userElement, "display_name");
            if (string.IsNullOrWhiteSpace(displayName))
            {
                displayName = JsonString(userElement, "nickname");
            }
            _state.DisplayName = displayName;
        }
        SaveState();
        return root;
    }

    public async Task<object> LoginAsync(string email, string password)
    {
        var pendingBili = PendingBilibiliIdentity();
        await LoginCoreAsync("/api/auth/login", new { email, password });
        await TryMergePendingBilibiliAsync(pendingBili);
        return await GetStatusAsync();
    }

    public async Task<object> RegisterAsync(string email, string password, string displayName)
    {
        var pendingBili = PendingBilibiliIdentity();
        var nickname = DeriveNickname(email, displayName);
        object body = new { email, password, nickname };

        await LoginCoreAsync("/api/auth/register", body);
        await TryMergePendingBilibiliAsync(pendingBili);
        return await GetStatusAsync();
    }

    public async Task<object> BilibiliLoginAsync(long mid, string uname, string face, int level)
    {
        var root = await SendAsync(HttpMethod.Post, "/api/bili/login", new
        {
            mid,
            uname,
            face,
            level
        });

        if (!root.TryGetProperty("token", out var tokenElement) ||
            tokenElement.ValueKind != JsonValueKind.String)
        {
            throw new HubException("Toy Hub 没有返回 B 站登录令牌");
        }

        _state.Token = tokenElement.GetString() ?? "";
        _state.BiliToken = _state.Token;
        _state.BiliMid = mid;
        _state.BiliUname = uname;
        _state.BiliFace = face;
        _state.BiliLevel = level;

        if (root.TryGetProperty("user", out var userElement))
        {
            _state.Email = JsonString(userElement, "email");
            _state.DisplayName = JsonString(userElement, "display_name");
        }

        SaveState();
        return await GetStatusAsync();
    }

    private sealed record PendingBilibili(long Mid, string Uname, string Face, int Level);

    private PendingBilibili? PendingBilibiliIdentity()
    {
        if (_state.BiliMid <= 0 ||
            string.IsNullOrWhiteSpace(_state.BiliToken) ||
            !string.IsNullOrWhiteSpace(_state.Email))
        {
            return null;
        }

        return new PendingBilibili(_state.BiliMid, _state.BiliUname, _state.BiliFace, _state.BiliLevel);
    }

    private async Task TryMergePendingBilibiliAsync(PendingBilibili? pending)
    {
        if (pending is null)
        {
            return;
        }

        try
        {
            await LinkBilibiliAsync(pending.Mid, pending.Uname, pending.Face, pending.Level);
        }
        catch (Exception ex)
        {
            _pendingWarning = "邮箱登录成功，但合并当前 B 站账号失败：" + ex.Message;
            Logger.Info("Hub auto merge: " + ex.Message);
        }
    }

    public async Task<object> LogoutAsync()
    {
        try
        {
            if (!string.IsNullOrWhiteSpace(_state.Token))
            {
                await SendAsync(HttpMethod.Post, "/api/auth/logout", null, true, AuthBaseUrl);
            }
        }
        catch (Exception ex)
        {
            Logger.Info("Hub logout: " + ex.Message);
        }

        ClearSession();
        return await GetStatusAsync();
    }

    public async Task<object> LinkBilibiliAsync(long mid, string uname, string face, int level)
    {
        var root = await SendAsync(HttpMethod.Post, "/api/bili/link", new
        {
            mid,
            uname,
            face,
            level
        }, true);

        _state.BiliMid = mid;
        if (root.TryGetProperty("bili_token", out var tokenElement) &&
            tokenElement.ValueKind == JsonValueKind.String)
        {
            _state.BiliToken = tokenElement.GetString() ?? "";
        }
        SaveState();
        return await GetStatusAsync();
    }

    public async Task<object> SetBaseUrlAsync(string? url)
    {
        _state.BaseUrl = NormalizeBaseUrl(url);
        SaveState();
        return await GetStatusAsync();
    }

    public async Task<JsonElement> ListFavoritesAsync() =>
        await SendAsync(HttpMethod.Get, "/api/favorites", null, true);

    public async Task<JsonElement> SetFavoriteAsync(string toyId, JsonElement toy, bool favorite)
    {
        var escaped = Uri.EscapeDataString(toyId);
        if (!favorite)
        {
            return await SendAsync(HttpMethod.Delete, "/api/favorites/" + escaped, null, true);
        }

        var body = new
        {
            title = JsonString(toy, "title"),
            url = JsonString(toy, "url"),
            poster = JsonString(toy, "poster_url"),
            category = JsonString(toy, "category"),
            author = toy.ValueKind == JsonValueKind.Object &&
                     toy.TryGetProperty("user_info", out var user) &&
                     user.ValueKind == JsonValueKind.Object
                ? JsonString(user, "name")
                : ""
        };
        return await SendAsync(HttpMethod.Put, "/api/favorites/" + escaped, body, true);
    }

    public async Task<JsonElement> ListCloudAsync() =>
        await SendAsync(HttpMethod.Get, "/api/cloud", null, true);

    public async Task<JsonElement> SaveCloudAsync(string toyId, string title, JsonElement data)
    {
        var root = await SendAsync(
            HttpMethod.Put,
            "/api/cloud/" + Uri.EscapeDataString(toyId),
            new { title, data },
            true);
        return root.TryGetProperty("item", out var item) ? item.Clone() : root;
    }

    public async Task<JsonElement> GetCloudAsync(string toyId)
    {
        var root = await SendAsync(
            HttpMethod.Get,
            "/api/cloud/" + Uri.EscapeDataString(toyId),
            null,
            true);
        return root.TryGetProperty("item", out var item) ? item.Clone() : root;
    }

    public async Task<JsonElement> DeleteCloudAsync(string toyId) =>
        await SendAsync(
            HttpMethod.Delete,
            "/api/cloud/" + Uri.EscapeDataString(toyId),
            null,
            true);

    public async Task<JsonElement> GetSupportAsync() =>
        await SendAsync(HttpMethod.Get, "/api/support");
}
