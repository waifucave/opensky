# Where the driver's start goes on a machine that has not run it: PowerShell itself, the compiler, loading, the first answer.
param([string]$Drivers)
$ErrorActionPreference = "Stop"
$began = [Diagnostics.Process]::GetCurrentProcess().StartTime
function Say($what) { [Console]::Error.WriteLine("{0,7:n2} s  {1}", ((Get-Date) - $began).TotalSeconds, $what) }
Say "PowerShell runs the script"
foreach ($name in "System.Drawing", "System.Windows.Forms", "System.Web.Extensions", "Microsoft.CSharp", "UIAutomationClient", "UIAutomationTypes", "WindowsBase") { [void][Reflection.Assembly]::LoadWithPartialName($name) }
Say "the assemblies the driver uses are loaded"
$file = [IO.Path]::Combine([IO.Path]::GetTempPath(), [IO.Path]::GetRandomFileName() + ".dll")
Add-Type -Path ([IO.Path]::Combine($Drivers, "driver.cs")) -OutputAssembly $file -OutputType Library -ReferencedAssemblies @(
  "System", "System.Core", "System.Drawing", "System.Windows.Forms", "System.Web.Extensions", "Microsoft.CSharp",
  "UIAutomationClient", "UIAutomationTypes", "WindowsBase"
)
Say "driver.cs is compiled"
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($file))
Say "the driver is loaded"
[OpenSky.Driver]::Run()
Say "it answered and ended"
