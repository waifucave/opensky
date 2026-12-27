// Compare unmodified clicks addressed to the runner's background app.
// The receiver records the point, the front window records key changes.
import AppKit

let a = CommandLine.arguments
guard ProcessInfo.processInfo.environment["GITHUB_ACTIONS"] == "true",
      ProcessInfo.processInfo.environment["RUNNER_ENVIRONMENT"] == "github-hosted",
      a.count == 6, let pid = pid_t(a[1]), let wid = CGWindowID(a[2]) else { exit(2) }
let point = CGPoint(x: Double(a[3])!, y: Double(a[4])!)
let rows = CGWindowListCopyWindowInfo(.optionIncludingWindow, wid) as? [[String: Any]] ?? []
guard let row = rows.first, (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
      let bounds = row[kCGWindowBounds as String] as? NSDictionary,
      let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary), frame.contains(point) else { exit(3) }
let inside = CGPoint(x: point.x - frame.minX, y: point.y - frame.minY)
let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)
typealias SetLocation = @convention(c) (CGEvent, CGPoint) -> Void
let locate = dlsym(sky, "CGEventSetWindowLocation").map { unsafeBitCast($0, to: SetLocation.self) }
let way = a[5]
let source = CGEventSource(stateID: way == "session" ? .combinedSessionState : .privateState)
for down in [true, false] {
    let event: CGEvent
    if way == "appkit" {
        _ = NSApplication.shared
        let local = CGPoint(x: inside.x, y: frame.height - inside.y)
        let native = NSEvent.mouseEvent(with: down ? .leftMouseDown : .leftMouseUp, location: local, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: Int(wid), context: nil, eventNumber: 1, clickCount: 1, pressure: down ? 1 : 0)!
        event = native.cgEvent!
    } else {
        event = CGEvent(mouseEventSource: way == "default" ? nil : source, mouseType: down ? .leftMouseDown : .leftMouseUp,
                        mouseCursorPosition: point, mouseButton: .left)!
    }
    event.location = point
    event.flags = []
    event.setIntegerValueField(.mouseEventClickState, value: 1)
    if way != "hit" { event.setIntegerValueField(CGEventField(rawValue: 51)!, value: Int64(wid)) }
    if way != "number" {
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(wid))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(wid))
    }
    locate?(event, inside)
    event.postToPid(pid)
}
