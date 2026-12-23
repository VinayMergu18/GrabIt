using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

internal static class Program
{
    private const int MaxMessageBytes = 1024 * 1024;
    private const string ReleaseBundleBaseUrl = "https://github.com/VinayMergu18/GrabIt/releases/latest/download/";
    private const string ReleaseChecksumsUrl = "https://github.com/VinayMergu18/GrabIt/releases/latest/download/SHA256SUMS.txt";
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = MaxMessageBytes };
    private static readonly object LogLock = new object();
    private static volatile string serverToken;
    private static volatile string extensionId;
    private static Process serverProcess;

    private static int Main(string[] args)
    {
        if (args.Length > 0 && (args[0] == "--help" || args[0] == "/?"))
        {
            Console.WriteLine("GrabItSetup installs GrabIt from the source bundle beside this executable.");
            Console.WriteLine("When launched by Chrome, this same executable acts as the hidden native host.");
            return 0;
        }

        try
        {
            return Console.IsInputRedirected && Console.IsOutputRedirected
                ? RunNativeHost()
                : RunInstaller();
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("GrabIt setup failed: " + error.Message);
            if (!Console.IsInputRedirected)
            {
                Console.WriteLine("Press Enter to close.");
                Console.ReadLine();
            }
            return 1;
        }
    }

    private static int RunInstaller()
    {
        string bundleRoot = AppDomain.CurrentDomain.BaseDirectory;
        string temporaryRoot = null;
        try
        {
            if (!HasInstallBundle(bundleRoot))
            {
                temporaryRoot = Path.Combine(Path.GetTempPath(), "GrabItSetup-" + Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(temporaryRoot);
                bundleRoot = DownloadReleaseBundle(temporaryRoot);
            }

            string installer = Path.Combine(bundleRoot, "scripts", "install-windows.ps1");
            if (!File.Exists(installer))
                throw new FileNotFoundException("The Windows installer script is missing from the source bundle.", installer);

            string powershell = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.System),
                "WindowsPowerShell", "v1.0", "powershell.exe");
            if (!File.Exists(powershell))
                throw new FileNotFoundException("Windows PowerShell was not found.", powershell);

            var startInfo = new ProcessStartInfo
            {
                FileName = powershell,
                Arguments = "-NoLogo -NoProfile -ExecutionPolicy Bypass -File " + Quote(installer),
                WorkingDirectory = bundleRoot,
                UseShellExecute = false,
                CreateNoWindow = false
            };

            int exitCode;
            using (Process process = Process.Start(startInfo))
            {
                if (process == null) throw new InvalidOperationException("Could not start the Windows installer.");
                process.WaitForExit();
                exitCode = process.ExitCode;
            }
            if (!Console.IsInputRedirected)
            {
                Console.WriteLine("Press Enter to close.");
                Console.ReadLine();
            }
            return exitCode;
        }
        finally
        {
            if (temporaryRoot != null && Directory.Exists(temporaryRoot))
                Directory.Delete(temporaryRoot, true);
        }
    }

    private static bool HasInstallBundle(string root)
    {
        if (!File.Exists(Path.Combine(root, "scripts", "install-windows.ps1")) ||
            !File.Exists(Path.Combine(root, "server", "index.js")) ||
            !File.Exists(Path.Combine(root, "extension", "manifest.json")))
            return false;
        if (GetWindowsRid() == "win-x64" && File.Exists(Path.Combine(root, "GrabItSetup.exe")))
            return true;
        return File.Exists(Path.Combine(root, "native-host", "publish", GetWindowsRid(), "GrabitServer.exe"));
    }

    private static string GetWindowsRid()
    {
        string architecture = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITEW6432");
        if (String.IsNullOrEmpty(architecture))
            architecture = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE");
        return String.Equals(architecture, "ARM64", StringComparison.OrdinalIgnoreCase) ? "win-arm64" : "win-x64";
    }

    private static string DownloadReleaseBundle(string temporaryRoot)
    {
        string bundleName = "GrabIt-" + GetWindowsRid() + ".zip";
        string archive = Path.Combine(temporaryRoot, bundleName);
        string checksums = Path.Combine(temporaryRoot, "SHA256SUMS.txt");
        string extracted = Path.Combine(temporaryRoot, "bundle");
        try
        {
            using (var client = new WebClient())
            {
                client.Headers.Add("User-Agent", "GrabIt-Windows-Setup");
                client.DownloadFile(ReleaseChecksumsUrl, checksums);
                client.DownloadFile(ReleaseBundleBaseUrl + bundleName, archive);
            }
        }
        catch (WebException error)
        {
            throw new InvalidOperationException(
                "Could not download the Windows release bundle. Run this EXE from the extracted source bundle, or wait until a GitHub release is available.",
                error);
        }

        string expectedHash = null;
        foreach (string line in File.ReadAllLines(checksums))
        {
            Match match = Regex.Match(line, "^([a-fA-F0-9]{64})\\s+" + Regex.Escape(bundleName) + "$");
            if (match.Success) { expectedHash = match.Groups[1].Value; break; }
        }
        if (expectedHash == null) throw new InvalidDataException("The release checksum file does not include GrabIt-win-x64.zip.");
        string actualHash;
        using (var sha256 = SHA256.Create())
        using (var file = File.OpenRead(archive))
            actualHash = BitConverter.ToString(sha256.ComputeHash(file)).Replace("-", "").ToLowerInvariant();
        if (!String.Equals(expectedHash, actualHash, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("The Windows release bundle failed SHA-256 verification.");

        Directory.CreateDirectory(extracted);
        ZipFile.ExtractToDirectory(archive, extracted);
        return extracted;
    }

    private static int RunNativeHost()
    {
        var watcher = new Thread(WatchServer);
        watcher.IsBackground = true;
        watcher.Start();

        Stream input = Console.OpenStandardInput();
        Stream output = Console.OpenStandardOutput();
        while (true)
        {
            byte[] message = ReadMessage(input);
            if (message == null) return 0;

            string requestId = null;
            try
            {
                var request = Json.DeserializeObject(Encoding.UTF8.GetString(message)) as Dictionary<string, object>;
                if (request == null) throw new InvalidDataException("Invalid native-host request.");
                object idValue;
                object commandValue;
                if (request.TryGetValue("id", out idValue)) requestId = Convert.ToString(idValue);
                if (!request.TryGetValue("command", out commandValue) || Convert.ToString(commandValue) != "start")
                    throw new InvalidOperationException("Unsupported native-host command.");

                EnsureServer();
                WriteMessage(output, new Dictionary<string, object>
                {
                    { "id", requestId },
                    { "ok", true },
                    { "token", serverToken },
                    { "extensionId", extensionId }
                });
            }
            catch (Exception error)
            {
                WriteMessage(output, new Dictionary<string, object>
                {
                    { "id", requestId },
                    { "ok", false },
                    { "error", error.Message }
                });
            }
        }
    }

    private static void EnsureServer()
    {
        string installDirectory = AppDomain.CurrentDomain.BaseDirectory;
        string serverDirectory = Path.Combine(installDirectory, "server");
        string serverEntry = Path.Combine(serverDirectory, "index.js");
        string extensionIdPath = Path.Combine(installDirectory, "extension-id.txt");
        if (!File.Exists(serverEntry)) throw new FileNotFoundException("GrabIt server files are missing.", serverEntry);
        if (!File.Exists(extensionIdPath)) throw new FileNotFoundException("Run GrabItSetup again to register the extension.", extensionIdPath);

        extensionId = File.ReadAllText(extensionIdPath).Trim();
        if (!Regex.IsMatch(extensionId, "^[a-p]{32}$"))
            throw new InvalidOperationException("The configured Chrome extension ID is invalid.");

        string dataDirectory = Path.Combine(serverDirectory, "data");
        Directory.CreateDirectory(dataDirectory);
        string tokenPath = Path.Combine(dataDirectory, "server-token");
        serverToken = File.Exists(tokenPath) ? File.ReadAllText(tokenPath).Trim() : CreateToken();
        if (!Regex.IsMatch(serverToken, "^[a-f0-9]{64}$"))
            throw new InvalidOperationException("The GrabIt server token is invalid. Run GrabItSetup again.");
        if (!File.Exists(tokenPath)) File.WriteAllText(tokenPath, serverToken);

        if (IsServerReady(extensionId, serverToken)) return;

        string logDirectory = Path.Combine(installDirectory, "logs");
        Directory.CreateDirectory(logDirectory);
        string logPath = Path.Combine(logDirectory, "native-host.log");
        var startInfo = new ProcessStartInfo
        {
            FileName = "node.exe",
            Arguments = Quote(serverEntry),
            WorkingDirectory = serverDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        startInfo.EnvironmentVariables["GRABIT_EXTENSION_ID"] = extensionId;
        startInfo.EnvironmentVariables["GRABIT_SERVER_TOKEN"] = serverToken;

        try
        {
            serverProcess = Process.Start(startInfo);
        }
        catch (Exception error)
        {
            throw new InvalidOperationException("Node.js 22 or newer is required. Run GrabItSetup to install it.", error);
        }
        if (serverProcess == null) throw new InvalidOperationException("Node.js did not start.");

        serverProcess.OutputDataReceived += delegate(object sender, DataReceivedEventArgs eventArgs)
        {
            if (eventArgs.Data != null) AppendLog(logPath, eventArgs.Data);
        };
        serverProcess.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs eventArgs)
        {
            if (eventArgs.Data != null) AppendLog(logPath, eventArgs.Data);
        };
        serverProcess.BeginOutputReadLine();
        serverProcess.BeginErrorReadLine();

        DateTime deadline = DateTime.UtcNow.AddSeconds(60);
        while (DateTime.UtcNow < deadline)
        {
            if (IsServerReady(extensionId, serverToken)) return;
            if (serverProcess.HasExited)
                throw new InvalidOperationException("GrabIt server exited with code " + serverProcess.ExitCode + ". See " + logPath + ".");
            Thread.Sleep(500);
        }
        throw new TimeoutException("GrabIt server did not become ready within 60 seconds. See " + logPath + ".");
    }

    private static void WatchServer()
    {
        while (true)
        {
            Thread.Sleep(TimeSpan.FromSeconds(15));
            string token = serverToken;
            string id = extensionId;
            if (!String.IsNullOrEmpty(token) && !String.IsNullOrEmpty(id) && !IsServerReady(id, token))
                Environment.Exit(0);
        }
    }

    private static bool IsServerReady(string id, string token)
    {
        try
        {
            var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:7272/health");
            request.Method = "GET";
            request.Timeout = 2000;
            request.Headers["Origin"] = "chrome-extension://" + id;
            request.Headers[HttpRequestHeader.Authorization] = "Bearer " + token;
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var result = Json.DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
                object auth;
                return result != null && result.TryGetValue("auth", out auth) && auth is bool && (bool)auth;
            }
        }
        catch (WebException) { return false; }
        catch (IOException) { return false; }
        catch (InvalidOperationException) { return false; }
    }

    private static string CreateToken()
    {
        byte[] bytes = new byte[32];
        using (var random = new RNGCryptoServiceProvider()) random.GetBytes(bytes);
        var result = new StringBuilder(bytes.Length * 2);
        foreach (byte value in bytes) result.Append(value.ToString("x2"));
        return result.ToString();
    }

    private static void AppendLog(string path, string line)
    {
        try
        {
            lock (LogLock) File.AppendAllText(path, line + Environment.NewLine, Encoding.UTF8);
        }
        catch (IOException) { }
    }

    private static byte[] ReadMessage(Stream input)
    {
        byte[] header = ReadExactly(input, 4, true);
        if (header == null) return null;
        int length = BitConverter.ToInt32(header, 0);
        if (length <= 0 || length > MaxMessageBytes)
            throw new InvalidDataException("Invalid native message size.");
        return ReadExactly(input, length, false);
    }

    private static byte[] ReadExactly(Stream input, int length, bool allowEnd)
    {
        var buffer = new byte[length];
        int offset = 0;
        while (offset < length)
        {
            int count = input.Read(buffer, offset, length - offset);
            if (count == 0)
            {
                if (allowEnd && offset == 0) return null;
                throw new EndOfStreamException("Incomplete native message.");
            }
            offset += count;
        }
        return buffer;
    }

    private static void WriteMessage(Stream output, object message)
    {
        byte[] payload = Encoding.UTF8.GetBytes(Json.Serialize(message));
        output.Write(BitConverter.GetBytes(payload.Length), 0, 4);
        output.Write(payload, 0, payload.Length);
        output.Flush();
    }

    private static string Quote(string value)
    {
        return "\"" + value.Replace("\"", "\\\"") + "\"";
    }
}
