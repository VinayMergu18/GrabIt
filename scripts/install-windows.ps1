$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

$osArchitecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if ($osArchitecture -eq 'ARM64') {
  $architecture = 'arm64'
} elseif ($osArchitecture -in @('AMD64', 'x64')) {
  $architecture = 'x64'
} else {
  throw "Unsupported Windows architecture: $osArchitecture. GrabIt host builds are available for x64 and arm64."
}
$rid = "win-$architecture"
$publishedHost = Join-Path $repoRoot "native-host\publish\$rid\GrabitServer.exe"
$setupHost = Join-Path $repoRoot 'GrabItSetup.exe'
if ($architecture -eq 'x64' -and (Test-Path $setupHost)) { $publishedHost = $setupHost }
if (-not (Test-Path $publishedHost)) {
  throw "No prebuilt native host was found. Run GrabItSetup.exe from a Windows release bundle, or build the host with the .NET SDK before using this source installer."
}

$installRoot = Join-Path $env:LOCALAPPDATA 'GrabIt'
$extensionRoot = Join-Path $installRoot 'extension'
$sourceExtension = Join-Path $repoRoot 'extension'
$savedExtensionIdPath = Join-Path $installRoot 'extension-id.txt'
$previousExtensionId = if (Test-Path $savedExtensionIdPath) { (Get-Content $savedExtensionIdPath -Raw).Trim() } else { '' }
if (-not (Test-Path $sourceExtension)) { throw "Extension source is missing: $sourceExtension" }
New-Item -ItemType Directory -Force -Path $extensionRoot | Out-Null
Copy-Item (Join-Path $sourceExtension '*') $extensionRoot -Recurse -Force

function Refresh-ProcessPath {
  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = (@($machinePath, $userPath) | Where-Object { $_ }) -join ';'
}

$toolPackages = @(
  @{ Name = 'Node.js 22+ (required)'; Id = 'OpenJS.NodeJS.LTS'; Command = 'node'; Required = $true },
  @{ Name = 'yt-dlp (required)'; Id = 'yt-dlp.yt-dlp'; Command = 'yt-dlp'; Required = $true },
  @{ Name = 'FFmpeg (required for merging/conversion)'; Id = 'Gyan.FFmpeg.Shared'; Command = 'ffmpeg'; Required = $true },
  @{ Name = 'gallery-dl (optional gallery support)'; Id = 'mikf.gallery-dl'; Command = 'gallery-dl'; Required = $false }
)

$missingTools = @()
foreach ($tool in $toolPackages) {
  $command = Get-Command $tool.Command -ErrorAction SilentlyContinue
  if ($tool.Command -eq 'node' -and $command) {
    $nodeVersion = & $command.Source --version
    $nodeMajor = [int]($nodeVersion -replace '^v(\d+).*$', '$1')
    if ($nodeMajor -lt 22) {
      $missingTools += $tool
      $tool.Name = "Node.js 22+ upgrade (currently $nodeVersion)"
      continue
    }
  }
  if (-not $command) { $missingTools += $tool }
}

if ($missingTools.Count -gt 0) {
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  $requiredMissing = @($missingTools | Where-Object Required)
  if (-not $winget -and $requiredMissing.Count -gt 0) {
    $packages = ($requiredMissing | ForEach-Object { "$($_.Name): $($_.Id)" }) -join '; '
    throw "winget is unavailable and required tools are missing. Install these packages, then rerun: $packages"
  }

  Write-Host 'GrabIt needs these tools:'
  $missingTools | ForEach-Object { Write-Host "  - $($_.Name) [$($_.Id)]" }
  if ($winget -and (Read-Host 'Install missing tools from the winget community repository now? [Y/n]') -notmatch '^(n|no)$') {
    foreach ($tool in $missingTools) {
      $command = Get-Command $tool.Command -ErrorAction SilentlyContinue
      $operation = if ($tool.Command -eq 'node' -and $command) { 'upgrade' } else { 'install' }
      $arguments = @(
        $operation, '--id', $tool.Id, '--exact', '--source', 'winget',
        '--accept-source-agreements', '--accept-package-agreements'
      )
      & $winget.Source @arguments
      if ($LASTEXITCODE -ne 0) {
        if ($tool.Required) { throw "winget failed to install $($tool.Name) (exit code $LASTEXITCODE)." }
        Write-Warning "winget could not install optional tool $($tool.Name) (exit code $LASTEXITCODE)."
      }
      Refresh-ProcessPath
    }
  } elseif ($requiredMissing.Count -gt 0) {
    throw 'Required tools were not installed. Rerun this script and accept the winget install, or install the listed tools manually.'
  }
}

