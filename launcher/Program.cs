using System.Threading;
using System.Windows.Forms;

namespace ToyLauncher;

internal static class Program
{
    private const string SingleInstanceName = "BiliToyLauncher.SingleInstance";

    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();

        AppDomain.CurrentDomain.UnhandledException += (_, eventArgs) =>
        {
            Logger.Error("UnhandledException", eventArgs.ExceptionObject as Exception);
        };
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += (_, eventArgs) =>
        {
            Logger.Error("ThreadException", eventArgs.Exception);
        };

        string? selfTestUrl = Environment.GetEnvironmentVariable("BILITOY_SELFTEST_URL");
        string? launchUrl = null;
        for (var i = 0; i < args.Length; i++)
        {
            if (string.Equals(args[i], "--selftest", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
            {
                selfTestUrl = args[i + 1];
            }
            else if (string.Equals(args[i], "--open", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
            {
                if (LauncherProtocol.TryNormalizeToyUrl(args[i + 1], out var normalized))
                {
                    launchUrl = normalized;
                }
                else
                {
                    Logger.Error("MAIN invalid --open URL: " + args[i + 1]);
                }
                i++;
            }
        }

        if (string.IsNullOrWhiteSpace(launchUrl))
        {
            foreach (var argument in args)
            {
                if (LauncherProtocol.TryParseProtocol(argument, out var protocolUrl))
                {
                    launchUrl = protocolUrl;
                    break;
                }
            }
        }

        if (string.IsNullOrWhiteSpace(selfTestUrl))
        {
            try
            {
                var marker = Path.Combine(AppPaths.DataDir, "selftest-url.txt");
                if (File.Exists(marker))
                {
                    selfTestUrl = File.ReadAllText(marker).Trim();
                    File.Delete(marker);
                }
            }
            catch
            {
                // The marker is only a development/test convenience.
            }
        }

        using var mutex = new Mutex(true, SingleInstanceName, out var createdNew);
        if (!createdNew)
        {
            LauncherProtocol.SendToRunningInstance(launchUrl);
            Logger.Info("MAIN forwarded to running instance launch=" + (string.IsNullOrWhiteSpace(launchUrl) ? "(none)" : launchUrl));
            return;
        }

        LauncherProtocol.Register();
        Logger.Info(
            "MAIN start selftest=" + (string.IsNullOrWhiteSpace(selfTestUrl) ? "(none)" : selfTestUrl) +
            " launch=" + (string.IsNullOrWhiteSpace(launchUrl) ? "(none)" : launchUrl));
        try
        {
            Application.Run(new MainForm(selfTestUrl, launchUrl));
        }
        catch (Exception ex)
        {
            Logger.Error("MAIN fatal", ex);
            throw;
        }
        finally
        {
            Logger.Info("MAIN exit");
        }
    }
}
