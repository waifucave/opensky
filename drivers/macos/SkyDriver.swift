import Cocoa
import ApplicationServices
import Carbon
import CoreGraphics

let maxNodes = 2500

// These are the CFString values of the kAX* globals. Swift 6 imports those
// globals as mutable, so naming them is a concurrency error on the macOS 26 SDK.
private enum AX {
    static let position = "AXPosition"
    static let size = "AXSize"
    static let focusedWindow = "AXFocusedWindow"
    static let windows = "AXWindows"
    static let children = "AXChildren"
    static let role = "AXRole"
    static let title = "AXTitle"
    static let description = "AXDescription"
    static let value = "AXValue"
    static let selectedText = "AXSelectedText"
    static let selectedTextRange = "AXSelectedTextRange"
    static let trustedPrompt = "AXTrustedCheckOptionPrompt"
    static let menuBar = "AXMenuBar"
    static let focusedUIElement = "AXFocusedUIElement"
    static let help = "AXHelp"
    static let identifier = "AXIdentifier"
    static let url = "AXURL"
    static let enabled = "AXEnabled"
    static let expanded = "AXExpanded"
    static let selected = "AXSelected"
    static let verticalScrollBar = "AXVerticalScrollBar"
    static let horizontalScrollBar = "AXHorizontalScrollBar"
    static let orientation = "AXOrientation"
}

func emit(_ id: Any?, _ ok: Bool, result: Any? = nil, error: [String: Any]? = nil) {
    var payload: [String: Any] = ["ok": ok]
    if let id { payload["id"] = id }
    if ok { payload["result"] = result ?? [:] }
    if let error { payload["error"] = error }
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
}

func fail(_ code: String, _ message: String) throws -> Never {
    throw DriverError(code: code, message: message)
}

struct DriverError: Error {
    let code: String
    let message: String
}

func number(_ value: Any?) -> Double? {
    if let value = value as? Double { return value }
    if let value = value as? Int { return Double(value) }
    if let value = value as? NSNumber { return value.doubleValue }
    return nil
}

func text(_ value: Any?) -> String? {
    if let value = value as? String { return value }
    return nil
}

func axCopy(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    if error != .success { return nil }
    return value
}

func axString(_ element: AXUIElement, _ attribute: String) -> String {
    axCopy(element, attribute) as? String ?? ""
}

func axFrame(_ element: AXUIElement) -> CGRect? {
    guard
        let position = axCopy(element, AX.position),
        let size = axCopy(element, AX.size)
    else { return nil }
    var point = CGPoint.zero
    var box = CGSize.zero
    guard
        AXValueGetValue(position as! AXValue, .cgPoint, &point),
        AXValueGetValue(size as! AXValue, .cgSize, &box)
    else { return nil }
    return CGRect(origin: point, size: box)
}

let backgroundBundles: Set<String> = [
    "com.apple.loginwindow",
    "com.apple.WindowManager",
    "com.apple.dock",
    "com.apple.controlcenter",
    "com.apple.notificationcenterui",
    "com.apple.SystemUIServer",
]

func running() -> [NSRunningApplication] {
    NSWorkspace.shared.runningApplications.filter { app in
        app.activationPolicy == .regular && !backgroundBundles.contains(app.bundleIdentifier ?? "")
    }
}

func publicApp(_ app: NSRunningApplication) -> [String: Any] {
    [
        "id": app.bundleIdentifier ?? "pid:\(app.processIdentifier)",
        "displayName": app.localizedName ?? "",
        "path": app.bundleURL?.path ?? "",
        "isRunning": !app.isTerminated,
        "pid": Int(app.processIdentifier),
    ]
}

func match(_ app: NSRunningApplication, _ query: String) -> Bool {
    let folded = query.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
    let values = [app.bundleIdentifier ?? "", app.localizedName ?? "", app.bundleURL?.path ?? ""]
    return values.contains { value in
        value == query || value.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current) == folded
    }
}

func applicationRoots() -> [String] {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    return [
        "/System/Applications",
        "/System/Applications/Utilities",
        "/Applications",
        "/Applications/Utilities",
        (home as NSString).appendingPathComponent("Applications"),
    ]
}

func applicationURL(_ query: String) -> URL? {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return nil }
    if trimmed.hasPrefix("/") {
        if FileManager.default.fileExists(atPath: trimmed) { return URL(fileURLWithPath: trimmed) }
        if !trimmed.hasSuffix(".app"), FileManager.default.fileExists(atPath: trimmed + ".app") {
            return URL(fileURLWithPath: trimmed + ".app")
        }
        return nil
    }
    if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: trimmed) { return url }
    let fileName = trimmed.hasSuffix(".app") ? trimmed : trimmed + ".app"
    for root in applicationRoots() {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: root) else { continue }
        guard let found = names.first(where: { $0.caseInsensitiveCompare(fileName) == .orderedSame }) else { continue }
        return URL(fileURLWithPath: (root as NSString).appendingPathComponent(found))
    }
    return nil
}

func resolve(_ query: String, launch: Bool) throws -> NSRunningApplication {
    if let app = running().first(where: { match($0, query) }) { return app }
    guard launch else { try fail("app_not_found", "No running app matches \(query)") }
    guard let url = applicationURL(query) else { try fail("app_not_found", "No app matches \(query)") }
    let config = NSWorkspace.OpenConfiguration()
    config.activates = false
    config.addsToRecentItems = false
    let box = LaunchBox()
    let deadline = Date().addingTimeInterval(5)
    NSWorkspace.shared.openApplication(at: url, configuration: config) { app, error in
        box.app = app
        box.error = error
        box.done = true
        box.semaphore.signal()
    }
    waitForCallback(box, deadline)
    if let openError = box.error { try fail("launch_failed", openError.localizedDescription) }
    guard let opened = box.app else { try fail("launch_failed", "\(query) did not launch") }
    return waitUntilReady(opened, query, deadline)
}