Refresh-ProcessPath
$node = Get-Command node -ErrorAction SilentlyContinue
$npm = Get-Command npm -ErrorAction SilentlyContinue
if (-not $node -or -not $npm) {
  throw 'Node.js 22+ (including npm) is required. Install OpenJS.NodeJS.LTS with winget or from https://nodejs.org, then rerun.'
}
$nodeVersion = & $node.Source --version
$nodeMajor = [int]($nodeVersion -replace '^v(\d+).*$', '$1')
if ($nodeMajor -lt 22) { throw "Node.js 22+ is required; found $nodeVersion. Upgrade it with winget, then rerun." }
foreach ($command in @('yt-dlp', 'ffmpeg')) {
  if (-not (Get-Command $command -ErrorAction SilentlyContinue)) {
    throw "$command is required. Install it with winget, then rerun this installer."
  }
}
$extensionIdScript = Join-Path $PSScriptRoot 'get-extension-id.js'
$extensionId = (& $node.Source $extensionIdScript (Join-Path $extensionRoot 'manifest.json')).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Could not derive the Chrome extension ID from its manifest public key.' }

$serverRoot = Join-Path $installRoot 'server'
New-Item -ItemType Directory -Force -Path $installRoot | Out-Null
New-Item -ItemType Directory -Force -Path $serverRoot | Out-Null
Copy-Item $publishedHost (Join-Path $installRoot 'GrabitServer.exe') -Force
Copy-Item (Join-Path $repoRoot 'server\index.js') $serverRoot -Force
Copy-Item (Join-Path $repoRoot 'server\package.json') $serverRoot -Force
Copy-Item (Join-Path $repoRoot 'server\package-lock.json') $serverRoot -Force
Copy-Item (Join-Path $repoRoot 'server\modules') $serverRoot -Recurse -Force

Push-Location $serverRoot
try {
  & $npm.Source ci --omit=dev --ignore-scripts
  if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE." }
} finally {
  Pop-Location
}

[System.IO.File]::WriteAllText($savedExtensionIdPath, $extensionId, [System.Text.UTF8Encoding]::new($false))
$hostManifest = @{
  name = 'com.grabit.native'
  description = 'Starts and manages the GrabIt local download server'
  path = (Join-Path $installRoot 'GrabitServer.exe')
  type = 'stdio'
  allowed_origins = @("chrome-extension://$extensionId/")
} | ConvertTo-Json -Depth 3
$manifestPath = Join-Path $installRoot 'com.grabit.native.json'
[System.IO.File]::WriteAllText($manifestPath, $hostManifest, [System.Text.UTF8Encoding]::new($false))
$nativeMessagingRoots = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts'
)
foreach ($root in $nativeMessagingRoots) {
  $registryPath = Join-Path $root 'com.grabit.native'
  New-Item -Path $registryPath -Force | Out-Null
  Set-Item -Path $registryPath -Value $manifestPath
}

Write-Host "GrabIt host registered for Chrome, Brave, and Edge ($rid). Restart your browser to activate it."
Write-Host "Application files: $installRoot"
if ($previousExtensionId -ne $extensionId) {
  if ($previousExtensionId) { Write-Host 'Remove any previously loaded GrabIt unpacked extension first; its ID may differ.' }
  Write-Host "In your browser, open its extensions page and load this unpacked folder: $extensionRoot"
  Write-Host 'Chrome: chrome://extensions | Brave: brave://extensions | Edge: edge://extensions'
}
foreach ($tool in @('yt-dlp', 'ffmpeg', 'gallery-dl')) {
  if (Get-Command $tool -ErrorAction SilentlyContinue) { Write-Host "[OK] $tool detected." }
  elseif ($tool -eq 'gallery-dl') { Write-Warning 'gallery-dl is not installed; gallery downloads will be unavailable.' }
}
