# Starts OpenSky's Windows driver (driver.cs) in Windows PowerShell. JSON lines on stdin and stdout.
# No cmdlet stands here, only .NET: PowerShell looks for the first cmdlet it meets in every module folder of the computer, which can take longer than all
# the rest for an account that has no index of them yet.
$ErrorActionPreference = "Stop"
$options = [CodeDom.Compiler.CompilerParameters]::new()
$options.GenerateInMemory = $true
foreach ($name in "System", "System.Core", "System.Drawing", "System.Windows.Forms", "System.Web.Extensions", "Microsoft.CSharp", "UIAutomationClient", "UIAutomationTypes", "WindowsBase") {
  [void]$options.ReferencedAssemblies.Add([Reflection.Assembly]::LoadWithPartialName($name).Location)
}
$made = [Microsoft.CSharp.CSharpCodeProvider]::new().CompileAssemblyFromFile($options, [IO.Path]::Combine($PSScriptRoot, "driver.cs"))
foreach ($problem in $made.Errors) { if (-not $problem.IsWarning) { throw "driver.cs could not be compiled: $problem" } }
[void]$made.CompiledAssembly
[OpenSky.Driver]::Run()
