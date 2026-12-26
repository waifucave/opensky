// Sends one act to a program, put together one way at a time, for scripts/drawn-apps/run.mjs. Nothing here moves the pointer or brings a program forward.
//   send click <pid> <window> <x> <y> <ways>        send drag <pid> <window> <x> <y> <to x> <to y> <ways>
//   send select-all <pid> <window> <ways>           send window <pid>          send selected <pid>          send at <pid> <x> <y>
// Ways: `inside` the place inside the window as well as on the screen, `move` a mouse move before it, `held` 50 ms between down and up,
//       `key` the program is told that its window has the keys, and told off again afterwards.
import AppKit

let a = CommandLine.arguments
let pid = pid_t(a[2])!
let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)

func bounds(_ wid: CGWindowID) -> CGRect {
    let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], wid) as? [[String: Any]] ?? []
    guard let raw = info.first?[kCGWindowBounds as String], let rect = CGRect(dictionaryRepresentation: raw as! CFDictionary) else { print("no such window"); exit(3) }
    return rect
}

func post(_ kind: CGEventType, _ point: CGPoint, _ wid: CGWindowID, _ ways: Set<String>) {
    let event = CGEvent(mouseEventSource: CGEventSource(stateID: .hidSystemState), mouseType: kind, mouseCursorPosition: point, mouseButton: .left)!
    event.location = point
    event.setIntegerValueField(CGEventField(rawValue: 51)!, value: Int64(wid))
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(wid))
    event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(wid))
    if ways.contains("inside") {
        typealias SetLocation = @convention(c) (CGEvent, CGPoint) -> Void
        guard let set = dlsym(sky, "CGEventSetWindowLocation").map({ unsafeBitCast($0, to: SetLocation.self) }) else { print("no CGEventSetWindowLocation"); exit(3) }
        let frame = bounds(wid)
        set(event, CGPoint(x: point.x - frame.minX, y: point.y - frame.minY))
    }
    event.postToPid(pid)
}

/// The record macOS sends a program when one of its windows gets or loses the keys.
func keys(_ on: Bool, _ wid: CGWindowID) {
    typealias Get = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Int32
    typealias Post = @convention(c) (UnsafeMutableRawPointer, UnsafeMutableRawPointer) -> Int32
    let services = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_NOW)
    guard let get = dlsym(services, "GetProcessForPID").map({ unsafeBitCast($0, to: Get.self) }) else { print("no GetProcessForPID"); exit(3) }
    guard let send = dlsym(sky, "SLPSPostEventRecordTo").map({ unsafeBitCast($0, to: Post.self) }) else { print("no SLPSPostEventRecordTo"); exit(3) }
    var psn = [UInt32](repeating: 0, count: 2)
    _ = get(pid, &psn)
    var bytes = [UInt8](repeating: 0, count: 0xf8)
    bytes[0x04] = 0xf8; bytes[0x08] = 0x0d; bytes[0x8a] = on ? 1 : 2
    withUnsafeBytes(of: UInt32(wid)) { for (i, byte) in $0.enumerated() { bytes[0x3c + i] = byte } }
    let status = send(&psn, &bytes)
    if status != 0 { print("key record: \(status)") }
}

func around(_ wid: CGWindowID, _ ways: Set<String>, _ body: () -> Void) {
    if ways.contains("key") { keys(true, wid); usleep(80_000) }
    body()
    if ways.contains("key") { usleep(150_000); keys(false, wid) }
    usleep(50_000)
}

func ax(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

switch a[1] {
case "window":
    // Its front window: number and place.
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    let mine = all.filter { $0[kCGWindowOwnerPID as String] as? pid_t == pid && $0[kCGWindowLayer as String] as? Int == 0 }
    guard let wid = mine.max(by: { bounds($0[kCGWindowNumber as String] as! CGWindowID).height < bounds($1[kCGWindowNumber as String] as! CGWindowID).height })?[kCGWindowNumber as String] as? CGWindowID else { print("none"); exit(3) }
    let r = bounds(wid)
    print("{\"window\":\(wid),\"x\":\(r.minX),\"y\":\(r.minY),\"width\":\(r.width),\"height\":\(r.height)}")
case "selected":
    guard let focused = ax(AXUIElementCreateApplication(pid), "AXFocusedUIElement") else { print("nothing focused"); exit(0) }
    print((ax(focused as! AXUIElement, "AXSelectedText") as? String ?? "").count)
case "at":
    // What accessibility says is under a point, and what it takes.
    var found: AXUIElement?
    AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid), Float(a[3])!, Float(a[4])!, &found)
    guard let found else { print("nothing"); exit(0) }
    var names: CFArray?
    AXUIElementCopyActionNames(found, &names)
    print("\(ax(found, "AXRole") as? String ?? "?") \"\(ax(found, "AXDescription") as? String ?? "")\" \(names as? [String] ?? [])")
case "click":
    let wid = CGWindowID(a[3])!, point = CGPoint(x: Double(a[4])!, y: Double(a[5])!), ways = Set(a[6].split(separator: ",").map(String.init))
    around(wid, ways) {
        if ways.contains("move") { post(.mouseMoved, point, wid, ways); usleep(30_000) }
        post(.leftMouseDown, point, wid, ways)
        if ways.contains("held") { usleep(50_000) }
        post(.leftMouseUp, point, wid, ways)
    }
case "drag":
    let wid = CGWindowID(a[3])!, from = CGPoint(x: Double(a[4])!, y: Double(a[5])!), to = CGPoint(x: Double(a[6])!, y: Double(a[7])!), ways = Set(a[8].split(separator: ",").map(String.init))
    around(wid, ways) {
        post(.leftMouseDown, from, wid, ways)
        for step in 1...(ways.contains("held") ? 12 : 1) {
            let part = ways.contains("held") ? Double(step) / 12 : 1
            if ways.contains("held") { usleep(20_000) }
            post(.leftMouseDragged, CGPoint(x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part), wid, ways)
        }
        if ways.contains("held") { usleep(20_000) }
        post(.leftMouseUp, to, wid, ways)
    }
case "select-all":
    let wid = CGWindowID(a[3])!, ways = Set(a[4].split(separator: ",").map(String.init))
    around(wid, ways) {
        for down in [true, false] {
            let event = CGEvent(keyboardEventSource: CGEventSource(stateID: .hidSystemState), virtualKey: 0, keyDown: down)!
            event.flags = .maskCommand
            event.postToPid(pid)
            usleep(20_000)
        }
    }
default: exit(2)
}
