# Starts OpenSky's Windows driver (driver.cs) in Windows PowerShell. JSON lines on stdin and stdout.
$ErrorActionPreference = "Stop"
Add-Type -Path (Join-Path $PSScriptRoot "driver.cs") -ReferencedAssemblies @(
  "System", "System.Core", "System.Drawing", "System.Windows.Forms", "System.Web.Extensions", "Microsoft.CSharp",
  "UIAutomationClient", "UIAutomationTypes", "WindowsBase"
)
[OpenSky.Driver]::Run()
