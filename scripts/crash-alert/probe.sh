#!/bin/bash
cd "$(mktemp -d)"; S=$GITHUB_WORKSPACE/scripts/crash-alert
A="$PWD/Crasher.app"; mkdir -p "$A/Contents/MacOS"; swiftc $S/crasher.swift -o "$A/Contents/MacOS/Crasher" || exit 1
plutil -create xml1 "$A/Contents/Info.plist"
for k in "CFBundleIdentifier com.example.crasher" "CFBundleName Crasher" "CFBundleExecutable Crasher" "CFBundlePackageType APPL" "NSContactsUsageDescription proof" "NSDocumentsFolderUsageDescription proof"; do set -- $k; plutil -insert $1 -string $2 "$A/Contents/Info.plist"; done
codesign -s - -f "$A"; mkdir -p ~/Applications; cp -R "$A" ~/Applications/; A=~/Applications/Crasher.app
cat > b.swift <<'S'
import AppKit
func a(_ e: AXUIElement, _ n: String) -> AnyObject? { var v: CFTypeRef?; AXUIElementCopyAttributeValue(e, n as CFString, &v); return v }
func walk(_ e: AXUIElement, _ d: Int) { if d > 8 || a(e, "AXRole") as? String == "AXMenuBar" { return }
  print("AX", String(repeating: " ", count: d), a(e, "AXRole") ?? "-", a(e, "AXSubrole") ?? "-", "| title", a(e, "AXTitle") ?? "-", "| value", a(e, "AXValue") ?? "-", "| desc", a(e, "AXDescription") ?? "-", "| id", a(e, "AXIdentifier") ?? "-", "| modal", a(e, "AXModal") ?? "-")
  for c in a(e, "AXChildren") as? [AXUIElement] ?? [] { walk(c, d + 1) } }
for w in CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]] where !["Window Server", "Dock", "Control Center", "Finder", "Spotlight"].contains(w["kCGWindowOwnerName"] as? String ?? "") { let b = w["kCGWindowBounds"] as! [String: Any]
  print("CG", w["kCGWindowOwnerName"] ?? "", w["kCGWindowOwnerPID"] ?? "", "layer", w["kCGWindowLayer"] ?? "", "name", w["kCGWindowName"] ?? "", b["X"]!, b["Y"]!, b["Width"]!, b["Height"]!)
  let r = NSRunningApplication(processIdentifier: w["kCGWindowOwnerPID"] as! pid_t); print("   is", r?.bundleIdentifier ?? "nil", r?.activationPolicy.rawValue ?? -1, r?.executableURL?.path ?? "")
  walk(AXUIElementCreateApplication(w["kCGWindowOwnerPID"] as! pid_t), 0) }
S
swiftc b.swift -o b
F=/System/Library/PrivateFrameworks/CrashReporterSupport.framework/Resources/en.lproj/Localizable.strings
cat > c.swift <<'S'
import Foundation
var f: CFOptionFlags = 0
let s = NSDictionary(contentsOfFile: CommandLine.arguments[1]) as! [String: String]
CFUserNotificationDisplayAlert(8, 1, nil, nil, nil, s["unexpectedly_quit_header"]!.replacingOccurrences(of: "%@", with: "BlueStacks") as CFString, s["unexpectedly_quit_message_can_reopen"]! as CFString, s["unexpectedly_quit_reopen_button"]! as CFString, s["unexpectedly_quit_ignore_button"]! as CFString, s["unexpectedly_quit_report_button"]! as CFString, &f)
print("answer", f)
S
swiftc c.swift -o c
defaults write com.apple.CrashReporter DialogType developer
launchctl kill KILL gui/$UID/com.apple.ReportCrash; launchctl kickstart gui/$UID/com.apple.ReportCrash
pic() { screencapture -x $1.png; sips -Z 800 $1.png >/dev/null; echo "@@BEGIN $1.png"; base64 < $1.png | fold -w 76 | sed 's/^/@@D /'; echo "@@END"; }
echo "##### CRASH"; open -n "$A" --args crash; sleep 16; ./b; pic crash
ls -t ~/Library/Logs/DiagnosticReports /Library/Logs/DiagnosticReports | head; ps ax | grep -iE "ReportCrash|UserNotificationCenter" | grep -v grep
/usr/bin/log show --last 20s --style compact --predicate 'process == "ReportCrash" OR process == "UserNotificationCenter"' | cut -c1-260 | grep -viE "xpc|tcc_access" | tail -40
echo "##### ALERT"; ./c $F & sleep 3; ./b; pic alert; sleep 6
for w in documents contacts; do echo "##### $w"; pkill Crasher; open -n "$A" --args $w; sleep 7; ./b; pic $w; done
exit 0
