using System.Text;
using Microsoft.Win32;

namespace ToyLauncher;

/// <summary>
/// Custom URL protocol used by the public Toy Hub web page to open a Toy in
/// this launcher (so the injected account/support hooks still apply).
///     bilitoy://open?url=&lt;percent-encoded https://www.bilibili.com/toy/...&gt;
/// The launcher registers this under HKCU on startup; it never asks for a
/// Bilibili login. If the WebView2 profile already has a Bilibili session the
/// game gets real account data; otherwise the support hooks still work.
/// </summary>
internal static class LauncherProtocol
{
    public const string Scheme = "bilitoy";

    public static string PendingLaunchFile => Path.Combine(AppPaths.DataDir, "pending-launch.txt");

    public static void Register()
    {
        try
        {
            var exe = ExecutablePath();
            using var key = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + Scheme);
            if (key is null)
            {
                return;
            }

            key.SetValue(string.Empty, "URL:BiliToy Launcher Protocol");
            key.SetValue("URL Protocol", string.Empty);
            using (var icon = key.CreateSubKey("DefaultIcon"))
            {
                icon?.SetValue(string.Empty, "\"" + exe + "\",0");
            }
            using (var command = key.CreateSubKey(@"shell\open\command"))
            {
                command?.SetValue(string.Empty, "\"" + exe + "\" \"%1\"");
            }
            Logger.Info("Protocol registered " + Scheme + " -> " + exe);
        }
        catch (Exception ex)
        {
            Logger.Error("Protocol.Register", ex);
        }
    }

    public static string ExecutablePath()
    {
        var processPath = Environment.ProcessPath;
        if (!string.IsNullOrWhiteSpace(processPath))
        {
            var name = Path.GetFileNameWithoutExtension(processPath);
            if (!string.Equals(name, "dotnet", StringComparison.OrdinalIgnoreCase))
            {
                return processPath;
            }
        }
        return Path.Combine(AppContext.BaseDirectory, "BiliToyLauncher.exe");
    }

    /// <summary>Parse a bilitoy://open?url=... argument and validate the Toy URL.</summary>
    public static bool TryParseProtocol(string? argument, out string toyUrl)
    {
        toyUrl = string.Empty;
        if (string.IsNullOrWhiteSpace(argument) ||
            !argument.StartsWith(Scheme + ":", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        var question = argument.IndexOf('?');
        if (question < 0)
        {
            return false;
        }

        var raw = string.Empty;
        foreach (var part in argument.Substring(question + 1).Split('&'))
        {
            var equals = part.IndexOf('=');
            if (equals <= 0 ||
                !part.Substring(0, equals).Equals("url", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            try
            {
                raw = Uri.UnescapeDataString(part.Substring(equals + 1).Replace("+", " "));
            }
            catch
            {
                return false;
            }
            break;
        }

        return !string.IsNullOrWhiteSpace(raw) && TryNormalizeToyUrl(raw, out toyUrl);
    }

    public static bool TryNormalizeToyUrl(string? value, out string toyUrl)
    {
        toyUrl = string.Empty;
        if (string.IsNullOrWhiteSpace(value) || !Uri.TryCreate(value.Trim(), UriKind.Absolute, out var uri))
        {
            return false;
        }
        if (uri.Scheme != Uri.UriSchemeHttps && uri.Scheme != Uri.UriSchemeHttp)
        {
            return false;
        }

        var host = uri.Host.ToLowerInvariant();
        if (host != "www.bilibili.com" && host != "bilibili.com")
        {
            return false;
        }
        if (!uri.AbsolutePath.StartsWith("/toy/", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        toyUrl = uri.AbsoluteUri;
        return true;
    }

    /// <summary>Forward a launch request to the already-running launcher.</summary>
    public static void SendToRunningInstance(string? launchUrl)
    {
        try
        {
            Directory.CreateDirectory(AppPaths.DataDir);
            var target = PendingLaunchFile;
            var temporary = target + "." + Guid.NewGuid().ToString("N") + ".tmp";
            File.WriteAllText(temporary, launchUrl ?? string.Empty, new UTF8Encoding(false));
            File.Move(temporary, target, true);
            Logger.Info("Forwarded launch to running instance: " + (launchUrl ?? "(focus)"));
        }
        catch (Exception ex)
        {
            Logger.Error("SendToRunningInstance", ex);
        }
    }
}
