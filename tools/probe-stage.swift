import Cocoa
import ApplicationServices
import Carbon

/// Diagnostic for a Stage Manager strip window. It does not change opensky's capture path.
/// Run: swift tools/probe-stage.swift <pid> [windowID]
/// Set PROBE_STEP to a step title to run that step alone.
/// Each step prints the window's Quartz frame and whether the frontmost app stayed the same.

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
    let onStage = rect.width >= 400 && rect.height >= 400
    return String(format: "%.0fx%.0f at %.0f,%.0f %@", rect.width, rect.height, rect.minX, rect.minY, onStage ? "on-stage" : "strip")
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
    let images = [
        "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",
        "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
        "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics",
        "/System/Library/Frameworks/ApplicationServices.framework/Frameworks/HIServices.framework/HIServices",
    ]
    for path in images {
        if let handle = dlopen(path, RTLD_NOW), let found = dlsym(handle, name) { return found }
    }
    return dlsym(dlopen(nil, RTLD_NOW), name)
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
    guard let lookup = symbol("GetProcessForPID") else {
        return (main, "SLSMainConnectionID \(main); GetProcessForPID missing")
    }
    typealias ProcessFn = @convention(c) (pid_t, UnsafeMutablePointer<ProcessSerialNumber>) -> OSStatus
    let status = unsafeBitCast(lookup, to: ProcessFn.self)(pid, &psn)
    guard status == 0, let copy = symbol("SLSGetConnectionIDForPSN") else {
        return (main, "SLSMainConnectionID \(main); GetProcessForPID status \(status)")
    }
    typealias OwnerFn = @convention(c) (Int32, UnsafeMutablePointer<ProcessSerialNumber>, UnsafeMutablePointer<Int32>) -> Int32
    var owner: Int32 = 0
    let copied = unsafeBitCast(copy, to: OwnerFn.self)(main, &psn, &owner)
    if copied == 0, owner != 0 { return (owner, "SLSGetConnectionIDForPSN \(owner)") }
    return (main, "SLSMainConnectionID \(main)")
}

func orderWindow(_ name: String, _ cid: Int32, _ wid: CGWindowID, _ mode: Int32) -> String {
    guard let pointer = symbol(name) else { return "\(name) symbol missing" }
    typealias OrderFn = @convention(c) (Int32, UInt32, Int32, UInt32) -> Int32
    let status = unsafeBitCast(pointer, to: OrderFn.self)(cid, UInt32(wid), mode, 0)
    return "\(name) cid \(cid) mode \(mode) status \(status)"
}

func actionNames(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success, let names else { return [] }
    return names as? [String] ?? []
}

