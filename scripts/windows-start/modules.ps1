# Runner only. GitHub's image adds some fifty toolkits (Az, Microsoft.Graph, AWSPowerShell and more) to the folders in which Windows PowerShell looks for
# commands. A person's computer has none of them, so they are set aside for the measurement: moved on the same disk, nothing deleted.
if ($env:GITHUB_ACTIONS -ne "true") { throw "This runs on a GitHub runner only." }
$own = "Microsoft.PowerShell.Operation.Validation", "PackageManagement", "Pester", "PowerShellGet", "PSReadLine"
$shipped = "$env:ProgramFiles\WindowsPowerShell\Modules"
$n = 0
foreach ($folder in @([Environment]::GetEnvironmentVariable("PSModulePath", "Machine") -split ";") + $shipped | Where-Object { $_ } | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd("\") } | Sort-Object -Unique) {
  if ($folder -like "$env:SystemRoot\*" -or -not (Test-Path $folder)) { continue }
  $aside = New-Item -ItemType Directory -Force "$env:SystemDrive\modules-aside\$((++$n))"
  Get-ChildItem $folder -Directory | Where-Object { $folder -ne $shipped -or $own -notcontains $_.Name } | Move-Item -Destination $aside
  Write-Host "$folder keeps: $((Get-ChildItem $folder -Directory).Name -join ', ')"
}