// The open callback is delivered on the main queue. A semaphore wait on this
// thread would block that queue, so the main thread pumps the run loop instead.
private func waitForCallback(_ box: LaunchBox, _ deadline: Date) {
    if Thread.isMainThread {
        while !box.done && Date() < deadline {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        }
        return
    }
    let remaining = deadline.timeIntervalSinceNow
    if remaining > 0 { _ = box.semaphore.wait(timeout: .now() + remaining) }
}

func waitUntilReady(_ app: NSRunningApplication, _ query: String, _ deadline: Date) -> NSRunningApplication {
    var current = app
    while Date() < deadline {
        if let refreshed = running().first(where: { $0.processIdentifier == current.processIdentifier || match($0, query) }) {
            current = refreshed
        }
        if let built = try? buildTree(current), !isLoading(built) { return current }
        if Thread.isMainThread {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.2))
        } else {
            usleep(200_000)
        }
    }
    return current
}

private final class LaunchBox: @unchecked Sendable {
    var app: NSRunningApplication?
    var error: (any Error)?
    var done = false
    let semaphore = DispatchSemaphore(value: 0)
}

func elementApp(_ app: NSRunningApplication) -> AXUIElement {
    AXUIElementCreateApplication(app.processIdentifier)
}

func focusedWindow(_ app: AXUIElement) -> AXUIElement? {
    if let window = axCopy(app, AX.focusedWindow) {
        return (window as! AXUIElement)
    }
    if let windows = axCopy(app, AX.windows) as? [AXUIElement], let first = windows.first {
        return first
    }
    return nil
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    axCopy(element, AX.children) as? [AXUIElement] ?? []
}

func roleName(_ element: AXUIElement) -> String {
    axString(element, AX.role)
}

func rawActions(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    let error = AXUIElementCopyActionNames(element, &names)
    if error != .success { return [] }
    return names as? [String] ?? []
}

func cleanAction(_ name: String) -> String {
    if let range = name.range(of: "Name:") {
        let rest = name[range.upperBound...]
        let line = rest.split(whereSeparator: { $0 == "\n" || $0 == "\r" }).first.map(String.init) ?? ""
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if !trimmed.isEmpty { return trimmed }
    }
    let first = name.split(whereSeparator: { $0 == "\n" || $0 == "\r" }).first.map(String.init) ?? name
    return first.trimmingCharacters(in: .whitespaces)
}

func friendlyAction(_ name: String) -> String {
    switch cleanAction(name) {
    case "AXRaise": return "raise"
    case "AXPress": return "press"
    case "AXShowMenu": return "show menu"
    case "AXConfirm": return "confirm"
    case "AXCancel": return "cancel"
    case "AXIncrement": return "increment"
    case "AXDecrement": return "decrement"
    case "AXShowAlternateUI": return "show alternate ui"
    case "AXShowDefaultUI": return "show default ui"
    case "AXPick": return "pick"
    default: return cleanAction(name)
    }
}

func axActionName(_ name: String) -> String {
    switch friendlyAction(name) {
    case "raise": return "AXRaise"
    case "press": return "AXPress"
    case "show menu": return "AXShowMenu"
    case "confirm": return "AXConfirm"
    case "cancel": return "AXCancel"
    case "increment": return "AXIncrement"
    case "decrement": return "AXDecrement"
    case "show alternate ui": return "AXShowAlternateUI"
    case "show default ui": return "AXShowDefaultUI"
    case "pick": return "AXPick"
    default: return cleanAction(name)
    }
}

func actions(_ element: AXUIElement) -> [String] {
    var seen = Set<String>()
    var cleaned: [String] = []
    for name in rawActions(element) {
        let nice = friendlyAction(name)
        if nice.isEmpty || seen.contains(nice) { continue }
        seen.insert(nice)
        cleaned.append(nice)
    }
    return cleaned
}

func displayValue(_ element: AXUIElement) -> Any {
    guard let raw = axCopy(element, AX.value) else { return NSNull() }
    if let value = raw as? String { return value }
    if let value = raw as? NSNumber { return value.stringValue }
    return NSNull()
}

func urlString(_ element: AXUIElement) -> String {
    if let value = axCopy(element, AX.url) as? String { return value }
    if let value = axCopy(element, AX.url) as? URL { return value.absoluteString }
    return ""
}

func boolAttr(_ element: AXUIElement, _ attribute: String) -> Bool? {
    guard let raw = axCopy(element, attribute) else { return nil }
    if let value = raw as? Bool { return value }
    if let value = raw as? NSNumber { return value.boolValue }
    return nil
}

func states(_ element: AXUIElement) -> [String] {
    var list: [String] = []
    if boolAttr(element, AX.enabled) == false { list.append("disabled") }
    if boolAttr(element, AX.expanded) == true { list.append("expanded") }
    if boolAttr(element, AX.selected) == true { list.append("selected") }
    var settable = DarwinBoolean(false)
    if AXUIElementIsAttributeSettable(element, AX.value as CFString, &settable) == .success && settable.boolValue {
        list.append("settable")
    }
    let role = roleName(element)
    if role == "AXRow" || role == "AXCell" || role == "AXRadioButton" || role == "AXCheckBox" {
        list.append("selectable")
    }
    return list
}

func menuOpen(_ element: AXUIElement) -> Bool {
    if boolAttr(element, AX.selected) == true || boolAttr(element, AX.expanded) == true { return true }
    for child in children(element) where roleName(child) == "AXMenu" {
        if let frame = axFrame(child), frame.width > 1, frame.height > 1 { return true }
    }
    return false
}

struct BuiltTree {
    var snapshot: [String: Any]
    var elements: [AXUIElement]
    var window: CGRect
    var pid: pid_t
}