func axString(_ element: AXUIElement, _ name: String) -> String {
    guard let raw = copyAttribute(element, name) else { return "" }
    if let text = raw as? String { return text }
    return ""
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
let windowTitle = axString(window, kAXTitleAttribute as String)
let onlyStep = ProcessInfo.processInfo.environment["PROBE_STEP"]

fputs("pid \(pid) window \(wid) title \(windowTitle) initial \(describe(wid)) front \(frontPid())\n", stderr)
let (owner, ownerNote) = connection(for: pid)
fputs("connection \(ownerNote)\n", stderr)

func step(_ title: String, _ body: () -> String) {
    if let onlyStep, title != onlyStep { return }
    let beforeFront = frontPid()
    let detail = body()
    pump(1.0)
    let afterFront = frontPid()
    let same = beforeFront == afterFront
    fputs("\(title): \(detail); settled \(describe(wid)); front \(beforeFront)->\(afterFront); front-unchanged \(same)\n", stderr)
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
let names = actionNames(window)
fputs("window actions: \(names.joined(separator: ", "))\n", stderr)
for name in names where name != kAXRaiseAction as String {
    step("action \(name)") {
        let status = AXUIElementPerformAction(window, name as CFString)
        return "status \(status.rawValue)"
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
        _ = previous.activate(options: [])
    }
    return "activate \(started); during \(during); previous \(previous?.processIdentifier ?? 0)"
}

step("minimise unminimise then restore front") {
    let previous = NSWorkspace.shared.frontmostApplication
    _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
    pump(0.15)
    let raised = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    pump(0.25)
    let during = describe(wid)
    let duringFront = frontPid()
    if let previous, previous.processIdentifier != pid {
        _ = previous.activate(options: [])
    }
    pump(0.8)
    return "status \(raised.rawValue); during \(during) front \(duringFront); previous \(previous?.processIdentifier ?? 0); after-restore \(describe(wid))"
}

step("AXMinimized toggle with activation prohibited") {
    let cid = mainConnection()
    let setters = [
        "SLSSetApplicationActivationPolicy",
        "_SLSSetApplicationActivationPolicy",
        "CGSSetApplicationActivationPolicy",
        "_CGSSetApplicationActivationPolicy",
    ]
    let getters = ["SLSGetApplicationActivationPolicy", "_SLSGetApplicationActivationPolicy", "CGSGetApplicationActivationPolicy"]
    var note = "cid \(cid)"
    let setSymbol = setters.compactMap { name -> (String, UnsafeMutableRawPointer)? in
        guard let pointer = symbol(name) else { return nil }
        return (name, pointer)
    }.first
    let getSymbol = getters.compactMap { name -> (String, UnsafeMutableRawPointer)? in
        guard let pointer = symbol(name) else { return nil }
        return (name, pointer)
    }.first
    note += " getter \(getSymbol?.0 ?? "missing") setter \(setSymbol?.0 ?? "missing")"
    var previousPolicy: Int32 = 0
    if let getSymbol {
        typealias GetFn = @convention(c) (Int32, pid_t, UnsafeMutablePointer<Int32>) -> Int32
        let read = unsafeBitCast(getSymbol.1, to: GetFn.self)(cid, pid, &previousPolicy)
        note += " policy \(previousPolicy) read \(read)"
    }
    if let setSymbol {
        typealias SetFn = @convention(c) (Int32, pid_t, Int32) -> Int32
        let set = unsafeBitCast(setSymbol.1, to: SetFn.self)
        let wrote = set(cid, pid, 2)
        note += " set-prohibited \(wrote)"
        _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
        pump(0.15)
        let status = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        pump(0.25)
        let restored = set(cid, pid, previousPolicy)
        note += " toggle \(status.rawValue) restored \(restored) mid \(describe(wid))"
    } else {
        note += " no activation-policy symbol"
    }
    return note
}

func elementCenter(_ element: AXUIElement) -> CGPoint? {
    guard
        let positionRaw = copyAttribute(element, kAXPositionAttribute as String),
        let sizeRaw = copyAttribute(element, kAXSizeAttribute as String),
        CFGetTypeID(positionRaw) == AXValueGetTypeID(),
        CFGetTypeID(sizeRaw) == AXValueGetTypeID()
    else { return nil }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard
        AXValueGetValue(positionRaw as! AXValue, .cgPoint, &point),
        AXValueGetValue(sizeRaw as! AXValue, .cgSize, &size)
    else { return nil }
    return CGPoint(x: point.x + size.width / 2, y: point.y + size.height / 2)
}

func shiftClick(_ point: CGPoint) {
    let source = CGEventSource(stateID: .combinedSessionState)
    let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left)
    let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left)
    down?.flags = .maskShift
    up?.flags = .maskShift
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
}

struct StripHit {
    var element: AXUIElement
    var line: String
    var point: CGPoint?
}

