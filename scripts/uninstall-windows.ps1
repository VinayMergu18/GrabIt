$ErrorActionPreference = 'Stop'

$registryPath = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.grabit.native'
if (Test-Path $registryPath) {
  Remove-Item $registryPath -Recurse -Force
}

Write-Host 'GrabIt Native Messaging registration removed.'
Write-Host "Application files and user data were preserved under $env:LOCALAPPDATA\GrabIt."
