$ErrorActionPreference = 'Stop'

$nativeMessagingRoots = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts'
)
foreach ($root in $nativeMessagingRoots) {
  $registryPath = Join-Path $root 'com.grabit.native'
  if (Test-Path $registryPath) {
    Remove-Item $registryPath -Recurse -Force
  }
}

Write-Host 'GrabIt Native Messaging registrations removed from Chrome, Brave, and Edge.'
Write-Host "Application files and user data were preserved under $env:LOCALAPPDATA\GrabIt."
