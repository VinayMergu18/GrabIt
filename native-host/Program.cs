using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

const int MaxMessageBytes = 1024 * 1024;

var input = Console.OpenStandardInput();
var output = Console.OpenStandardOutput();
while (true)
{
    var pendingMessage = ReadMessageAsync(input);
    while (!pendingMessage.IsCompleted)
    {
        var completed = await Task.WhenAny(pendingMessage, Task.Delay(TimeSpan.FromSeconds(15)));
        if (completed == pendingMessage) break;
        if (ServerState.ExtensionId is { } extensionId &&
            ServerState.Token is { } token &&
            !await IsServerReadyAsync(extensionId, token))
            return;
    }

    var message = await pendingMessage;
    if (message is null) return;
    string? requestId = null;
    try
    {
        using var request = JsonDocument.Parse(message);
        requestId = request.RootElement.TryGetProperty("id", out var id) ? id.ToString() : null;
        if (!request.RootElement.TryGetProperty("command", out var command) || command.GetString() != "start")
            throw new InvalidOperationException("Unsupported native-host command.");

        var (token, extensionId) = await EnsureServerAsync();
        ServerState.Token = token;
        ServerState.ExtensionId = extensionId;
        await WriteMessageAsync(output, new { id = requestId, ok = true, token, extensionId });
    }
    catch (Exception error)
    {
        await WriteMessageAsync(output, new { id = requestId, ok = false, error = error.Message });
    }
}

static async Task<(string Token, string ExtensionId)> EnsureServerAsync()
{
    var installDirectory = AppContext.BaseDirectory;
    var serverDirectory = Path.Combine(installDirectory, "server");
    var serverEntry = Path.Combine(serverDirectory, "index.js");
    var extensionIdPath = Path.Combine(installDirectory, "extension-id.txt");
    if (!File.Exists(serverEntry)) throw new FileNotFoundException("GrabIt server files are missing.", serverEntry);
    if (!File.Exists(extensionIdPath)) throw new FileNotFoundException("Run the GrabIt installer to register the extension.", extensionIdPath);

    var extensionId = (await File.ReadAllTextAsync(extensionIdPath)).Trim();
    if (!System.Text.RegularExpressions.Regex.IsMatch(extensionId, "^[a-p]{32}$"))
        throw new InvalidOperationException("The configured Chrome extension ID is invalid.");

    var dataDirectory = Path.Combine(serverDirectory, "data");
    Directory.CreateDirectory(dataDirectory);
    var tokenPath = Path.Combine(dataDirectory, "server-token");
    var token = File.Exists(tokenPath) ? (await File.ReadAllTextAsync(tokenPath)).Trim() : Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
    if (!System.Text.RegularExpressions.Regex.IsMatch(token, "^[a-f0-9]{64}$"))
        throw new InvalidOperationException("The GrabIt server token is invalid. Reinstall the Native Messaging host.");
    if (!File.Exists(tokenPath))
    {
        await File.WriteAllTextAsync(tokenPath, token);
        if (!OperatingSystem.IsWindows())
            File.SetUnixFileMode(tokenPath, UnixFileMode.UserRead | UnixFileMode.UserWrite);
    }

    if (await IsServerReadyAsync(extensionId, token)) return (token, extensionId);

    var logDirectory = Path.Combine(installDirectory, "logs");
    Directory.CreateDirectory(logDirectory);
    var logPath = Path.Combine(logDirectory, "native-host.log");
    var startInfo = new ProcessStartInfo
    {
        FileName = OperatingSystem.IsWindows() ? "node.exe" : "node",
        Arguments = $"\"{serverEntry}\"",
        WorkingDirectory = serverDirectory,
        UseShellExecute = false,
        CreateNoWindow = true,
        RedirectStandardOutput = true,
        RedirectStandardError = true
    };
    startInfo.Environment["GRABIT_EXTENSION_ID"] = extensionId;
    startInfo.Environment["GRABIT_SERVER_TOKEN"] = token;
    startInfo.Environment["PATH"] = BuildToolPath(startInfo.Environment["PATH"] ?? Environment.GetEnvironmentVariable("PATH") ?? "");

    Process process;
    try
    {
        process = Process.Start(startInfo) ?? throw new InvalidOperationException("Node.js did not start.");
    }
    catch (Exception error) when (error is System.ComponentModel.Win32Exception or InvalidOperationException)
    {
        throw new InvalidOperationException("Node.js 22 or newer is required. Install Node.js, then retry.", error);
    }

    _ = PumpOutputAsync(process.StandardOutput, logPath);
    _ = PumpOutputAsync(process.StandardError, logPath);
    var deadline = DateTime.UtcNow.AddSeconds(60);
    while (DateTime.UtcNow < deadline)
    {
        if (await IsServerReadyAsync(extensionId, token)) return (token, extensionId);
        if (process.HasExited)
            throw new InvalidOperationException($"GrabIt server exited with code {process.ExitCode}. See {logPath}.");
        await Task.Delay(500);
    }

    throw new TimeoutException($"GrabIt server did not become ready within 60 seconds. See {logPath}.");
}

