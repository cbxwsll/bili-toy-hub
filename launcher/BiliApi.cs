using System.Text.Json;

namespace ToyLauncher;

internal sealed class BiliApi
{
    private readonly HttpClient _http;

    public BiliApi()
    {
        var handler = new HttpClientHandler
        {
            AutomaticDecompression = System.Net.DecompressionMethods.All
        };

        _http = new HttpClient(handler)
        {
            Timeout = TimeSpan.FromSeconds(25)
        };

        _http.DefaultRequestHeaders.UserAgent.ParseAdd(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
        _http.DefaultRequestHeaders.Referrer = new Uri("https://www.bilibili.com/");
        _http.DefaultRequestHeaders.Accept.ParseAdd("application/json, text/plain, */*");
    }

    private async Task<string> GetStringAsync(string url, string? cookie = null)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        if (!string.IsNullOrEmpty(cookie))
        {
            request.Headers.TryAddWithoutValidation("Cookie", cookie);
        }

        using var response = await _http.SendAsync(request);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadAsStringAsync();
    }

    public Task<string> CategoryAsync(string category, int page, int pageSize) =>
        GetStringAsync(
            $"https://api.bilibili.com/x/toy/plaza/category?category={Uri.EscapeDataString(category)}&pn={page}&ps={pageSize}");

    public Task<string> SearchAsync(string keyword, int page, int pageSize) =>
        GetStringAsync(
            $"https://api.bilibili.com/x/toy/plaza/search?keyword={Uri.EscapeDataString(keyword)}&pn={page}&ps={pageSize}");

    public Task<string> RecommendAsync(int page, int days = 7) =>
        GetStringAsync($"https://api.bilibili.com/x/toy/plaza/recommend?page={page}&days={days}");

    public Task<string> WeeklyAsync() =>
        GetStringAsync("https://api.bilibili.com/x/toy/plaza/weekly");

    public async Task<JsonElement> GetNavAsync(string cookie)
    {
        var json = await GetStringAsync("https://api.bilibili.com/x/web-interface/nav", cookie);
        using var document = JsonDocument.Parse(json);
        return document.RootElement.Clone();
    }
}
