param(
  [string]$OutputPath
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputPath) { $OutputPath = Join-Path $repoRoot 'GrabItSetup.exe' }
$outputDirectory = Split-Path -Parent $OutputPath
New-Item -ItemType Directory -Force -Path $outputDirectory | Out-Null

$compilerCandidates = @(
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$compiler = $compilerCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $compiler) { throw 'The Windows .NET Framework C# compiler was not found.' }

$source = Join-Path $repoRoot 'bootstrapper\Program.cs'
& $compiler /nologo /target:exe /platform:anycpu "/out:$OutputPath" /r:System.Web.Extensions.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll $source
if ($LASTEXITCODE -ne 0) { throw "GrabItSetup compilation failed with exit code $LASTEXITCODE." }
if (-not (Test-Path $OutputPath)) { throw "Compiler did not create $OutputPath." }

Write-Host "Built $OutputPath"
