param(
  [string]$OutputPath
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputPath) { $OutputPath = Join-Path $repoRoot 'dist\GrabIt-Windows-x64.zip' }
$setupExe = Join-Path $repoRoot 'GrabItSetup.exe'
if (-not (Test-Path $setupExe)) { throw 'Build GrabItSetup.exe first with scripts\build-windows-setup.ps1.' }

$stage = Join-Path ([System.IO.Path]::GetTempPath()) ("GrabIt-package-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $stage | Out-Null

function Copy-SourceTree([string]$Source, [string]$Destination) {
  New-Item -ItemType Directory -Force -Path $Destination | Out-Null
  foreach ($entry in Get-ChildItem -LiteralPath $Source -Force) {
    if ($entry.Name -in @('.git', 'node_modules', 'data', 'cache', 'publish', 'bin', 'obj')) { continue }
    $target = Join-Path $Destination $entry.Name
    if ($entry.PSIsContainer) {
      Copy-SourceTree $entry.FullName $target
    } else {
      Copy-Item -LiteralPath $entry.FullName -Destination $target -Force
    }
  }
}

try {
  foreach ($file in @('README.md', 'LICENSE', 'PRIVACY.md', 'SECURITY.md', 'install-windows.bat')) {
    $source = Join-Path $repoRoot $file
    if (Test-Path $source) { Copy-Item $source $stage -Force }
  }
  foreach ($directory in @('scripts', 'bootstrapper', 'extension', 'server', 'native-host')) {
    Copy-SourceTree (Join-Path $repoRoot $directory) (Join-Path $stage $directory)
  }
  Copy-Item $setupExe $stage -Force

  $outputDirectory = Split-Path -Parent $OutputPath
  New-Item -ItemType Directory -Force -Path $outputDirectory | Out-Null
  if (Test-Path $OutputPath) { Remove-Item -LiteralPath $OutputPath -Force }
  Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $OutputPath -CompressionLevel Optimal
  Write-Host "Packaged $OutputPath"
}
finally {
  if (Test-Path $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
