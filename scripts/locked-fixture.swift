// Only on a disposable GitHub Mac, last step. There is no unlock step.
import AppKit
import IOKit.pwr_mgt

let env = ProcessInfo.processInfo.environment
guard env["GITHUB_ACTIONS"] == "true", env["OPENSKY_RUNNER"] == "github-hosted",
      env["RUNNER_OS"] == "macOS", env["GITHUB_REPOSITORY"]?.lowercased() == "waifucave/opensky",
      CommandLine.arguments.count == 2 else { exit(2) }

func waitFor(_ condition: () -> Bool) {
    let end = Date().addingTimeInterval(8)
    while !condition() {
        if Date() >= end { print("Runner condition timed out"); exit(1) }
        usleep(100_000)
    }
}

func locked() -> Bool {
    let info = CGSessionCopyCurrentDictionary() as? [String: Any]
    return (info?["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue == true
}

func windows() -> Int {
    guard let pid = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.TextEdit").first?.processIdentifier,
          let rows = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] else { return 0 }
    return rows.filter {
        guard ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
              let b = $0[kCGWindowBounds as String] as? [String: NSNumber] else { return false }
        return (b["Width"]?.doubleValue ?? 0) * (b["Height"]?.doubleValue ?? 0) > 20_000
    }.count
}

switch CommandLine.arguments[1] {
case "windows":
    waitFor { windows() > 0 }
    print(windows())
case "lock":
    guard !locked() else { exit(1) }
    let source = CGEventSource(stateID: .hidSystemState)
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: source, virtualKey: 12, keyDown: down)
        event?.flags = [.maskControl, .maskCommand]
        event?.post(tap: .cghidEventTap)
        usleep(20_000)
    }
    waitFor(locked)
    sleep(3)
    // MOSS wakes a sleeping display before approving a picture.
    var activity = IOPMAssertionID(0)
    waitFor {
        if CGDisplayIsAsleep(CGMainDisplayID()) == 0 { return true }
        IOPMAssertionDeclareUserActivity("OpenSky runner" as CFString, kIOPMUserActiveLocal, &activity)
        return false
    }
    guard locked() else { exit(1) }
case "asleep":
    waitFor { locked() && CGDisplayIsAsleep(CGMainDisplayID()) != 0 }
default:
    exit(2)
}