func collectStrip(_ element: AXUIElement, _ depth: Int, _ hits: inout [StripHit], _ lines: inout [String]) {
    if depth > 12 || lines.count > 500 { return }
    let role = axString(element, kAXRoleAttribute as String)
    let title = axString(element, kAXTitleAttribute as String)
    let detail = axString(element, kAXDescriptionAttribute as String)
    let value = axString(element, kAXValueAttribute as String)
    let ident = axString(element, "AXIdentifier")
    let blob = "\(title) \(detail) \(value) \(ident)"
    let point = elementCenter(element)
    let whereText = point.map { String(format: "%.0f,%.0f", $0.x, $0.y) } ?? "?"
    let line = String(repeating: " ", count: depth) + "\(role) title=\(title) desc=\(detail) value=\(value) id=\(ident) @\(whereText)"
    if depth <= 8 { lines.append(line) }
    let interesting = blob.localizedCaseInsensitiveContains(windowTitle)
        || blob.localizedCaseInsensitiveContains("TextEdit")
        || blob.contains(String(wid))
        || blob.localizedCaseInsensitiveContains("te.rtf")
    if interesting {
        hits.append(StripHit(element: element, line: line, point: point))
    }
    guard let raw = copyAttribute(element, kAXChildrenAttribute as String) as? [AXUIElement] else { return }
    for child in raw.prefix(60) {
        collectStrip(child, depth + 1, &hits, &lines)
    }
}

step("dump window manager") {
    var lines: [String] = []
    var hits: [StripHit] = []
    let bundles = ["com.apple.WindowManager", "com.apple.dock", "com.apple.controlcenter", "com.apple.SystemUIServer"]
    for running in NSWorkspace.shared.runningApplications {
        let bundle = running.bundleIdentifier ?? ""
        let name = running.localizedName ?? ""
        if !bundles.contains(bundle) && name != "WindowManager" { continue }
        lines.append("process \(name) \(bundle) pid \(running.processIdentifier)")
        collectStrip(AXUIElementCreateApplication(running.processIdentifier), 0, &hits, &lines)
    }
    let body = lines.prefix(400).joined(separator: "\n")
    fputs(body + "\n", stderr)
    return "lines \(lines.count) hits \(hits.count)"
}

step("shift press strip") {
    var lines: [String] = []
    var hits: [StripHit] = []
    let bundles = ["com.apple.WindowManager", "com.apple.dock", "com.apple.controlcenter", "com.apple.SystemUIServer"]
    for running in NSWorkspace.shared.runningApplications {
        let bundle = running.bundleIdentifier ?? ""
        let name = running.localizedName ?? ""
        if !bundles.contains(bundle) && name != "WindowManager" { continue }
        collectStrip(AXUIElementCreateApplication(running.processIdentifier), 0, &hits, &lines)
    }
    guard let hit = hits.first(where: { $0.point != nil }) ?? hits.first else {
        return "no strip item among \(lines.count) nodes"
    }
    let source = CGEventSource(stateID: .combinedSessionState)
    let shiftDown = CGEvent(keyboardEventSource: source, virtualKey: 0x38, keyDown: true)
    let shiftUp = CGEvent(keyboardEventSource: source, virtualKey: 0x38, keyDown: false)
    shiftDown?.flags = .maskShift
    shiftDown?.post(tap: .cghidEventTap)
    let pressed = AXUIElementPerformAction(hit.element, kAXPressAction as CFString)
    shiftUp?.post(tap: .cghidEventTap)
    pump(1.0)
    let afterPress = describe(wid)
    var clickNote = "no point"
    if let point = hit.point {
        shiftClick(point)
        pump(1.0)
        clickNote = String(format: "shift-click %.0f,%.0f %@", point.x, point.y, describe(wid))
    }
    return "\(hit.line); AXPress \(pressed.rawValue) \(afterPress); \(clickNote)"
}

step("window stage state") {
    let cid = mainConnection()
    var note = "cid \(cid) \(describe(wid))"
    if let info = record(for: wid) {
        let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
        let owner = info[kCGWindowOwnerName as String] as? String ?? ""
        let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? -1
        note += " layer \(layer) owner \(owner) alpha \(alpha)"
    }
    for name in ["SLSWindowIsOrderedIn", "_SLSWindowIsOrderedIn"] {
        guard let pointer = symbol(name) else { continue }
        typealias Fn = @convention(c) (Int32, UInt32) -> Int32
        let ordered = unsafeBitCast(pointer, to: Fn.self)(cid, UInt32(wid))
        note += " \(name) \(ordered)"
        break
    }
    return note
}

