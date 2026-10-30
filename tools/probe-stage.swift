import Cocoa
import ApplicationServices
import Carbon

/// Diagnostic for a Stage Manager strip window. It does not change opensky's capture path.
/// Run: swift tools/probe-stage.swift <pid> [windowID]
/// Each step prints the window's Quartz frame, whether it still looks like a strip, and
/// whether the frontmost app is the same app as before the step.

func frontPid() -> pid_t {
    NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
}

func windowList() -> [[String: Any]] {
    let options = CGWindowListOption(arrayLiteral: .optionAll)
    return CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
}

func record(for wid: CGWindowID) -> [String: Any]? {
    windowList().first { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == wid }
}

func frame(of info: [String: Any]?) -> CGRect? {
    guard let bounds = info?[kCGWindowBounds as String] as? [String: Any] else { return nil }
    let x = bounds["X"] as? CGFloat ?? 0
    let y = bounds["Y"] as? CGFloat ?? 0
    let width = bounds["Width"] as? CGFloat ?? 0
    let height = bounds["Height"] as? CGFloat ?? 0
    return CGRect(x: x, y: y, width: width, height: height)
}

func describe(_ wid: CGWindowID) -> String {
    guard let rect = frame(of: record(for: wid)) else { return "missing" }
    let strip = rect.width < 200 && rect.height < 200
    return String(format: "%.0fx%.0f at %.0f,%.0f %@", rect.width, rect.height, rect.minX, rect.minY, strip ? "strip" : "on-stage")
}

func pump(_ seconds: Double) {
    let until = Date().addingTimeInterval(seconds)
    while Date() < until {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
    }
}

func axElement(_ raw: CFTypeRef?) -> AXUIElement? {
    guard let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return (raw as! AXUIElement)
}

func copyAttribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

func windows(of app: AXUIElement) -> [AXUIElement] {
    guard let raw = copyAttribute(app, kAXWindowsAttribute as String) else { return [] }
    return (raw as? [AXUIElement]) ?? []
}

func axWindowID(_ window: AXUIElement) -> CGWindowID? {
    var id: CGWindowID = 0
    let error = _AXUIElementGetWindow(window, &id)
    return error == .success ? id : nil
}

@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ identifier: UnsafeMutablePointer<CGWindowID>) -> AXError

func symbol(_ name: String) -> UnsafeMutableRawPointer? {
    let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)
    return dlsym(sky, name) ?? dlsym(dlopen(nil, RTLD_NOW), name)
}

func mainConnection() -> Int32 {
    guard let mainSymbol = symbol("SLSMainConnectionID") else { return 0 }
    typealias MainFn = @convention(c) () -> Int32
    return unsafeBitCast(mainSymbol, to: MainFn.self)()
}

func connection(for pid: pid_t) -> (Int32, String) {
    let main = mainConnection()
    guard main != 0 else { return (0, "SLSMainConnectionID missing") }
    var psn = ProcessSerialNumber(highLongOfPSN: 0, lowLongOfPSN: 0)
    if GetProcessForPID(pid, &psn) == 0, let copy = symbol("SLSGetConnectionIDForPSN") {
        typealias Lookup = @convention(c) (Int32, UnsafeMutablePointer<ProcessSerialNumber>, UnsafeMutablePointer<Int32>) -> Int32
        var owner: Int32 = 0
        let status = unsafeBitCast(copy, to: Lookup.self)(main, &psn, &owner)
        if status == 0, owner != 0 { return (owner, "SLSGetConnectionIDForPSN \(owner)") }
    }
    return (main, "SLSMainConnectionID \(main)")
}

func orderWindow(_ name: String, _ cid: Int32, _ wid: CGWindowID, _ mode: Int32) -> String {
    guard let pointer = symbol(name) else { return "\(name) symbol missing" }
    typealias OrderFn = @convention(c) (Int32, UInt32, Int32, UInt32) -> Int32
    let status = unsafeBitCast(pointer, to: OrderFn.self)(cid, UInt32(wid), mode, 0)
    return "\(name) cid \(cid) mode \(mode) status \(status)"
}

let args = CommandLine.arguments
guard args.count >= 2, let pid = pid_t(args[1]) else {
    fputs("usage: swift tools/probe-stage.swift <pid> [windowID]\n", stderr)
    exit(2)
}
let wanted = args.count >= 3 ? CGWindowID(args[2]) : nil
let app = AXUIElementCreateApplication(pid)
let axWindows = windows(of: app)
let ids: [CGWindowID] = axWindows.compactMap(axWindowID)
let chosen: CGWindowID? = wanted ?? ids.first { describe($0).contains("strip") } ?? ids.first
guard let wid = chosen, let window = axWindows.first(where: { axWindowID($0) == wid }) else {
    fputs("no window for pid \(pid)\n", stderr)
    exit(1)
}

fputs("pid \(pid) window \(wid) initial \(describe(wid)) front \(frontPid())\n", stderr)
let (owner, ownerNote) = connection(for: pid)
fputs("connection \(ownerNote)\n", stderr)

func step(_ title: String, _ body: () -> String) {
    let beforeFront = frontPid()
    let detail = body()
    pump(0.35)
    let afterFront = frontPid()
    let same = beforeFront == afterFront
    fputs("\(title): \(detail); frame \(describe(wid)); front \(beforeFront)->\(afterFront); front-unchanged \(same)\n", stderr)
}

step("AXMinimized=false") {
    let status = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    return "status \(status.rawValue)"
}
step("AXMinimized true then false") {
    _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
    pump(0.15)
    let status = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    return "status \(status.rawValue)"
}
step("AXMainWindow") {
    let status = AXUIElementSetAttributeValue(app, kAXMainWindowAttribute as CFString, window)
    return "status \(status.rawValue)"
}
step("AXRaise on app") {
    let status = AXUIElementPerformAction(app, kAXRaiseAction as CFString)
    return "status \(status.rawValue)"
}
step("AXRaise on window") {
    let status = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    return "status \(status.rawValue)"
}
step("AXFocusedWindow") {
    let status = AXUIElementSetAttributeValue(app, kAXFocusedWindowAttribute as CFString, window)
    return "status \(status.rawValue)"
}
if let actions = copyAttribute(window, kAXActionsAttribute as String) as? [String] {
    fputs("window actions: \(actions.joined(separator: ", "))\n", stderr)
    for name in actions where name != kAXRaiseAction as String {
        step("action \(name)") {
            let status = AXUIElementPerformAction(window, name as CFString)
            return "status \(status.rawValue)"
        }
    }
}
step("CGSOrderWindow main above") { orderWindow("CGSOrderWindow", mainConnection(), wid, 1) }
step("SLSOrderWindow owner above") { orderWindow("SLSOrderWindow", owner, wid, 1) }
step("SLSOrderWindow main above") { orderWindow("SLSOrderWindow", mainConnection(), wid, 1) }
step("activate then restore previous front") {
    let previous = NSWorkspace.shared.frontmostApplication
    let target = NSRunningApplication(processIdentifier: pid)
    let started = target?.activate(options: [.activateAllWindows]) ?? false
    pump(0.2)
    let during = describe(wid)
    if let previous, previous.processIdentifier != pid {
        previous.activate(options: [.activateIgnoringOtherApps])
    }
    return "activate \(started); during \(during); previous \(previous?.processIdentifier ?? 0)"
}
fputs("final \(describe(wid)) front \(frontPid())\n", stderr)
