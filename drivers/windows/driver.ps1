# Starts OpenSky's Windows driver (driver.cs) in Windows PowerShell. JSON lines on stdin and stdout.
# -Kept <file>: where the compiled driver is kept, named after its source by who starts this (src/backends/windows.mjs), so another source is another file.
# No cmdlet stands here, only .NET: PowerShell looks for the first cmdlet it meets in every module folder of the computer, and an account that has no index of
# them yet waits for that longer than for all the rest.
param([string]$Kept = "")
$ErrorActionPreference = "Stop"
$from = "source"
if ($Kept -and [IO.File]::Exists($Kept)) {
  # Only a file this account wrote itself is used (run as administrator, Windows names that group as the writer). One that can't be used is made again.
  try {
    $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    $writer = [IO.File]::GetAccessControl($Kept, "Owner").GetOwner([Security.Principal.SecurityIdentifier])
    if ($writer -eq $me.User -or $writer -eq $me.Owner) {
      [void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($Kept)).GetType("OpenSky.Driver", $true)
      $from = "kept"
    }
  } catch { }
}
if ($from -ne "kept") {
  $options = [CodeDom.Compiler.CompilerParameters]::new()
  $options.OutputAssembly = [IO.Path]::Combine([IO.Path]::GetTempPath(), "opensky-" + [Guid]::NewGuid().ToString("N") + ".dll")
  foreach ($name in "System", "System.Core", "System.Drawing", "System.Windows.Forms", "System.Web.Extensions", "Microsoft.CSharp", "UIAutomationClient", "UIAutomationTypes", "WindowsBase") {
    [void]$options.ReferencedAssemblies.Add([Reflection.Assembly]::LoadWithPartialName($name).Location)
  }
  $made = [Microsoft.CSharp.CSharpCodeProvider]::new().CompileAssemblyFromFile($options, [IO.Path]::Combine($PSScriptRoot, "driver.cs"))
  foreach ($problem in $made.Errors) { if (-not $problem.IsWarning) { throw "driver.cs could not be compiled: $problem" } }
  $bytes = [IO.File]::ReadAllBytes($options.OutputAssembly)
  try { [IO.File]::Delete($options.OutputAssembly) } catch { }
  [void][Reflection.Assembly]::Load($bytes)
  # Kept under its name only when it is whole. A folder that can't be written costs the next start its time and nothing else.
  if ($Kept) {
    try {
      $folder = [IO.Path]::GetDirectoryName($Kept)
      [void][IO.Directory]::CreateDirectory($folder)
      $part = "$Kept.$([Guid]::NewGuid().ToString("N"))"
      [IO.File]::WriteAllBytes($part, $bytes)
      foreach ($old in [IO.Directory]::GetFiles($folder, "windows-driver-*")) { if ($old -ne $part) { [IO.File]::Delete($old) } }
      [IO.File]::Move($part, $Kept)
    } catch { }
  }
}
[OpenSky.Driver]::From = $from
[OpenSky.Driver]::Run()