func buildTree(_ app: NSRunningApplication) throws -> BuiltTree {
    let root = elementApp(app)
    guard let window = focusedWindow(root), let frame = axFrame(window) else {
        try fail("no_window", "No key window for \(app.localizedName ?? queryName(app))")
    }
    var nodes: [[String: Any]] = []
    var elements: [AXUIElement] = []
    func add(_ element: AXUIElement, _ depth: Int, _ parent: Int?) -> Int {
        let rect = axFrame(element) ?? frame
        let index = nodes.count
        elements.append(element)
        let title = axString(element, AX.title)
        let description = axString(element, AX.description)
        nodes.append([
            "index": index,
            "role": roleName(element),
            "name": title.isEmpty ? description : title,
            "description": description,
            "help": axString(element, AX.help),
            "identifier": axString(element, AX.identifier),
            "url": urlString(element),
            "value": displayValue(element),
            "bounds": [
                "x": Int(rect.minX - frame.minX),
                "y": Int(rect.minY - frame.minY),
                "width": Int(rect.width),
                "height": Int(rect.height),
            ],
            "actions": actions(element),
            "states": states(element),
            "depth": depth,
            "parentIndex": parent as Any,
        ])
        return index
    }
    func walk(_ element: AXUIElement, _ depth: Int, _ parent: Int?) {
        if nodes.count >= maxNodes { return }
        let index = add(element, depth, parent)
        for child in children(element) {
            walk(child, depth + 1, index)
        }
    }
    walk(window, 0, nil)
    let menuCap = nodes.count + 64
    if let menu = axCopy(root, AX.menuBar) {
        let bar = menu as! AXUIElement
        if nodes.count < menuCap {
            let barIndex = add(bar, 0, nil)
            func walkOpen(_ element: AXUIElement, _ depth: Int, _ parent: Int) {
                if nodes.count >= menuCap { return }
                let index = add(element, depth, parent)
                let role = roleName(element)
                if role != "AXMenu" && !menuOpen(element) { return }
                for child in children(element) {
                    walkOpen(child, depth + 1, index)
                }
            }
            for item in children(bar) where roleName(item) == "AXMenuBarItem" {
                if nodes.count >= menuCap { break }
                let itemIndex = add(item, 1, barIndex)
                if !menuOpen(item) { continue }
                for child in children(item) {
                    walkOpen(child, 2, itemIndex)
                }
            }
        }
    }
    var focusedIndex: Any = NSNull()
    var selected = ""
    if let focused = axCopy(root, AX.focusedUIElement) {
        let focusedElement = focused as! AXUIElement
        selected = axString(focusedElement, AX.selectedText)
        if let match = elements.firstIndex(where: { CFEqual($0 as CFTypeRef, focusedElement as CFTypeRef) }) {
            focusedIndex = match
        }
    }
    if selected.isEmpty { selected = axString(window, AX.selectedText) }
    let snapshot: [String: Any] = [
        "app": app.bundleIdentifier ?? "pid:\(app.processIdentifier)",
        "appName": app.localizedName ?? "",
        "windowTitle": axString(window, AX.title),
        "pid": Int(app.processIdentifier),
        "focusedIndex": focusedIndex,
        "selectedText": selected,
        "window": [
            "screenX": Int(frame.minX),
            "screenY": Int(frame.minY),
            "width": Int(frame.width),
            "height": Int(frame.height),
        ],
        "nodes": nodes,
    ]
    return BuiltTree(snapshot: snapshot, elements: elements, window: frame, pid: app.processIdentifier)
}

func queryName(_ app: NSRunningApplication) -> String {
    app.localizedName ?? app.bundleIdentifier ?? "app"
}

func elementAt(_ tree: BuiltTree, _ index: Int) throws -> AXUIElement {
    if index < 0 || index >= tree.elements.count {
        try fail("element_not_found", "No element_index \(index)")
    }
    return tree.elements[index]
}

func source() -> CGEventSource? {
    CGEventSource(stateID: .hidSystemState)
}

func flags(from names: [String]) -> CGEventFlags {
    var flags = CGEventFlags()
    for name in names {
        switch name {
        case "maskCommand": flags.insert(.maskCommand)
        case "maskShift": flags.insert(.maskShift)
        case "maskAlternate": flags.insert(.maskAlternate)
        case "maskControl": flags.insert(.maskControl)
        default: break
        }
    }
    return flags
}

func combo(from message: [String: Any]) -> (CGEventFlags, [(String, Int?)]) {
    let raw = message["combo"] as? [String: Any] ?? [:]
    let flagNames = raw["flags"] as? [String] ?? []
    let keys = (raw["keys"] as? [[String: Any]] ?? []).map { key in
        (text(key["name"]) ?? "", number(key["code"]).map { Int($0) })
    }
    return (flags(from: flagNames), keys)
}

var keyedPids = Set<pid_t>()

func post(_ event: CGEvent?, _ pid: pid_t) {
    guard let event else { return }
    event.postToPid(pid)
}

func postKey(_ code: CGKeyCode, _ down: Bool, _ flags: CGEventFlags, _ pid: pid_t) {
    let event = CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: down)
    event?.flags = flags
    keyedPids.insert(pid)
    post(event, pid)
}

func postUnicode(_ text: String, _ pid: pid_t) {
    let downs = CGEvent(keyboardEventSource: source(), virtualKey: 0, keyDown: true)
    var units = Array(text.utf16)
    downs?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
    post(downs, pid)
    let ups = CGEvent(keyboardEventSource: source(), virtualKey: 0, keyDown: false)
    ups?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
    post(ups, pid)
}

