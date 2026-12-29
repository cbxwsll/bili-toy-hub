namespace ToyLauncher;

internal static class AppPaths
{
    // Portable mode: keep WebView2 cookies, logs and self-test output next to the exe.
    // This also avoids surprises when the default user profile directory is locked down.
    public static string DataDir => Path.Combine(AppContext.BaseDirectory, "data");

    public static string WebDir => Path.Combine(AppContext.BaseDirectory, "web");

    public static string LogFile => Path.Combine(DataDir, "launcher.log");
}
