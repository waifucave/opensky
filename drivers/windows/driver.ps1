# Windows desktop driver. JSON lines on stdin and stdout.
# Requires Windows PowerShell with UIAutomationClient. This VM cannot run it.

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class OpenSkyInput {
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public MOUSEKEYBDUNION u;
  }
  [StructLayout(LayoutKind.Explicit)]
  public struct MOUSEKEYBDUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")]
  public static extern bool SetCursorPos(int x, int y);
}
"@

function Reply($id, $ok, $result, $error) {
  $payload = @{ id = $id; ok = $ok }
  if ($ok) { $payload.result = $result } else { $payload.error = $error }
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress -Depth 8))
}

function Fail($code, $message) {
  throw "$code|$message"
}

function RunningApps {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Window
  )
  return $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
}

function PublicApp($window) {
  $pidValue = $window.Current.ProcessId
  $proc = Get-Process -Id $pidValue -ErrorAction SilentlyContinue
  return @{
    id = if ($proc) { $proc.ProcessName } else { "pid:$pidValue" }
    displayName = $window.Current.Name
    path = if ($proc) { $proc.Path } else { "" }
    isRunning = $true
    pid = $pidValue
  }
}

function ResolveApp($query, $launch) {
  foreach ($window in (RunningApps)) {
    $app = PublicApp $window
    if ($app.id -eq $query -or $app.displayName -eq $query -or $app.path -eq $query) {
      return @{ window = $window; app = $app }
    }
  }
  if (-not $launch) { Fail "app_not_found" "No running app matches $query" }
  Start-Process $query -WindowStyle Normal | Out-Null
  $deadline = (Get-Date).AddSeconds(5)
  do {
    foreach ($window in (RunningApps)) {
      $app = PublicApp $window
      if ($app.id -eq $query -or $app.displayName -eq $query -or $app.path -eq $query) {
        return @{ window = $window; app = $app }
      }
    }
    if ((Get-Date) -ge $deadline) { break }
    Start-Sleep -Milliseconds 200
  } while ($true)
  Fail "launch_failed" "Launched $query but no window appeared"
}

function EnsureTarget($message) {
  if ($message.query) { ResolveApp $message.query $true | Out-Null }
}

function Tree($found) {
  $window = $found.window
  $rect = $window.Current.BoundingRectangle
  $nodes = New-Object System.Collections.Generic.List[object]
  function Walk($element, $depth, $parent) {
    if ($nodes.Count -ge 2500) { return }
    $bounds = $element.Current.BoundingRectangle
    $index = $nodes.Count
    $nodes.Add(@{
      index = $index
      role = [string]$element.Current.ControlType.ProgrammaticName
      name = $element.Current.Name
      value = $element.Current.Name
      bounds = @{
        x = [int]($bounds.X - $rect.X)
        y = [int]($bounds.Y - $rect.Y)
        width = [int]$bounds.Width
        height = [int]$bounds.Height
      }
      actions = @()
      states = @()
      depth = $depth
      parentIndex = $parent
    }) | Out-Null
    $kids = $element.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($kid in $kids) { Walk $kid ($depth + 1) $index }
  }
  Walk $window 0 $null
  return @{
    app = $found.app.id
    pid = $found.app.pid
    window = @{ screenX = [int]$rect.X; screenY = [int]$rect.Y; width = [int]$rect.Width; height = [int]$rect.Height }
    nodes = $nodes
  }
}

function SendMouse($flags, $x, $y, $data) {
  [OpenSkyInput]::SetCursorPos([int]$x, [int]$y) | Out-Null
  $input = New-Object OpenSkyInput+INPUT
  $input.type = 0
  $input.u.mi.dwFlags = $flags
  $input.u.mi.mouseData = $data
  $one = @($input)
  [OpenSkyInput]::SendInput(1, $one, [Runtime.InteropServices.Marshal]::SizeOf([type][OpenSkyInput+INPUT])) | Out-Null
}