func mouse(_ kind: CGEventType, _ point: CGPoint, _ button: CGMouseButton, _ pid: pid_t) {
    let event = CGEvent(mouseEventSource: source(), mouseType: kind, mouseCursorPosition: point, mouseButton: button)
    event?.location = point
    post(event, pid)
}

func pump(_ seconds: Double) {
    if seconds <= 0 { return }
    if Thread.isMainThread {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(seconds))
    } else {
        usleep(useconds_t(min(seconds, 2) * 1_000_000))
    }
}

func axElement(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
    guard let raw = axCopy(element, attribute) else { return nil }
    return (raw as! AXUIElement)
}

func waitForFocused(_ root: AXUIElement, _ seconds: Double) -> AXUIElement? {
    let deadline = Date().addingTimeInterval(seconds)
    while true {
        if let focused = axElement(root, AX.focusedUIElement) { return focused }
        if Date() >= deadline { return nil }
        pump(0.02)
    }
}

func buttonKind(_ name: String) -> (CGMouseButton, CGEventType, CGEventType) {
    switch name {
    case "right", "r": return (.right, .rightMouseDown, .rightMouseUp)
    case "middle", "m": return (.center, .otherMouseDown, .otherMouseUp)
    default: return (.left, .leftMouseDown, .leftMouseUp)
    }
}

func performedAccessibilityClick(_ message: [String: Any], _ tree: BuiltTree) throws -> Bool {
    guard let rawIndex = number(message["elementIndex"]) else { return false }
    let (eventFlags, keys) = combo(from: message)
    if !eventFlags.isEmpty || !keys.isEmpty { return false }
    let element = try elementAt(tree, Int(rawIndex))
    let names = rawActions(element)
    let button = text(message["button"]) ?? "left"
    let count = max(Int(number(message["count"]) ?? 1), 1)
    let action: String?
    if button == "right" || button == "r" {
        action = names.contains("AXShowMenu") ? "AXShowMenu" : nil
    } else if button == "left" || button == "l" {
        action = ["AXPress", "AXConfirm", "AXOpen"].first { names.contains($0) }
    } else {
        action = nil
    }
    guard let action else { return false }
    for _ in 0..<count {
        let error = AXUIElementPerformAction(element, action as CFString)
        if error != .success { try fail("action_failed", "\(action) failed (\(error.rawValue))") }
    }
    return true
}

func clickAction(_ names: [String], _ button: String) -> String? {
    if button == "right" || button == "r" {
        return names.contains("AXShowMenu") ? "AXShowMenu" : nil
    }
    if button == "left" || button == "l" {
        return ["AXPress", "AXConfirm", "AXOpen"].first { names.contains($0) }
    }
    return nil
}

func elementAtPoint(_ tree: BuiltTree, _ point: CGPoint, _ button: String) -> (AXUIElement, String)? {
    var matches: [(AXUIElement, CGFloat)] = []
    for element in tree.elements {
        guard let frame = axFrame(element), frame.width > 0, frame.height > 0, frame.contains(point) else { continue }
        matches.append((element, frame.width * frame.height))
    }
    matches.sort { $0.1 < $1.1 }
    for (element, _) in matches {
        if let action = clickAction(rawActions(element), button) { return (element, action) }
    }
    return nil
}

func resolvedKeys(_ message: [String: Any]) throws -> (CGEventFlags, [CGKeyCode]) {
    var (eventFlags, keys) = combo(from: message)
    var codes: [CGKeyCode] = []
    for key in keys {
        guard let mapped = resolveKey(key.0, key.1) else {
            try fail("key_not_found", "keyNotFound(\"\(key.0)\")")
        }
        if mapped.shift { eventFlags.insert(.maskShift) }
        codes.append(CGKeyCode(mapped.code))
    }
    return (eventFlags, codes)
}

func click(_ message: [String: Any], _ app: NSRunningApplication, _ tree: BuiltTree) throws {
    if try performedAccessibilityClick(message, tree) { return }
    let x = number(message["x"]) ?? 0
    let y = number(message["y"]) ?? 0
    let point = CGPoint(x: x, y: y)
    let name = text(message["button"]) ?? "left"
    let count = max(Int(number(message["count"]) ?? 1), 1)
    let duration = number(message["duration"]) ?? 0
    let (eventFlags, codes) = try resolvedKeys(message)
    let pid = app.processIdentifier
    if eventFlags.isEmpty && codes.isEmpty {
        if let (element, action) = elementAtPoint(tree, point, name) {
            for _ in 0..<count {
                let error = AXUIElementPerformAction(element, action as CFString)
                if error != .success { try fail("action_failed", "\(action) failed (\(error.rawValue))") }
            }
            return
        }
    }
    for code in codes {
        postKey(code, true, eventFlags, pid)
    }
    let mapped = buttonKind(name)
    if duration > 0 {
        mouse(mapped.1, point, mapped.0, pid)
        pump(duration)
        mouse(mapped.2, point, mapped.0, pid)
        for _ in 1..<count {
            mouse(mapped.1, point, mapped.0, pid)
            mouse(mapped.2, point, mapped.0, pid)
        }
    } else {
        for _ in 0..<count {
            mouse(mapped.1, point, mapped.0, pid)
            mouse(mapped.2, point, mapped.0, pid)
        }
    }
    for code in codes.reversed() {
        postKey(code, false, eventFlags, pid)
    }
}

func valueIsSettable(_ element: AXUIElement) -> Bool {
    var settable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(element, AX.value as CFString, &settable) == .success && settable.boolValue
}

func isTextEntry(_ element: AXUIElement) -> Bool {
    let role = roleName(element)
    return role == "AXTextArea" || role == "AXTextField" || role == "AXComboBox" || role == "AXSearchField"
}

func containsTyped(_ haystack: String, _ needle: String) -> Bool {
    let left = haystack.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    let right = needle.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    return right.isEmpty || left.contains(right)
}