func pressMatch(_ element: AXUIElement, _ depth: Int, _ hits: inout [String]) {
    if depth > 8 || hits.count >= 6 { return }
    let role = axString(element, kAXRoleAttribute as String)
    let title = axString(element, kAXTitleAttribute as String)
    let detail = axString(element, kAXDescriptionAttribute as String)
    let ident = axString(element, "AXIdentifier")
    let blob = "\(title) \(detail) \(ident)"
    let matched = (!windowTitle.isEmpty && blob.contains(windowTitle)) || blob.contains(String(wid))
    if matched && (role == "AXButton" || role == "AXImage" || role == "AXStaticText") {
        let status = AXUIElementPerformAction(element, kAXPressAction as CFString)
        hits.append("\(role) \(title) \(detail) press \(status.rawValue)")
        pump(0.2)
    }
    guard let raw = copyAttribute(element, kAXChildrenAttribute as String) as? [AXUIElement] else { return }
    for child in raw.prefix(40) {
        pressMatch(child, depth + 1, &hits)
    }
}

step("press strip thumbnail") {
    var hits: [String] = []
    let bundles = ["com.apple.WindowManager", "com.apple.dock"]
    for running in NSWorkspace.shared.runningApplications {
        let bundle = running.bundleIdentifier ?? ""
        if !bundles.contains(bundle) { continue }
        let root = AXUIElementCreateApplication(running.processIdentifier)
        pressMatch(root, 0, &hits)
    }
    if hits.isEmpty { return "no thumbnail matched \(windowTitle)" }
    return hits.joined(separator: " | ")
}

step("SLS spaces") {
    let cid = mainConnection()
    var note = "cid \(cid)"
    if let copySpaces = symbol("SLSCopyManagedDisplaySpaces") {
        typealias CopyFn = @convention(c) (Int32) -> CFArray?
        let spaces = unsafeBitCast(copySpaces, to: CopyFn.self)(cid)
        note += " managed-displays \(spaces.map { CFArrayGetCount($0) } ?? -1)"
    } else {
        note += " SLSCopyManagedDisplaySpaces missing"
    }
    if let active = symbol("SLSManagedDisplayGetCurrentSpace"), let displayCopy = symbol("SLSCopyActiveMenuBarDisplayIdentifier") {
        typealias DisplayFn = @convention(c) (Int32) -> CFString?
        typealias SpaceFn = @convention(c) (Int32, CFString) -> UInt64
        if let display = unsafeBitCast(displayCopy, to: DisplayFn.self)(cid) {
            let space = unsafeBitCast(active, to: SpaceFn.self)(cid, display)
            note += " active-space \(space)"
            if let move = symbol("SLSMoveWindowsToManagedSpace") {
                typealias MoveFn = @convention(c) (Int32, CFArray, UInt64) -> Void
                let list = [NSNumber(value: wid)] as CFArray
                unsafeBitCast(move, to: MoveFn.self)(cid, list, space)
                note += " moved"
            }
        }
    } else {
        note += " current-space symbol missing"
    }
    if let copyForWindows = symbol("SLSCopySpacesForWindows") {
        typealias ForWindows = @convention(c) (Int32, Int32, CFArray) -> CFArray?
        let list = [NSNumber(value: wid)] as CFArray
        let found = unsafeBitCast(copyForWindows, to: ForWindows.self)(cid, 0x7, list)
        note += " window-spaces \(found.map { CFArrayGetCount($0) } ?? -1)"
    } else {
        note += " SLSCopySpacesForWindows missing"
    }
    return note
}

fputs("final \(describe(wid)) front \(frontPid())\n", stderr)
