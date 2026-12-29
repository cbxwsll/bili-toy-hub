using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace ToyLauncher;

internal sealed class LoginForm : Form
{
    private readonly WebView2 _web = new() { Dock = DockStyle.Fill };
    private readonly CoreWebView2Environment _environment;
    private bool _started;

    public LoginForm(CoreWebView2Environment environment)
    {
        _environment = environment;

        Text = "登录 B 站 · 关闭本窗口后自动刷新账号";
        Width = 500;
        Height = 780;
        MinimumSize = new Size(420, 620);
        StartPosition = FormStartPosition.CenterParent;
        BackColor = Color.FromArgb(11, 14, 20);
        ShowInTaskbar = false;

        Controls.Add(_web);
        Shown += OnShown;
    }

    private async void OnShown(object? sender, EventArgs e)
    {
        if (_started)
        {
            return;
        }

        _started = true;
        try
        {
            await _web.EnsureCoreWebView2Async(_environment);
            _web.CoreWebView2.Settings.AreDevToolsEnabled = true;
            _web.CoreWebView2.NewWindowRequested += (_, args) =>
            {
                args.Handled = true;
                OpenExternal(args.Uri);
            };
            _web.Source = new Uri("https://passport.bilibili.com/login");
        }
        catch (Exception ex)
        {
            Logger.Error("LoginForm init", ex);
            MessageBox.Show(this, "无法打开 B 站登录页：" + ex.Message, "登录失败",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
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
            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(url)
            {
                UseShellExecute = true
            });
        }
        catch (Exception ex)
        {
            Logger.Error("OpenExternal", ex);
        }
    }
}