func insertText(_ element: AXUIElement, _ value: String) throws -> Bool {
    guard valueIsSettable(element) else { return false }
    let rawValue = axCopy(element, AX.value)
    if !(rawValue is String || (rawValue == nil && isTextEntry(element))) { return false }
    let current = (rawValue as? String) ?? ""
    let ns = current as NSString
    var location = ns.length
    var length = 0
    if let raw = axCopy(element, AX.selectedTextRange) {
        var range = CFRange(location: ns.length, length: 0)
        if AXValueGetValue(raw as! AXValue, .cfRange, &range) {
            location = range.location
            length = range.length
        }
    }
    if location < 0 || location > ns.length { location = ns.length }
    if length < 0 { length = 0 }
    if location + length > ns.length { length = ns.length - location }
    let updated = ns.replacingCharacters(in: NSRange(location: location, length: length), with: value)
    let error = AXUIElementSetAttributeValue(element, AX.value as CFString, updated as CFString)
    if error != .success { return false }
    if let after = axCopy(element, AX.value) as? String, containsTyped(after, value) { return true }
    pump(0.05)
    if let after = axCopy(element, AX.value) as? String, containsTyped(after, value) { return true }
    try fail("type_failed", "Typed text did not appear in the focused element")
}

func pressButtons(_ tree: BuiltTree, _ value: String) -> Bool {
    if value.isEmpty { return false }
    var presses: [AXUIElement] = []
    for character in value {
        if character == "\n" || character == "\r" { return false }
        let label = String(character)
        guard let element = tree.elements.first(where: { element in
            roleName(element) == "AXButton"
                && rawActions(element).contains("AXPress")
                && (axString(element, AX.title) == label || axString(element, AX.description) == label)
        }) else { return false }
        presses.append(element)
    }
    for element in presses {
        if AXUIElementPerformAction(element, "AXPress" as CFString) != .success { return true }
    }
    return true
}

func postChunks(_ value: String, _ pid: pid_t) {
    var buffer = ""
    var first = true
    func flush() {
        if buffer.isEmpty { return }
        postUnicode(buffer, pid)
        buffer = ""
        pump(0.008)
    }
    for character in value {
        if character == "\n" || character == "\r" {
            flush()
            postKey(36, true, [], pid)
            postKey(36, false, [], pid)
            pump(0.008)
            first = false
            continue
        }
        buffer.append(character)
        if buffer.count >= (first ? 1 : 16) {
            flush()
            first = false
        }
    }
    flush()
}

func verifyTyped(_ element: AXUIElement?, _ value: String) throws {
    guard let element, isTextEntry(element) else { return }
    guard axCopy(element, AX.value) is String else { return }
    if let current = axCopy(element, AX.value) as? String, containsTyped(current, value) { return }
    pump(0.05)
    if let current = axCopy(element, AX.value) as? String, containsTyped(current, value) { return }
    try fail("type_failed", "Typed text did not appear in the focused element")
}

func typeText(_ message: [String: Any], _ app: NSRunningApplication, _ tree: BuiltTree) throws {
    let value = text(message["text"]) ?? ""
    if value.isEmpty { return }
    let root = elementApp(app)
    let focused = waitForFocused(root, 0.4)
    if let focused, try insertText(focused, value) { return }
    if pressButtons(tree, value) { return }
    postChunks(value, app.processIdentifier)
    try verifyTyped(axElement(root, AX.focusedUIElement) ?? focused, value)
}

func keyGlyph(_ name: String) -> String? {
    switch name.lowercased() {
    case "minus", "-": return "-"
    case "equal", "=": return "="
    case "slash", "/": return "/"
    case "backslash", "\\": return "\\"
    case "comma", ",": return ","
    case "period", ".": return "."
    case "semicolon", ";": return ";"
    case "quote", "'": return "'"
    case "grave", "`": return "`"
    case "leftbracket", "[": return "["
    case "rightbracket", "]": return "]"
    case "plus", "+": return "+"
    default:
        if name.count == 1 { return name }
        return nil
    }
}

func layoutCode(for glyph: String) -> (code: Int, shift: Bool)? {
    let unmanaged = TISCopyCurrentKeyboardLayoutInputSource()
        ?? TISCopyCurrentASCIICapableKeyboardLayoutInputSource()
    guard let unmanaged else { return nil }
    let source = unmanaged.takeRetainedValue()
    guard let pointer = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return nil }
    let data = Unmanaged<CFData>.fromOpaque(pointer).takeUnretainedValue()
    guard let bytes = CFDataGetBytePtr(data) else { return nil }
    let wanted = Array(glyph.utf16)
    return bytes.withMemoryRebound(to: UCKeyboardLayout.self, capacity: 1) { layout in
        let states: [(UInt32, Bool)] = [(0, false), (2, true)]
        for keyCode in 0..<128 {
            for (modifier, shifted) in states {
                var dead: UInt32 = 0
                var chars = [UniChar](repeating: 0, count: 8)
                var length: UniCharCount = 0
                let status = UCKeyTranslate(
                    layout,
                    UInt16(keyCode),
                    UInt16(kUCKeyActionDisplay),
                    modifier,
                    UInt32(LMGetKbdType()),
                    OptionBits(kUCKeyTranslateNoDeadKeysMask),
                    &dead,
                    UniCharCount(chars.count),
                    &length,
                    &chars
                )
                if status != noErr || Int(length) != wanted.count { continue }
                if Array(chars.prefix(Int(length))) == wanted { return (code: keyCode, shift: shifted) }
            }
        }
        return nil
    }
}

func resolveKey(_ name: String, _ fallback: Int?) -> (code: Int, shift: Bool)? {
    if let glyph = keyGlyph(name), let mapped = layoutCode(for: glyph) { return mapped }
    if let fallback { return (fallback, false) }
    return nil
}