static async Task<bool> IsServerReadyAsync(string extensionId, string token)
{
    try
    {
        using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
        client.DefaultRequestHeaders.Add("Origin", $"chrome-extension://{extensionId}");
        client.DefaultRequestHeaders.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", token);
        var response = await client.GetAsync("http://127.0.0.1:7272/health");
        if (!response.IsSuccessStatusCode) return false;
        using var content = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        return content.RootElement.TryGetProperty("auth", out var auth) && auth.GetBoolean();
    }
    catch (HttpRequestException) { return false; }
    catch (TaskCanceledException) { return false; }
}

static async Task PumpOutputAsync(StreamReader reader, string logPath)
{
    try
    {
        await using var log = new FileStream(logPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite);
        await using var writer = new StreamWriter(log, Encoding.UTF8);
        while (await reader.ReadLineAsync() is { } line)
        {
            await writer.WriteLineAsync(line);
            await writer.FlushAsync();
        }
    }
    catch (IOException) { }
}

static string BuildToolPath(string existingPath)
{
    var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    var toolDirectories = new List<string>();
    if (OperatingSystem.IsWindows())
    {
        var pythonBase = Path.Combine(home, "AppData", "Roaming", "Python");
        if (Directory.Exists(pythonBase))
            toolDirectories.AddRange(Directory.GetDirectories(pythonBase).Select(version => Path.Combine(version, "Scripts")));
    }
    else if (OperatingSystem.IsMacOS())
    {
        var pythonBase = Path.Combine(home, "Library", "Python");
        if (Directory.Exists(pythonBase))
            toolDirectories.AddRange(Directory.GetDirectories(pythonBase).Select(version => Path.Combine(version, "bin")));
        toolDirectories.Add(Path.Combine(home, ".local", "bin"));
    }
    else
    {
        toolDirectories.Add(Path.Combine(home, ".local", "bin"));
    }

    return string.Join(Path.PathSeparator, toolDirectories.Where(Directory.Exists).Append(existingPath));
}

static async Task<byte[]?> ReadMessageAsync(Stream input)
{
    var header = new byte[4];
    var headerBytes = await ReadExactlyAsync(input, header);
    if (headerBytes == 0) return null;
    if (headerBytes != header.Length) throw new EndOfStreamException("Incomplete native message header.");
    var length = BitConverter.ToInt32(header);
    if (length <= 0 || length > MaxMessageBytes) throw new InvalidDataException("Invalid native message size.");
    var payload = new byte[length];
    if (await ReadExactlyAsync(input, payload) != payload.Length)
        throw new EndOfStreamException("Incomplete native message.");
    return payload;
}

static async Task<int> ReadExactlyAsync(Stream stream, byte[] buffer)
{
    var offset = 0;
    while (offset < buffer.Length)
    {
        var count = await stream.ReadAsync(buffer.AsMemory(offset));
        if (count == 0) return offset;
        offset += count;
    }
    return offset;
}

static async Task WriteMessageAsync(Stream output, object message)
{
    var payload = JsonSerializer.SerializeToUtf8Bytes(message);
    var header = BitConverter.GetBytes(payload.Length);
    await output.WriteAsync(header);
    await output.WriteAsync(payload);
    await output.FlushAsync();
}

static class ServerState
{
    public static string? Token { get; set; }
    public static string? ExtensionId { get; set; }
}
