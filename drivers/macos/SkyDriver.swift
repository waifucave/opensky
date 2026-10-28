import Cocoa
import ApplicationServices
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

func actions(_ element: AXUIElement) -> [String] {
    var seen = Set<String>()
    var cleaned: [String] = []
    for name in rawActions(element) {
        let nice = cleanAction(name)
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
    func walk(_ element: AXUIElement, _ depth: Int, _ parent: Int?) {
        if nodes.count >= maxNodes { return }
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
        for child in children(element) {
            walk(child, depth + 1, index)
        }
    }
    walk(window, 0, nil)
    if let menu = axCopy(root, AX.menuBar) {
        walk(menu as! AXUIElement, 0, nil)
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

func post(_ event: CGEvent?) {
    event?.post(tap: .cghidEventTap)
}

func postKey(_ code: CGKeyCode, _ down: Bool, _ flags: CGEventFlags) {
    let event = CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: down)
    event?.flags = flags
    post(event)
}

func postUnicode(_ text: String) {
    let downs = CGEvent(keyboardEventSource: source(), virtualKey: 0, keyDown: true)
    var units = Array(text.utf16)
    downs?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
    post(downs)
    let ups = CGEvent(keyboardEventSource: source(), virtualKey: 0, keyDown: false)
    ups?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
    post(ups)
}

func mouse(_ kind: CGEventType, _ point: CGPoint, _ button: CGMouseButton) {
    let event = CGEvent(mouseEventSource: source(), mouseType: kind, mouseCursorPosition: point, mouseButton: button)
    post(event)
}

func ensureFront(_ app: NSRunningApplication) throws {
    if app.isActive { return }
    app.activate(options: [.activateIgnoringOtherApps])
    let deadline = Date().addingTimeInterval(1.5)
    while Date() < deadline {
        if app.isActive { return }
        if Thread.isMainThread {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
        } else {
            usleep(20_000)
        }
    }
    if !app.isActive {
        try fail("not_frontmost", "\(queryName(app)) is not frontmost, so the input was not delivered")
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

func click(_ message: [String: Any], _ app: NSRunningApplication, _ tree: BuiltTree) throws {
    if try performedAccessibilityClick(message, tree) { return }
    try ensureFront(app)
    let x = number(message["x"]) ?? 0
    let y = number(message["y"]) ?? 0
    let point = CGPoint(x: x, y: y)
    let name = text(message["button"]) ?? "left"
    let count = Int(number(message["count"]) ?? 1)
    let duration = number(message["duration"]) ?? 0
    let (eventFlags, keys) = combo(from: message)
    for key in keys {
        guard let code = key.1 else { try fail("key_not_found", "keyNotFound(\"\(key.0)\")") }
        postKey(CGKeyCode(code), true, eventFlags)
    }
    let mapped = buttonKind(name)
    if duration > 0 {
        mouse(mapped.1, point, mapped.0)
        usleep(useconds_t(duration * 1_000_000))
        mouse(mapped.2, point, mapped.0)
        for _ in 1..<max(count, 1) {
            mouse(mapped.1, point, mapped.0)
            mouse(mapped.2, point, mapped.0)
        }
    } else {
        for _ in 0..<max(count, 1) {
            mouse(mapped.1, point, mapped.0)
            mouse(mapped.2, point, mapped.0)
        }
    }
    for key in keys.reversed() {
        if let code = key.1 { postKey(CGKeyCode(code), false, eventFlags) }
    }
}

func typeText(_ message: [String: Any], _ app: NSRunningApplication) throws {
    try ensureFront(app)
    let value = text(message["text"]) ?? ""
    var buffer = ""
    func flush() {
        if buffer.isEmpty { return }
        postUnicode(buffer)
        buffer = ""
    }
    for character in value {
        if character == "\n" || character == "\r" {
            flush()
            postKey(36, true, [])
            postKey(36, false, [])
        } else {
            buffer.append(character)
        }
    }
    flush()
}

func pressKey(_ message: [String: Any], _ app: NSRunningApplication) throws {
    let (eventFlags, keys) = combo(from: message)
    if keys.isEmpty && eventFlags.isEmpty {
        try fail("key_not_found", "keyNotFound(\"\")")
    }
    for key in keys where key.1 == nil {
        try fail("key_not_found", "keyNotFound(\"\(key.0)\")")
    }
    try ensureFront(app)
    let duration = number(message["duration"]) ?? 0
    for key in keys {
        postKey(CGKeyCode(key.1!), true, eventFlags)
    }
    if duration > 0 { usleep(useconds_t(min(duration, 10) * 1_000_000)) }
    for key in keys.reversed() {
        postKey(CGKeyCode(key.1!), false, eventFlags)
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
    let wanted = cleanAction(action)
    let raw = rawActions(element)
    guard let actual = raw.first(where: { $0 == action || cleanAction($0) == wanted }) else {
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
        try ensureFront(app)
        let from = CGPoint(x: number(message["fromX"]) ?? 0, y: number(message["fromY"]) ?? 0)
        let to = CGPoint(x: number(message["toX"]) ?? 0, y: number(message["toY"]) ?? 0)
        mouse(.leftMouseDown, from, .left)
        mouse(.leftMouseDragged, to, .left)
        mouse(.leftMouseUp, to, .left)
        return ["ok": true]
    case "scroll":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        let tree = try buildTree(app)
        try ensureFront(app)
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
        post(event)
        return ["ok": true]
    case "type_text":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        try typeText(message, app)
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
        return ["loading": isLoading(try buildTree(app))]
    case "release_keys":
        for code: CGKeyCode in [55, 56, 58, 59] {
            postKey(code, false, [])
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