func pressKey(_ message: [String: Any], _ app: NSRunningApplication) throws {
    let (eventFlags, codes) = try resolvedKeys(message)
    if codes.isEmpty && eventFlags.isEmpty {
        try fail("key_not_found", "keyNotFound(\"\")")
    }
    let duration = number(message["duration"]) ?? 0
    let pid = app.processIdentifier
    for code in codes {
        postKey(code, true, eventFlags, pid)
    }
    if duration > 0 { pump(min(duration, 10)) }
    for code in codes.reversed() {
        postKey(code, false, eventFlags, pid)
    }
}

func setValue(_ message: [String: Any], _ tree: BuiltTree) throws {
    let element = try elementAt(tree, Int(number(message["elementIndex"]) ?? -1))
    let value = text(message["value"]) ?? ""
    let error = AXUIElementSetAttributeValue(element, AX.value as CFString, value as CFString)
    if error != .success { try fail("not_editable", "Element did not accept a value (\(error.rawValue))") }
}

func selectText(_ message: [String: Any], _ tree: BuiltTree) throws -> [String: Any] {
    let element = try elementAt(tree, Int(number(message["elementIndex"]) ?? -1))
    let needle = text(message["text"]) ?? ""
    let prefix = text(message["prefix"])
    let suffix = text(message["suffix"])
    let mode = text(message["selectionType"]) ?? "text"
    let haystack = axCopy(element, AX.value) as? String ?? ""
    var matches: [Int] = []
    var search = haystack.startIndex
    while search <= haystack.endIndex {
        guard let range = haystack.range(of: needle, range: search..<haystack.endIndex) else { break }
        let before = haystack[..<range.lowerBound]
        let after = haystack[range.upperBound...]
        let prefixOk = prefix == nil || before.hasSuffix(prefix!)
        let suffixOk = suffix == nil || after.hasPrefix(suffix!)
        if prefixOk && suffixOk {
            matches.append(haystack.distance(from: haystack.startIndex, to: range.lowerBound))
        }
        search = haystack.index(after: range.lowerBound)
        if needle.isEmpty { break }
    }
    if matches.isEmpty { try fail("text_not_found", "No match for \(needle)") }
    if matches.count > 1 { try fail("ambiguous_match", "More than one match for \(needle)") }
    let start = matches[0]
    let end = mode == "cursor_before" ? start : start + needle.utf16.count
    let caret = mode == "cursor_before" ? start : end
    var range = CFRange(location: mode == "text" ? start : caret, length: mode == "text" ? needle.utf16.count : 0)
    if let value = AXValueCreate(.cfRange, &range) {
        let error = AXUIElementSetAttributeValue(element, AX.selectedTextRange as CFString, value)
        if error != .success { try fail("select_failed", "Could not set the selection (\(error.rawValue))") }
    }
    return ["start": start, "end": end, "caret": caret]
}

func secondary(_ message: [String: Any], _ tree: BuiltTree) throws {
    let element = try elementAt(tree, Int(number(message["elementIndex"]) ?? -1))
    let action = text(message["action"]) ?? ""
    let wanted = friendlyAction(action)
    let rawWanted = axActionName(wanted)
    let raw = rawActions(element)
    guard let actual = raw.first(where: { $0 == action || $0 == rawWanted || friendlyAction($0) == wanted }) else {
        try fail("unknown_action", "Element exposes \(actions(element)), not \(action)")
    }
    let error = AXUIElementPerformAction(element, actual as CFString)
    if error != .success { try fail("action_failed", "Action \(wanted) failed (\(error.rawValue))") }
}

func clipboardGet() -> [String: Any] {
    let board = NSPasteboard.general
    return [
        "text": board.string(forType: .string) ?? "",
        "html": board.string(forType: .html) ?? "",
        "markdown": board.string(forType: .string) ?? "",
        "format": "text",
    ]
}

func clipboardSet(_ message: [String: Any]) {
    let board = NSPasteboard.general
    board.clearContents()
    let format = text(message["format"]) ?? "text"
    let value = text(message["text"]) ?? ""
    if format == "html" {
        board.setString(text(message["html"]) ?? value, forType: .html)
    }
    board.setString(value, forType: .string)
}

func screenshot(_ message: [String: Any], _ tree: BuiltTree) throws -> [String: Any] {
    let requested = text(message["path"]) ?? NSTemporaryDirectory() + "opensky.jpg"
    let path = requested.hasSuffix(".png") ? String(requested.dropLast(4)) + ".jpg" : requested
    let width = max(Int(tree.window.width), 1)
    let height = max(Int(tree.window.height), 1)
    let region = "\(Int(tree.window.minX)),\(Int(tree.window.minY)),\(width),\(height)"
    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    task.arguments = ["-x", "-t", "jpg", "-R", region, path]
    try task.run()
    task.waitUntilExit()
    if task.terminationStatus != 0 || !FileManager.default.fileExists(atPath: path) {
        try fail("screenshot_failed", "screencapture failed. Grant Screen Recording to this helper and to Terminal.")
    }
    let resize = Process()
    resize.executableURL = URL(fileURLWithPath: "/usr/bin/sips")
    resize.arguments = ["-s", "format", "jpeg", "-z", "\(height)", "\(width)", path]
    try? resize.run()
    resize.waitUntilExit()
    return ["path": path, "width": width, "height": height, "fileWritten": true, "mimeType": "image/jpeg"]
}

func scrollBar(_ area: AXUIElement, _ vertical: Bool) -> AXUIElement? {
    let attribute = vertical ? AX.verticalScrollBar : AX.horizontalScrollBar
    if let bar = axElement(area, attribute) { return bar }
    for child in children(area) where roleName(child) == "AXScrollBar" {
        let orientation = axString(child, AX.orientation)
        if vertical && orientation != "AXHorizontalOrientation" { return child }
        if !vertical && orientation == "AXHorizontalOrientation" { return child }
    }
    return nil
}

