using System.Windows.Forms;

namespace ToyLauncher;

internal static class Program
{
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
        for (var i = 0; i < args.Length; i++)
        {
            if (string.Equals(args[i], "--selftest", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
            {
                selfTestUrl = args[i + 1];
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

        Logger.Info("MAIN start selftest=" + (string.IsNullOrWhiteSpace(selfTestUrl) ? "(none)" : selfTestUrl));
        try
        {
            Application.Run(new MainForm(selfTestUrl));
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
