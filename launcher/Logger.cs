namespace ToyLauncher;

internal static class Logger
{
    private static readonly object Gate = new();

    public static void Info(string message) => Write("INFO", message);

    public static void Error(string message, Exception? exception = null) =>
        Write("ERROR", exception is null ? message : message + " :: " + exception);

    private static void Write(string level, string message)
    {
        try
        {
            Directory.CreateDirectory(AppPaths.DataDir);
            var line = $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {level} {message}{Environment.NewLine}";
            lock (Gate)
            {
                File.AppendAllText(AppPaths.LogFile, line);
            }
        }
        catch
        {
            // Logging must never take the app down.
        }
    }
}