func scrollValue(_ element: AXUIElement) -> Double? {
    guard let raw = axCopy(element, AX.value) else { return nil }
    if let value = raw as? NSNumber { return value.doubleValue }
    if let value = raw as? Double { return value }
    if let value = raw as? Int { return Double(value) }
    return nil
}

func scrollByAccessibility(_ tree: BuiltTree, _ point: CGPoint, _ direction: String, _ clicks: Int, _ pages: Double) throws -> Bool {
    var area: AXUIElement?
    var best = CGFloat.greatestFiniteMagnitude
    for element in tree.elements where roleName(element) == "AXScrollArea" {
        guard let frame = axFrame(element), frame.contains(point) else { continue }
        let size = max(frame.width, 1) * max(frame.height, 1)
        if size < best {
            best = size
            area = element
        }
    }
    guard let area else { return false }
    let vertical = direction == "up" || direction == "down"
    guard let bar = scrollBar(area, vertical), let current = scrollValue(bar) else { return false }
    let forward = direction == "down" || direction == "right"
    let fractional = current >= 0 && current <= 1
    let delta = fractional ? pages * 0.2 : Double(max(clicks, 1)) * 48
    var target = current + (forward ? delta : -delta)
    if fractional { target = min(1, max(0, target)) }
    let boxed = NSNumber(value: target)
    let error = AXUIElementSetAttributeValue(bar, AX.value as CFString, boxed)
    if error != .success {
        try fail("scroll_failed", "The scroll bar did not accept a new value (\(error.rawValue))")
    }
    let after = scrollValue(bar) ?? current
    if abs(after - current) < 0.0001 {
        try fail("scroll_failed", "The scroll bar did not move")
    }
    return true
}

func scrollWheel(_ message: [String: Any], _ app: NSRunningApplication, _ tree: BuiltTree) {
    let direction = text(message["direction"]) ?? "down"
    let clicks = Int(number(message["clicks"]) ?? 1)
    var wheel1: Int32 = 0
    var wheel2: Int32 = 0
    switch direction {
    case "up": wheel1 = Int32(clicks)
    case "down": wheel1 = Int32(-clicks)
    case "left": wheel2 = Int32(clicks)
    case "right": wheel2 = Int32(-clicks)
    default: wheel1 = Int32(-clicks)
    }
    let event = CGEvent(scrollWheelEvent2Source: source(), units: .line, wheelCount: 2, wheel1: wheel1, wheel2: wheel2, wheel3: 0)
    let x = number(message["x"]) ?? Double(tree.window.midX)
    let y = number(message["y"]) ?? Double(tree.window.midY)
    event?.location = CGPoint(x: x, y: y)
    post(event, app.processIdentifier)
}

func looksLoading(_ element: AXUIElement) -> Bool {
    let role = roleName(element).lowercased()
    let name = (axString(element, AX.title) + " " + axString(element, AX.description)).lowercased()
    if role.contains("progress") || role.contains("busy") { return true }
    if name.contains("loading") || name.contains("spinner") { return true }
    return false
}

func cheapLoading(_ app: NSRunningApplication) -> Bool {
    let root = elementApp(app)
    guard let window = focusedWindow(root) else { return false }
    if looksLoading(window) { return true }
    for child in children(window).prefix(40) {
        if looksLoading(child) { return true }
        for grand in children(child).prefix(8) where looksLoading(grand) { return true }
    }
    return false
}

func isLoading(_ tree: BuiltTree) -> Bool {
    for node in tree.snapshot["nodes"] as? [[String: Any]] ?? [] {
        let role = (text(node["role"]) ?? "").lowercased()
        let name = (text(node["name"]) ?? "").lowercased()
        if role.contains("progress") || name.contains("loading") || name.contains("spinner") { return true }
    }
    return false
}

func isoDate(_ date: Date) -> String {
    ISO8601DateFormatter().string(from: date)
}

func spotlightApps() -> [[String: Any]] {
    let query = NSMetadataQuery()
    query.searchScopes = [NSMetadataQueryLocalComputerScope]
    query.predicate = NSPredicate(format: "kMDItemContentTypeTree == %@", "com.apple.application-bundle")
    query.sortDescriptors = [NSSortDescriptor(key: "kMDItemLastUsedDate", ascending: false)]
    let box = LaunchBox()
    let token = NotificationCenter.default.addObserver(
        forName: .NSMetadataQueryDidFinishGathering,
        object: query,
        queue: .main
    ) { _ in
        query.disableUpdates()
        box.done = true
        box.semaphore.signal()
    }
    if !query.start() {
        NotificationCenter.default.removeObserver(token)
        return []
    }
    let deadline = Date().addingTimeInterval(1.5)
    if Thread.isMainThread {
        while !box.done && Date() < deadline {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        }
    } else {
        _ = box.semaphore.wait(timeout: .now() + 1.5)
    }
    query.stop()
    NotificationCenter.default.removeObserver(token)
    if !box.done { return [] }
    var items: [[String: Any]] = []
    let limit = min(query.resultCount, 40)
    for index in 0..<limit {
        guard let item = query.result(at: index) as? NSMetadataItem else { continue }
        let path = item.value(forAttribute: "kMDItemPath") as? String ?? ""
        if !path.hasSuffix(".app") { continue }
        let bundle = Bundle(url: URL(fileURLWithPath: path))
        let id = bundle?.bundleIdentifier
            ?? (item.value(forAttribute: "kMDItemCFBundleIdentifier") as? String)
            ?? path
        if backgroundBundles.contains(id) { continue }
        let fallback = URL(fileURLWithPath: path).deletingPathExtension().lastPathComponent
        let name = (item.value(forAttribute: "kMDItemDisplayName") as? String)
            ?? (bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String)
            ?? fallback
        let count = (item.value(forAttribute: "kMDItemUseCount") as? NSNumber)?.intValue ?? 0
        var entry: [String: Any] = [
            "id": id,
            "displayName": name,
            "path": path,
            "isRunning": false,
            "useCount": count,
        ]
        if let date = item.value(forAttribute: "kMDItemLastUsedDate") as? Date {
            entry["lastUsedDate"] = isoDate(date)
        }
        items.append(entry)
    }
    return items
}