while (($line = [Console]::In.ReadLine()) -ne $null) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $message = $line | ConvertFrom-Json
    $cmd = $message.cmd
    switch ($cmd) {
      "ping" { Reply $message.id $true @{ platform = "windows" } $null }
      "list_apps" {
        $apps = @()
        foreach ($window in (RunningApps)) { $apps += PublicApp $window }
        Reply $message.id $true @{ apps = $apps } $null
      }
      "ensure_app" {
        $found = ResolveApp $message.query $true
        Reply $message.id $true @{ app = $found.app } $null
      }
      "tree" {
        $found = ResolveApp $message.query $true
        Reply $message.id $true @{ snapshot = (Tree $found) } $null
      }
      "click" {
        EnsureTarget $message
        $down = 0x0002
        $up = 0x0004
        if ($message.button -eq "right" -or $message.button -eq "r") { $down = 0x0008; $up = 0x0010 }
        $count = 1
        if ($message.count) { $count = [int]$message.count }
        for ($i = 0; $i -lt $count; $i++) {
          SendMouse $down $message.x $message.y 0
          SendMouse $up $message.x $message.y 0
        }
        Reply $message.id $true @{ ok = $true } $null
      }
      "type_text" {
        EnsureTarget $message
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.SendKeys]::SendWait(($message.text -replace "`n", "{ENTER}"))
        Reply $message.id $true @{ ok = $true } $null
      }
      "clipboard_get" {
        Add-Type -AssemblyName System.Windows.Forms
        Reply $message.id $true @{ text = [System.Windows.Forms.Clipboard]::GetText(); html = ""; markdown = ""; format = "text" } $null
      }
      "clipboard_set" {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.Clipboard]::SetText([string]$message.text)
        Reply $message.id $true @{ ok = $true } $null
      }
      "release_keys" { Reply $message.id $true @{ ok = $true } $null }
      "is_loading" { Reply $message.id $true @{ loading = $false } $null }
      "cursor" {
        Add-Type -AssemblyName System.Windows.Forms
        $p = [System.Windows.Forms.Cursor]::Position
        Reply $message.id $true @{ X = $p.X; Y = $p.Y } $null
      }
      "drag" {
        EnsureTarget $message
        SendMouse 0x0002 $message.fromX $message.fromY 0
        SendMouse 0x0001 $message.toX $message.toY 0
        SendMouse 0x0004 $message.toX $message.toY 0
        Reply $message.id $true @{ ok = $true } $null
      }
      "scroll" {
        EnsureTarget $message
        $delta = 120
        if ($message.direction -eq "up" -or $message.direction -eq "left") { $delta = -120 }
        $clicks = 1
        if ($message.clicks) { $clicks = [int]$message.clicks }
        for ($i = 0; $i -lt $clicks; $i++) { SendMouse 0x0800 $message.x $message.y $delta }
        Reply $message.id $true @{ ok = $true } $null
      }
      "press_key" {
        EnsureTarget $message
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.SendKeys]::SendWait([string]$message.key)
        Reply $message.id $true @{ ok = $true; targeted = $false } $null
      }
      "screenshot" { EnsureTarget $message; Fail "not_wired" "Windows screenshot is not wired in this driver yet" }
      "set_value" { EnsureTarget $message; Fail "not_wired" "Windows set_value is not wired in this driver yet" }
      "select_text" { EnsureTarget $message; Fail "not_wired" "Windows select_text is not wired in this driver yet" }
      "secondary" { EnsureTarget $message; Fail "not_wired" "Windows perform_secondary_action is not wired in this driver yet" }
      default { Fail "unknown_command" "Unknown command $cmd" }
    }
  } catch {
    $parts = "$_".ToString().Split("|", 2)
    if ($parts.Length -eq 2) {
      Reply $message.id $false $null @{ code = $parts[0]; message = $parts[1] }
    } else {
      Reply $message.id $false $null @{ code = "driver_error"; message = "$_" }
    }
  }
}
