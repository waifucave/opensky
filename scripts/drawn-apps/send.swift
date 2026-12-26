// Sends one click to a program, put together one way at a time, for scripts/drawn-apps/run.mjs. Nothing here moves the pointer or brings a program forward.
//   send <pid> <window> <x> <y> <way>
// `screen` names the window and the place on the screen, `inside` the place in the window as well.
import AppKit

let a = CommandLine.arguments
let pid = pid_t(a[1])!, wid = CGWindowID(a[2])!, point = CGPoint(x: Double(a[3])!, y: Double(a[4])!)
let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)
typealias SetLocation = @convention(c) (CGEvent, CGPoint) -> Void
let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], wid) as? [[String: Any]] ?? []
guard let raw = info.first?[kCGWindowBounds as String], let frame = CGRect(dictionaryRepresentation: raw as! CFDictionary) else { print("no such window"); exit(3) }
for kind in [CGEventType.leftMouseDown, .leftMouseUp] {
    let event = CGEvent(mouseEventSource: CGEventSource(stateID: .hidSystemState), mouseType: kind, mouseCursorPosition: point, mouseButton: .left)!
    event.location = point
    event.setIntegerValueField(CGEventField(rawValue: 51)!, value: Int64(wid))
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(wid))
    event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(wid))
    if a[5] == "inside" {
        guard let set = dlsym(sky, "CGEventSetWindowLocation").map({ unsafeBitCast($0, to: SetLocation.self) }) else { print("no CGEventSetWindowLocation"); exit(3) }
        set(event, CGPoint(x: point.x - frame.minX, y: point.y - frame.minY))
    }
    event.postToPid(pid)
}
usleep(50_000)