func listApps() -> [[String: Any]] {
    let recent = spotlightApps()
    var byPath: [String: [String: Any]] = [:]
    for item in recent {
        if let path = item["path"] as? String, !path.isEmpty { byPath[path] = item }
    }
    var seen = Set<String>()
    var apps: [[String: Any]] = []
    for app in running() {
        let path = app.bundleURL?.path ?? ""
        if !path.isEmpty { seen.insert(path) }
        var entry = publicApp(app)
        if let extra = byPath[path] {
            entry["useCount"] = extra["useCount"] ?? 0
            if let date = extra["lastUsedDate"] { entry["lastUsedDate"] = date }
        } else {
            entry["useCount"] = 0
        }
        apps.append(entry)
    }
    for item in recent {
        let path = item["path"] as? String ?? ""
        if path.isEmpty || seen.contains(path) { continue }
        apps.append(item)
    }
    apps.sort { left, right in
        let leftCount = left["useCount"] as? Int ?? 0
        let rightCount = right["useCount"] as? Int ?? 0
        if leftCount != rightCount { return leftCount > rightCount }
        let leftDate = left["lastUsedDate"] as? String ?? ""
        let rightDate = right["lastUsedDate"] as? String ?? ""
        if leftDate != rightDate { return leftDate > rightDate }
        return (left["displayName"] as? String ?? "") < (right["displayName"] as? String ?? "")
    }
    return apps
}

func handle(_ message: [String: Any]) throws -> [String: Any] {
    let cmd = text(message["cmd"]) ?? ""
    switch cmd {
    case "ping":
        let prompt = message["prompt"] as? Bool ?? false
        let trusted: Bool
        if prompt {
            let options = [AX.trustedPrompt: true] as CFDictionary
            trusted = AXIsProcessTrustedWithOptions(options)
        } else {
            trusted = AXIsProcessTrusted()
        }
        let screen: Bool
        if #available(macOS 10.15, *) {
            if prompt { screen = CGRequestScreenCaptureAccess() } else { screen = CGPreflightScreenCaptureAccess() }
        } else {
            screen = true
        }
        return ["platform": "macos", "accessibility": trusted, "screenRecording": screen]
    case "list_apps":
        return ["apps": listApps()]
    case "ensure_app":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        return ["app": publicApp(app)]
    case "tree":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        return ["snapshot": try buildTree(app).snapshot]
    case "screenshot":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        return try screenshot(message, try buildTree(app))
    case "click":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        try click(message, app, try buildTree(app))
        return ["ok": true]
    case "drag":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        let pid = app.processIdentifier
        let from = CGPoint(x: number(message["fromX"]) ?? 0, y: number(message["fromY"]) ?? 0)
        let to = CGPoint(x: number(message["toX"]) ?? 0, y: number(message["toY"]) ?? 0)
        mouse(.leftMouseDown, from, .left, pid)
        mouse(.leftMouseDragged, to, .left, pid)
        mouse(.leftMouseUp, to, .left, pid)
        return ["ok": true]
    case "scroll":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        let tree = try buildTree(app)
        let point = CGPoint(x: number(message["x"]) ?? Double(tree.window.midX), y: number(message["y"]) ?? Double(tree.window.midY))
        let direction = text(message["direction"]) ?? "down"
        let clicks = Int(number(message["clicks"]) ?? 1)
        let pages = number(message["pages"]) ?? 1
        if try scrollByAccessibility(tree, point, direction, clicks, pages) { return ["ok": true] }
        scrollWheel(message, app, tree)
        return ["ok": true]
    case "type_text":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        try typeText(message, app, try buildTree(app))
        return ["ok": true]
    case "press_key":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        try pressKey(message, app)
        return ["ok": true, "targeted": true]
    case "set_value":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        try setValue(message, try buildTree(app))
        return ["ok": true]
    case "select_text":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        return try selectText(message, try buildTree(app))
    case "secondary":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        try secondary(message, try buildTree(app))
        return ["ok": true]
    case "clipboard_get":
        return clipboardGet()
    case "clipboard_set":
        clipboardSet(message)
        return ["ok": true]
    case "is_loading":
        let app = try resolve(text(message["query"]) ?? "", launch: false)
        return ["loading": cheapLoading(app)]
    case "release_keys":
        let pids = keyedPids
        keyedPids.removeAll()
        for pid in pids {
            for code: CGKeyCode in [55, 56, 58, 59, 63] {
                let event = CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: false)
                event?.postToPid(pid)
            }
        }
        return ["ok": true]
    case "cursor":
        let point = CGEvent(source: nil)?.location ?? .zero
        return ["X": Int(point.x), "Y": Int(point.y)]
    default:
        try fail("unknown_command", "Unknown command \(cmd)")
    }
}

while let line = readLine() {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        emit(nil, false, error: ["code": "bad_json", "message": "Invalid JSON"])
        continue
    }
    do {
        emit(message["id"], true, result: try handle(message))
    } catch let error as DriverError {
        emit(message["id"], false, error: ["code": error.code, "message": error.message])
    } catch {
        emit(message["id"], false, error: ["code": "driver_error", "message": error.localizedDescription])
    }
}
