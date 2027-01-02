import Cocoa
import ApplicationServices
import Carbon
import Carbon.HIToolbox
import CoreGraphics
import CoreVideo
import ImageIO
import ScreenCaptureKit

// Start-up timing for the `boot` trace line: wall time at the first top-level statement.
let bootFirstWall = Date().timeIntervalSince1970
let maxNodes = 1600
let treeBudgetSeconds = 3.5
let rowCap = 40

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
    static let parent = "AXParent"
}

// Socket mode: replies go to the connected client. The generation changes on every
// connect and disconnect, so a reply that finishes after its client left is dropped.
var outputFd: Int32 = 1
var socketMode = false
var clientGeneration = 0

func writeAll(_ fd: Int32, _ data: Data) -> Bool {
    var offset = 0
    let total = data.count
    return data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Bool in
        guard let base = raw.baseAddress else { return true }
        while offset < total {
            let n = write(fd, base + offset, total - offset)
            if n < 0 {
                if errno == EINTR { continue }
                if errno == EAGAIN { usleep(1000); continue }
                return false
            }
            offset += n
        }
        return true
    }
}

func emit(_ id: Any?, _ ok: Bool, result: Any? = nil, error: [String: Any]? = nil, generation: Int? = nil, timing: [String: Any]? = nil) {
    var payload: [String: Any] = ["ok": ok]
    if let id { payload["id"] = id }
    if ok { payload["result"] = result ?? [:] }
    if let error { payload["error"] = error }
    if var timing {
        // Measurement only (OPENSKY_TIMING=1): the reply is serialized once to time it,
        // then again with that time attached. Without the flag this branch never runs.
        let started = spanNowNs()
        let first = try? JSONSerialization.data(withJSONObject: payload)
        timing["serMs"] = spanMs(spanNowNs() - started)
        timing["bytes"] = first?.count ?? 0
        timing["sentUptime"] = ProcessInfo.processInfo.systemUptime
        payload["timing"] = timing
    }
    guard var data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    data.append(0x0A)
    if socketMode {
        if let generation, generation != clientGeneration { return }
        _ = writeAll(outputFd, data)
        return
    }
    if !writeAll(1, data) { exit(0) }
    fflush(stdout)
}

/// Something the client didn't ask for: a line with no id.
func tell(_ event: String, _ more: [String: Any] = [:]) {
    guard outputFd >= 0, var data = try? JSONSerialization.data(withJSONObject: more.merging(["event": event]) { $1 }) else { return }
    data.append(0x0A)
    _ = writeAll(outputFd, data)
}

func fail(_ code: String, _ message: String) throws -> Never {
    throw DriverError(code: code, message: message)
}

struct DriverError: Error {
    let code: String
    let message: String
    var typing: (pid: pid_t, ms: Int)?
    /// How far a text got that broke off.
    var typed: (count: Int, of: Int)?
}

// MARK: - Request timing (measurement only)
//
// Each request's time on the main thread is split into exclusive spans that add up to the
// whole handle time: `self` (the helper's own Swift work), `ax` (accessibility calls, each a
// round trip into the target app), `wait` (pump and fixed sleeps), `capture` (ScreenCaptureKit
// and window-list waits) and `encode` (JPEG). A span opened inside another pauses the outer
// one. Only main-thread calls are counted; work on other threads is not attributed.
// OPENSKY_TIMING=1 (read once at start) attaches the split to every reply as `timing`.
// The counters run either way; they cost a clock read per accessibility call.

let timingReplies = ProcessInfo.processInfo.environment["OPENSKY_TIMING"] == "1"
let traceCachedOn = ProcessInfo.processInfo.environment["OPENSKY_TRACE"] == "1"
    || !(ProcessInfo.processInfo.environment["OPENSKY_TRACE_FILE"] ?? "").isEmpty

enum SpanKind: Int, CaseIterable {
    case selfWork = 0, ax, wait, capture, encode
    var label: String {
        switch self {
        case .selfWork: return "self"
        case .ax: return "ax"
        case .wait: return "wait"
        case .capture: return "capture"
        case .encode: return "encode"
        }
    }
}

var spanTotals = [UInt64](repeating: 0, count: SpanKind.allCases.count)
var spanCounts = [Int](repeating: 0, count: SpanKind.allCases.count)
var spanStack: [(kind: SpanKind, since: UInt64)] = []
// The split is exact only while one request is in flight (sky sends one at a time).
// A request that overlapped another is marked `overlapped` and its split is not usable.
var requestsInFlight = 0
var requestsStarted = 0
var walkNs: UInt64 = 0
var walkNodes = 0
var walkCount = 0

@inline(__always) func spanNowNs() -> UInt64 { DispatchTime.now().uptimeNanoseconds }
func spanMs(_ ns: UInt64) -> Double { (Double(ns) / 1_000_000 * 1000).rounded() / 1000 }

func spanReset() {
    for index in spanTotals.indices { spanTotals[index] = 0; spanCounts[index] = 0 }
    asyncSpanLock.lock()
    for index in asyncSpanTotals.indices { asyncSpanTotals[index] = 0; asyncSpanCounts[index] = 0 }
    asyncSpanLock.unlock()
    spanStack = [(.selfWork, spanNowNs())]
    walkNs = 0
    walkNodes = 0
    walkCount = 0
}

@inline(__always) func spanBegin(_ kind: SpanKind) {
    guard Thread.isMainThread, !spanStack.isEmpty else { return }
    let now = spanNowNs()
    let top = spanStack[spanStack.count - 1]
    spanTotals[top.kind.rawValue] &+= now &- top.since
    spanStack.append((kind, now))
    spanCounts[kind.rawValue] += 1
}

@inline(__always) func spanEnd() {
    guard Thread.isMainThread, spanStack.count > 1 else { return }
    let now = spanNowNs()
    let top = spanStack.removeLast()
    spanTotals[top.kind.rawValue] &+= now &- top.since
    spanStack[spanStack.count - 1].since = now
}

@inline(__always) func spanned<T>(_ kind: SpanKind, _ body: () throws -> T) rethrows -> T {
    spanBegin(kind)
    defer { spanEnd() }
    return try body()
}

// A nonisolated async function runs off the main thread, so the stack above cannot see it.
// Its wall time is added here and, when the request finishes, moved out of `self`.
let asyncSpanLock = NSLock()
var asyncSpanTotals = [UInt64](repeating: 0, count: SpanKind.allCases.count)
var asyncSpanCounts = [Int](repeating: 0, count: SpanKind.allCases.count)
var asyncSpanDepth = 0

func withAsyncSpanLock<T>(_ body: () -> T) -> T {
    asyncSpanLock.lock()
    defer { asyncSpanLock.unlock() }
    return body()
}

// Open main-actor spans (guarded by asyncSpanLock). While one is open, an off-main span
// inside it is already counted by the stack and is not added again.
var mainSpanDepth = 0

/// For a main-actor function: it stays on the main thread across the await, so the
/// exclusive stack counts it, and accessibility calls or an encode inside it stay their own.
@MainActor
func spannedMain<T>(_ kind: SpanKind, _ body: () async -> T) async -> T {
    spanBegin(kind)
    withAsyncSpanLock { mainSpanDepth += 1 }
    let value = await body()
    withAsyncSpanLock { mainSpanDepth -= 1 }
    spanEnd()
    return value
}

/// For a nonisolated function, which runs off the main thread: wall time, moved out of
/// `self` when the request finishes.
func spannedAsync<T>(_ kind: SpanKind, _ body: () async -> T) async -> T {
    let started = spanNowNs()
    let outer = withAsyncSpanLock { () -> Bool in
        asyncSpanDepth += 1
        return asyncSpanDepth == 1 && mainSpanDepth == 0
    }
    let value = await body()
    let spent = spanNowNs() - started
    withAsyncSpanLock {
        asyncSpanDepth -= 1
        // Only the outermost async span counts, so a capture inside a capture is not added twice.
        if outer {
            asyncSpanTotals[kind.rawValue] &+= spent
            asyncSpanCounts[kind.rawValue] += 1
        }
    }
    return value
}

/// Closes the request's spans and returns its split. Call once, after `handle` returns.
func spanFinish(receivedUptime: Double, startedUptime: Double, parseNs: UInt64, handleNs: UInt64) -> [String: Any] {
    let now = spanNowNs()
    while spanStack.count > 1 { spanEnd() }
    if let base = spanStack.first { spanTotals[base.kind.rawValue] &+= now &- base.since }
    spanStack = []
    // Time spent awaiting an off-main span ran on the `self` clock; move it to its kind.
    asyncSpanLock.lock()
    let moved = asyncSpanTotals
    let movedCounts = asyncSpanCounts
    asyncSpanLock.unlock()
    for kind in SpanKind.allCases where kind != .selfWork {
        let take = min(moved[kind.rawValue], spanTotals[SpanKind.selfWork.rawValue])
        spanTotals[SpanKind.selfWork.rawValue] -= take
        spanTotals[kind.rawValue] &+= take
        spanCounts[kind.rawValue] += movedCounts[kind.rawValue]
    }
    var split: [String: Any] = [:]
    for kind in SpanKind.allCases {
        split[kind.label + "Ms"] = spanMs(spanTotals[kind.rawValue])
        if kind != .selfWork { split[kind.label + "Calls"] = spanCounts[kind.rawValue] }
    }
    split["queueMs"] = ((startedUptime - receivedUptime) * 1_000_000).rounded() / 1000
    split["parseMs"] = spanMs(parseNs)
    split["handleMs"] = spanMs(handleNs)
    split["walkMs"] = spanMs(walkNs)
    split["walkNodes"] = walkNodes
    split["walks"] = walkCount
    split["receivedUptime"] = receivedUptime
    return split
}

// These shadow the ApplicationServices functions of the same name for this file, so every
// accessibility call is counted as an `ax` span without touching its call site.
func AXUIElementCopyAttributeValue(_ element: AXUIElement, _ attribute: CFString, _ value: UnsafeMutablePointer<CFTypeRef?>) -> AXError {
    spanned(.ax) { ApplicationServices.AXUIElementCopyAttributeValue(element, attribute, value) }
}
func AXUIElementCopyMultipleAttributeValues(_ element: AXUIElement, _ attributes: CFArray, _ options: AXCopyMultipleAttributeOptions, _ values: UnsafeMutablePointer<CFArray?>) -> AXError {
    spanned(.ax) { ApplicationServices.AXUIElementCopyMultipleAttributeValues(element, attributes, options, values) }
}
func AXUIElementCopyActionNames(_ element: AXUIElement, _ names: UnsafeMutablePointer<CFArray?>) -> AXError {
    spanned(.ax) { ApplicationServices.AXUIElementCopyActionNames(element, names) }
}
func AXUIElementCopyAttributeNames(_ element: AXUIElement, _ names: UnsafeMutablePointer<CFArray?>) -> AXError {
    spanned(.ax) { ApplicationServices.AXUIElementCopyAttributeNames(element, names) }
}
func AXUIElementCopyParameterizedAttributeValue(_ element: AXUIElement, _ attribute: CFString, _ parameter: CFTypeRef, _ result: UnsafeMutablePointer<CFTypeRef?>) -> AXError {
    spanned(.ax) { ApplicationServices.AXUIElementCopyParameterizedAttributeValue(element, attribute, parameter, result) }
}
func AXUIElementIsAttributeSettable(_ element: AXUIElement, _ attribute: CFString, _ settable: UnsafeMutablePointer<DarwinBoolean>) -> AXError {
    spanned(.ax) { ApplicationServices.AXUIElementIsAttributeSettable(element, attribute, settable) }
}
func AXUIElementSetAttributeValue(_ element: AXUIElement, _ attribute: CFString, _ value: CFTypeRef) -> AXError {
    spanned(.ax) { ApplicationServices.AXUIElementSetAttributeValue(element, attribute, value) }
}
func AXUIElementPerformAction(_ element: AXUIElement, _ action: CFString) -> AXError {
    spanned(.ax) { ApplicationServices.AXUIElementPerformAction(element, action) }
}

/// A number too long for a display's, such as those that name the pill's owner.
func whole(_ value: Any?) -> Int? { (value as? NSNumber)?.intValue }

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

func axElementValue(_ raw: CFTypeRef) -> AXUIElement? {
    guard CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(raw, to: AXUIElement.self)
}

func axString(_ element: AXUIElement, _ attribute: String) -> String {
    axCopy(element, attribute) as? String ?? ""
}

func selectionText(_ element: AXUIElement) -> String {
    let direct = axString(element, AX.selectedText)
    if !direct.isEmpty { return direct }
    guard let raw = axCopy(element, AX.selectedTextRange) else { return "" }
    var range = CFRange(location: 0, length: 0)
    guard AXValueGetValue(raw as! AXValue, .cfRange, &range), range.length > 0 else { return "" }
    guard let value = axCopy(element, AX.value) as? String else { return "" }
    let ns = value as NSString
    let location = max(0, range.location)
    if location >= ns.length { return "" }
    let length = min(range.length, ns.length - location)
    return ns.substring(with: NSRange(location: location, length: length))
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

/// The first app `running()` would list that matches, with `isTerminated` asked last: `isTerminated` is a synchronous round trip to Launch Services for each
/// app, and asking it of every running app on every request was about a fifth of a read.
func firstRunning(where matches: (NSRunningApplication) -> Bool) -> NSRunningApplication? {
    NSWorkspace.shared.runningApplications.first { app in
        // The policy first: it is cheap, and it leaves only regular apps for the name match,
        // whose names and paths cost a Launch Services fetch the first time per app.
        app.activationPolicy == .regular && !backgroundBundles.contains(app.bundleIdentifier ?? "")
            && matches(app) && !app.isTerminated
    }
}

func running() -> [NSRunningApplication] {
    NSWorkspace.shared.runningApplications.filter { app in
        !app.isTerminated && app.activationPolicy == .regular && !backgroundBundles.contains(app.bundleIdentifier ?? "")
    }
}

let terminatedLock = NSLock()
var terminatedPids = Set<pid_t>()
var terminatedNames = Set<String>()

func noteTerminated(_ app: NSRunningApplication) {
    terminatedLock.lock()
    terminatedPids.insert(app.processIdentifier)
    if let id = app.bundleIdentifier?.lowercased(), !id.isEmpty { terminatedNames.insert(id) }
    if let name = app.localizedName?.lowercased(), !name.isEmpty { terminatedNames.insert(name) }
    if let path = app.bundleURL?.path.lowercased(), !path.isEmpty { terminatedNames.insert(path) }
    terminatedLock.unlock()
}

/// A cached pid or name from before quit. A live process is not terminated, even if the name quit earlier and was relaunched.
func cachedAppIsTerminated(_ pid: pid_t, _ query: String) -> Bool {
    if pid > 0 {
        if let app = NSRunningApplication(processIdentifier: pid) {
            return app.isTerminated
        }
        return true
    }
    let folded = query.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
    terminatedLock.lock()
    let known = terminatedNames.contains(folded) || terminatedNames.contains(query.lowercased())
    terminatedLock.unlock()
    return known
}

/// One identifier per app: its bundle id, else its path (a program without a bundle id keeps the same one from one
/// start to the next), else its process.
func appIdentifier(_ app: NSRunningApplication) -> String {
    if let id = app.bundleIdentifier, !id.isEmpty { return id }
    if let path = app.bundleURL?.path ?? app.executableURL?.path, !path.isEmpty { return path }
    return "pid:\(app.processIdentifier)"
}

func publicApp(_ app: NSRunningApplication) -> [String: Any] {
    [
        "id": appIdentifier(app),
        "displayName": app.localizedName ?? "",
        "path": app.bundleURL?.path ?? "",
        "isRunning": !app.isTerminated,
        "pid": Int(app.processIdentifier),
    ]
}

func match(_ app: NSRunningApplication, _ query: String) -> Bool {
    match(app, query, query.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current))
}

/// `folded` is the query folded once by the caller, not once per running app.
func match(_ app: NSRunningApplication, _ query: String, _ folded: String) -> Bool {
    let values = [appIdentifier(app), app.localizedName ?? "", app.bundleURL?.path ?? ""]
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
    return applicationByShownName(trimmed)
}

/// An installed app by the name the person sees (which follows the system's language), or one that sits a folder
/// deeper, as suites install themselves.
func applicationByShownName(_ query: String) -> URL? {
    let files = FileManager.default
    func fold(_ value: String) -> String {
        let folded = value.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
        return folded.hasSuffix(".app") ? String(folded.dropLast(4)) : folded
    }
    let wanted = fold(query)
    func search(_ folder: String, _ deeper: Bool) -> URL? {
        guard let names = try? files.contentsOfDirectory(atPath: folder) else { return nil }
        for name in names where name.hasSuffix(".app") {
            let path = (folder as NSString).appendingPathComponent(name)
            if fold(name) == wanted || fold(files.displayName(atPath: path)) == wanted { return URL(fileURLWithPath: path) }
        }
        guard deeper else { return nil }
        for name in names where !name.hasSuffix(".app") && !name.hasPrefix(".") {
            if let found = search((folder as NSString).appendingPathComponent(name), false) { return found }
        }
        return nil
    }
    for root in applicationRoots() {
        if let found = search(root, true) { return found }
    }
    return nil
}

/// Which app a name, path or identifier means, without opening it. nil when it means none.
func identifyApp(_ query: String) -> [String: Any]? {
    let folded = query.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
    if let app = alertApp(query) { return describedApp(app, onlyCrashAlerts(app)) }
    if let app = firstRunning(where: { match($0, query, folded) }) { return publicApp(app) }
    guard let url = applicationURL(query)?.standardizedFileURL.resolvingSymlinksInPath(),
          url.pathExtension.lowercased() == "app", let bundle = Bundle(url: url) else { return nil }
    let id = bundle.bundleIdentifier ?? url.path
    if let app = firstRunning(where: { appIdentifier($0) == id }) { return publicApp(app) }
    var name = FileManager.default.displayName(atPath: url.path)
    if name.lowercased().hasSuffix(".app") { name = String(name.dropLast(4)) }
    return ["id": id, "displayName": name, "path": url.path, "isRunning": false]
}

/// An app's own icon as a small PNG in base64, for a host that shows it beside its question; nil when no such app is here.
@MainActor
func appIcon(_ query: String) -> String? {
    guard let path = (firstRunning(where: { match($0, query) })?.bundleURL ?? applicationURL(query))?.path else { return nil }
    let side = 64
    guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
          let context = NSGraphicsContext(bitmapImageRep: bitmap) else { return nil }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    context.imageInterpolation = .high
    NSWorkspace.shared.icon(forFile: path).draw(in: NSRect(x: 0, y: 0, width: side, height: side), from: .zero, operation: .sourceOver, fraction: 1)
    NSGraphicsContext.restoreGraphicsState()
    return bitmap.representation(using: .png, properties: [:])?.base64EncodedString()
}

func resolve(_ query: String, launch: Bool, lockedStamp: String? = nil) throws -> NSRunningApplication {
    let folded = query.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
    // Looked at for every act: what it shows can be another window by now.
    if let app = alertApp(query) {
        guard windowStack().contains(where: { cgOwnerPid($0) == app.processIdentifier && cgSeen($0) }) else { try fail("app_not_running", "There is no alert on the screen any more. Nothing was done.") }
        guard onlyCrashAlerts(app) != nil else { try fail("off_limits", "\"\(app.localizedName ?? query)\" is off limits: only the person works there. Nothing was done.") }
        return app
    }
    if let app = firstRunning(where: { match($0, query, folded) }) { return app }
    guard launch else { try fail("app_not_found", "No running app matches \(query)") }
    guard let url = applicationURL(query) else { try fail("app_not_found", "No app matches \(query)") }
    if systemPromptBundles.contains(Bundle(url: url)?.bundleIdentifier ?? "") { try fail("off_limits", "That program of macOS is off limits. Nothing was done.") }
    let config = NSWorkspace.OpenConfiguration()
    config.activates = false
    config.addsToRecentItems = false
    let box = LaunchBox()
    let deadline = Date().addingTimeInterval(5)
    if let lockedStamp { try requireLogin(true, lockedStamp) }
    NSWorkspace.shared.openApplication(at: url, configuration: config) { app, error in
        box.app = app
        box.error = error
        box.done = true
        box.semaphore.signal()
    }
    waitForCallback(box, deadline)
    if let openError = box.error { try fail("launch_failed", openError.localizedDescription) }
    guard let opened = box.app else { try fail("launch_failed", "\(query) did not launch") }
    trace("launched", "pid=\(opened.processIdentifier)")
    return lockedStamp == nil ? waitUntilReady(opened, query, deadline) : opened
}

// The open callback is delivered on the main queue. A semaphore wait on this
// thread would block that queue, so the main thread pumps the run loop instead.
private func waitForCallback(_ box: LaunchBox, _ deadline: Date) {
    if Thread.isMainThread {
        while !box.done && Date() < deadline {
            spanned(.wait) { _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05)) }
        }
        return
    }
    let remaining = deadline.timeIntervalSinceNow
    if remaining > 0 { _ = box.semaphore.wait(timeout: .now() + remaining) }
}

func waitUntilReady(_ app: NSRunningApplication, _ query: String, _ deadline: Date) -> NSRunningApplication {
    var current = app
    // The first window by notification, rather than a full walk every 200 ms until it exists.
    waitForKeyWindow(current, max(0, deadline.timeIntervalSinceNow))
    while Date() < deadline {
        if let refreshed = firstRunning(where: { $0.processIdentifier == current.processIdentifier || match($0, query) }) {
            current = refreshed
        }
        let built = try? buildTree(current)
        if let built, !isLoading(built) { return current }
        let noted = waitWhileLoading(current.processIdentifier, built, min(0.2, max(0, deadline.timeIntervalSinceNow)))
        trace("readyWait", "noted=\(noted)")
    }
    return current
}

/// Waits until what showed that the app is loading is gone, which the app says itself, or until the next timed look at all of it. An app that fills its window
/// says a lot: only its loading signs are looked at on each word, and the whole list, which alone decides, is read again once none of them is left.
func waitWhileLoading(_ pid: pid_t, _ built: BuiltTree?, _ bound: Double) -> Bool {
    let signs = built.map { zip($0.snapshot["nodes"] as? [[String: Any]] ?? [], $0.elements).filter { loadingNode($0.0) && looksLoading($0.1) }.map(\.1) } ?? []
    // Nothing to listen to: no list yet, or a sign that only the whole list shows.
    guard !signs.isEmpty else { pump(bound); return false }
    let watch = AxWatch(pid)
    defer { watch.stop() }
    for sign in signs.prefix(8) { watch.watch(sign, ["AXUIElementDestroyed", "AXValueChanged", "AXTitleChanged"]) }
    watch.watch(AXUIElementCreateApplication(pid), ["AXWindowCreated", "AXFocusedWindowChanged", "AXLayoutChanged", "AXTitleChanged"])
    var seen = -1
    let from = ProcessInfo.processInfo.systemUptime
    let gone = waitUntil(bound: bound, poll: bound, now: { ProcessInfo.processInfo.systemUptime }, done: {
        // (The first look is for what went between the reading and the listening.)
        if watch.signal.fired == seen { return false }
        seen = watch.signal.fired
        return !signs.contains { elementAlive($0) && looksLoading($0) }
    }, idle: { pump($0) })
    // An app whose signs come and go isn't read without a pause.
    let rest = from + 0.02 - ProcessInfo.processInfo.systemUptime
    if gone && rest > 0 { pump(min(rest, bound)) }
    return gone
}

private final class LaunchBox: @unchecked Sendable {
    var app: NSRunningApplication?
    var error: (any Error)?
    var done = false
    let semaphore = DispatchSemaphore(value: 0)
}

/// Spotlight's finish callback is a main-queue block. Building it outside a MainActor function
/// keeps that block from capturing main-actor state.
final class SpotlightGather: @unchecked Sendable {
    let query = NSMetadataQuery()
    fileprivate let box = LaunchBox()
    private var token: NSObjectProtocol?

    func start() -> Bool {
        let query = self.query
        let box = self.box
        token = NotificationCenter.default.addObserver(
            forName: .NSMetadataQueryDidFinishGathering,
            object: query,
            queue: .main
        ) { _ in
            query.disableUpdates()
            box.done = true
            box.semaphore.signal()
        }
        if !query.start() {
            stop()
            return false
        }
        return true
    }

    func stop() {
        query.stop()
        if let token {
            NotificationCenter.default.removeObserver(token)
            self.token = nil
        }
    }
}

func elementApp(_ app: NSRunningApplication) -> AXUIElement {
    AXUIElementCreateApplication(app.processIdentifier)
}

func isDesktopWindow(_ window: AXUIElement) -> Bool {
    let subrole = axString(window, "AXSubrole")
    if subrole == "AXStandardWindow" || subrole == "AXDialog" || subrole == "AXSystemDialog" || subrole == "AXFloatingWindow" || subrole == "AXSheet" {
        return false
    }
    let title = axString(window, AX.title).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let described = axString(window, "AXRoleDescription").lowercased()
    if title == "desktop" || described.contains("desktop") || subrole == "AXDesktopWindow" { return true }
    return false
}

func focusedWindow(_ app: AXUIElement) -> AXUIElement? {
    let windows = cfChildren(axCopy(app, AX.windows))
    if let raw = axCopy(app, AX.focusedWindow), let window = axElementValue(raw), !isDesktopWindow(window) {
        return window
    }
    if let browser = windows.first(where: { !isDesktopWindow($0) }) { return browser }
    if let raw = axCopy(app, AX.focusedWindow), let window = axElementValue(raw) { return window }
    return windows.first
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    cfChildren(axCopy(element, AX.children))
}

// A modal sheet can be an AX child even while its parent remains AXFocusedWindow.
// Prefer its own window when available. A sheet drawn in the parent's backing
// still needs a distinct identity to invalidate points on the document beneath it.
func activeSheet(_ window: AXUIElement) -> AXUIElement? {
    if roleName(window) == "AXSheet" { return window }
    if let sheet = cfChildren(axCopy(window, "AXSheets")).first { return sheet }
    return children(window).first { roleName($0) == "AXSheet" }
}

func attachedWindow(_ root: AXUIElement) -> AXUIElement? {
    guard let window = focusedWindow(root) else { return nil }
    if let sheet = activeSheet(window), let id = axWindowID(sheet), id != axWindowID(window), axFrame(sheet) != nil { return sheet }
    return window
}

var lastSheet: [pid_t: (element: AXUIElement, token: String)] = [:]
func sheetToken(_ window: AXUIElement, _ pid: pid_t) -> String {
    guard let sheet = activeSheet(window) else {
        lastSheet.removeValue(forKey: pid)
        return ""
    }
    if let old = lastSheet[pid], CFEqual(old.element, sheet) { return old.token }
    let token = UUID().uuidString
    lastSheet[pid] = (sheet, token)
    return token
}

func windowReference(_ element: AXUIElement, _ frame: CGRect, _ wid: CGWindowID) -> [String: Any] {
    let pid = elementPid(element)
    return ["id": Int(wid), "pid": Int(pid), "sheet": sheetToken(element, pid),
            "screenX": Int(frame.minX), "screenY": Int(frame.minY), "width": Int(frame.width), "height": Int(frame.height)]
}

let changedWindowMessage = "The window changed or closed. Look again before acting."

func aimedInput(_ message: [String: Any], _ live: [String: Any]) throws -> [String: Any] {
    guard let observed = message["windowRef"] as? [String: Any] else { return message }
    guard (number(live["id"]) ?? 0) > 0, text(observed["sheet"]) == text(live["sheet"]),
          ["pid", "id", "width", "height"].allSatisfy({ number(observed[$0]) == number(live[$0]) }) else {
        try fail("window_changed", changedWindowMessage)
    }
    var aimed = message
    for (axis, keys) in [("screenX", ["x", "fromX", "toX"]), ("screenY", ["y", "fromY", "toY"])] {
        guard let old = number(observed[axis]), let current = number(live[axis]) else { try fail("window_changed", changedWindowMessage) }
        // A foreground point has already been checked on the screen. Never move it to another place.
        if text(message["cmd"]) == "screen_input" && old != current { try fail("window_changed", changedWindowMessage) }
        for key in keys {
            if let value = number(message[key]) { aimed[key] = current + (value - old) }
        }
    }
    aimed["windowRef"] = live
    return aimed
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
    let folded = cleanAction(name).lowercased()
    switch folded {
    case "axraise", "raise": return "raise"
    case "axpress", "press": return "press"
    case "axshowmenu", "show menu": return "show menu"
    case "axconfirm", "confirm": return "confirm"
    case "axcancel", "cancel": return "cancel"
    case "axincrement", "increment": return "increment"
    case "axdecrement", "decrement": return "decrement"
    case "axshowalternateui", "show alternate ui": return "show alternate ui"
    case "axshowdefaultui", "show default ui": return "show default ui"
    case "axpick", "pick": return "pick"
    case "axscrolltovisible", "scroll to visible": return "scroll to visible"
    case "axzoomwindow", "zoom": return "zoom"
    case "axopen", "open": return "open"
    case "axcopy", "copy": return "copy"
    case "axdelete", "delete": return "delete"
    case "axminimize", "minimize": return "minimize"
    case "axclose", "close": return "close"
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
    case "scroll to visible": return "AXScrollToVisible"
    case "zoom": return "AXZoomWindow"
    case "open": return "AXOpen"
    case "copy": return "AXCopy"
    case "delete": return "AXDelete"
    case "minimize": return "AXMinimize"
    case "close": return "AXClose"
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
    if let value = raw as? NSAttributedString { return value.string }
    return NSNull()
}

func axFontName(in attrs: [NSAttributedString.Key: Any]) -> String {
    if let font = attrs[.font] as? NSFont { return font.fontName }
    for (_, value) in attrs {
        if let font = value as? NSFont { return font.fontName }
        if let dict = value as? [String: Any], let name = dict["AXFontName"] as? String { return name }
        if let dict = value as? NSDictionary, let name = dict["AXFontName"] as? String { return name }
    }
    return ""
}

func emphasis(of name: String) -> (bold: Bool, italic: Bool) {
    let folded = name.lowercased()
    return (folded.contains("bold"), folded.contains("italic") || folded.contains("oblique"))
}

func emphasis(of attrs: [NSAttributedString.Key: Any]) -> (bold: Bool, italic: Bool) {
    let named = emphasis(of: axFontName(in: attrs))
    if named.bold || named.italic { return named }
    if let intent = attrs[NSAttributedString.Key("NSInlinePresentationIntent")] as? NSNumber {
        let bits = intent.intValue
        return (bits & 2 != 0, bits & 1 != 0)
    }
    return (false, false)
}

func asAttributedString(_ raw: CFTypeRef?) -> NSAttributedString? {
    guard let raw else { return nil }
    if let value = raw as? NSAttributedString { return value }
    return nil
}

func parameterizedValue(_ element: AXUIElement, _ name: String, _ parameter: CFTypeRef) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyParameterizedAttributeValue(element, name as CFString, parameter, &value) == .success else { return nil }
    return value
}

func rangeValue(_ range: CFRange) -> AXValue? {
    var copy = range
    return AXValueCreate(.cfRange, &copy)
}

/// Stickies exposes bold as font traits on AXAttributedStringForRange, not as AXAttributedString.
func attributedText(_ element: AXUIElement) -> NSAttributedString? {
    if let direct = asAttributedString(axCopy(element, "AXAttributedString")) { return direct }
    if let value = asAttributedString(axCopy(element, AX.value)) { return value }
    let plain = axString(element, AX.value) as NSString
    let spans: [CFRange]
    if plain.length > 0 {
        spans = [CFRange(location: 0, length: plain.length)]
    } else if let visible = axCopy(element, "AXVisibleCharacterRange"), CFGetTypeID(visible) == AXValueGetTypeID() {
        var range = CFRange()
        if AXValueGetValue(visible as! AXValue, .cfRange, &range), range.length > 0 {
            spans = [range]
        } else {
            spans = []
        }
    } else {
        spans = []
    }
    for span in spans {
        guard let parameter = rangeValue(span) else { continue }
        for name in ["AXAttributedStringForRange", "AXStringForRange"] {
            if let found = asAttributedString(parameterizedValue(element, name, parameter)) { return found }
        }
    }
    return nil
}

/// Rich text (Stickies) becomes markdown. A plain string (TextEdit) stays a Value.
func splitTrailingNewlines(_ piece: String) -> (String, String) {
    var body = piece
    var trailing = ""
    while true {
        if body.hasSuffix("\r\n") {
            body.removeLast(2)
            trailing = "\r\n" + trailing
        } else if body.hasSuffix("\n") || body.hasSuffix("\r") {
            trailing = String(body.removeLast()) + trailing
        } else {
            break
        }
    }
    return (body, trailing)
}

func styledPiece(_ piece: String, _ style: (bold: Bool, italic: Bool)) -> String {
    if !style.bold && !style.italic { return piece }
    let marker = style.bold && style.italic ? "***" : (style.bold ? "**" : "*")
    let (body, trailing) = splitTrailingNewlines(piece)
    if trailing.isEmpty { return marker + body + marker }
    // Stickies keeps the first newline inside the markers and the extra one outside.
    let inside = trailing.hasPrefix("\r\n") ? "\r\n" : String(trailing.prefix(1))
    let outside = String(trailing.dropFirst(inside.count))
    return marker + body + inside + marker + outside
}

/// TextEdit splits a styled run at each newline, so the break sits outside the markers.
func splitStyledAtNewlines(_ piece: String, _ marker: String) -> String {
    var out = ""
    var body = ""
    func flush() {
        if body.isEmpty { return }
        out += marker + body + marker
        body = ""
    }
    var index = piece.startIndex
    while index < piece.endIndex {
        let ch = piece[index]
        if ch == "\r" || ch == "\n" {
            flush()
            let next = piece.index(after: index)
            if ch == "\r", next < piece.endIndex, piece[next] == "\n" {
                out += "\r\n"
                index = piece.index(after: next)
                continue
            }
            out.append(ch)
        } else {
            body.append(ch)
        }
        index = piece.index(after: index)
    }
    flush()
    return out
}

func owningBundleIdentifier(_ element: AXUIElement) -> String {
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success else { return "" }
    return NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? ""
}

func attributedMarkdown(_ element: AXUIElement) -> (text: String, rich: Bool)? {
    guard let attributed = attributedText(element), attributed.length > 0 else { return nil }
    let splitNewlines = owningBundleIdentifier(element) == "com.apple.TextEdit"
    var rich = false
    var out = ""
    attributed.enumerateAttributes(in: NSRange(location: 0, length: attributed.length)) { attrs, range, _ in
        let piece = attributed.attributedSubstring(from: range).string
        let style = emphasis(of: attrs)
        if style.bold || style.italic { rich = true }
        if splitNewlines && (style.bold || style.italic) {
            let marker = style.bold && style.italic ? "***" : (style.bold ? "**" : "*")
            out += splitStyledAtNewlines(piece, marker)
        } else {
            out += styledPiece(piece, style)
        }
    }
    if !rich { return nil }
    return (out, true)
}

func userInputLabel(_ element: AXUIElement) -> String {
    userInputLabel(raw: axCopy(element, "AXUserInputLabels"))
}

func userInputLabel(raw: CFTypeRef?) -> String {
    guard let raw else { return "" }
    if let list = raw as? [String] { return list.first ?? "" }
    if let list = raw as? NSArray, let first = list.firstObject as? String { return first }
    return ""
}

/// Preview's zoom segments answer AXValueDescription when asked directly. The name is absent from AXAttributeNames.
/// `labels` is AXUserInputLabels as the walk's batched read already returned it.
func detailLabel(_ element: AXUIElement, _ inToolbar: Bool, _ labels: String) -> String {
    if !labels.isEmpty || !inToolbar { return labels }
    return axString(element, "AXValueDescription")
}

// Read once: `ProcessInfo.environment` builds a new dictionary on every call, and this was
// asked once per node of every walk.
let axDumpCached = ProcessInfo.processInfo.environment["OPENSKY_DUMP_AX"] == "1"
    || CommandLine.arguments.contains("--dump-ax")

@inline(__always) func axDumpEnabled() -> Bool { axDumpCached }

func dumpAccessibility(_ element: AXUIElement, _ info: AxSnapshot, _ toolbar: Bool) {
    let role = info.role
    let interesting = role == "AXScrollArea" || role == "AXTextArea" || role == "AXTextField" || toolbar
    if !interesting { return }
    fputs("opensky ax \(role) title=\(info.title) desc=\(info.detail) help=\(info.help) sub=\(info.subrole) id=\(info.identifier) labels=\(userInputLabel(element)) value=\(String(describing: info.value).prefix(120))\n", stderr)
    if role == "AXScrollArea" {
        fputs("opensky ax actions \(actions(element).joined(separator: ","))\n", stderr)
    }
    if role == "AXTextArea" || role == "AXTextField" {
        var names: CFArray?
        if AXUIElementCopyAttributeNames(element, &names) == .success, let list = names as? [String] {
            fputs("opensky ax attrs \(list.joined(separator: ","))\n", stderr)
        }
        guard let attributed = attributedText(element) else {
            fputs("opensky ax attributed none\n", stderr)
            return
        }
        attributed.enumerateAttributes(in: NSRange(location: 0, length: attributed.length)) { attrs, range, _ in
            let piece = attributed.attributedSubstring(from: range).string.replacingOccurrences(of: "\n", with: "\\n")
            let fontName = axFontName(in: attrs)
            fputs("opensky ax run \(range.location)+\(range.length) font=\(fontName.isEmpty ? "-" : fontName) \(piece.prefix(80))\n", stderr)
        }
    }
}

/// `urlString(_:)` on values the batched read already has: no more round trips per node.
func urlString(urlRaw: CFTypeRef?, documentRaw: CFTypeRef?) -> String {
    if let value = urlRaw as? String { return value }
    if let value = urlRaw as? URL { return value.absoluteString }
    if let document = documentRaw as? String, !document.isEmpty { return document }
    if let document = documentRaw as? URL { return document.absoluteString }
    return ""
}

func urlString(_ element: AXUIElement) -> String {
    if let value = axCopy(element, AX.url) as? String { return value }
    if let value = axCopy(element, AX.url) as? URL { return value.absoluteString }
    if let document = axCopy(element, "AXDocument") as? String, !document.isEmpty { return document }
    if let document = axCopy(element, "AXDocument") as? URL { return document.absoluteString }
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
    for child in children(element) {
        let role = roleName(child)
        if role == "AXMenuItem" && boolAttr(child, AX.selected) == true { return true }
        if role == "AXMenu" && (boolAttr(child, AX.selected) == true || boolAttr(child, AX.expanded) == true) { return true }
    }
    return false
}

func forgetMenus(_ pid: pid_t) {
    recentMenus.removeAll { $0.pid == pid }
}

struct RecentMenu {
    var pid: pid_t
    var name: String
    var until: Date
}

var recentMenus: [RecentMenu] = []

func rememberMenu(_ element: AXUIElement, _ pid: pid_t) {
    let name = axString(element, AX.title)
    if name.isEmpty { return }
    let now = Date()
    recentMenus.removeAll { $0.until < now }
    recentMenus.append(RecentMenu(pid: pid, name: name, until: now.addingTimeInterval(2)))
}

func menuRemembered(_ element: AXUIElement, _ pid: pid_t) -> Bool {
    let name = axString(element, AX.title)
    let now = Date()
    return recentMenus.contains { $0.until >= now && $0.pid == pid && $0.name == name }
}

func waitForMenu(_ element: AXUIElement) {
    let deadline = Date().addingTimeInterval(0.45)
    while Date() < deadline {
        if menuOpen(element) { return }
        pump(0.03)
    }
}

struct AxSnapshot {
    var role = ""
    var title = ""
    var detail = ""
    var help = ""
    var identifier = ""
    var url = ""
    var value: Any = NSNull()
    var frame: CGRect?
    var enabled: Bool?
    var expanded: Bool?
    var selected: Bool?
    var disclosed: Bool?
    var subrole = ""
    var orientation = ""
    var children: [AXUIElement] = []
    var roleDescription = ""
    var inputLabels = ""
}

let batchedAttributes = [
    AX.role, AX.title, AX.description, AX.value, AX.help, AX.identifier, AX.url,
    AX.position, AX.size, AX.enabled, AX.expanded, AX.selected, "AXDisclosed", AX.children,
    "AXSubrole", AX.orientation,
    // Read in the same call rather than as two more round trips per node.
    "AXRoleDescription", "AXUserInputLabels", "AXDocument",
]

func cfBool(_ raw: CFTypeRef?) -> Bool? {
    guard let raw else { return nil }
    if let value = raw as? Bool { return value }
    if let value = raw as? NSNumber { return value.boolValue }
    return nil
}

func cfChildren(_ raw: CFTypeRef?) -> [AXUIElement] {
    guard let raw else { return [] }
    if CFGetTypeID(raw) != CFArrayGetTypeID() { return [] }
    let array = unsafeBitCast(raw, to: CFArray.self)
    let count = CFArrayGetCount(array)
    if count <= 0 { return [] }
    var elements: [AXUIElement] = []
    elements.reserveCapacity(count)
    let elementType = AXUIElementGetTypeID()
    for index in 0..<count {
        guard let pointer = CFArrayGetValueAtIndex(array, index) else { continue }
        let value = Unmanaged<CFTypeRef>.fromOpaque(pointer).takeUnretainedValue()
        if CFGetTypeID(value) != elementType { continue }
        elements.append(unsafeBitCast(value, to: AXUIElement.self))
    }
    return elements
}

func cfFrame(_ position: CFTypeRef?, _ size: CFTypeRef?) -> CGRect? {
    guard let position, let size else { return nil }
    var point = CGPoint.zero
    var box = CGSize.zero
    guard
        AXValueGetValue(position as! AXValue, .cgPoint, &point),
        AXValueGetValue(size as! AXValue, .cgSize, &box)
    else { return nil }
    return CGRect(origin: point, size: box)
}

func readSnapshot(_ element: AXUIElement) -> AxSnapshot {
    var values: CFArray?
    let names = batchedAttributes as CFArray
    _ = AXUIElementCopyMultipleAttributeValues(element, names, AXCopyMultipleAttributeOptions(rawValue: 0), &values)
    let array = values.map { $0 as NSArray }
    func item(_ index: Int) -> CFTypeRef? {
        guard let array, index < array.count else { return nil }
        let raw = array[index]
        if raw is NSNull { return nil }
        return raw as CFTypeRef
    }
    if array == nil {
        return AxSnapshot(
            role: roleName(element),
            title: axString(element, AX.title),
            detail: axString(element, AX.description),
            help: axString(element, AX.help),
            identifier: axString(element, AX.identifier),
            url: urlString(element),
            value: displayValue(element),
            frame: axFrame(element),
            enabled: boolAttr(element, AX.enabled),
            expanded: boolAttr(element, AX.expanded),
            selected: boolAttr(element, AX.selected),
            disclosed: boolAttr(element, "AXDisclosed"),
            subrole: axString(element, "AXSubrole"),
            orientation: axString(element, AX.orientation),
            children: children(element),
            roleDescription: axString(element, "AXRoleDescription"),
            inputLabels: userInputLabel(element)
        )
    }
    let valueRaw = item(3)
    let value: Any
    if let text = valueRaw as? String { value = text }
    else if let number = valueRaw as? NSNumber { value = number.stringValue }
    else if let text = valueRaw as? NSAttributedString { value = text.string }
    else { value = NSNull() }
    let urlRaw = item(6)
    let url: String
    if let text = urlRaw as? String, !text.isEmpty { url = text }
    else if let link = urlRaw as? URL { url = link.absoluteString }
    else { url = urlString(urlRaw: urlRaw, documentRaw: item(18)) }
    return AxSnapshot(
        role: item(0) as? String ?? "",
        title: item(1) as? String ?? "",
        detail: item(2) as? String ?? "",
        help: item(4) as? String ?? "",
        identifier: item(5) as? String ?? "",
        url: url,
        value: value,
        frame: cfFrame(item(7), item(8)),
        enabled: cfBool(item(9)),
        expanded: cfBool(item(10)),
        selected: cfBool(item(11)),
        disclosed: cfBool(item(12)),
        subrole: item(14) as? String ?? "",
        orientation: item(15) as? String ?? "",
        children: cfChildren(item(13)),
        roleDescription: item(16) as? String ?? "",
        inputLabels: userInputLabel(raw: item(17))
    )
}

func wantsActions(_ role: String) -> Bool {
    switch role {
    case "AXButton", "AXMenuItem", "AXMenuBarItem", "AXTextField", "AXTextArea", "AXCheckBox",
         "AXPopUpButton", "AXRadioButton", "AXSlider", "AXComboBox", "AXSearchField", "AXMenu",
         "AXIncrementor", "AXColorWell", "AXScrollArea":
        return true
    default:
        return false
    }
}

func isChromeElement(_ element: AXUIElement) -> Bool {
    let subrole = axString(element, "AXSubrole")
    let role = roleName(element)
    let chrome: Set<String> = ["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"]
    return chrome.contains(subrole) || chrome.contains(role)
}

/// Keep accessibility order. A toolbar moves to sit immediately before the window buttons.
func orderedSiblings(_ kids: [AXUIElement]) -> [AXUIElement] {
    guard let firstChrome = kids.firstIndex(where: isChromeElement) else { return kids }
    var before: [AXUIElement] = []
    var chrome: [AXUIElement] = []
    var after: [AXUIElement] = []
    var toolbars: [AXUIElement] = []
    for (offset, element) in kids.enumerated() {
        if roleName(element) == "AXToolbar" {
            toolbars.append(element)
            continue
        }
        if isChromeElement(element) {
            chrome.append(element)
            continue
        }
        if offset < firstChrome { before.append(element) }
        else { after.append(element) }
    }
    return before + toolbars + chrome + after
}

func onScreen(_ frame: CGRect?, _ window: CGRect) -> Bool {
    guard let frame, frame.width > 0, frame.height > 0 else { return true }
    return frame.intersects(window.insetBy(dx: -8, dy: -8))
}

struct BuiltTree {
    var snapshot: [String: Any]
    var elements: [AXUIElement]
    var window: CGRect
    var pid: pid_t
    var windowElement: AXUIElement
}

/// When each process was asked to show its web pages to accessibility.
var webAskedAt: [pid_t: TimeInterval] = [:]
/// Chrome opens its pages two seconds after the last request, so a request with every read would put that off for good.
let webAskAgain: TimeInterval = 30
let webOpensWithin: TimeInterval = 3.5

func enableWebAccessibility(_ root: AXUIElement) {
    let pid = elementPid(root)
    let now = ProcessInfo.processInfo.systemUptime
    if let asked = webAskedAt[pid], now - asked < webAskAgain { return }
    webAskedAt[pid] = now
    _ = AXUIElementSetAttributeValue(root, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)
}

func looksLikeBrowser(_ app: NSRunningApplication) -> Bool {
    let id = (app.bundleIdentifier ?? "").lowercased()
    let name = (app.localizedName ?? "").lowercased()
    if name == "safari" || name.contains("chrome") || name.contains("firefox") || name.contains("edge") { return true }
    // An app whose window is a web page, such as an editor built on Electron.
    if let bundle = app.bundleURL, FileManager.default.fileExists(atPath: bundle.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path) { return true }
    return ["safari", "chrome", "webkit", "firefox", "edge", "brave", "opera"].contains { id.contains($0) }
}

func hasWebArea(_ element: AXUIElement, _ depth: Int) -> Bool {
    if depth > 14 { return false }
    if roleName(element) == "AXWebArea" { return true }
    for child in children(element).prefix(40) {
        if hasWebArea(child, depth + 1) { return true }
    }
    return false
}

func webTreeEmpty(_ nodes: [[String: Any]]) -> Bool {
    var sawWeb = false
    var sawText = false
    for node in nodes {
        let role = text(node["role"]) ?? ""
        if role == "AXWebArea" { sawWeb = true }
        if role == "AXStaticText" || role == "AXHeading" {
            let name = text(node["name"]) ?? ""
            let value = node["value"] as? String ?? ""
            if !name.isEmpty || !value.isEmpty { sawText = true }
        }
    }
    return sawWeb && !sawText
}

/// Waits for a page in the window, looked for every 120 ms as before, and at once when one says that it has loaded. One that was there without a word in it gets
/// 200 ms more, or until it says so and has some.
func waitForPage(_ root: AXUIElement, _ pid: pid_t, _ bound: Double, empty: Bool) {
    let watch = AxWatch(pid)
    defer { watch.stop() }
    watch.watch(root, ["AXLoadComplete"])
    let clock = { ProcessInfo.processInfo.systemUptime }
    let from = clock()
    var looks = 0
    let there = waitUntil(bound: bound, poll: 0.12, now: clock, done: { looks += 1; return focusedWindow(root).map { hasWebArea($0, 0) } ?? false }, idle: { pump($0) })
    let found = Int((clock() - from) * 1000)
    var noted = false
    if empty {
        var seen = -1
        noted = waitUntil(bound: 0.2, poll: 0.2, now: clock, done: {
            if watch.signal.fired == seen { return false }
            seen = watch.signal.fired
            return seen > 0 && (focusedWindow(root).map { pageHasWords($0, 0) } ?? false)
        }, idle: { pump($0) })
    }
    trace("pageWait", "there=\(there) looks=\(looks) ms=\(found) empty=\(empty) noted=\(noted) notes=\(watch.signal.fired)")
}

func pageHasWords(_ element: AXUIElement, _ depth: Int, inPage: Bool = false) -> Bool {
    if depth > 20 { return false }
    let role = roleName(element), page = inPage || role == "AXWebArea"
    if page, role == "AXStaticText" || role == "AXHeading",
       !axString(element, AX.title).isEmpty || (axCopy(element, AX.value) as? String)?.isEmpty == false { return true }
    return children(element).prefix(40).contains { pageHasWords($0, depth + 1, inPage: page) }
}

func shouldRetryWeb(_ nodes: [[String: Any]], _ app: NSRunningApplication) -> Bool {
    if webTreeEmpty(nodes) { return true }
    let sawWeb = nodes.contains { (text($0["role"]) ?? "") == "AXWebArea" }
    return looksLikeBrowser(app) && !sawWeb
}

var buildTreeDepth = 0

/// Times the outermost walk (inclusive of its accessibility calls and any web retry) for the
/// request timing and the `treeWalk` trace line.
func buildTree(_ app: NSRunningApplication, _ allowRetry: Bool = true) throws -> BuiltTree {
    buildTreeDepth += 1
    let started = spanNowNs()
    var nodeCount = -1
    defer {
        buildTreeDepth -= 1
        if buildTreeDepth == 0 {
            let spent = spanNowNs() - started
            walkNs &+= spent
            walkCount += 1
            if nodeCount >= 0 { walkNodes += nodeCount }
            if traceCachedOn { trace("treeWalk", "ms=\(spanMs(spent)) nodes=\(nodeCount) pid=\(app.processIdentifier)") }
        }
    }
    let built = try buildTreeBody(app, allowRetry)
    nodeCount = built.elements.count
    return built
}

func buildTreeBody(_ app: NSRunningApplication, _ allowRetry: Bool = true) throws -> BuiltTree {
    let root = elementApp(app)
    enableWebAccessibility(root)
    guard let window = attachedWindow(root), let frame = axFrame(window) else {
        try fail("no_window", "No key window for \(app.localizedName ?? queryName(app))")
    }
    let reference = windowReference(window, frame, axWindowID(window) ?? 0)
    var nodes: [[String: Any]] = []
    var elements: [AXUIElement] = []
    let deadline = Date().addingTimeInterval(treeBudgetSeconds)
    func add(_ element: AXUIElement, _ info: AxSnapshot, _ depth: Int, _ parent: Int?, _ inToolbar: Bool = false) -> Int {
        let rect = info.frame ?? frame
        let index = nodes.count
        elements.append(element)
        var nodeStates: [String] = []
        if info.enabled == false { nodeStates.append("disabled") }
        if info.expanded == true { nodeStates.append("expanded") }
        if info.selected == true { nodeStates.append("selected") }
        if info.role == "AXRow" || info.role == "AXCell" || info.role == "AXRadioButton" || info.role == "AXCheckBox" {
            nodeStates.append("selectable")
        }
        let nodeActions = wantsActions(info.role) ? actions(element) : []
        if info.role == "AXTextArea" || info.role == "AXTextField" || info.role == "AXSearchField" || info.role == "AXComboBox" {
            var settable = DarwinBoolean(false)
            if AXUIElementIsAttributeSettable(element, AX.value as CFString, &settable) == .success && settable.boolValue {
                nodeStates.append("settable")
            }
        }
        // What is in a password field is never read, not even as dots.
        let secure = info.subrole == secureFieldSubrole
        var storedValue = secure ? NSNull() : info.value
        var rich = false
        if info.role == "AXTextArea" {
            if let markdown = attributedMarkdown(element) {
                storedValue = markdown.text
                rich = markdown.rich
            }
        }
        nodes.append([
            "index": index,
            "role": info.role,
            "name": info.title,
            "description": info.detail,
            "help": info.help,
            "identifier": info.identifier,
            "subrole": info.subrole,
            "roleDescription": info.roleDescription,
            "orientation": info.orientation,
            "url": info.url,
            "value": storedValue,
            "rich": rich,
            "details": detailLabel(element, inToolbar, info.inputLabels),
            "bounds": [
                "x": Int(rect.minX - frame.minX),
                "y": Int(rect.minY - frame.minY),
                "width": Int(rect.width),
                "height": Int(rect.height),
            ],
            "actions": nodeActions,
            "states": nodeStates,
            "depth": depth,
            "parentIndex": parent as Any,
        ])
        if axDumpEnabled() { dumpAccessibility(element, info, inToolbar || info.role == "AXToolbar") }
        return index
    }
    // What a web page holds is read last: a long page must not take the room of the browser's own tabs, buttons and menus.
    var pages: [(AxSnapshot, Int, Int, Bool)] = []
    func walk(_ element: AXUIElement, _ depth: Int, _ parent: Int?, _ inWeb: Bool, _ inToolbar: Bool = false) {
        if nodes.count >= maxNodes || Date() >= deadline { return }
        let info = readSnapshot(element)
        let web = inWeb || info.role == "AXWebArea"
        let listLike = info.role == "AXRow" || info.role == "AXCell" || info.role == "AXOutlineRow"
        // Off-screen web content stays in the tree. Lists outside the page still keep on-screen rows.
        if depth > 0 && listLike && !web && !onScreen(info.frame, frame) { return }
        let index = add(element, info, depth, parent, inToolbar || info.role == "AXToolbar")
        if info.role == "AXLink" && (!info.title.isEmpty || !info.detail.isEmpty) { return }
        if info.role == "AXWebArea" && !inWeb { pages.append((info, depth, index, inToolbar)); return }
        below(info, depth, index, web, inToolbar)
    }
    func below(_ info: AxSnapshot, _ depth: Int, _ index: Int, _ web: Bool, _ inToolbar: Bool) {
        let collapsed = info.disclosed == false || (info.role == "AXRow" && info.expanded == false)
        let kids = info.children
        let hugeList = kids.count > rowCap && (
            info.role == "AXOutline" || info.role == "AXTable" || info.role == "AXList"
        )
        if hugeList {
            var seen = 0
            var looked = 0
            for child in kids {
                if seen >= rowCap || looked >= 400 || nodes.count >= maxNodes || Date() >= deadline { break }
                looked += 1
                let childFrame = axFrame(child)
                if !web && !onScreen(childFrame, frame) { continue }
                seen += 1
                walk(child, depth + 1, index, web, inToolbar || info.role == "AXToolbar")
            }
            return
        }
        let ordered = depth < 3 ? orderedSiblings(kids) : kids
        var rows = 0
        var links = 0
        for child in ordered {
            if nodes.count >= maxNodes || Date() >= deadline { return }
            let childRole = roleName(child)
            if collapsed && (childRole == "AXRow" || childRole == "AXOutlineRow") { continue }
            if childRole == "AXLink" {
                links += 1
                if links > 12 { continue }
            }
            if childRole == "AXRow" || childRole == "AXOutlineRow" {
                rows += 1
                if rows > rowCap && !web { continue }
                if !web && !onScreen(axFrame(child), frame) { continue }
            }
            walk(child, depth + 1, index, web, inToolbar || info.role == "AXToolbar")
        }
    }
    walk(window, 0, nil, false)
    if let rawMenu = axCopy(root, AX.menuBar), let bar = axElementValue(rawMenu), nodes.count < maxNodes {
        let barIndex = add(bar, readSnapshot(bar), 0, nil)
        func walkOpen(_ element: AXUIElement, _ depth: Int, _ parent: Int, _ cap: Int) {
            if nodes.count >= cap { return }
            let info = readSnapshot(element)
            let index = add(element, info, depth, parent)
            if info.role != "AXMenu" && !menuOpen(element) && !menuRemembered(element, app.processIdentifier) { return }
            for child in info.children {
                walkOpen(child, depth + 1, index, cap)
            }
        }
        for item in children(bar) where roleName(item) == "AXMenuBarItem" {
            if nodes.count >= maxNodes { break }
            if axString(item, AX.title) == "Apple" { continue }
            let itemIndex = add(item, readSnapshot(item), 1, barIndex)
            let open = menuOpen(item) || menuRemembered(item, app.processIdentifier)
            if !open { continue }
            let openCap = min(nodes.count + 200, maxNodes)
            for child in children(item) {
                walkOpen(child, 2, itemIndex, openCap)
            }
        }
    }
    for (info, depth, index, inToolbar) in pages { below(info, depth, index, true, inToolbar) }
    var focusedIndex: Any = NSNull()
    var selected = ""
    if let rawFocused = axCopy(root, AX.focusedUIElement), var focusedElement = axElementValue(rawFocused) {
        selected = selectionText(focusedElement)
        var original = true
        var guardCount = 0
        while guardCount < 12 {
            let inTree = elements.firstIndex(where: { CFEqual($0 as CFTypeRef, focusedElement as CFTypeRef) })
            let marked = boolAttr(focusedElement, "AXFocused") == true
            let editable = original && isTextEntry(focusedElement) && valueIsSettable(focusedElement)
            if let inTree {
                if marked || editable { focusedIndex = inTree }
                break
            }
            guard let parentRaw = axCopy(focusedElement, AX.parent), let parent = axElementValue(parentRaw) else { break }
            focusedElement = parent
            original = false
            guardCount += 1
        }
    }
    if selected.isEmpty { selected = selectionText(window) }
    let snapshot: [String: Any] = [
        "app": appIdentifier(app),
        "appName": app.localizedName ?? "",
        "windowTitle": axString(window, AX.title),
        "windowRef": reference,
        "pid": Int(app.processIdentifier),
        "focusedIndex": focusedIndex,
        "selectedText": selected,
        "minimized": minimizedFlag(window),
        "parked": windowIsParked(window),
        "hidden": app.isHidden,
        "frontmost": app.isActive,
        "main": boolAttr(window, "AXMain") == true,
        "window": [
            "screenX": Int(frame.minX),
            "screenY": Int(frame.minY),
            "width": Int(frame.width),
            "height": Int(frame.height),
        ],
        "nodes": nodes,
    ]
    if allowRetry && shouldRetryWeb(nodes, app) {
        let asked = webAskedAt[app.processIdentifier] ?? 0
        let opening = asked + webOpensWithin - ProcessInfo.processInfo.systemUptime
        waitForPage(root, app.processIdentifier, max(0.6, opening), empty: webTreeEmpty(nodes))
        return try buildTree(app, false)
    }
    return BuiltTree(snapshot: snapshot, elements: elements, window: frame, pid: app.processIdentifier, windowElement: window)
}

func queryName(_ app: NSRunningApplication) -> String {
    app.localizedName ?? app.bundleIdentifier ?? "app"
}

struct PublishedElement {
    var element: AXUIElement
    var role: String
    var name: String
    var identifier: String
    var subrole: String
}

var publishedByPid: [pid_t: [PublishedElement]] = [:]
/// The window each published read walked, to tell whether that read still describes the key window.
var publishedWindowByPid: [pid_t: AXUIElement] = [:]

func publishTree(_ tree: BuiltTree) {
    let nodes = tree.snapshot["nodes"] as? [[String: Any]] ?? []
    var items: [PublishedElement] = []
    for (index, element) in tree.elements.enumerated() {
        let node = index < nodes.count ? nodes[index] : [:]
        items.append(PublishedElement(
            element: element,
            role: text(node["role"]) ?? roleName(element),
            name: text(node["name"]) ?? "",
            identifier: text(node["identifier"]) ?? "",
            subrole: text(node["subrole"]) ?? ""
        ))
    }
    publishedByPid[tree.pid] = items
    publishedWindowByPid[tree.pid] = tree.windowElement
}

func elementAlive(_ element: AXUIElement) -> Bool {
    liveRole(element) != nil
}

/// The element's role in one accessibility call, or nil when the element is gone.
func liveRole(_ element: AXUIElement) -> String? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, AX.role as CFString, &value) == .success, let value else { return nil }
    return value as? String ?? ""
}

enum IndexResolution<E> {
    case found(E)
    /// The read's element is gone.
    case changed
    /// The index is in neither the read nor a fresh walk.
    case missing
}

/// The element an action's index names. The index comes from the last read, so that read's own
/// reference is used while it is alive with the same role. Once it is gone the window changed: another
/// control of the same role and name, as the Delete of another row, may not be the one that was
/// meant, so nothing is acted on. Without a read for the index, a fresh walk's own index is used.
/// Generic over the element so the self-test can run it on fakes.
func resolveIndexed<E, P>(
    _ index: Int,
    published: [P]?,
    reference: (P) -> E,
    role: (P) -> String,
    liveRole: (E) -> String?,
    walk: () throws -> [E]
) rethrows -> IndexResolution<E> {
    if let published, index >= 0, index < published.count {
        let item = published[index]
        if let live = liveRole(reference(item)), live == role(item) {
            return .found(reference(item))
        }
        return .changed
    }
    let fresh = try walk()
    return index >= 0 && index < fresh.count ? .found(fresh[index]) : .missing
}

/// What an action needs from the target app: its key window, and the full walk only when
/// something has to search the window (a stale index, a point click, a different window).
final class ActionTree {
    let app: NSRunningApplication
    var pid: pid_t { app.processIdentifier }
    private var built: BuiltTree?
    private var key: (element: AXUIElement, frame: CGRect)?
    private var bound: WindowAddress?

    init(_ app: NSRunningApplication) { self.app = app }

    /// The key window is read first, so an app without one fails with no_window before
    /// anything is done, as it did when every action began with a walk.
    static func forAction(_ app: NSRunningApplication) throws -> ActionTree {
        let tree = ActionTree(app)
        _ = try tree.keyWindow()
        return tree
    }

    /// The full walk, done at most once per action.
    func full() throws -> BuiltTree {
        if let built { return built }
        let tree = try buildTree(app)
        if let bound, !CFEqual(bound.element, tree.windowElement) || bound.frame != tree.window {
            try fail("window_changed", changedWindowMessage)
        }
        built = tree
        key = (tree.windowElement, tree.window)
        return tree
    }

    /// The key window and its frame. no_window as the walk gives it, so an action on an app
    /// without a window still fails the same way.
    func keyWindow() throws -> (element: AXUIElement, frame: CGRect) {
        if let key { return key }
        guard let window = attachedWindow(elementApp(app)), let frame = axFrame(window) else {
            try fail("no_window", "No key window for \(app.localizedName ?? queryName(app))")
        }
        key = (window, frame)
        return (window, frame)
    }

    var window: CGRect { get throws { try keyWindow().frame } }

    func bindPointer(_ message: [String: Any]) throws -> [String: Any] {
        guard let window = attachedWindow(elementApp(app)), let address = WindowAddress(pid, window),
              !minimizedFlag(window), !app.isTerminated else { try fail("window_changed", changedWindowMessage) }
        if message["elementIndex"] != nil, let read = publishedWindowByPid[pid], !CFEqual(read, window) {
            try fail("window_changed", changedWindowMessage)
        }
        let aimed = try aimedInput(message, windowReference(window, address.frame, address.wid))
        if let sheet = activeSheet(window), !CFEqual(window, sheet) {
            guard let bounds = axFrame(sheet) else { try fail("window_changed", changedWindowMessage) }
            for (x, y) in [("x", "y"), ("fromX", "fromY"), ("toX", "toY")] {
                if let px = number(aimed[x]), let py = number(aimed[y]), !bounds.contains(CGPoint(x: px, y: py)) {
                    try fail("window_changed", changedWindowMessage)
                }
            }
        }
        key = (window, address.frame)
        bound = address
        return aimed
    }

    func pointerAddress() throws -> WindowAddress {
        guard let bound else { try fail("window_changed", changedWindowMessage) }
        return bound
    }

    // Reuse the page already found during hit testing. An observation never walks
    // the whole tree just to find a page title.
    func observedPage() -> AXUIElement? {
        if let built, let nodes = built.snapshot["nodes"] as? [[String: Any]],
           let index = nodes.firstIndex(where: { text($0["role"]) == "AXWebArea" }), index < built.elements.count {
            return built.elements[index]
        }
        guard let read = publishedWindowByPid[pid], let bound, CFEqual(read, bound.element) else { return nil }
        return publishedByPid[pid]?.first { $0.role == "AXWebArea" }?.element
    }

    /// The last read's elements, only when that read walked the window that is key now.
    /// A search over the whole window (a keypad, the scroll area under a point) may use them
    /// instead of a walk; per-element liveness alone could not see an element added since.
    func publishedForKeyWindow() throws -> [PublishedElement]? {
        guard let published = publishedByPid[pid], let readWindow = publishedWindowByPid[pid] else { return nil }
        if built != nil { return nil }
        let window = try keyWindow().element
        return CFEqual(window, readWindow) ? published : nil
    }

    /// The window's elements of one role: the last read's when it is of this window, else a walk.
    func elements(role wanted: String) throws -> [AXUIElement] {
        if let published = try publishedForKeyWindow() {
            return published.filter { $0.role == wanted }.map(\.element)
        }
        return try full().elements.filter { roleName($0) == wanted }
    }
}

func elementAt(_ tree: ActionTree, _ index: Int) throws -> AXUIElement {
    let found = try resolveIndexed(
        index,
        published: publishedByPid[tree.pid],
        reference: { $0.element },
        role: { $0.role },
        liveRole: liveRole,
        walk: { try tree.full().elements }
    )
    switch found {
    case .found(let element):
        return element
    case .changed:
        try fail("element_not_found", "Element \(index) is no longer in the window: it changed since the last read. Read the app's state again.")
    case .missing:
        try fail("element_not_found", "No element_index \(index)")
    }
}

func source() -> CGEventSource? {
    CGEventSource(stateID: .hidSystemState)
}

// Keep the background button-down, drag and button-up together in a
// private event state table, independent of the person's hardware state.
private let attachedMouse = CGEventSource(stateID: .privateState)

// An inactive AppKit window can briefly be the destination of keyboard
// events when it gets a mouse-down, even though its app stays behind.
// Measure a pause from the last keyboard event, independent of mouse
// activity. No key contents. Foreground input has its own longer rule.
let backgroundTypingGap = 0.30
private var lastBackgroundPress: TimeInterval?
func typingPauseMs(_ pid: pid_t) -> Int {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier != pid else { return 0 }
    let since = [CGEventType.keyDown, .keyUp, .flagsChanged].map {
        CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0)
    }.min() ?? .infinity
    // A word boundary can fit one press, but another one late in the same
    // pause can coincide with the next word. Let fresh typing start a new
    // gap. After a full quiet period ordinary clicks can run back to back.
    let used = lastBackgroundPress.map { ProcessInfo.processInfo.systemUptime - $0 <= since } ?? false
    let required = used ? personQuietSeconds : backgroundTypingGap
    return Int(ceil(max(0, required - since) * 1000))
}

func beforeMouseDown(_ address: WindowAddress) throws {
    try address.checkBeforePress()
    let ms = typingPauseMs(address.pid)
    if ms > 0 { throw DriverError(code: "person_active", message: "The person is typing in another window.", typing: (address.pid, ms)) }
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

/// When this helper last posted input of any kind, so that its own events are never taken for the person's.
var lastOwnInput = -1.0
func noteOwnInput() { lastOwnInput = ProcessInfo.processInfo.systemUptime }

typealias SetWindowLocationFn = @convention(c) (CGEvent, CGPoint) -> Void
let setWindowLocation = dlsym(dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW), "CGEventSetWindowLocation").map { unsafeBitCast($0, to: SetWindowLocationFn.self) }

/// Resolve once before the press. Even if the press opens a sheet or focuses a
/// different window, every drag step and the corresponding up keep this address.
struct WindowAddress {
    let pid: pid_t
    let element: AXUIElement
    let wid: CGWindowID
    let frame: CGRect
    let eventFrame: CGRect
    let sheet: String

    init?(_ pid: pid_t, _ element: AXUIElement) {
        guard elementPid(element) == pid, let wid = axWindowID(element), let frame = axFrame(element),
              let record = cgWindowRecord(wid), let bounds = cgBounds(record[kCGWindowBounds as String]),
              (record[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid else { return nil }
        self.pid = pid
        self.element = element
        self.wid = wid
        self.frame = frame
        self.eventFrame = bounds
        self.sheet = sheetToken(element, pid)
    }

    func checkBeforePress() throws {
        guard let current = attachedWindow(AXUIElementCreateApplication(pid)), CFEqual(current, element),
              axWindowID(current) == wid, axFrame(current) == frame, sheetToken(current, pid) == sheet, !minimizedFlag(current) else {
            try fail("window_changed", changedWindowMessage)
        }
    }
}

func pointerTarget(_ message: [String: Any]) throws -> (NSRunningApplication, ActionTree, [String: Any]) {
    guard let app = try? resolve(text(message["query"]) ?? "", launch: message["windowRef"] == nil) else {
        try fail("window_changed", changedWindowMessage)
    }
    try leaveAppToPerson(app)
    let tree = ActionTree(app)
    return (app, tree, try tree.bindPointer(message))
}

func addressToWindow(_ event: CGEvent, _ address: WindowAddress) {
    let wid = address.wid, frame = address.eventFrame
    // Where NSEvent takes its windowNumber from; it has no name in the headers.
    if let number = CGEventField(rawValue: 51) { event.setIntegerValueField(number, value: Int64(wid)) }
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(wid))
    event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(wid))
    if let setWindowLocation {
        setWindowLocation(event, CGPoint(x: event.location.x - frame.minX, y: event.location.y - frame.minY))
    }
    trace("address", "type=\(event.type.rawValue) wid=\(wid) at=\(event.location) nsWindow=\(NSEvent(cgEvent: event)?.windowNumber ?? -1)")
}

func post(_ event: CGEvent?, _ address: WindowAddress) {
    guard let event else { return }
    addressToWindow(event, address)
    event.postToPid(address.pid)
    noteOwnInput()
}

func appIsFrontmost(_ app: NSRunningApplication) -> Bool {
    NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
}

func elementPid(_ element: AXUIElement) -> pid_t {
    var pid: pid_t = 0
    AXUIElementGetPid(element, &pid)
    return pid
}

func focusedBelongsToApp(_ app: NSRunningApplication) -> AXUIElement? {
    guard let focused = axElement(elementApp(app), AX.focusedUIElement) else { return nil }
    if elementPid(focused) != app.processIdentifier { return nil }
    return focused
}

func mayPostKeyEvents(_ app: NSRunningApplication) -> Bool {
    appIsFrontmost(app) && focusedBelongsToApp(app) != nil
}

func postKeyEvent(_ event: CGEvent?, _ pid: pid_t) {
    guard let event, pid > 0 else { return }
    event.postToPid(pid)
    noteOwnInput()
    keyedPids.insert(pid)
}

func postKey(_ code: CGKeyCode, _ down: Bool, _ flags: CGEventFlags, _ app: NSRunningApplication) throws {
    guard mayPostKeyEvents(app) else {
        try fail("no_focused_element", "Refusing to send keys to a background app")
    }
    let event = CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: down)
    event?.flags = flags
    postKeyEvent(event, app.processIdentifier)
}

func postUnicode(_ text: String, _ app: NSRunningApplication) throws {
    guard mayPostKeyEvents(app) else {
        try fail("no_focused_element", "Refusing to send keys to a background app")
    }
    let pid = app.processIdentifier
    let downs = CGEvent(keyboardEventSource: source(), virtualKey: 0, keyDown: true)
    var units = Array(text.utf16)
    downs?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
    postKeyEvent(downs, pid)
    let ups = CGEvent(keyboardEventSource: source(), virtualKey: 0, keyDown: false)
    ups?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
    postKeyEvent(ups, pid)
}

/// `clicks`: which click of a row it is, 2 for the second of a double click.
func mouse(_ kind: CGEventType, _ point: CGPoint, _ button: CGMouseButton, _ address: WindowAddress, clicks: Int = 1) {
    let mouseSource = actBehind?.pid == address.pid ? attachedMouse : source()
    if actBehind?.pid == address.pid && (kind == .leftMouseDown || kind == .rightMouseDown || kind == .otherMouseDown) {
        lastBackgroundPress = ProcessInfo.processInfo.systemUptime
    }
    let event = CGEvent(mouseEventSource: mouseSource, mouseType: kind, mouseCursorPosition: point, mouseButton: button)
    event?.location = point
    event?.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
    post(event, address)
}

func pump(_ seconds: Double) {
    if seconds <= 0 { return }
    if Thread.isMainThread {
        spanned(.wait) { _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(seconds)) }
        pill.hearThePerson()
    } else {
        usleep(useconds_t(min(seconds, 2) * 1_000_000))
    }
}

/// The acts whose call was stopped, by request id. They are noted as the line comes in, off the main thread, which a held key or a long
/// text keeps busy for seconds.
final class StoppedActs {
    private let lock = NSLock()
    private var ids = Set<Int>()
    /// The request that is being carried out, and whose it is where it works with the person's own mouse and keyboard: the number of the sign that names them
    /// (src/pill.mjs). Main thread.
    var current: Int?
    var owner: Int?
    /// The last owner whose sign the person pressed Stop on: nothing more is done or shown for that one. Another session's act in an app of its own goes on.
    var stoppedOwner = 0

    func note(_ line: String) {
        guard line.contains("\"stop_act\""), let data = line.data(using: .utf8),
              let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any], message["cmd"] as? String == "stop_act" else { return }
        lock.lock()
        ids.formUnion((message["acts"] as? [Any] ?? []).compactMap { ($0 as? NSNumber)?.intValue })
        lock.unlock()
    }
    func forget(_ over: [Int]) {
        lock.lock()
        ids.subtract(over)
        lock.unlock()
    }
    func begin(_ id: Int?, _ whose: Int?) {
        current = id
        owner = whose
    }
    /// Its answer is on its way: a press that comes now has nothing left to end. (While a picture is taken another request can have begun.)
    func end(_ id: Int?) {
        guard current == id else { return }
        current = nil
        owner = nil
    }
    /// Another client: its numbers begin anew, and nothing that was stopped before is its.
    func clear() {
        lock.lock()
        ids.removeAll()
        lock.unlock()
        (current, owner, stoppedOwner) = (nil, nil, 0)
    }
    var now: Bool {
        if let owner, owner <= stoppedOwner { return true }
        guard let current else { return false }
        lock.lock()
        defer { lock.unlock() }
        return ids.contains(current)
    }
}
let stoppedActs = StoppedActs()

/// Holds a key or a button for this long, or until its call is stopped.
func hold(_ seconds: Double) {
    let end = ProcessInfo.processInfo.systemUptime + seconds
    while !stoppedActs.now {
        let left = end - ProcessInfo.processInfo.systemUptime
        if left <= 0 { return }
        pump(min(left, 0.05))
    }
}

// MARK: - Waiting on a condition, woken by accessibility notifications

/// Checks `done` until it holds or `bound` seconds pass. Between checks it calls `idle` with
/// at most `poll` seconds; the real `idle` is `pump`, which returns early when a notification
/// arrives, so the usual wait ends at the event and `poll` is only the fallback.
/// Returns whether `done` held. The clock is a parameter so the self-test can drive it.
func waitUntil(bound: Double, poll: Double, now: () -> Double, done: () -> Bool, idle: (Double) -> Void) -> Bool {
    let deadline = now() + bound
    while true {
        if done() { return true }
        let left = deadline - now()
        if left <= 0 { return false }
        idle(min(poll, left))
    }
}

final class AxSignal {
    var changed: ((AXUIElement, String) -> Void)?
    var fired = 0
}

/// One AXObserver on one app. Its source is on the main run loop in the default mode, the
/// mode `pump` runs, so a notification wakes a pump early. `stop()` removes everything.
final class AxWatch {
    let pid: pid_t
    let signal = AxSignal()
    private var observer: AXObserver?
    private var registered: [(AXUIElement, String)] = []

    init(_ pid: pid_t) { self.pid = pid }

    /// True when every notification is registered. An app that is still launching can refuse
    /// a registration; the caller tries again on its next check.
    @discardableResult
    func watch(_ element: AXUIElement, _ notifications: [String]) -> Bool {
        if observer == nil {
            var created: AXObserver?
            let callback: AXObserverCallback = { _, source, name, refcon in
                guard let refcon else { return }
                let signal = Unmanaged<AxSignal>.fromOpaque(refcon).takeUnretainedValue()
                signal.fired += 1
                signal.changed?(source, name as String)
            }
            let error = spanned(.ax) { AXObserverCreate(pid, callback, &created) }
            guard error == .success, let created else { return false }
            CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .defaultMode)
            observer = created
        }
        guard let observer else { return false }
        var all = true
        for name in notifications where !registered.contains(where: { $0.1 == name && CFEqual($0.0, element) }) {
            let refcon = Unmanaged.passUnretained(signal).toOpaque()
            let error = spanned(.ax) { AXObserverAddNotification(observer, element, name as CFString, refcon) }
            if error == .success || error == .notificationAlreadyRegistered {
                registered.append((element, name))
            } else {
                all = false
            }
        }
        return all
    }

    func stop() {
        guard let observer else { return }
        for (element, name) in registered {
            _ = spanned(.ax) { AXObserverRemoveNotification(observer, element, name as CFString) }
        }
        CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
        registered = []
        self.observer = nil
    }
}

// MARK: - A key window after an outside launch

/// How long a read waits for the first key window of a running app before `no_window`.
/// An app opened by `open -g` (or by the person) is running before its window exists. A cold
/// start of a document app shows its window in well under a second on an idle Apple M1; 3 s
/// covers that several times over on a loaded machine, and is below the 5 s OpenSky gives
/// its own launches. A running app with no window at all pays the full bound before the error.
let keyWindowWaitBound = 3.0

func keyWindowReady(_ root: AXUIElement) -> Bool {
    guard let window = focusedWindow(root) else { return false }
    return axFrame(window) != nil
}

/// Returns at once when the app has a key window. Otherwise waits for one, woken by the
/// window-created and focused/main-window-changed notifications, with a 100 ms re-check in
/// case the app refused the observer while launching. True when a window came in time.
@discardableResult
func waitForKeyWindow(_ app: NSRunningApplication, _ bound: Double = keyWindowWaitBound) -> Bool {
    let root = elementApp(app)
    if keyWindowReady(root) { return true }
    let watch = AxWatch(app.processIdentifier)
    defer { watch.stop() }
    var armed = false
    let names = ["AXWindowCreated", "AXFocusedWindowChanged", "AXMainWindowChanged"]
    let ready = waitUntil(bound: bound, poll: 0.1, now: { ProcessInfo.processInfo.systemUptime }, done: {
        // Register before checking, so a window made between the two is still seen.
        if !armed { armed = watch.watch(root, names) }
        if app.isTerminated { return true }
        return keyWindowReady(root)
    }, idle: { pump($0) })
    if traceCachedOn { trace("keyWindowWait", "ready=\(ready && !app.isTerminated) armed=\(armed) notes=\(watch.signal.fired)") }
    return ready && !app.isTerminated
}

// MARK: - Settling after a press or a scroll

let pressChangeNotifications = ["AXValueChanged", "AXTitleChanged"]

/// A watch on the whole app for the change a keypad press makes (its display's value).
/// Nil when the app refuses the observer; then each settle is its full cap, as before.
func pressWatch(_ pid: pid_t) -> AxWatch? {
    let watch = AxWatch(pid)
    if watch.watch(AXUIElementCreateApplication(pid), pressChangeNotifications) { return watch }
    watch.stop()
    return nil
}

/// Waits after an action until it shows, at most `cap`: the fixed wait this replaces, so
/// the worst case is unchanged. It shows when the watch saw a notification after `since`
/// (the count before the action) or `changed` holds. With neither signal it waits the cap.
func settle(_ watch: AxWatch?, since: Int, cap: Double, poll: Double, changed: () -> Bool = { false }) {
    _ = waitUntil(bound: cap, poll: poll, now: { ProcessInfo.processInfo.systemUptime }, done: {
        if let watch, watch.signal.fired > since { return true }
        return changed()
    }, idle: { pump($0) })
}

/// Handles the run loop's pending sources (notifications already delivered) without waiting.
func drainRunLoop() {
    guard Thread.isMainThread else { return }
    while CFRunLoopRunInMode(.defaultMode, 0, true) == .handledSource {}
}

/// How long a moving value must hold still before a scroll counts as finished. A smooth
/// scroll changes its position every display frame (16.7 ms at 60 Hz, 8.3 ms at 120 Hz);
/// 34 ms is two frames at 60 Hz with no change, so an animation still running is not taken
/// for its end, and a scroll that jumps in one step pays only this much after it.
let scrollQuietSeconds = 0.034

/// Settles a value that may keep moving (a scroll position): done once it has moved from
/// `before` and then held still for `quiet`, or at `cap`. Woken early by the watch's
/// notifications; `poll` is the re-read interval. Returns whether it moved at all.
@discardableResult
func settleWhenStill(_ watch: AxWatch?, before: Double, cap: Double, quiet: Double, poll: Double, now: () -> Double = { ProcessInfo.processInfo.systemUptime }, read: () -> Double?, idle: (Double) -> Void = { pump($0) }) -> Bool {
    var last = before
    var moved = false
    var stillSince = now()
    _ = waitUntil(bound: cap, poll: poll, now: now, done: {
        let value = read() ?? last
        if abs(value - last) >= 0.0001 {
            last = value
            moved = true
            stillSince = now()
            return false
        }
        return moved && now() - stillSince >= quiet
    }, idle: idle)
    return moved
}

func axElement(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
    guard let raw = axCopy(element, attribute) else { return nil }
    return axElementValue(raw)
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

/// A click on something in a row of a list, such as a file's name, selects that row alone, as the person's click does.
/// true when the row is selected afterwards; false when there is no such row or it does not take it.
@discardableResult
func selectRowAround(_ element: AXUIElement) -> Bool {
    var row = element
    for _ in 0..<5 where roleName(row) != "AXRow" {
        guard let parent = axParent(row) else { return false }
        row = parent
    }
    guard roleName(row) == "AXRow" else { return false }
    var list = row
    for _ in 0..<4 {
        guard let parent = axParent(list) else { break }
        list = parent
        if attributeSettable(list, "AXSelectedRows") {
            _ = AXUIElementSetAttributeValue(list, "AXSelectedRows" as CFString, [row] as CFArray)
            break
        }
    }
    if boolAttr(row, AX.selected) != true { _ = AXUIElementSetAttributeValue(row, AX.selected as CFString, kCFBooleanTrue) }
    pump(0.02)
    return boolAttr(row, AX.selected) == true
}

func performedAccessibilityClick(_ message: [String: Any], _ tree: ActionTree) throws -> Bool {
    guard let rawIndex = number(message["elementIndex"]) else { return false }
    let (eventFlags, keys) = combo(from: message)
    if !eventFlags.isEmpty || !keys.isEmpty { return false }
    return try clickElement(try elementAt(tree, Int(rawIndex)), tree.pid, text(message["button"]) ?? "left", max(Int(number(message["count"]) ?? 1), 1))
}

/// The action a click means for an element with these actions. Opening takes a double click, as for the person.
func clickAction(_ names: [String], _ button: String, _ count: Int) -> String? {
    if button == "right" || button == "r" { return names.contains("AXShowMenu") ? "AXShowMenu" : nil }
    guard button == "left" || button == "l" else { return nil }
    if count > 1 && names.contains("AXOpen") { return "AXOpen" }
    return ["AXPress", "AXConfirm"].first { names.contains($0) }
}

/// Clicks an element through accessibility. false when it does not take one that way.
func clickElement(_ element: AXUIElement, _ pid: pid_t, _ button: String, _ count: Int) throws -> Bool {
    let names = rawActions(element)
    if stoppedActs.now { try fail("stopped", "The call was stopped.") }
    let left = button == "left" || button == "l"
    let opens = count > 1 && names.contains("AXOpen")
    // The field that was clicked is where typing goes, also when the app gives up its focus as it goes behind again.
    lastSelectedText = nil
    if left && !opens && isTextEntry(element) {
        lastSelectedText = element
        let selected = selectRowAround(element)
        let focused = AXUIElementSetAttributeValue(element, "AXFocused" as CFString, kCFBooleanTrue) == .success
        var pressed = false
        if names.contains("AXPress") {
            pressed = AXUIElementPerformAction(element, "AXPress" as CFString) == .success
        }
        return focused || pressed || selected
    }
    guard let action = clickAction(names, button, count) else {
        // A mouse click does not reach the list of an app that is not in front; its row can still be selected.
        let behind = NSWorkspace.shared.frontmostApplication?.processIdentifier != pid
        return behind && left && count == 1 && selectRowAround(element)
    }
    for _ in 0..<(action == "AXOpen" ? 1 : count) {
        if stoppedActs.now { try fail("stopped", "The call was stopped.") }
        let error = AXUIElementPerformAction(element, action as CFString)
        if error != .success { try fail("action_failed", "\(action) failed (\(error.rawValue))") }
    }
    if roleName(element) == "AXMenuBarItem" {
        rememberMenu(element, pid)
        waitForMenu(element)
    }
    return true
}

/// What a window shows, in grey, a value for each point.
struct WindowLook {
    var width: Int, height: Int, grey: [UInt8]
}

func windowLook(_ wid: CGWindowID) -> WindowLook? {
    guard CGPreflightScreenCaptureAccess(), let image = captureWindowBacking(wid, nominal: true), image.width > 0, image.height > 0 else { return nil }
    var grey = [UInt8](repeating: 0, count: image.width * image.height)
    let drawn = grey.withUnsafeMutableBytes { raw -> Bool in
        guard let context = CGContext(data: raw.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width,
                                      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        return true
    }
    return drawn ? WindowLook(width: image.width, height: image.height, grey: grey) : nil
}

// A bounding box around two distant changes may include the target even when
// nothing near it moved. Check the actual tiles. Large unrelated motion is inconclusive.
enum LookChange: Equatable { case still, local, uncertain }

func lookChange(_ before: WindowLook, _ after: WindowLook, at point: CGPoint, ignoring moving: inout Set<Int>) -> LookChange {
    let whole = CGRect(x: 0, y: 0, width: after.width, height: after.height)
    guard before.width == after.width, before.height == after.height else { return .uncertain }
    // In squares of eight points. Rows that are the same, which is nearly all of them, are passed over whole.
    let side = 8, columns = (after.width + side - 1) / side, rows = (after.height + side - 1) / side
    var differs = [Bool](repeating: false, count: columns * rows)
    before.grey.withUnsafeBufferPointer { old in
        after.grey.withUnsafeBufferPointer { new in
            for y in 0..<after.height {
                let row = y * after.width
                if memcmp(old.baseAddress! + row, new.baseAddress! + row, after.width) == 0 { continue }
                for x in 0..<after.width where abs(Int(old[row + x]) - Int(new[row + x])) > 6 { differs[y / side * columns + x / side] = true }
            }
        }
    }
    var changed = 0, local = false
    var distant = Set<Int>()
    for index in differs.indices where differs[index] {
        let square = CGRect(x: index % columns * side, y: index / columns * side, width: side, height: side).intersection(whole)
        changed += Int(square.width * square.height)
        if square.insetBy(dx: -40, dy: -40).contains(point) { local = true }
        else { distant.insert(index) }
        if changed * 100 >= after.width * after.height { return .uncertain }
    }
    if local { return .local }
    moving.formUnion(distant)
    return .still
}

// Keep a small opaque comparison token per unanswered target. Exclude only the
// distant tiles already seen moving (a clock, for example). No images survive the act.
struct QuietWindow {
    let wid: CGWindowID
    let moving: Set<Int>
    let digest: Int
    func matches(_ id: CGWindowID, _ look: WindowLook) -> Bool {
        wid == id && digest == quietDigest(look, moving)
    }
}

func quietDigest(_ look: WindowLook, _ moving: Set<Int>) -> Int {
    var hash = Hasher()
    hash.combine(look.width)
    hash.combine(look.height)
    let columns = (look.width + 7) / 8
    look.grey.withUnsafeBytes { bytes in
        if moving.isEmpty { hash.combine(bytes: bytes); return }
        // Hash each stable run in bulk rather than comparing the pixels one at a time.
        let skip = Dictionary(grouping: moving.sorted(), by: { $0 / columns })
        var start = 0
        for row in skip.keys.sorted() {
            let tiles = skip[row]!
            for y in row * 8..<min(look.height, row * 8 + 8) {
                for tile in tiles {
                    let x = tile % columns * 8
                    let end = y * look.width + x
                    if start < end { hash.combine(bytes: UnsafeRawBufferPointer(rebasing: bytes[start..<end])) }
                    start = y * look.width + min(x + 8, look.width)
                }
            }
        }
        if start < bytes.count { hash.combine(bytes: UnsafeRawBufferPointer(rebasing: bytes[start...])) }
    }
    return hash.finalize()
}

var quietWindows: [String: QuietWindow] = [:]
var quietOrder: [String] = []
let clickAnswerWait = 1.0

// A composited page may change without a change in its window backing. A changed
// title rules out a "nothing changed" report. It does not prove which act did it.
struct WindowTitles: Equatable {
    let window: String
    let page: String

    init(_ window: AXUIElement, _ page: AXUIElement?) {
        self.window = axString(window, AX.title)
        self.page = page.map { axString($0, AX.title) + "\n" + axString($0, AX.description) } ?? ""
    }
}

// A text selection can be drawn in its own layer. Compare only the range
// in the text area at the start of this drag, never its contents.
func dragSelection(_ message: [String: Any], _ window: AXUIElement) -> (() -> Bool)? {
    guard let x = number(message["fromX"]), let y = number(message["fromY"]) else { return nil }
    let pid = elementPid(window)
    guard let read = publishedWindowByPid[pid], CFEqual(read, window),
          let area = publishedByPid[pid]?.first(where: {
              $0.role == "AXTextArea" && axFrame($0.element)?.contains(CGPoint(x: x, y: y)) == true
          })?.element else { return nil }
    func range() -> NSRange? {
        guard let raw = axCopy(area, AX.selectedTextRange), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var r = CFRange(location: 0, length: 0)
        guard AXValueGetValue(raw as! AXValue, .cfRange, &r) else { return nil }
        return NSRange(location: r.location, length: r.length)
    }
    guard let before = range() else { return nil }
    return {
        guard let after = range() else { return false }
        return after.length > 0 && after != before
    }
}

func lookingFor(_ message: [String: Any], _ window: AXUIElement?, _ point: CGPoint, page: AXUIElement?, _ act: () throws -> Void) rethrows -> [String: Any]? {
    let began = ProcessInfo.processInfo.systemUptime
    let prior = text(message["quiet"])
    guard message["look"] as? Bool == true || prior != nil, let window, let wid = axWindowID(window), let before = windowLook(wid),
          let frame = cgBounds(cgWindowRecord(wid)?[kCGWindowBounds as String]) else { try act(); return nil }
    if let prior, quietWindows[prior]?.matches(wid, before) == true {
        try act()
        trace("lookedFor", "unchanged target wid=\(wid) looks=0")
        return nil
    }
    let titles = WindowTitles(window, page)
    let selected = dragSelection(message, window)
    let sent = ProcessInfo.processInfo.systemUptime
    try act()
    let acted = ProcessInfo.processInfo.systemUptime
    var firstLook = acted, looks = 0
    var moving = Set<Int>()
    var change = LookChange.still
    var windowTitleChanged = false, pageTitleChanged = false
    func ms(_ from: Double, _ to: Double) -> Int { Int(((to - from) * 1000).rounded()) }
    let at = CGPoint(x: point.x - frame.minX, y: point.y - frame.minY)
    pump(0.016)
    _ = waitUntil(bound: clickAnswerWait, poll: 0.06, now: { ProcessInfo.processInfo.systemUptime }, done: {
        guard !stoppedActs.now, let after = windowLook(wid) else { change = .uncertain; return true }
        looks += 1
        if looks == 1 { firstLook = ProcessInfo.processInfo.systemUptime }
        change = lookChange(before, after, at: at, ignoring: &moving)
        if change == .still && looks == 1 && selected?() == true { change = .local }
        if change == .still && (looks == 1 || page != nil) {
            let current = WindowTitles(window, page)
            windowTitleChanged = current.window != titles.window
            pageTitleChanged = current.page != titles.page
            if windowTitleChanged || pageTitleChanged { change = .uncertain }
        }
        return change != .still
    }, idle: { pump(min($0, looks < 4 ? 0.016 : 0.06)) })
    if change == .still {
        let current = WindowTitles(window, page)
        windowTitleChanged = current.window != titles.window
        pageTitleChanged = current.page != titles.page
        if windowTitleChanged || pageTitleChanged || axWindowID(window) != wid { change = .uncertain }
        else if selected?() == true { change = .local }
    }
    trace("lookedFor", "wid=\(wid) titleChanged=\(windowTitleChanged) webTitleChanged=\(pageTitleChanged) farTiles=\(moving.count)")
    trace("lookedFor", "result=\(change) wid=\(wid) before=\(ms(began, sent)) afterFirst=\(ms(acted, firstLook)) looks=\(looks) all=\(ms(began, ProcessInfo.processInfo.systemUptime)) size=\(before.width)x\(before.height)")
    switch change {
    case .uncertain: return ["ok": true, "repainted": true]
    case .local: return ["ok": true, "changed": true]
    case .still:
        let token = UUID().uuidString
        quietWindows[token] = QuietWindow(wid: wid, moving: moving, digest: quietDigest(before, moving))
        quietOrder.append(token)
        if quietOrder.count > 128 { quietWindows.removeValue(forKey: quietOrder.removeFirst()) }
        return ["ok": true, "changed": false, "quiet": token, "repainted": prior != nil]
    }
}

/// Each route uses its own event sender. A stopped drag releases at its last step.
func dragSteps(_ from: CGPoint, _ to: CGPoint, steps: Int, edge: Double, interval: Double, send: (CGEventType, CGPoint) -> Void) {
    if stoppedActs.now { return }
    var at = from
    send(.leftMouseDown, at)
    defer { send(.leftMouseUp, at) }
    hold(edge)
    for step in 1...steps {
        if stoppedActs.now { return }
        let part = CGFloat(step) / CGFloat(steps)
        at = CGPoint(x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part)
        send(.leftMouseDragged, at)
        hold(interval)
    }
    hold(edge)
}

private func dragInApp(_ from: CGPoint, _ to: CGPoint, _ address: WindowAddress, _ pointer: AppPointer?) {
    dragSteps(from, to, steps: 12, edge: 0.05, interval: 0.015) { kind, point in
        pointer?.drag(point, up: kind == .leftMouseUp)
        mouse(kind, point, .left, address)
    }
}

// MARK: - A click or a drag as to the active app

/// Some apps take a press only while they are the active app. The notice here is the one macOS gives an app when the person switches to it or away from it,
/// with a window of it as the one that has the keys. Only that app gets it: the app in front stays in front, and the person's keys go on to it. It is
/// a private function of macOS (docs/research/background-click.md has the record's layout). Where it isn't there, no such press is made.
typealias PostRecordFn = @convention(c) (UnsafeRawPointer, UnsafeRawPointer) -> Int32
let postRecord = dlsym(dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW), "SLPSPostEventRecordTo").map { unsafeBitCast($0, to: PostRecordFn.self) }

func activeRecord(_ wid: CGWindowID, _ active: Bool) -> [UInt8] {
    var record = [UInt8](repeating: 0, count: 248)
    record[4] = 248
    record[8] = UInt8(NSEvent.EventType.appKitDefined.rawValue)
    withUnsafeBytes(of: wid) { record.replaceSubrange(60..<64, with: $0) }
    record[138] = active ? 1 : 2
    return record
}

/// What tells this app that it is the active one (true) or no longer is. Known to be there before anything is sent.
func activeNotice(_ address: WindowAddress, _ post: PostRecordFn?) throws -> (Bool) -> Bool {
    guard let post, let serial = processSerial(address.pid) else {
        try fail("as_active_unavailable", "This macOS doesn't offer what asActive needs. Nothing was pressed.")
    }
    return { active in
        let status = withUnsafeBytes(of: serial) { to in activeRecord(address.wid, active).withUnsafeBytes { post(to.baseAddress!, $0.baseAddress!) } }
        trace("activeNotice", "pid=\(address.pid) wid=\(address.wid) active=\(active) status=\(status)")
        return status == 0
    }
}

/// How long the app has to take the notice before the press, the press before the other notice, which can overtake the release otherwise, and that one.
let activeBefore = 0.025, activePressed = 0.02, activeAfter = 0.015

/// The order of such an act. Whatever comes after the first notice, the second one follows it: also when the press is refused or stopped.
func asIfActive(notice: (Bool) -> Bool, check: () throws -> Void, stopped: () -> Bool, wait: (Double) -> Void, press: () -> Void) throws {
    try check()
    if stopped() { return }
    defer {
        _ = notice(false)
        wait(activeAfter)
    }
    guard notice(true) else { try fail("as_active_unavailable", "macOS didn't pass on that the app is the active one. Nothing was pressed.") }
    wait(activeBefore)
    try check()
    if stopped() { return }
    press()
    wait(activePressed)
}

/// The app that has the keyboard, as accessibility tells it. A panel can have it while its app stays behind.
func keyboardPid() -> pid_t? {
    axElement(AXUIElementCreateSystemWide(), "AXFocusedApplication").map(elementPid)
}

/// How long after the press the app in front and the keyboard are watched before the answer goes out. (For a second after the act the app in front is given
/// back as well, by keepBehind, but then the answer is gone.)
let placeWatch = 0.1

/// An app can come to the front, or take the keyboard with a panel, because it was pressed. The person gets back what they had. nil when nothing was lost, or the
/// person went there; else whether they have it again.
func keepPersonsPlace(_ app: NSRunningApplication, _ keysBefore: pid_t?, tookKeys: Bool, watch: Double) -> Bool? {
    guard let act = actBehind, act.pid == app.processIdentifier, !act.front.isTerminated, !act.personThere else { return nil }
    func taken() -> Bool { appIsFrontmost(app) || (keysBefore != act.pid && keyboardPid() == act.pid) }
    let end = ProcessInfo.processInfo.systemUptime + watch
    while actBehind?.gaveBack != true && !tookKeys && !taken() {
        if ProcessInfo.processInfo.systemUptime >= end { return nil }
        pump(0.01)
    }
    if actBehind?.gaveBack != true && personSwitched() { return nil }
    let window = focusedWindow(elementApp(act.front))
    var tries = 0
    let back = waitUntil(bound: 0.6, poll: 0.02, now: { ProcessInfo.processInfo.systemUptime }, done: { !taken() }, idle: {
        if tries % 8 == 0 {
            if appIsFrontmost(app) { keepBehind(app) } else {
                reactivatePrevious(act.front)
                if let window { _ = AXUIElementPerformAction(window, "AXRaise" as CFString) }
            }
        }
        tries += 1
        pump($0)
    })
    trace("keepPersonsPlace", "pid=\(act.pid) tookKeys=\(tookKeys) back=\(back) tries=\(tries)")
    return back
}

/// Presses an app that is behind as if it were the active one. Everything a press from behind is checked for is checked here too, twice: before the app is told,
/// and again right before the press.
func pressAsActive(_ app: NSRunningApplication, _ address: WindowAddress, _ press: () -> Void) throws -> [String: Any] {
    let notice = try activeNotice(address, postRecord)
    let keys = keyboardPid()
    var pressed = false, tookKeys = false, wasThere = false
    func personIsThere() -> Bool { appIsFrontmost(app) && (actBehind?.personThere == true || personSwitched()) }
    let done = Result {
        try asIfActive(notice: {
            // The person went to it meanwhile: it is the active app in truth now, and stays told so.
            if !$0 && personIsThere() { wasThere = true; trace("activeNotice", "pid=\(address.pid) the person is there"); return true }
            return notice($0)
        }, check: {
            try beforeMouseDown(address)
            guard appIsFrontmost(app) else { return }
            if actBehind?.personThere == true || personSwitched() { try fail("person_active", "The person is using this app") }
            keepBehind(app)
            try fail("came_forward", "\(app.localizedName ?? "The app") came to the front by itself. Nothing was pressed.")
        }, stopped: { stoppedActs.now }, wait: {
            // A panel of an app gives the keyboard back by itself when the app is told that it is no longer active. That it had it is seen here, within
            // the time that is waited anyway.
            guard pressed, $0 == activePressed, keys != address.pid else { return pump($0) }
            let end = ProcessInfo.processInfo.systemUptime + $0
            pump($0 / 2)
            tookKeys = keyboardPid() == address.pid
            pump(end - ProcessInfo.processInfo.systemUptime)
        }, press: {
            pressed = true
            press()
        })
    }
    let wentMeanwhile = !wasThere && appIsFrontmost(app)
    let back = keepPersonsPlace(app, keys, tookKeys: tookKeys, watch: pressed ? placeWatch : 0)
    // They went there in the very moment of the last notice: it is told again that it is active, and its window gets the keys.
    if back == nil && wentMeanwhile && appIsFrontmost(app) {
        _ = notice(true)
        if let window = focusedWindow(elementApp(app)) { _ = AXUIElementPerformAction(window, "AXRaise" as CFString) }
    }
    if case .failure(let error as DriverError) = done, let back {
        throw DriverError(code: error.code, message: error.message + (back ? " The person was given their window back." : " The person's window could not be given back."), typing: error.typing)
    }
    try done.get()
    var said: [String: Any] = ["asActive": pressed ? "behind" : "stopped"]
    if let back { said["gaveBack"] = back } else if appIsFrontmost(app) { said["wentThere"] = true }
    return said
}

/// The smallest element under a point that takes a click is clicked.
func clickAtPoint(_ tree: BuiltTree, _ point: CGPoint, _ button: String, _ count: Int) throws -> Bool {
    var matches: [(AXUIElement, CGFloat)] = []
    for element in tree.elements {
        guard let frame = axFrame(element), frame.width > 0, frame.height > 0, frame.contains(point) else { continue }
        matches.append((element, frame.width * frame.height))
    }
    matches.sort { $0.1 < $1.1 }
    for (element, _) in matches where clickAction(rawActions(element), button, count) != nil || isTextEntry(element) {
        return try clickElement(element, tree.pid, button, count)
    }
    guard let smallest = matches.first?.0 else { return false }
    return try clickElement(smallest, tree.pid, button, count)
}

func isTypingName(_ name: String) -> Bool {
    if keyGlyph(name) != nil { return true }
    return name.unicodeScalars.count == 1
}

func resolvedKeys(_ message: [String: Any]) throws -> (CGEventFlags, [CGKeyCode]) {
    var (eventFlags, keys) = combo(from: message)
    let chord = !eventFlags.intersection([.maskCommand, .maskControl]).isEmpty
    let explicitModifiers = !eventFlags.intersection([.maskShift, .maskAlternate]).isEmpty
    var codes: [CGKeyCode] = []
    for key in keys {
        if chord && explicitModifiers, let fallback = key.1 {
            codes.append(CGKeyCode(fallback))
            continue
        }
        if let mapped = resolveKey(key.0, key.1) {
            if mapped.shift { eventFlags.insert(.maskShift) }
            codes.append(CGKeyCode(mapped.code))
            continue
        }
        if isTypingName(key.0) { continue }
        try fail("key_not_found", "keyNotFound(\"\(key.0)\")")
    }
    return (eventFlags, codes)
}

func isNavigationKey(_ name: String) -> Bool {
    switch name.lowercased() {
    case "left", "right", "up", "down", "home", "end", "page_up", "page_down", "pageup", "pagedown", "tab":
        return true
    default:
        return false
    }
}

func minimizedFlag(_ window: AXUIElement) -> Bool {
    guard let raw = axCopy(window, "AXMinimized") else { return false }
    if let flag = raw as? Bool { return flag }
    if let number = raw as? NSNumber { return number.boolValue }
    if CFGetTypeID(raw) == CFBooleanGetTypeID() {
        return CFBooleanGetValue(unsafeBitCast(raw, to: CFBoolean.self))
    }
    return false
}

func windowGeometry(_ window: AXUIElement) -> (axW: Int, axH: Int, cgW: Int, cgH: Int, wid: CGWindowID) {
    let frame = axFrame(window)
    let axW = Int((frame?.width ?? 0).rounded())
    let axH = Int((frame?.height ?? 0).rounded())
    let wid = axWindowID(window) ?? 0
    let cg = wid == 0 ? nil : stagePointSize(wid)
    return (axW, axH, cg?.0 ?? 0, cg?.1 ?? 0, wid)
}

func appIsHidden(_ app: NSRunningApplication) -> Bool {
    if app.isHidden { return true }
    return boolAttr(AXUIElementCreateApplication(app.processIdentifier), "AXHidden") == true
}

func axMinimizedProbe(_ window: AXUIElement) -> (Bool, String) {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(window, "AXMinimized" as CFString, &value)
    if err != .success { return (false, "err=\(err.rawValue)") }
    guard let value else { return (false, "nil") }
    let typeName = (CFCopyTypeIDDescription(CFGetTypeID(value)) as String?) ?? "?"
    if let flag = value as? Bool { return (flag, "\(typeName)=\(flag)") }
    if let number = value as? NSNumber { return (number.boolValue, "\(typeName)=\(number)") }
    if CFGetTypeID(value) == CFBooleanGetTypeID() {
        let flag = CFBooleanGetValue(unsafeBitCast(value, to: CFBoolean.self))
        return (flag, "CFBoolean=\(flag)")
    }
    return (false, "\(typeName)=unparsed")
}

func rememberShelved(_ app: NSRunningApplication) -> AXUIElement? {
    let dockInfo = dockMinimizedInfo()
    dockIDsForScan = dockInfo.ids
    dockTitlesForScan = dockInfo.titles
    defer {
        dockIDsForScan = nil
        dockTitlesForScan = nil
    }
    trace("dockScan", dockInfo.items.isEmpty ? "n=0" : dockInfo.items.joined(separator: " | "))
    earlyHidden = appIsHidden(app)
    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
    let windows = cfChildren(axCopy(elementApp(app), AX.windows)).filter { !isDesktopWindow($0) }
    let lines = traceCachedOn ? windows.map { shelvedRead($0, front).2 } : []
    let chosen = focusedWindow(elementApp(app))
    let chosenRead = chosen.map { shelvedRead($0, front) }
    if let read = chosenRead {
        earlyMinimized = read.0.minimized
        earlyMinimizedWid = read.1
        let main = chosen.map { boolAttr($0, "AXMain") == true } ?? false
        if earlyHidden {
            earlyMinimized = false
            preStreamMain = true
        } else {
            preStreamMain = read.0.minimized ? false : main
        }
        trace("focusSample", "main=\(main) hidden=\(earlyHidden) minimized=\(earlyMinimized == true) reason=\(earlyHidden ? "hidden" : read.0.reason) use=\(preStreamMain == true) \(read.2)")
        trace("shelvedScan", "n=\(windows.count) " + lines.joined(separator: " | "))
    } else {
        trace("shelvedScan", "n=0")
    }
    return chosen
}

/// The window that is read is the one that is brought back. Another window the person has put away stays away.
func windowForRestore(_ app: NSRunningApplication) -> AXUIElement? {
    let windows = cfChildren(axCopy(elementApp(app), AX.windows)).filter { !isDesktopWindow($0) }
    if earlyMinimizedWid != 0, let match = windows.first(where: { axWindowID($0) == earlyMinimizedWid }) {
        return match
    }
    return focusedWindow(elementApp(app))
}

func slsMinimizedSymbol() -> (name: String, call: ((CGWindowID) -> Bool)?) {
    struct SkyMin {
        static let resolved: (name: String, call: ((CGWindowID) -> Bool)?) = {
            let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)
            guard let connSym = dlsym(sky, "SLSMainConnectionID") else { return ("missing", nil) }
            typealias Conn = @convention(c) () -> Int32
            typealias Fn = @convention(c) (Int32, UInt32) -> Bool
            let cid = unsafeBitCast(connSym, to: Conn.self)()
            let names = [
                "SLSWindowIsMinimized",
                "SLSWindowIsMinimizedInSpace",
                "SLSWindowGetMinimized",
                "SLSGetWindowIsMinimized",
                "SLSWindowIsMiniaturized",
                "CGSWindowIsMinimized",
                "CGSIsWindowMinimized",
                "_SLSWindowIsMinimized",
                "_CGSWindowIsMinimized",
                "SLSManagedWindowIsMinimized",
            ]
            for name in names {
                guard let sym = dlsym(sky, name) ?? dlsym(dlopen(nil, RTLD_NOW), name) else { continue }
                let fn = unsafeBitCast(sym, to: Fn.self)
                return (name, { wid in fn(cid, UInt32(wid)) })
            }
            return ("missing", nil)
        }()
    }
    return SkyMin.resolved
}

func slsMinimized(_ wid: CGWindowID) -> Bool? {
    guard wid != 0 else { return nil }
    return slsMinimizedSymbol().call?(wid)
}

struct DockMinimized {
    var ids: Set<Int> = []
    var titles: Set<String> = []
    var items: [String] = []
}

func dockMinimizedInfo() -> DockMinimized {
    var found = DockMinimized()
    var seen = 0
    guard let dock = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first else { return found }
    collectDockMinimized(AXUIElementCreateApplication(dock.processIdentifier), &found, 0, &seen)
    return found
}

func collectDockMinimized(_ element: AXUIElement, _ found: inout DockMinimized, _ depth: Int, _ seen: inout Int) {
    if depth > 6 || seen > 800 { return }
    seen += 1
    let role = roleName(element)
    let sub = axString(element, "AXSubrole")
    let title = axString(element, AX.title).trimmingCharacters(in: .whitespacesAndNewlines)
    let described = axString(element, "AXDescription").trimmingCharacters(in: .whitespacesAndNewlines)
    if found.items.count < 24 && (role == "AXDockItem" || role == "AXList" || sub.lowercased().contains("minimized")) {
        found.items.append("\(role)/\(sub)/\(title)")
    }
    if let wid = axWindowID(element), wid != 0 { found.ids.insert(Int(wid)) }
    for value in windowIdentifierList(element) where value != 0 { found.ids.insert(value) }
    let minimizedItem = role == "AXDockItem" && sub.lowercased().contains("minimized")
    if minimizedItem {
        for name in [title, described] {
            let folded = name.lowercased()
            if !folded.isEmpty { found.titles.insert(folded) }
        }
    }
    for child in children(element) {
        collectDockMinimized(child, &found, depth + 1, &seen)
    }
}

func titlesMatch(_ windowTitle: String, _ dockTitle: String) -> Bool {
    let window = windowTitle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let dock = dockTitle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if window.isEmpty || dock.isEmpty { return false }
    if window == dock { return true }
    let stem = (window as NSString).deletingPathExtension.lowercased()
    if !stem.isEmpty && stem == dock { return true }
    return false
}

func shelvedRead(_ window: AXUIElement, _ appIsFront: Bool) -> (MinimizedRead, CGWindowID, String) {
    let box = windowGeometry(window)
    let probe = axMinimizedProbe(window)
    let ax = probe.0
    let title = axString(window, AX.title).trimmingCharacters(in: .whitespacesAndNewlines)
    let dockByID = box.wid != 0 && (dockIDsForScan?.contains(Int(box.wid)) ?? false)
    let dockByTitle = dockTitlesForScan?.contains { titlesMatch(title, $0) } ?? false
    let dock = dockByID || dockByTitle
    let sls = slsMinimized(box.wid)
    let record = box.wid == 0 ? nil : cgWindowRecord(box.wid)
    let onScreen: Bool? = record.map { cgOnScreen($0) }
    let decision = minimizedDecision(ax, dock, sls, onScreen, false, box.axW, box.axH, box.cgW, box.cgH)
    let layer = record.flatMap { cgLayer($0) }.map(String.init) ?? "none"
    let onText = onScreen.map { $0 ? "1" : "0" } ?? "none"
    let slsText = sls.map { $0 ? "1" : "0" } ?? "none"
    let text = "src=AXWindows wid=\(box.wid) axMin=\(ax) axProbe=\(probe.1) dock=\(dock) title=\(title) sls=\(slsText) slsSym=\(slsMinimizedSymbol().name) axFrame=\(box.axW)x\(box.axH) cg=\(box.cgW)x\(box.cgH) layer=\(layer) onScreen=\(onText) front=\(appIsFront) minimized=\(decision.minimized) reason=\(decision.reason)"
    return (decision, box.wid, text)
}

func windowIsParked(_ window: AXUIElement) -> Bool {
    if minimizedFlag(window) { return true }
    let box = windowGeometry(window)
    return isStripTile(box.axW, box.axH, box.cgW, box.cgH)
}

func setWindowFrame(_ window: AXUIElement, _ frame: CGRect) {
    var origin = frame.origin
    var size = frame.size
    if let point = AXValueCreate(.cgPoint, &origin) {
        _ = AXUIElementSetAttributeValue(window, AX.position as CFString, point)
    }
    if let box = AXValueCreate(.cgSize, &size) {
        _ = AXUIElementSetAttributeValue(window, AX.size as CFString, box)
    }
}

func cgWindowOnStage(_ wid: CGWindowID) -> Bool {
    guard let record = cgWindowRecord(wid), let bounds = cgBounds(record[kCGWindowBounds as String]) else { return false }
    return bounds.width >= 200 && bounds.height >= 200
}

func cgWindowSize(_ wid: CGWindowID) -> String {
    guard let record = cgWindowRecord(wid), let bounds = cgBounds(record[kCGWindowBounds as String]) else { return "missing" }
    return "\(Int(bounds.width.rounded()))x\(Int(bounds.height.rounded()))"
}

func axParent(_ element: AXUIElement) -> AXUIElement? {
    guard let raw = axCopy(element, AX.parent), let parent = axElementValue(raw) else { return nil }
    return parent
}

func waitOnStage(_ wid: CGWindowID, _ seconds: Double) -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while Date() < deadline {
        if cgWindowOnStage(wid) { return true }
        pump(0.05)
    }
    return cgWindowOnStage(wid)
}

func orderWindowOnStage(_ wid: CGWindowID) -> String {
    let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)
    guard let connectionSymbol = dlsym(sky, "SLSMainConnectionID") ?? dlsym(dlopen(nil, RTLD_NOW), "SLSMainConnectionID") else {
        return "SLSMainConnectionID symbol missing"
    }
    typealias ConnectionFn = @convention(c) () -> Int32
    let connection = unsafeBitCast(connectionSymbol, to: ConnectionFn.self)()
    guard let orderSymbol = dlsym(sky, "CGSOrderWindow") ?? dlsym(dlopen(nil, RTLD_NOW), "CGSOrderWindow") else {
        return "CGSOrderWindow symbol missing \(cgWindowSize(wid))"
    }
    typealias OrderFn = @convention(c) (Int32, UInt32, Int32, UInt32) -> Int32
    let order = unsafeBitCast(orderSymbol, to: OrderFn.self)
    let status = order(connection, UInt32(wid), 1, 0)
    return "CGSOrderWindow status \(status) \(cgWindowSize(wid))"
}

/// Pull a Stage Manager strip window back onto the stage at its accessibility size.
/// Does not activate the owning app, and leaves the window on stage when it succeeds.
func stageParkedWindow(_ window: AXUIElement, _ wid: CGWindowID, _ axFrame: CGRect) -> Bool {
    captureNote("stage parked window without activating \(cgWindowSize(wid))")
    raiseMinimized(window)
    captureNote("AXMinimized=false \(cgWindowSize(wid))")
    if waitOnStage(wid, 0.2) { captureNote("window on stage"); return true }
    if let app = axParent(window) {
        _ = AXUIElementSetAttributeValue(app, "AXMainWindow" as CFString, window)
        captureNote("AXMain \(cgWindowSize(wid))")
        if waitOnStage(wid, 0.3) { captureNote("window on stage"); return true }
    }
    _ = AXUIElementPerformAction(window, "AXRaise" as CFString)
    captureNote("AXRaise \(cgWindowSize(wid))")
    if waitOnStage(wid, 0.3) { captureNote("window on stage"); return true }
    captureNote(orderWindowOnStage(wid))
    if waitOnStage(wid, 0.4) { captureNote("window on stage"); return true }
    captureNote("stage restore failed \(cgWindowSize(wid))")
    return false
}

func stagePointSize(_ wid: CGWindowID) -> (Int, Int)? {
    guard let record = cgWindowRecord(wid), let bounds = cgBounds(record[kCGWindowBounds as String]) else { return nil }
    return (Int(bounds.width.rounded()), Int(bounds.height.rounded()))
}

struct PendingUndo {
    var app: NSRunningApplication
    var ownerPid: pid_t
    var wid: CGWindowID
}

var pendingUndo: PendingUndo?
var addToStageAt: TimeInterval = 0
var addToStageMach: Double = 0
var addToStageWall: TimeInterval = 0
var getAppStartedAt: TimeInterval = 0
var undoArmed = false
/// Reactivate the previous app this long after AXAddToStage; the stage settles in about 54–77 ms.
let undoDelay: TimeInterval = 0.06
var undoDue: TimeInterval = 0

struct StagedCapture {
    var window: SCWindow
    var element: AXUIElement
    var pid: pid_t
    var wid: CGWindowID
    var at: Date
}

func matchesStage(_ stagedPid: pid_t, _ stagedId: CGWindowID, _ pid: pid_t, _ wid: CGWindowID?) -> Bool {
    stagedPid == pid && stagedId != 0 && stagedId == wid
}

var stagedCapture: StagedCapture?
var stageWindowPending = false
var stageFetch: ShareBox?
var captureWarm: ShareBox?
/// Stream opened while the window is still parked, so AXAddToStage does not pay stream startup.
var liveCapture: LiveCapture?
/// Set for this walk even if the stream object is cleared before the unpark branch.
var streamArmed = false
var streamGeneration = 0
var streamStartAt: TimeInterval = 0
var streamStartTraced = false
/// Set for the AXAddToStage that belongs to the current stream generation.
var stageNoted = false
/// Set when a restore's target app was already front (minimised into the strip). The next
/// tree pays the same discarded capture warm-up as getApp. Switch-park leaves this false.
var warmFrontRestore = false
/// AXMain from the accessibility walk, before a capture stream can make the window main.
var preStreamMain: Bool?
var usedPreStreamMain = false
/// Measured at the start of the walk, before a stream or AXAddToStage can clear AXMinimized.
var earlyMinimized: Bool?
var earlyMinimizedWid: CGWindowID = 0
var earlyHidden = false
var dockIDsForScan: Set<Int>?
var dockTitlesForScan: Set<String>?

func consumePreStreamMain(_ live: Bool) -> Bool {
    if let cached = preStreamMain {
        preStreamMain = nil
        usedPreStreamMain = true
        return cached
    }
    usedPreStreamMain = false
    return live
}

/// Bring a strip or minimised window back. A WindowManager strip item is added with AXAddToStage.
/// That replaces the AXMinimized true/false toggle. A classic minimised window with no strip item
/// is unminimised with AXMinimized=false.
/// The focus decision is taken from this pre-restore snapshot. Only a getApp read omits the
/// focus line, and only when AXMain was false. The focus undo is deferred so it does not
/// delay captureStart.
func restoreMinimizedWindow(_ window: AXUIElement, _ settle: Bool = true, _ early: Bool = false) -> [String: Any] {
    if earlyHidden {
        return ["omitFocus": false, "main": false, "front": false, "restored": false, "minimized": false, "parked": false]
    }
    // getAXState of a window whose app is already front. The full window list was
    // running before AXAddToStage and pushing motion to 74–80 ms (ref 49–60).
    // Switch-park and getApp keep that list first.
    if early, let wid = axWindowID(window) {
        let previous = NSWorkspace.shared.frontmostApplication
        var ownerPid: pid_t = 0
        AXUIElementGetPid(window, &ownerPid)
        if previous?.processIdentifier == ownerPid, let button = stripButton(containing: wid) {
            let minimized = minimizedFlag(window)
            let isMain = consumePreStreamMain(boolAttr(window, "AXMain") == true)
            let omitFocus = !isMain
            trace("shelved", "min=\(minimized) main=\(isMain)")
            trace("focus", "omit=\(omitFocus) main=\(isMain) front=true pre=\(usedPreStreamMain)")
            _ = AXUIElementPerformAction(window, "AXRaise" as CFString)
            _ = AXUIElementPerformAction(button, "AXAddToStage" as CFString)
            noteAddToStage()
            trace("addToStage", "wid=\(wid)")
            trace("unpark", "addToStage" + msSinceGetAppStart())
            if settle { waitUntilCGMatchesAX(window, wid) }
            return ["omitFocus": omitFocus, "main": isMain, "front": true, "restored": true, "minimized": minimized, "parked": true]
        }
    }
    let liveMinimized = minimizedFlag(window)
    let widForEarly = axWindowID(window) ?? 0
    let minimized = (earlyMinimized == true && (earlyMinimizedWid == 0 || earlyMinimizedWid == widForEarly)) ? true : liveMinimized
    let parked = windowIsParked(window) || minimized
    let unchanged = ["omitFocus": false, "main": false, "front": false, "restored": false, "minimized": minimized, "parked": parked] as [String: Any]
    if !minimized && !parked {
        preStreamMain = nil
        return unchanged
    }
    guard let wid = axWindowID(window) else {
        preStreamMain = nil
        if minimized {
            _ = AXUIElementSetAttributeValue(window, "AXMinimized" as CFString, kCFBooleanFalse)
        }
        return unchanged
    }
    let previous = NSWorkspace.shared.frontmostApplication
    var ownerPid: pid_t = 0
    AXUIElementGetPid(window, &ownerPid)
    let isMain = consumePreStreamMain(boolAttr(window, "AXMain") == true)
    let targetFront = previous?.processIdentifier == ownerPid
    let omitFocus = !isMain
    trace("shelved", "min=\(minimized) main=\(isMain)")
    trace("focus", "omit=\(omitFocus) main=\(isMain) front=\(targetFront) pre=\(usedPreStreamMain)")
    // Raise first. On a parked window this orders it below the active app and changes nothing visible.
    _ = AXUIElementPerformAction(window, "AXRaise" as CFString)
    if let button = stripButton(containing: wid) {
        stagedWindow = window
        _ = AXUIElementPerformAction(button, "AXAddToStage" as CFString)
        // Minimised into the strip: that app is already front, so this does not run and it stays front.
        // Parked by switching apps: another app is front, and AXAddToStage steals focus; hand it back.
        noteAddToStage()
        trace("addToStage", "wid=\(wid)")
        trace("unpark", "addToStage" + msSinceGetAppStart())
        if !minimized, let previous, previous.processIdentifier != ownerPid {
            pendingUndo = PendingUndo(app: previous, ownerPid: ownerPid, wid: wid)
            // Arm the undo now. It fires on a short delay, not when the capture returns.
            armUndo()
        }
        if settle {
            waitUntilCGMatchesAX(window, wid)
        }
        return ["omitFocus": omitFocus, "main": isMain, "front": targetFront, "restored": true, "minimized": minimized, "parked": parked]
    }
    if minimized {
        _ = AXUIElementSetAttributeValue(window, "AXMinimized" as CFString, kCFBooleanFalse)
        trace("unpark", "minimized" + msSinceGetAppStart())
        if settle { waitUntilCGMatchesAX(window, wid) }
    }
    return ["omitFocus": omitFocus, "main": isMain, "front": targetFront, "restored": true, "minimized": minimized, "parked": parked]
}

func windowIdentifierList(_ element: AXUIElement) -> [Int] {
    guard let raw = axCopy(element, "AXWindowsIDs") else { return [] }
    if let values = raw as? [Int] { return values }
    if let values = raw as? [NSNumber] { return values.map { $0.intValue } }
    guard let values = raw as? NSArray else { return [] }
    return values.compactMap { item in (item as? NSNumber)?.intValue }
}

/// WindowManager: application, AXGroup, AXList, AXButton. The button's AXWindowsIDs holds CG window ids.
func stripButton(containing wid: CGWindowID) -> AXUIElement? {
    let target = Int(wid)
    guard target != 0,
          let manager = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.WindowManager").first
    else { return nil }
    let application = AXUIElementCreateApplication(manager.processIdentifier)
    for group in children(application) where roleName(group) == "AXGroup" {
        for list in children(group) where roleName(list) == "AXList" {
            for button in children(list) where roleName(button) == "AXButton" {
                if windowIdentifierList(button).contains(target) { return button }
            }
        }
    }
    return nil
}

/// The window last brought back from Stage Manager's strip. Its pile there holds all windows of the app, and another of them
/// can come out in front; the one that was read stays the one in hand.
var stagedWindow: AXUIElement?

func keepStagedWindow() {
    guard let window = stagedWindow else { return }
    let settled = Date().addingTimeInterval(0.2)
    while undoArmed && Date() < settled { pump(0.01) }
    stagedWindow = nil
    let root = AXUIElementCreateApplication(elementPid(window))
    guard axFrame(window) != nil, let now = focusedWindow(root), !CFEqual(now, window) else { return }
    _ = AXUIElementSetAttributeValue(window, "AXMain" as CFString, kCFBooleanTrue)
    let deadline = Date().addingTimeInterval(0.3)
    while let now = focusedWindow(root), !CFEqual(now, window), Date() < deadline { pump(0.01) }
    trace("keepStagedWindow", "kept=\(focusedWindow(root).map { CFEqual($0, window) } ?? false)")
}

/// The number the window server knows a process by.
func processSerial(_ pid: pid_t) -> (high: UInt32, low: UInt32)? {
    typealias GetFn = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Int32
    guard let found = dlsym(dlopen(nil, RTLD_NOW), "GetProcessForPID") else { return nil }
    var serial = (high: UInt32(0), low: UInt32(0))
    let status = withUnsafeMutablePointer(to: &serial) { unsafeBitCast(found, to: GetFn.self)(pid, UnsafeMutableRawPointer($0)) }
    return status == 0 ? serial : nil
}

func reactivatePrevious(_ app: NSRunningApplication) {
    // activateIgnoringOtherApps is NSApplication.ActivationOptions raw value 2.
    // SetFrontProcess does not hop to the main thread, so a capture holding that thread
    // cannot stall the undo for the length of the screenshot.
    typealias SetFn = @convention(c) (UnsafeMutableRawPointer) -> Int32
    if let setSym = dlsym(dlopen(nil, RTLD_NOW), "SetFrontProcess"), var serial = processSerial(app.processIdentifier) {
        let setFront = unsafeBitCast(setSym, to: SetFn.self)
        if withUnsafeMutablePointer(to: &serial, { setFront(UnsafeMutableRawPointer($0)) }) == 0 { return }
    }
    _ = app.activate(options: NSApplication.ActivationOptions(rawValue: 2))
}

func msSinceAddToStage() -> String {
    guard addToStageAt > 0 else { return "" }
    return String(format: " dt=%.0f", (ProcessInfo.processInfo.systemUptime - addToStageAt) * 1000)
}

func machSecondsNow() -> Double {
    var info = mach_timebase_info_data_t()
    mach_timebase_info(&info)
    let ticks = Double(mach_absolute_time())
    let denom = Double(max(info.denom, 1))
    return ticks * Double(info.numer) / denom / 1_000_000_000
}

func timebaseParts() -> (numer: Double, denom: Double) {
    var info = mach_timebase_info_data_t()
    mach_timebase_info(&info)
    return (Double(info.numer), Double(max(info.denom, 1)))
}

func noteAddToStage() {
    addToStageAt = ProcessInfo.processInfo.systemUptime
    addToStageMach = machSecondsNow()
    addToStageWall = Date().timeIntervalSince1970
    stageNoted = true
    liveCapture?.stamp()
    if let live = liveCapture {
        trace("frameBase", live.baselineTrace())
    } else {
        trace("frameBase", String(format: "rect=none frames=0 addMach=%.3f addUptime=%.3f", addToStageMach, addToStageAt))
    }
    traceStreamStartIfNeeded()
}

func markStreamStart(_ generation: Int) {
    guard generation == streamGeneration else { return }
    streamStartAt = ProcessInfo.processInfo.systemUptime
    traceStreamStartIfNeeded()
}

func traceStreamStartIfNeeded() {
    guard stageNoted, streamStartAt > 0, !streamStartTraced else { return }
    streamStartTraced = true
    trace("streamStart", String(format: "dt=%.0f", (streamStartAt - addToStageAt) * 1000))
}

func msSinceGetAppStart() -> String {
    guard getAppStartedAt > 0 else { return "" }
    return String(format: " since=%.0f", (ProcessInfo.processInfo.systemUptime - getAppStartedAt) * 1000)
}

/// A Stage Manager thumbnail, such as 64×129. A window that is already leaving the strip
/// (111×312) is not one: one side has opened up.
func isStripTile(_ size: (Int, Int)) -> Bool {
    size.0 <= 200 && size.1 <= 200
}

func armUndo() {
    guard let pending = pendingUndo, !undoArmed else { return }
    undoArmed = true
    let origin = addToStageAt > 0 ? addToStageAt : ProcessInfo.processInfo.systemUptime
    undoDue = origin + undoDelay
    let app = pending.app
    let ownerPid = pending.ownerPid
    trace("undoBegin", "pid=\(ownerPid)" + msSinceAddToStage())
    // Not the capture run loop. A blocked main thread was holding this until captureStart.
    DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + undoDelay) {
        reactivatePrevious(app)
        trace("undoEnd", "pid=\(ownerPid)" + msSinceAddToStage())
        let loop = CFRunLoopGetMain()
        CFRunLoopPerformBlock(loop, CFRunLoopMode.commonModes.rawValue) {
            if pendingUndo?.ownerPid == ownerPid {
                pendingUndo = nil
                undoArmed = false
                undoDue = 0
            }
        }
        CFRunLoopWakeUp(loop)
    }
}

func finishPendingUndo() {
    if pendingUndo != nil && !undoArmed { armUndo() }
}

func undoStripFocusSteal(_ previous: NSRunningApplication, _ ownerPid: pid_t, _ wid: CGWindowID) {
    let deadline = Date().addingTimeInterval(1)
    while Date() < deadline {
        pump(0.004)
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == ownerPid {
            traceCG("targetFront", wid)
            reactivatePrevious(previous)
            traceCG("undo", wid)
            return
        }
    }
    trace("undoTimeout", "pid=\(ownerPid)")
}

/// Trace lines are `opensky trace t=<seconds since boot> wall=<unix> <event> <detail>`.
/// `OPENSKY_TRACE=1` prints them on stderr. `OPENSKY_TRACE_FILE=<path>` appends the same lines.
/// Events:
/// - `shelved min=<bool> main=<bool>` before AXRaise. Minimised windows are `main=false`. Parked-by-switching is `main=true`.
/// - `focus omit=<bool> main=<bool> front=<bool>` from that same pre-restore snapshot. Only the getApp read that restored a `main=false` window omits the focus line.
/// - `windowList ready=<bool>` when the ScreenCaptureKit list returns, before AXAddToStage.
/// - `addToStage cg=<w>x<h>` is the origin for the `dt=<ms>` fields below.
/// - `scWindow hit=<bool> n=<count>` after the prefetched list is searched, before AXAddToStage.
/// - `streamStart dt=<ms>` when the capture stream is started. Negative when that is before AXAddToStage.
/// - `handoff dt=<ms>` immediately after AXAddToStage, before any capture work.
/// - `undoBegin dt=<ms>` when the focus undo is armed. A global queue fires it `undoDelay` later, not the capture loop.
/// - `liveFrame ax=<w>x<h> cg=<w>x<h> dt=<ms>` AX size and a fresh CGWindowListCopyWindowInfo read at capture time.
/// - `filter px=<w>x<h> dt=<ms>` after the content filter is built. `px` is points × backing scale.
/// - `captureStart cg=<w>x<h> px=<w>x<h> dt=<ms>` immediately before SCScreenshotManager.captureImage.
/// - `captureRetry cg=<w>x<h>` when that frame is still a strip tile. One retry, then the image is returned.
/// - `undoEnd pid=<pid> cg=<w>x<h> dt=<ms>` when the previous app is reactivated, about 60 ms after addToStage.
/// - `targetFront cg=<w>x<h>`
/// - `undo cg=<w>x<h> dt=<ms>`
/// - `undoTimeout pid=<pid>`
/// - `captureEnd cg=<w>x<h> image=<w>x<h> reported=<w>x<h> dt=<ms>`
/// - `captureMiss wid=<id>`
// The helper never changes its own environment, so both are read once at start.
let traceStderrOn = ProcessInfo.processInfo.environment["OPENSKY_TRACE"] == "1"
let traceFilePath = ProcessInfo.processInfo.environment["OPENSKY_TRACE_FILE"] ?? ""

func traceOn() -> Bool {
    traceStderrOn
}

/// With tracing off this returns before building the line. Callers still build `detail`;
/// the hot ones are guarded by `traceCachedOn`.
func trace(_ event: String, _ detail: @autoclosure () -> String = "") {
    guard traceCachedOn else { return }
    let line = String(format: "opensky trace t=%.3f wall=%.3f ", ProcessInfo.processInfo.systemUptime, Date().timeIntervalSince1970) + event + " " + detail() + "\n"
    if traceOn() {
        fputs(line, stderr)
    }
    let path = traceFilePath
    guard !path.isEmpty else { return }
    guard let data = line.data(using: .utf8) else { return }
    if !FileManager.default.fileExists(atPath: path) {
        FileManager.default.createFile(atPath: path, contents: nil)
    }
    guard let handle = FileHandle(forWritingAtPath: path) else { return }
    do {
        try handle.seekToEnd()
        try handle.write(contentsOf: data)
        try handle.close()
    } catch {
        try? handle.close()
    }
}

/// `boot stage=<name> sinceExecMs=<ms> sinceMainMs=<ms>`: time from the kernel's process
/// start, and from the first top-level statement, to each start-up stage. Trace only.
func processStartWall() -> Double? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0 else { return nil }
    let started = info.kp_proc.p_un.__p_starttime
    return Double(started.tv_sec) + Double(started.tv_usec) / 1_000_000
}

func traceBoot(_ stage: String) {
    guard traceCachedOn else { return }
    let now = Date().timeIntervalSince1970
    let exec = processStartWall().map { String(format: "%.1f", (now - $0) * 1000) } ?? "unknown"
    trace("boot", "stage=\(stage) sinceExecMs=\(exec) sinceMainMs=" + String(format: "%.1f", (now - bootFirstWall) * 1000))
}

func traceCG(_ event: String, _ wid: CGWindowID) {
    guard traceCachedOn else { return }
    if let size = stagePointSize(wid) {
        trace(event, "cg=\(size.0)x\(size.1)")
    } else {
        trace(event, "cg=missing")
    }
}

func waitUntilCGMatchesAX(_ window: AXUIElement, _ wid: CGWindowID) {
    let deadline = Date().addingTimeInterval(1.5)
    while Date() < deadline {
        guard let frame = axFrame(window), let size = stagePointSize(wid) else {
            pump(0.02)
            continue
        }
        let width = Int(frame.width.rounded())
        let height = Int(frame.height.rounded())
        if abs(size.0 - width) <= 2 && abs(size.1 - height) <= 2 { return }
        pump(0.02)
    }
}

func raiseMinimized(_ window: AXUIElement) {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(window, "AXMinimized" as CFString, &value) == .success else { return }
    let minimized: Bool
    if let flag = value as? Bool {
        minimized = flag
    } else if let number = value as? NSNumber {
        minimized = number.boolValue
    } else {
        return
    }
    if minimized {
        _ = AXUIElementSetAttributeValue(window, "AXMinimized" as CFString, kCFBooleanFalse)
    }
}

/// Raw mouse events can also return an observation of the window.
func click(_ message: [String: Any], _ app: NSRunningApplication, _ tree: ActionTree, asActive: Bool = false) throws -> [String: Any]? {
    let window = try tree.keyWindow().element
    let address = try tree.pointerAddress()
    clearRecentCaret()
    if asActive {
        // In front it is the active app already.
        if appIsFrontmost(app) { return (try click(message, app, tree) ?? ["ok": true]).merging(["asActive": "front"]) { $1 } }
        // The mouse event is the one way this goes: nothing else is tried before or after it.
        if let index = number(message["elementIndex"]) { _ = try elementAt(tree, Int(index)) }
        let point = CGPoint(x: number(message["x"]) ?? 0, y: number(message["y"]) ?? 0), duration = number(message["duration"]) ?? 0
        var said: [String: Any] = [:]
        let seen = try lookingFor(message, window, point, page: tree.observedPage()) {
            said = try pressAsActive(app, address) {
                mouse(.leftMouseDown, point, .left, address)
                if duration > 0 { hold(duration) }
                mouse(.leftMouseUp, point, .left, address)
            }
        }
        return (seen ?? ["ok": true]).merging(said) { $1 }
    }
    if try performedAccessibilityClick(message, tree) { return nil }
    if message["accessibilityOnly"] as? Bool == true {
        try fail("action_failed", "The element did not accept an accessibility press")
    }
    let x = number(message["x"]) ?? 0
    let y = number(message["y"]) ?? 0
    let point = CGPoint(x: x, y: y)
    let name = text(message["button"]) ?? "left"
    let count = max(Int(number(message["count"]) ?? 1), 1)
    let duration = number(message["duration"]) ?? 0
    let (eventFlags, codes) = try resolvedKeys(message)
    let pid = app.processIdentifier
    if eventFlags.isEmpty && codes.isEmpty {
        // A point names no element, so the window is walked to find what is under it.
        let current = try tree.full()
        try address.checkBeforePress()
        if try clickAtPoint(current, point, name, count) { return nil }
    }
    if !codes.isEmpty || !eventFlags.isEmpty {
        guard mayPostKeyEvents(app) else {
            try fail("no_focused_element", "Refusing to send keys to a background app")
        }
    }
    let seen = try lookingFor(message, window, point, page: tree.observedPage()) {
        try beforeMouseDown(address)
        if stoppedActs.now { return }
        for code in codes {
            let event = CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: true)
            event?.flags = eventFlags
            postKeyEvent(event, pid)
        }
        let mapped = buttonKind(name)
        for click in 1...count {
            if stoppedActs.now { break }
            mouse(mapped.1, point, mapped.0, address, clicks: click)
            if click == 1 && duration > 0 { hold(duration) }
            mouse(mapped.2, point, mapped.0, address, clicks: click)
        }
        for code in codes.reversed() {
            let event = CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: false)
            event?.flags = eventFlags
            postKeyEvent(event, pid)
        }
    }
    // `bare`: nothing the app lists at this place takes a press, so it went out as a mouse event alone. (Only for a plain click: a control that is listed
    // can be one that takes no other through accessibility.)
    guard eventFlags.isEmpty && codes.isEmpty && count == 1 && (name == "left" || name == "l") else { return seen }
    return (seen ?? ["ok": true]).merging(["bare": true]) { old, _ in old }
}

func valueIsSettable(_ element: AXUIElement) -> Bool {
    var settable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(element, AX.value as CFString, &settable) == .success && settable.boolValue
}

func isTextEntry(_ element: AXUIElement) -> Bool {
    let role = roleName(element)
    return role == "AXTextArea" || role == "AXTextField" || role == "AXComboBox" || role == "AXSearchField"
}

func normalizedText(_ value: String) -> String {
    value.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
}

func containsTyped(_ haystack: String, _ needle: String) -> Bool {
    let left = normalizedText(haystack)
    let right = normalizedText(needle)
    return right.isEmpty || left.contains(right)
}

func selectedRange(_ element: AXUIElement, _ utf16Length: Int) -> (location: Int, length: Int, read: Bool) {
    var location = utf16Length
    var length = 0
    var read = false
    if let raw = axCopy(element, AX.selectedTextRange) {
        var range = CFRange(location: utf16Length, length: 0)
        if AXValueGetValue(raw as! AXValue, .cfRange, &range) {
            location = range.location
            length = range.length
            read = true
        }
    }
    if location < 0 || location > utf16Length { location = utf16Length }
    if length < 0 { length = 0 }
    if location + length > utf16Length { length = utf16Length - location }
    return (location, length, read)
}

func attributeSettable(_ element: AXUIElement, _ attribute: String) -> Bool {
    var settable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success && settable.boolValue
}

func valueLanded(_ element: AXUIElement, _ wanted: String, _ typed: String, _ allowContains: Bool) -> Bool {
    guard let after = axCopy(element, AX.value) as? String else { return false }
    let text = normalizedText(after)
    if text == normalizedText(wanted) { return true }
    let needle = normalizedText(typed).lowercased()
    return allowContains && !needle.isEmpty && text.lowercased().contains(needle)
}

var recentCaret = -1
var lastSelectedText: AXUIElement?

func noteCaret(_ caret: Int) {
    recentCaret = caret
}

func clearRecentCaret() {
    recentCaret = -1
}

func resolvedInsertRange(_ reported: (location: Int, length: Int, read: Bool), _ utf16Length: Int) -> (location: Int, length: Int) {
    if !reported.read, reported.length == 0, reported.location == 0, utf16Length > 0, recentCaret > 0, recentCaret <= utf16Length {
        let caret = recentCaret
        recentCaret = -1
        return (caret, 0)
    }
    return (reported.location, reported.length)
}

func valueWithInsert(_ before: String, _ location: Int, _ length: Int, _ typed: String) -> String {
    let ns = before as NSString
    let loc = min(max(location, 0), ns.length)
    let len = min(max(length, 0), ns.length - loc)
    return ns.replacingCharacters(in: NSRange(location: loc, length: len), with: typed)
}

let secureFieldSubrole = "AXSecureTextField"

func isSecureField(_ element: AXUIElement?) -> Bool {
    guard let element else { return false }
    return axString(element, "AXSubrole") == secureFieldSubrole
}

/// Password fields are left to the person, whichever way the text would get there.
func refuseSecureField(_ element: AXUIElement?) throws {
    if isSecureField(element) { try fail("secure_field", "A password field is filled in by the person") }
}

func insertText(_ element: AXUIElement, _ value: String, _ acceptAnyChange: Bool = false) throws -> Bool {
    try refuseSecureField(element)
    guard valueIsSettable(element) else { return false }
    let rawValue = axCopy(element, AX.value)
    if !(rawValue is String || (rawValue == nil && isTextEntry(element))) { return false }
    let current = (rawValue as? String) ?? ""
    let ns = current as NSString
    let rawRange = selectedRange(element, ns.length)
    let range = resolvedInsertRange(rawRange, ns.length)
    let replacesAll = ns.length == 0 || (range.location == 0 && range.length >= ns.length)
    let updated = replacesAll ? value : valueWithInsert(current, range.location, range.length, value)
    let atRead = valueWithInsert(current, rawRange.location, rawRange.length, value)
    var bySelection = false
    if replacesAll {
        if AXUIElementSetAttributeValue(element, AX.value as CFString, value as CFString) != .success { return false }
    } else if attributeSettable(element, AX.selectedText) {
        bySelection = true
        if AXUIElementSetAttributeValue(element, AX.selectedText as CFString, value as CFString) != .success {
            if AXUIElementSetAttributeValue(element, AX.value as CFString, updated as CFString) != .success { return false }
        }
    } else if AXUIElementSetAttributeValue(element, AX.value as CFString, updated as CFString) != .success {
        return false
    }
    let allowContains = replacesAll && isAddressField(element)
    let deadline = Date().addingTimeInterval(0.6)
    while true {
        let actual = (axCopy(element, AX.value) as? String) ?? ""
        let changed = normalizedText(actual) != normalizedText(current)
        let landed = actual == updated || actual == atRead || valueLanded(element, updated, value, allowContains) || (acceptAnyChange && changed)
        if landed {
            let caretLocation = actual == atRead
                ? rawRange.location + (value as NSString).length
                : (replacesAll ? (value as NSString).length : range.location + (value as NSString).length)
            noteCaret(caretLocation)
            var caret = CFRange(location: caretLocation, length: 0)
            if let boxed = AXValueCreate(.cfRange, &caret) {
                _ = AXUIElementSetAttributeValue(element, AX.selectedTextRange as CFString, boxed)
            }
            return true
        }
        // A page can take the text for its selection and leave the field as it was; the field's value is written then.
        if bySelection && !changed && Date() >= deadline.addingTimeInterval(-0.35) {
            bySelection = false
            _ = AXUIElementSetAttributeValue(element, AX.value as CFString, updated as CFString)
        }
        if Date() >= deadline { break }
        pump(0.05)
    }
    trace("insertText", "current=\(current.count) updated=\(updated.count) range=\(range) raw=\(rawRange) now=\((axCopy(element, AX.value) as? String)?.count ?? -1)")
    try fail("type_failed", "Typed text did not appear in the focused element")
}

func buttonLabels(_ element: AXUIElement) -> [String] {
    var parts = [
        axString(element, AX.title),
        axString(element, AX.description),
        axString(element, AX.identifier),
        axString(element, AX.help),
    ]
    if let value = axCopy(element, AX.value) as? String { parts.append(value) }
    for child in children(element) where roleName(child) == "AXStaticText" || roleName(child) == "AXButton" {
        parts.append(axString(child, AX.title))
        parts.append(axString(child, AX.description))
        if let value = axCopy(child, AX.value) as? String { parts.append(value) }
    }
    return parts.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
}

func buttonTokens(_ character: Character) -> [String] {
    switch character {
    case "+": return ["+", "add", "plus", "addition"]
    case "-": return ["-", "−", "–", "subtract", "minus", "subtraction"]
    case "*": return ["*", "×", "x", "multiply", "times", "multiplication"]
    case "/": return ["/", "÷", "divide", "division"]
    case "=": return ["=", "equals", "equal"]
    case ".": return [".", "decimal", "point", "separator"]
    case "%": return ["%", "percent", "percentage"]
    case "0", "1", "2", "3", "4", "5", "6", "7", "8", "9":
        let words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]
        let index = Int(String(character)) ?? 0
        return [String(character), words[index]]
    default:
        return [String(character).lowercased()]
    }
}

func matchingButton(_ elements: [AXUIElement], _ character: Character) -> AXUIElement? {
    let tokens = buttonTokens(character)
    return elements.first { element in
        roleName(element) == "AXButton"
            && rawActions(element).contains("AXPress")
            && buttonLabels(element).contains { tokens.contains($0) }
    }
}

func looksLikeKeypad(_ elements: [AXUIElement]) -> Bool {
    let digit = matchingButton(elements, "0") != nil || matchingButton(elements, "1") != nil
    let op = matchingButton(elements, "+") != nil || matchingButton(elements, "=") != nil
    return digit && op
}

/// The keypad's buttons come from the last read when it walked the key window (no walk), and
/// from a fresh walk when it did not, when its buttons are gone, or when one key is missing.
func pressButtons(_ tree: ActionTree, _ value: String) throws -> Bool {
    if value.isEmpty { return false }
    var fromRead = false
    var buttons: [AXUIElement]
    if let published = try tree.publishedForKeyWindow() {
        let read = published.filter { $0.role == "AXButton" }.map(\.element)
        // A keypad that was replaced since the read (a mode switch) leaves dead references.
        if read.prefix(3).contains(where: { !elementAlive($0) }) {
            buttons = try tree.full().elements
        } else {
            buttons = read
            fromRead = true
        }
    } else {
        buttons = try tree.full().elements
    }
    if !looksLikeKeypad(buttons) { return false }
    var presses: [AXUIElement] = []
    for character in value {
        let key: Character = character == "\n" || character == "\r" ? "=" : character
        var found = matchingButton(buttons, key)
        if found == nil && fromRead {
            buttons = try tree.full().elements
            fromRead = false
            found = matchingButton(buttons, key)
        }
        guard let element = found else {
            try fail("type_failed", "No button for \(character)")
        }
        presses.append(element)
    }
    // Each press used to be followed by a fixed 20 ms. Now the wait ends when the app reports
    // the press's change (Calculator's display value), and is 20 ms only without one.
    let watch = pressWatch(tree.pid)
    defer { watch?.stop() }
    for element in presses {
        if stoppedActs.now { try fail("stopped", "The call was stopped.") }
        // A notification from the previous press that arrived after its settle ended is
        // handled here, before the count is taken, so it cannot end this press's wait.
        if watch != nil { drainRunLoop() }
        let since = watch?.signal.fired ?? 0
        if AXUIElementPerformAction(element, "AXPress" as CFString) != .success {
            try fail("action_failed", "Button press failed")
        }
        settle(watch, since: since, cap: 0.02, poll: 0.02)
    }
    return true
}

func postChunks(_ value: String, _ app: NSRunningApplication) throws {
    for (typed, character) in value.enumerated() {
        if stoppedActs.now { try fail("stopped", "The call was stopped after \(typed) of \(value.count) characters were typed.") }
        // The app is in front only for this; a person who starts to work meanwhile goes first.
        if broughtForward && personIsActiveNow() {
            try fail("interrupted", "The person started to use the mouse or keyboard after \(typed) of \(value.count) characters were typed. Look before typing the rest.")
        }
        do {
            if character == "\n" || character == "\r" {
                try postKey(36, true, [], app)
                try postKey(36, false, [], app)
            } else {
                try postUnicode(String(character), app)
            }
        } catch let error as DriverError where typed > 0 {
            throw DriverError(code: error.code, message: "The app took no more keys after \(typed) of \(value.count) characters were typed. Look before typing the rest.", typed: (typed, value.count))
        }
        pump(0.012)
    }
}

func ownedFocusedText(_ app: NSRunningApplication) -> AXUIElement? {
    guard let focused = focusedBelongsToApp(app), isTextEntry(focused), valueIsSettable(focused) else { return nil }
    return focused
}

func textProbe(_ app: NSRunningApplication) -> String {
    guard let focused = focusedBelongsToApp(app) else { return "" }
    let value = (axCopy(focused, AX.value) as? String) ?? ""
    return normalizedText(value) + "\u{1e}" + selectionText(focused)
}

func requireTextChange(_ app: NSRunningApplication, _ before: String, _ expected: String) throws {
    let needle = normalizedText(expected)
    let deadline = Date().addingTimeInterval(0.6)
    while true {
        let after = textProbe(app)
        if after != before && (needle.isEmpty || after.contains(needle)) { return }
        if Date() >= deadline { break }
        pump(0.05)
    }
    try fail("type_failed", "Typed text did not appear in the target app")
}

func stripTrailingBreaks(_ value: String) -> String {
    var text = value
    while text.hasSuffix("\n") || text.hasSuffix("\r") { text.removeLast() }
    return text
}

func webAncestor(_ element: AXUIElement) -> AXUIElement? {
    var current: AXUIElement? = element
    var depth = 0
    while let item = current, depth < 30 {
        if roleName(item) == "AXWebArea" { return item }
        current = axElement(item, AX.parent)
        depth += 1
    }
    return nil
}

func isNativeTextView(_ element: AXUIElement) -> Bool {
    let role = roleName(element)
    if role != "AXTextArea" && role != "AXTextField" { return false }
    return webAncestor(element) == nil
}

func elementIsFocused(_ element: AXUIElement, _ app: NSRunningApplication) -> Bool {
    if boolAttr(element, "AXFocused") == true { return true }
    if let focused = focusedBelongsToApp(app), CFEqual(focused, element) { return true }
    return false
}

func focusWebText(_ element: AXUIElement, _ app: NSRunningApplication) {
    if let web = webAncestor(element) {
        _ = AXUIElementSetAttributeValue(web, "AXFocused" as CFString, kCFBooleanTrue)
    }
    _ = AXUIElementSetAttributeValue(elementApp(app), AX.focusedUIElement as CFString, element)
    _ = AXUIElementSetAttributeValue(element, "AXFocused" as CFString, kCFBooleanTrue)
    if elementIsFocused(element, app) { return }
    if let frame = axFrame(element), frame.width > 2, frame.height > 2 {
        let point = CGPoint(x: frame.midX, y: frame.midY)
        guard let window = attachedWindow(elementApp(app)), let address = WindowAddress(app.processIdentifier, window),
              address.frame.contains(point), !stoppedActs.now, typingPauseMs(address.pid) == 0 else { return }
        mouse(.leftMouseDown, point, .left, address)
        mouse(.leftMouseUp, point, .left, address)
        pump(0.05)
    }
}

func focusElement(_ element: AXUIElement, _ app: NSRunningApplication) {
    let root = elementApp(app)
    _ = AXUIElementSetAttributeValue(root, AX.focusedUIElement as CFString, element)
    _ = AXUIElementSetAttributeValue(element, "AXFocused" as CFString, kCFBooleanTrue)
    if let focused = focusedBelongsToApp(app), CFEqual(focused, element) { return }
    if rawActions(element).contains("AXPress") {
        _ = AXUIElementPerformAction(element, "AXPress" as CFString)
    }
    pump(0.05)
    if let window = owningWindow(element) {
        _ = AXUIElementSetAttributeValue(window, AX.focusedUIElement as CFString, element)
    }
}

func isAddressField(_ element: AXUIElement) -> Bool {
    let role = roleName(element)
    guard role == "AXTextField" || role == "AXComboBox" || role == "AXSearchField" else { return false }
    let blob = [
        axString(element, AX.title),
        axString(element, AX.description),
        axString(element, AX.identifier),
        axString(element, AX.help),
        axString(element, "AXPlaceholderValue"),
    ].joined(separator: " ").lowercased()
    return ["address", "url", "location", "omnibox", "smart search", "website"].contains { blob.contains($0) }
}

func addressField(in element: AXUIElement, _ depth: Int) -> AXUIElement? {
    if depth > 8 { return nil }
    if roleName(element) == "AXWebArea" { return nil }
    if isAddressField(element) { return element }
    for child in children(element).prefix(40) {
        if let found = addressField(in: child, depth + 1) { return found }
    }
    return nil
}

func addressField(_ app: NSRunningApplication) -> AXUIElement? {
    guard let window = focusedWindow(elementApp(app)) else { return nil }
    return addressField(in: window, 0)
}

func webArea(in element: AXUIElement, _ depth: Int) -> AXUIElement? {
    if depth > 8 { return nil }
    if roleName(element) == "AXWebArea" { return element }
    for child in children(element).prefix(40) {
        if let found = webArea(in: child, depth + 1) { return found }
    }
    return nil
}

func navigationToken(_ app: NSRunningApplication) -> String {
    guard let window = focusedWindow(elementApp(app)) else { return "" }
    var parts = [axString(window, AX.title)]
    if let web = webArea(in: window, 0) {
        if let url = axCopy(web, AX.url) as? URL { parts.append(url.absoluteString) }
        parts.append(axString(web, AX.title))
    }
    if let url = axCopy(window, AX.url) as? URL { parts.append(url.absoluteString) }
    return parts.joined(separator: "\n")
}

func hostToken(_ value: String) -> String {
    var text = normalizedText(value).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if text.hasPrefix("https://") { text.removeFirst(8) }
    else if text.hasPrefix("http://") { text.removeFirst(7) }
    return text.split(whereSeparator: { $0 == "/" || $0 == "?" || $0 == " " }).first.map(String.init) ?? ""
}

func navigationChanged(_ app: NSRunningApplication, _ before: String, _ expected: String) -> Bool {
    let token = navigationToken(app)
    if !token.isEmpty && token != before { return true }
    let host = hostToken(expected)
    return !host.isEmpty && token.lowercased().contains(host) && token != before
}

func waitForNavigation(_ app: NSRunningApplication, _ before: String, _ expected: String) -> Bool {
    let deadline = Date().addingTimeInterval(1.2)
    while true {
        if navigationChanged(app, before, expected) { return true }
        if Date() >= deadline { return false }
        pump(0.05)
    }
}

func confirmAddress(_ element: AXUIElement, _ app: NSRunningApplication, _ expected: String) throws {
    let before = navigationToken(app)
    if AXUIElementPerformAction(element, "AXConfirm" as CFString) == .success && waitForNavigation(app, before, expected) {
        return
    }
    guard mayPostKeyEvents(app) else {
        try fail("type_failed", "Return did not navigate")
    }
    try postKey(36, true, [], app)
    try postKey(36, false, [], app)
    if waitForNavigation(app, before, expected) { return }
    try fail("type_failed", "Return did not navigate")
}

func typeAddress(_ element: AXUIElement, _ app: NSRunningApplication, _ value: String) throws {
    focusElement(element, app)
    let confirm = value.contains("\n") || value.contains("\r")
    let body = confirm ? stripTrailingBreaks(value) : value
    if try insertText(element, body) {
        if confirm { try confirmAddress(element, app, body) }
        return
    }
    try fail("type_failed", "Typed text did not appear in the focused element")
}

func endsWithBreak(_ value: String) -> Bool {
    value.hasSuffix("\n") || value.hasSuffix("\r")
}

func looksLikeUrl(_ value: String) -> Bool {
    let body = stripTrailingBreaks(value).trimmingCharacters(in: .whitespacesAndNewlines)
    if body.isEmpty { return false }
    if body.contains(where: { $0.isWhitespace || $0.isNewline }) { return false }
    let lowered = body.lowercased()
    if lowered.contains("://") { return true }
    if lowered.hasPrefix("www.") { return true }
    let host = String(lowered.prefix { $0 != "/" && $0 != "?" && $0 != "#" && $0 != ":" })
    if host == "localhost" { return true }
    let labels = host.split(separator: ".", omittingEmptySubsequences: false)
    guard labels.count >= 2, let tld = labels.last, tld.count >= 2, tld.allSatisfy({ $0.isLetter }) else { return false }
    for label in labels {
        if label.isEmpty || label.count > 63 { return false }
        if label.hasPrefix("-") || label.hasSuffix("-") { return false }
        if !label.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" }) { return false }
    }
    return true
}

func typeText(_ message: [String: Any], _ app: NSRunningApplication, _ tree: ActionTree) throws {
    let value = text(message["text"]) ?? ""
    if value.isEmpty { return }
    if try pressButtons(tree, value) { return }
    var saved: AXUIElement?
    if let candidate = lastSelectedText,
       elementPid(candidate) == app.processIdentifier,
       isTextEntry(candidate),
       valueIsSettable(candidate) {
        saved = candidate
    }
    if ownedFocusedText(app) == nil, let saved {
        try refuseSecureField(saved)
        if webAncestor(saved) != nil {
            focusWebText(saved, app)
        } else if !elementIsFocused(saved, app) {
            _ = AXUIElementSetAttributeValue(saved, "AXFocused" as CFString, kCFBooleanTrue)
        }
    }
    let focusedTarget = ownedFocusedText(app) ?? saved
    try refuseSecureField(focusedTarget ?? focusedBelongsToApp(app))
    if let focused = focusedTarget, !isAddressField(focused) {
        if webAncestor(focused) != nil { focusWebText(focused, app) }
        let beforeInsert = attributeText(axCopy(focused, AX.value)) ?? ""
        if (try? insertText(focused, value)) == true { return }
        let afterInsert = attributeText(axCopy(focused, AX.value)) ?? ""
        if !value.isEmpty && afterInsert.contains(value) { return }
        // A field of a page that takes no value from outside, such as an editor that draws its own text, takes real keys. Its
        // app comes forward for them. What such an editor holds can't be read back.
        if webAncestor(focused) != nil, afterInsert == beforeInsert, !appIsFrontmost(app) {
            try briefly(app) {
                if !elementIsFocused(focused, app) { focusWebText(focused, app) }
                guard elementIsFocused(focused, app) else { try fail("no_focused_element", "The field did not take the focus; nothing was typed") }
                try postChunks(value, app)
            }
            return
        }
        if webAncestor(focused) != nil, mayPostKeyEvents(app) {
            let beforeKeys = afterInsert
            try postChunks(value, app)
            let deadline = Date().addingTimeInterval(0.6)
            while Date() < deadline {
                let after = attributeText(axCopy(focused, AX.value)) ?? ""
                if after != beforeKeys && (value.isEmpty || after.contains(value)) { return }
                pump(0.05)
            }
        }
        try fail("type_failed", "Typed text did not appear in the focused element")
    }
    let addressFocused = ownedFocusedText(app).map(isAddressField) ?? false
    let navigate = addressFocused || endsWithBreak(value) || looksLikeUrl(value)
    if navigate, let field = addressFocused ? ownedFocusedText(app) : addressField(app) {
        try typeAddress(field, app, value)
        return
    }
    if addressField(app) != nil {
        try fail("no_focused_element", "No focused text element in the target app")
    }
    guard mayPostKeyEvents(app) else {
        try fail("no_focused_element", "No focused text element in the target app")
    }
    let before = textProbe(app)
    try postChunks(value, app)
    try requireTextChange(app, before, value)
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
    case "quote", "'", "apostrophe": return "'"
    case "grave", "`": return "`"
    case "asciitilde": return "~"
    case "leftbracket", "[": return "["
    case "rightbracket", "]": return "]"
    case "plus", "+": return "+"
    case "question": return "?"
    case "exclam", "exclamation": return "!"
    case "colon": return ":"
    case "at": return "@"
    case "numbersign", "hash": return "#"
    case "dollar": return "$"
    case "percent": return "%"
    case "asciicircum", "caret": return "^"
    case "ampersand": return "&"
    case "asterisk": return "*"
    case "parenleft": return "("
    case "parenright": return ")"
    case "underscore": return "_"
    case "braceleft": return "{"
    case "braceright": return "}"
    case "bar": return "|"
    case "less": return "<"
    case "greater": return ">"
    case "quotedbl": return "\""
    default:
        if name.count == 1 { return name }
        return nil
    }
}

func translateKey(_ code: CGKeyCode, _ modifierState: UInt32) -> String? {
    let unmanaged = TISCopyCurrentKeyboardLayoutInputSource()
        ?? TISCopyCurrentASCIICapableKeyboardLayoutInputSource()
    guard let unmanaged else { return nil }
    let source = unmanaged.takeRetainedValue()
    guard let pointer = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return nil }
    let data = Unmanaged<CFData>.fromOpaque(pointer).takeUnretainedValue()
    guard let bytes = CFDataGetBytePtr(data) else { return nil }
    return bytes.withMemoryRebound(to: UCKeyboardLayout.self, capacity: 1) { layout in
        var dead: UInt32 = 0
        var chars = [UniChar](repeating: 0, count: 8)
        var length = 0
        let status = UCKeyTranslate(
            layout,
            UInt16(code),
            UInt16(kUCKeyActionDisplay),
            modifierState,
            UInt32(LMGetKbdType()),
            OptionBits(kUCKeyTranslateNoDeadKeysMask),
            &dead,
            chars.count,
            &length,
            &chars
        )
        if status != noErr || length <= 0 { return nil }
        return String(utf16CodeUnits: chars, count: length)
    }
}

func modifierState(_ flags: CGEventFlags) -> UInt32 {
    var state: UInt32 = 0
    if flags.contains(.maskShift) { state |= 2 }
    if flags.contains(.maskAlternate) { state |= 8 }
    return state
}

func layoutCode(for glyph: String) -> (code: Int, modifier: UInt32)? {
    let unmanaged = TISCopyCurrentKeyboardLayoutInputSource()
        ?? TISCopyCurrentASCIICapableKeyboardLayoutInputSource()
    guard let unmanaged else { return nil }
    let source = unmanaged.takeRetainedValue()
    guard let pointer = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return nil }
    let data = Unmanaged<CFData>.fromOpaque(pointer).takeUnretainedValue()
    guard let bytes = CFDataGetBytePtr(data) else { return nil }
    let wanted = Array(glyph.utf16)
    return bytes.withMemoryRebound(to: UCKeyboardLayout.self, capacity: 1) { layout in
        let states: [UInt32] = [0, 2, 8, 10]
        for modifier in states {
            for keyCode in 0..<128 {
                var dead: UInt32 = 0
                var chars = [UniChar](repeating: 0, count: 8)
                var length = 0
                let status = UCKeyTranslate(
                    layout,
                    UInt16(keyCode),
                    UInt16(kUCKeyActionDisplay),
                    modifier,
                    UInt32(LMGetKbdType()),
                    OptionBits(kUCKeyTranslateNoDeadKeysMask),
                    &dead,
                    chars.count,
                    &length,
                    &chars
                )
                if status != noErr || Int(length) != wanted.count { continue }
                if Array(chars.prefix(Int(length))) == wanted { return (code: keyCode, modifier: modifier) }
            }
        }
        return nil
    }
}

func explicitCharacter(_: String, _ glyph: String, _ code: Int?, _ flags: CGEventFlags) -> (text: String, code: Int, modifier: UInt32)? {
    let state = modifierState(flags)
    // shift+slash is the US slash key, not the key that currently produces "/".
    if let code {
        guard let produced = translateKey(CGKeyCode(code), state), !produced.isEmpty else { return nil }
        return (produced, code, state)
    }
    if let hit = layoutCode(for: glyph) {
        guard let produced = translateKey(CGKeyCode(hit.code), state), !produced.isEmpty else { return nil }
        return (produced, hit.code, state)
    }
    return nil
}

func postLayoutKey(_ code: Int, _ modifier: UInt32, _ app: NSRunningApplication) throws {
    var postFlags = CGEventFlags()
    if modifier & 2 != 0 { postFlags.insert(.maskShift) }
    if modifier & 8 != 0 { postFlags.insert(.maskAlternate) }
    let key = CGKeyCode(code)
    try postKey(key, true, postFlags, app)
    try postKey(key, false, postFlags, app)
}

func resolveKey(_ name: String, _ fallback: Int?) -> (code: Int, shift: Bool)? {
    switch name.lowercased() {
    case "keypad_enter", "keypadenter", "kp_enter":
        return (76, false)
    default:
        break
    }
    if let glyph = keyGlyph(name), let mapped = layoutCode(for: glyph) {
        return (mapped.code, (mapped.modifier & 2) != 0)
    }
    if let fallback { return (fallback, false) }
    return nil
}

func isReturnKey(_ name: String, _ code: CGKeyCode) -> Bool {
    let folded = name.lowercased()
    return code == 36 || code == 76 || folded == "return" || folded == "enter" || folded == "kp_enter" || folded == "keypad_enter" || folded == "keypadenter"
}

func findPressable(_ root: AXUIElement, _ character: Character, _ limit: Int) -> AXUIElement? {
    var seen = 0
    func visit(_ element: AXUIElement) -> AXUIElement? {
        if seen >= limit { return nil }
        seen += 1
        if roleName(element) == "AXButton", matchingButton([element], character) != nil { return element }
        for child in children(element) {
            if let found = visit(child) { return found }
        }
        return nil
    }
    return visit(root)
}

func defaultButton(_ root: AXUIElement, _ limit: Int) -> AXUIElement? {
    var seen = 0
    func visit(_ element: AXUIElement) -> AXUIElement? {
        if seen >= limit { return nil }
        seen += 1
        if roleName(element) == "AXButton" && axString(element, "AXSubrole") == "AXDefaultButton" && rawActions(element).contains("AXPress") {
            return element
        }
        for child in children(element) {
            if let found = visit(child) { return found }
        }
        return nil
    }
    return visit(root)
}

func labelMatches(_ labels: [String], _ tokens: [String]) -> Bool {
    labels.contains { label in
        tokens.contains { token in
            if token.count <= 2 { return label == token }
            return label == token || label.contains(token)
        }
    }
}

func isAllClearLabel(_ label: String) -> Bool {
    label == "ac" || label == "allclear" || label == "all clear" || label.contains("all clear") || label.contains("allclear")
}

func isEntryClearLabel(_ label: String) -> Bool {
    label == "c" || label == "clear"
}

func clearButton(_ buttons: [AXUIElement], _ allClear: Bool) -> AXUIElement? {
    buttons.first { element in
        rawActions(element).contains("AXPress") && buttonLabels(element).contains { label in
            allClear ? isAllClearLabel(label) : isEntryClearLabel(label)
        }
    }
}

/// A keypad press (Clear, All Clear, a key from press_key). The 50 ms that followed it ends
/// early when the app reports the change.
func pressOne(_ element: AXUIElement) throws {
    let watch = pressWatch(elementPid(element))
    defer { watch?.stop() }
    if AXUIElementPerformAction(element, "AXPress" as CFString) != .success {
        try fail("action_failed", "Button press failed")
    }
    settle(watch, since: 0, cap: 0.05, poll: 0.05)
}

func pressAllClear(_ app: NSRunningApplication) throws -> Bool {
    guard let window = focusedWindow(elementApp(app)) else { return false }
    let buttons = windowButtons(window, 400)
    if !looksLikeKeypad(buttons) { return false }
    if let all = clearButton(buttons, true) {
        try pressOne(all)
        return true
    }
    guard let entry = clearButton(buttons, false) else { return false }
    try pressOne(entry)
    let again = windowButtons(window, 400)
    if let next = clearButton(again, true) ?? clearButton(again, false) {
        try pressOne(next)
    }
    return true
}

func keypadCharacter(_ name: String) -> String? {
    let folded = name.lowercased()
    if folded.count == 4, folded.hasPrefix("kp_"), let digit = folded.last, digit.isNumber {
        return String(digit)
    }
    switch folded {
    case "kp_add", "kp_plus": return "+"
    case "kp_subtract", "kp_minus": return "-"
    case "kp_multiply": return "*"
    case "kp_divide": return "/"
    case "kp_decimal": return "."
    case "kp_equal", "kp_equals": return "="
    default: return nil
    }
}

func keypadTokens(_ name: String) -> [String]? {
    switch name.lowercased() {
    case "delete", "del", "backspace", "bksp":
        return ["delete", "backspace", "del"]
    default:
        if let glyph = keypadCharacter(name), let character = glyph.first {
            return buttonTokens(character)
        }
        guard let glyph = keyGlyph(name), glyph.count == 1, let character = glyph.first else { return nil }
        return buttonTokens(character)
    }
}

func looksLikeKeypadWindow(_ app: NSRunningApplication) -> Bool {
    guard let window = focusedWindow(elementApp(app)) else { return false }
    return looksLikeKeypad(windowButtons(window, 400))
}

func pressProducedOnKeypad(_ app: NSRunningApplication, _ produced: String) throws -> Bool {
    guard produced.count == 1, let character = produced.first, looksLikeKeypadWindow(app) else { return false }
    guard let window = focusedWindow(elementApp(app)) else { return false }
    guard let element = matchingButton(windowButtons(window, 400), character) else { return false }
    try pressOne(element)
    return true
}

func windowButtons(_ root: AXUIElement, _ limit: Int) -> [AXUIElement] {
    var buttons: [AXUIElement] = []
    func visit(_ element: AXUIElement) {
        if buttons.count >= limit { return }
        if roleName(element) == "AXButton" { buttons.append(element) }
        for child in children(element) {
            if buttons.count >= limit { return }
            visit(child)
        }
    }
    visit(root)
    return buttons
}

func pressKeypadKey(_ app: NSRunningApplication, _ name: String) throws -> Bool {
    let folded = name.lowercased()
    if folded == "escape" || folded == "esc" { return try pressAllClear(app) }
    guard let tokens = keypadTokens(name), let window = focusedWindow(elementApp(app)) else { return false }
    let buttons = windowButtons(window, 400)
    if !looksLikeKeypad(buttons) { return false }
    guard let element = buttons.first(where: { rawActions($0).contains("AXPress") && labelMatches(buttonLabels($0), tokens) }) else {
        return false
    }
    let watch = pressWatch(app.processIdentifier)
    defer { watch?.stop() }
    if AXUIElementPerformAction(element, "AXPress" as CFString) != .success {
        try fail("action_failed", "Button press failed")
    }
    settle(watch, since: 0, cap: 0.02, poll: 0.02)
    return true
}

func deliverReturn(_ app: NSRunningApplication) throws {
    // Calculator Return presses Equals. TextEdit inserts the newline after the digit.
    if looksLikeKeypadWindow(app), let window = focusedWindow(elementApp(app)) {
        if let equals = findPressable(window, "=", 240),
           AXUIElementPerformAction(equals, "AXPress" as CFString) == .success { return }
    }
    if let focused = ownedFocusedText(app) {
        if isAddressField(focused) {
            try confirmAddress(focused, app, (axCopy(focused, AX.value) as? String) ?? "")
            return
        }
        if try insertText(focused, "\n") { return }
        try fail("type_failed", "Return did not change the text")
    }
    if let window = focusedWindow(elementApp(app)) {
        if let equals = findPressable(window, "=", 240),
           AXUIElementPerformAction(equals, "AXPress" as CFString) == .success { return }
        if let button = defaultButton(window, 240),
           AXUIElementPerformAction(button, "AXPress" as CFString) == .success { return }
    }
    guard mayPostKeyEvents(app) else {
        try fail("no_focused_element", "No focused text element in the target app")
    }
    let focused = focusedBelongsToApp(app)
    let before = textProbe(app)
    try postKey(36, true, [], app)
    try postKey(36, false, [], app)
    if let focused, isTextEntry(focused) {
        try requireTextChange(app, before, "\n")
    }
}

func isEscapeKey(_ name: String, _ code: CGKeyCode) -> Bool {
    let folded = name.lowercased()
    return code == 53 || folded == "escape" || folded == "esc"
}

func cancelElement(_ element: AXUIElement) -> Bool {
    guard rawActions(element).contains("AXCancel") else { return false }
    return AXUIElementPerformAction(element, "AXCancel" as CFString) == .success
}

func closeOpenMenu(_ app: NSRunningApplication) -> Bool {
    let root = elementApp(app)
    var closed = false
    if let focused = axElement(root, AX.focusedUIElement) {
        var current: AXUIElement? = focused
        var depth = 0
        while let item = current, depth < 8 {
            let role = roleName(item)
            if role == "AXMenu" || role == "AXMenuBarItem" || role == "AXMenuItem" {
                if cancelElement(item) { closed = true }
            }
            current = axElement(item, AX.parent)
            depth += 1
        }
    }
    if let rawMenu = axCopy(root, AX.menuBar), let bar = axElementValue(rawMenu) {
        for item in children(bar) where roleName(item) == "AXMenuBarItem" {
            let showing = menuOpen(item) || menuRemembered(item, app.processIdentifier)
            if !showing { continue }
            if cancelElement(item) { closed = true }
            for child in children(item) where roleName(child) == "AXMenu" {
                if cancelElement(child) { closed = true }
            }
        }
    }
    forgetMenus(app.processIdentifier)
    return closed
}

func deliverCharacter(_ app: NSRunningApplication, _ keys: [(String, Int?)], _ flags: CGEventFlags) throws -> Bool {
    if keys.count != 1 { return false }
    if !flags.intersection([.maskCommand, .maskControl]).isEmpty { return false }
    let name = keys[0].0
    guard let glyph = keyGlyph(name) else { return false }
    try refuseSecureField(focusedBelongsToApp(app))
    let explicit = !flags.intersection([.maskShift, .maskAlternate]).isEmpty
    let produced: String
    let send: () throws -> Void
    if explicit {
        guard let mapped = explicitCharacter(name, glyph, keys[0].1, flags) else {
            try fail("type_failed", "The layout did not produce a character")
        }
        produced = mapped.text
        send = { try postLayoutKey(mapped.code, mapped.modifier, app) }
    } else {
        produced = glyph
        send = {
            if let mapped = layoutCode(for: glyph) {
                try postLayoutKey(mapped.code, mapped.modifier, app)
            } else {
                try postUnicode(glyph, app)
            }
        }
    }
    if looksLikeKeypadWindow(app) {
        let before = textProbe(app)
        if try pressProducedOnKeypad(app, produced) { return true }
        if let focused = ownedFocusedText(app) {
            if try insertText(focused, produced, true) { return true }
        }
        if textProbe(app) != before { return true }
        guard mayPostKeyEvents(app) else {
            try fail("no_focused_element", "No focused text element in the target app")
        }
        try send()
        if textProbe(app) != before || ownedFocusedText(app) == nil { return true }
        try fail("type_failed", "Typed text did not appear in the focused element")
    }
    if let focused = ownedFocusedText(app) {
        if try insertText(focused, produced) { return true }
        try fail("type_failed", "Typed text did not appear in the focused element")
    }
    guard mayPostKeyEvents(app) else {
        try fail("no_focused_element", "No focused text element in the target app")
    }
    let before = textProbe(app)
    try send()
    try requireTextChange(app, before, produced)
    return true
}

func pasteboardHTML() -> String {
    NSPasteboard.general.string(forType: .html) ?? ""
}

func postCommandV(_ app: NSRunningApplication) throws {
    guard mayPostKeyEvents(app) else {
        try fail("no_focused_element", "No focused text element in the target app")
    }
    try postKey(9, true, .maskCommand, app)
    try postKey(9, false, .maskCommand, app)
}

func firstTextArea(_ element: AXUIElement, _ depth: Int) -> AXUIElement? {
    if depth > 6 { return nil }
    if roleName(element) == "AXTextArea" && valueIsSettable(element) { return element }
    for child in children(element).prefix(30) {
        if let found = firstTextArea(child, depth + 1) { return found }
    }
    return nil
}

func waitForOwnedText(_ app: NSRunningApplication) -> AXUIElement? {
    let first = Date().addingTimeInterval(0.4)
    while Date() < first {
        if let focused = ownedFocusedText(app) { return focused }
        pump(0.05)
    }
    if let window = focusedWindow(elementApp(app)), let area = firstTextArea(window, 0) {
        focusElement(area, app)
    }
    let second = Date().addingTimeInterval(0.3)
    while Date() < second {
        if let focused = ownedFocusedText(app) { return focused }
        pump(0.05)
    }
    return ownedFocusedText(app)
}

/// Whether the app was seen to take the paste of this request; nil for a request that is none, or one whose text was read back.
var pasteTaken: Bool?
/// How long an app has to take a paste.
let pasteBound = 2.0

/// Sends the keys of a paste and waits until the field with the focus has changed. A field that can't be read tells nothing: its app has a second then.
func seeingPaste(_ app: NSRunningApplication?, _ send: () -> Void) {
    let field = app.flatMap(focusedBelongsToApp)
    func state() -> String? {
        guard let field, let value = axCopy(field, AX.value) as? String else { return nil }
        let caret = selectedRange(field, (value as NSString).length)
        return "\(caret.location) \(caret.length) " + value
    }
    let before = state()
    send()
    pasteTaken = false
    guard let before else { hold(1); return }
    let deadline = Date().addingTimeInterval(pasteBound)
    while Date() < deadline, !stoppedActs.now {
        if let now = state(), now != before { pasteTaken = true; return }
        pump(0.05)
    }
}

func deliverPaste(_ app: NSRunningApplication) throws {
    try refuseSecureField(focusedBelongsToApp(app))
    let rich = pasteboardHTML()
    if !rich.isEmpty {
        guard let focused = waitForOwnedText(app) else {
            try fail("no_focused_element", "No focused text element in the target app")
        }
        focusElement(focused, app)
        let before = (axCopy(focused, AX.value) as? String) ?? ""
        try postCommandV(app)
        pasteTaken = false
        let deadline = Date().addingTimeInterval(pasteBound)
        while Date() < deadline, !stoppedActs.now {
            let after = (axCopy(focused, AX.value) as? String) ?? ""
            if after != before { pasteTaken = true; return }
            pump(0.05)
        }
        return
    }
    let value = NSPasteboard.general.string(forType: .string) ?? ""
    if value.isEmpty { try fail("type_failed", "The clipboard is empty") }
    guard let focused = ownedFocusedText(app) else {
        try fail("no_focused_element", "No focused text element in the target app")
    }
    if try insertText(focused, value) { return }
    try fail("type_failed", "Paste did not appear in the focused element")
}

/// The text of a plain paste, put into the field with the focus as a paste puts it there, with the clipboard left alone. False where the field takes no text
/// that way: nothing was done then, and the paste goes on over the clipboard. `sure`: only into a text of the app's own, never a page's, and a field that took
/// nothing is left to the real paste; text that was seen to change in another way is never sent twice.
func pasteDirectly(_ value: String, _ app: NSRunningApplication, sure: Bool = false) throws -> Bool {
    try refuseSecureField(focusedBelongsToApp(app))
    guard !value.isEmpty, let focused = ownedFocusedText(app), !sure || isNativeTextView(focused) else { return false }
    let before = axCopy(focused, AX.value) as? String
    // Where the text goes in has to be known, as the real paste knows it.
    if sure, let before, !before.isEmpty, !selectedRange(focused, (before as NSString).length).read { return false }
    do { return try insertText(focused, value) } catch let error as DriverError where sure && error.code == "type_failed" {
        if let before, axCopy(focused, AX.value) as? String == before { return false }
        throw error
    }
}

/// Whether the app in front is there only for the act under way.
var broughtForward = false

/// Keys reach an app through macOS only while it is in front. For one that is not, it comes forward for this moment and the
/// person's window is put back; not while the person is using the mouse or keyboard, or a question of macOS is open: keys posted to one
/// app were seen to go to another that had the keyboard, and a question can have it without being in front.
func briefly(_ app: NSRunningApplication, _ act: () throws -> Void) throws {
    if personIsActiveNow() { try fail("person_active", "The person is using the mouse or keyboard") }
    if let question = systemQuestion() { try fail("off_limits", keysHeld(question)) }
    let previous = NSWorkspace.shared.frontmostApplication
    actBehind = nil
    lastActHow = "brief"
    broughtForward = true
    defer { broughtForward = false }
    func inFront(_ one: NSRunningApplication) -> Bool {
        let deadline = Date().addingTimeInterval(1.5)
        while !appIsFrontmost(one) && !one.isTerminated && Date() < deadline { pump(0.01) }
        return appIsFrontmost(one)
    }
    defer {
        if let previous, previous.processIdentifier != app.processIdentifier, !previous.isTerminated {
            reactivatePrevious(previous)
            if !inFront(previous) { trace("briefly", "the window in front was not put back") }
        }
    }
    reactivatePrevious(app)
    guard inFront(app) else { try fail("no_focused_element", "The app did not come forward; no key was sent") }
    let deadline = Date().addingTimeInterval(0.5)
    while focusedBelongsToApp(app) == nil && Date() < deadline { pump(0.01) }
    try act()
    pump(0.1)
}

func pressKey(_ message: [String: Any], _ app: NSRunningApplication) throws {
    let (eventFlags, keys) = combo(from: message)
    let names = keys.map { $0.0 }
    if names.contains(where: isNavigationKey) { clearRecentCaret() }
    if names.contains(where: { $0.lowercased() == "tab" }) { lastSelectedText = nil }
    let (resolvedFlags, codes) = try resolvedKeys(message)
    if codes.isEmpty && eventFlags.isEmpty && !names.contains(where: isTypingName) {
        try fail("key_not_found", "keyNotFound(\"\")")
    }
    let paired = !codes.isEmpty && codes.count == names.count
    let returning = paired && eventFlags.isEmpty && zip(names, codes).allSatisfy { isReturnKey($0.0, $0.1) }
    if returning {
        try deliverReturn(app)
        return
    }
    let escaping = paired && eventFlags.isEmpty && zip(names, codes).allSatisfy { isEscapeKey($0.0, $0.1) }
    if escaping && closeOpenMenu(app) { return }
    let pasting = eventFlags.contains(.maskCommand)
        && !eventFlags.contains(.maskShift)
        && !eventFlags.contains(.maskControl)
        && !eventFlags.contains(.maskAlternate)
        && names.count == 1
        && names[0].lowercased() == "v"
    if pasting {
        try deliverPaste(app)
        return
    }
    if names.count == 1 && eventFlags.intersection([.maskCommand, .maskControl]).isEmpty {
        if eventFlags.isEmpty, try pressKeypadKey(app, names[0]) { return }
        if let glyph = keypadCharacter(names[0]), try deliverCharacter(app, [(glyph, nil)], eventFlags) { return }
    }
    if try deliverCharacter(app, keys, eventFlags) { return }
    if codes.isEmpty && resolvedFlags.isEmpty { return }
    let duration = number(message["duration"]) ?? 0
    if appIsFrontmost(app) { try postChord(app, resolvedFlags, codes, duration) } else {
        try briefly(app) { try postChord(app, resolvedFlags, codes, duration) }
    }
}

/// How the act of this request reached its app: "background", or "brief" when the app came forward for a moment. nil for a
/// request that is no act.
var lastActHow: String?

func postChord(_ app: NSRunningApplication, _ resolvedFlags: CGEventFlags, _ codes: [CGKeyCode], _ duration: Double) throws {
    guard mayPostKeyEvents(app) else {
        try fail("no_focused_element", "No focused element in the target app")
    }
    if stoppedActs.now { return }
    let pid = app.processIdentifier
    for code in codes {
        let event = CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: true)
        event?.flags = resolvedFlags
        postKeyEvent(event, pid)
    }
    if duration > 0 { hold(min(duration, 10)) }
    for code in codes.reversed() {
        let event = CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: false)
        event?.flags = resolvedFlags
        postKeyEvent(event, pid)
    }
}

func attributeText(_ raw: CFTypeRef?) -> String? {
    if let value = raw as? String { return value }
    if let value = raw as? NSNumber { return value.stringValue }
    return nil
}

/// Sets a control whose value is a number, as a slider's. Returns what it holds where it took another one: its own step, or its end. A text would be refused.
func setNumber(_ element: AXUIElement, _ before: NSNumber, _ wanted: Double) throws -> String? {
    _ = AXUIElementSetAttributeValue(element, AX.value as CFString, NSNumber(value: wanted))
    let deadline = Date().addingTimeInterval(0.4)
    while true {
        let now = axCopy(element, AX.value) as? NSNumber ?? before
        if abs(now.doubleValue - wanted) <= max(1e-9, abs(wanted) * 1e-6) { return nil }
        if Date() >= deadline {
            if now != before { return now.stringValue }
            try fail("not_editable", "Element value did not change")
        }
        pump(0.02)
    }
}

/// Returns what the field holds where the app made something else of the value.
func setValue(_ message: [String: Any], _ tree: ActionTree) throws -> String? {
    clearRecentCaret()
    let element = try elementAt(tree, Int(number(message["elementIndex"]) ?? -1))
    let value = text(message["value"]) ?? ""
    try refuseSecureField(element)
    guard valueIsSettable(element) else {
        try fail("not_editable", "Element value is not settable")
    }
    if let before = axCopy(element, AX.value) as? NSNumber, let wanted = Double(value), wanted.isFinite {
        return try setNumber(element, before, wanted)
    }
    let app = NSRunningApplication(processIdentifier: tree.pid)
    if webAncestor(element) != nil, let app {
        focusWebText(element, app)
    }
    _ = AXUIElementSetAttributeValue(element, AX.value as CFString, value as CFString)
    if attributeText(axCopy(element, AX.value)) == value { return nil }
    pump(0.05)
    if attributeText(axCopy(element, AX.value)) == value { return nil }
    if webAncestor(element) != nil, let app {
        let current = attributeText(axCopy(element, AX.value)) ?? ""
        var all = CFRange(location: 0, length: (current as NSString).length)
        if let boxed = AXValueCreate(.cfRange, &all) {
            _ = AXUIElementSetAttributeValue(element, AX.selectedTextRange as CFString, boxed)
        }
        if (try? insertText(element, value, true)) == true { return nil }
        if attributeText(axCopy(element, AX.value)) == value { return nil }
        if mayPostKeyEvents(app) {
            try postKey(0, true, .maskCommand, app)
            try postKey(0, false, .maskCommand, app)
            try postChunks(value, app)
            pump(0.05)
            if attributeText(axCopy(element, AX.value)) == value { return nil }
        }
    }
    try fail("not_editable", "Element value did not change")
}

/// Where a text stands in a field's text. Accessibility counts UTF-16 units, so an emoji before it is two places and not one.
func textPlaces(_ haystack: String, _ needle: String, _ prefix: String?, _ suffix: String?) -> [NSRange] {
    var places: [NSRange] = []
    var search = haystack.startIndex
    while search <= haystack.endIndex, let range = haystack.range(of: needle, range: search..<haystack.endIndex) {
        if prefix.map({ haystack[..<range.lowerBound].hasSuffix($0) }) ?? true, suffix.map({ haystack[range.upperBound...].hasPrefix($0) }) ?? true {
            places.append(NSRange(range, in: haystack))
        }
        if needle.isEmpty { break }
        search = haystack.index(after: range.lowerBound)
    }
    return places
}

func selectText(_ message: [String: Any], _ tree: ActionTree) throws -> [String: Any] {
    clearRecentCaret()
    let element = try elementAt(tree, Int(number(message["elementIndex"]) ?? -1))
    let needle = text(message["text"]) ?? ""
    let prefix = text(message["prefix"])
    let suffix = text(message["suffix"])
    let mode = text(message["selectionType"]) ?? "text"
    let haystack = axCopy(element, AX.value) as? String ?? ""
    let matches = textPlaces(haystack, needle, prefix, suffix)
    if matches.isEmpty { try fail("text_not_found", "No match for \(needle)") }
    if matches.count > 1 { try fail("ambiguous_match", "More than one match for \(needle)") }
    let start = matches[0].location
    let end = mode == "cursor_before" ? start : NSMaxRange(matches[0])
    let caret = mode == "cursor_before" ? start : end
    var range = CFRange(location: mode == "text" ? start : caret, length: mode == "text" ? matches[0].length : 0)
    if let value = AXValueCreate(.cfRange, &range) {
        let error = AXUIElementSetAttributeValue(element, AX.selectedTextRange as CFString, value)
        if error != .success { try fail("select_failed", "Could not set the selection (\(error.rawValue))") }
    }
    lastSelectedText = element
    if let app = NSRunningApplication(processIdentifier: tree.pid), !elementIsFocused(element, app) || webAncestor(element) != nil {
        if isNativeTextView(element) {
            _ = AXUIElementSetAttributeValue(element, "AXFocused" as CFString, kCFBooleanTrue)
        } else {
            focusWebText(element, app)
            if let again = AXValueCreate(.cfRange, &range) {
                _ = AXUIElementSetAttributeValue(element, AX.selectedTextRange as CFString, again)
            }
        }
    }
    noteCaret(caret)
    return ["start": start, "end": end, "caret": caret]
}

func secondary(_ message: [String: Any], _ tree: ActionTree) throws {
    let element = try elementAt(tree, Int(number(message["elementIndex"]) ?? -1))
    let action = text(message["action"]) ?? ""
    let wanted = friendlyAction(action)
    let rawWanted = axActionName(wanted)
    let raw = rawActions(element)
    guard let actual = raw.first(where: { $0 == action || $0 == rawWanted || friendlyAction($0) == wanted }) else {
        try fail("unknown_action", "Element exposes \(actions(element)), not \(action)")
    }
    let hostWindow = owningWindow(element)
    let beforeFrame = hostWindow.flatMap(axFrame)
    let error = AXUIElementPerformAction(element, actual as CFString)
    if error != .success {
        var happened = false
        if wanted == "zoom" {
            pump(0.08)
            if framesDiffer(beforeFrame, hostWindow.flatMap(axFrame)) {
                happened = true
            } else if let hostWindow, let button = zoomButton(hostWindow) {
                let pressed = AXUIElementPerformAction(button, "AXPress" as CFString)
                pump(0.08)
                happened = pressed == .success || framesDiffer(beforeFrame, axFrame(hostWindow))
            }
        }
        if !happened { try fail("action_failed", "Action \(wanted) failed (\(error.rawValue))") }
    }
    if roleName(element) == "AXMenuBarItem" && (wanted == "press" || actual == "AXPress" || actual == "AXShowMenu") {
        rememberMenu(element, tree.pid)
        waitForMenu(element)
    }
}

/// All that a clipboard holds, each item in each of its forms: a picture, files or a formatted text come back whole after a paste.
struct KeptClipboard {
    var items: [[(type: NSPasteboard.PasteboardType, data: Data)]]

    init(_ board: NSPasteboard) {
        items = (board.pasteboardItems ?? []).map { item in item.types.compactMap { type in item.data(forType: type).map { (type, $0) } } }
    }

    /// Whether it held anything but plain text.
    var rich: Bool {
        items.contains { $0.contains { !plainForm($0.type) } }
    }

    func putBack(_ board: NSPasteboard) {
        board.clearContents()
        board.writeObjects(items.filter { !$0.isEmpty }.map { forms in
            let item = NSPasteboardItem()
            for form in forms { item.setData(form.data, forType: form.type) }
            return item
        })
    }
}

/// What the person's clipboard held when it was last asked for, under the number the answer gave it. Let go of once it is back there. (The numbers begin at
/// the time, so that one an earlier helper gave means nothing here.)
var keptClipboard: (number: Int, whole: KeptClipboard?) = (Int(Date().timeIntervalSince1970), nil)
/// The clipboard's count after the script's own text was put there, and that text's forms beside the plain one.
var ownClipboard: (change: Int, more: Set<NSPasteboard.PasteboardType>) = (-1, [])

/// Why a clipboard that holds something gave nothing. macOS asks the person before a program reads what another one copied, and says no by itself where they
/// chose that.
func clipboardUnread(macOSAsks: Bool) -> String {
    let lost = "a paste would lose what the person has copied. Nothing was pasted; type the text instead."
    return macOSAsks
        ? "macOS did not let OpenSky Helper read the clipboard, and \(lost) The person can allow it in System Settings > Privacy & Security > Paste from Other Apps."
        : "What is on the clipboard can't be read now, and \(lost)"
}

func macOSAsks(_ board: NSPasteboard) -> Bool {
    // (Its default is to ask on the general clipboard, and to allow every other.)
    if #available(macOS 15.4, *) { return board.accessBehavior == .ask || board.accessBehavior == .alwaysDeny || (board.accessBehavior == .default && board.name == .general) }
    return false
}

func clipboardGet() throws -> [String: Any] {
    let board = NSPasteboard.general
    let copied = KeptClipboard(board)
    if board.types?.isEmpty == false, copied.items.allSatisfy(\.isEmpty) {
        try fail("clipboard_unavailable", clipboardUnread(macOSAsks: macOSAsks(board)))
    }
    keptClipboard = (keptClipboard.number + 1, copied)
    return [
        "kept": keptClipboard.number,
        "rich": keptClipboard.whole?.rich == true,
        "text": board.string(forType: .string) ?? "",
        "html": board.string(forType: .html) ?? "",
        "markdown": board.string(forType: .string) ?? "",
        "format": "text",
    ]
}

func edgeSpaceSpan(_ spaces: String) -> String {
    "<span style=\"white-space:pre\">" + spaces + "</span>"
}

func preserveEdgeSpaces(_ fragment: String) -> String {
    var start = fragment.startIndex
    while start < fragment.endIndex && fragment[start] == " " {
        start = fragment.index(after: start)
    }
    var end = fragment.endIndex
    while end > start {
        let previous = fragment.index(before: end)
        if fragment[previous] != " " { break }
        end = previous
    }
    if start == fragment.startIndex && end == fragment.endIndex { return fragment }
    let lead = String(fragment[..<start])
    let trail = String(fragment[end...])
    let core = String(fragment[start..<end])
    return (lead.isEmpty ? "" : edgeSpaceSpan(lead)) + core + (trail.isEmpty ? "" : edgeSpaceSpan(trail))
}

func htmlPasteboard(_ fragment: String) -> String {
    let kept = preserveEdgeSpaces(fragment)
    let body = kept.contains("<html") ? kept : """
    <!DOCTYPE html><html><head><meta charset="utf-8"></head><body><!--StartFragment-->\(kept)<!--EndFragment--></body></html>
    """
    return body
}

func plainForm(_ type: NSPasteboard.PasteboardType) -> Bool {
    type == .string || type.rawValue.contains("plain-text") || type.rawValue == "NSStringPboardType" || type.rawValue.contains("54455854")
}

/// What stands on the clipboard where the script's own text was put: "own", that text, also when a program wrote it there anew in the same forms; "left", the
/// same words with more to them, as somebody copied them; "newer", something else. What the person copied before goes back over the first alone.
func clipboardSince(_ board: NSPasteboard, over: String) -> String {
    if board.changeCount == ownClipboard.change { return "own" }
    if (board.string(forType: .string) ?? "") != over { return "newer" }
    let more = Set((board.types ?? []).filter { !plainForm($0) })
    return ownClipboard.change < 0 || more.isSubset(of: ownClipboard.more) ? "own" : "left"
}

/// What came of it: "whole"; "part" when only the text of what the person had copied is still known here; "newer" or "left" when nothing was put back
/// (`clipboardSince`).
func clipboardSet(_ message: [String: Any], _ board: NSPasteboard = .general) -> String {
    if let over = text(message["over"]) {
        let there = clipboardSince(board, over: over)
        if there != "own" {
            // (Only the copy that was meant is let go of.)
            if whole(message["kept"]) == keptClipboard.number { keptClipboard.whole = nil }
            return there
        }
    }
    if let number = whole(message["kept"]), number == keptClipboard.number {
        keptClipboard.whole?.putBack(board)
        keptClipboard.whole = nil
        return "whole"
    }
    defer { ownClipboard = (board.changeCount, Set((board.types ?? []).filter { !plainForm($0) })) }
    let put = message["rich"] as? Bool == true ? "part" : "whole"
    board.clearContents()
    let format = text(message["format"]) ?? "text"
    let value = text(message["text"]) ?? ""
    let html = text(message["html"]) ?? ""
    if (format == "html" || format == "md"), !html.isEmpty {
        board.setString(htmlPasteboard(html), forType: .html)
        board.setString(value, forType: .string)
        return put
    }
    if format == "html" {
        board.setString(htmlPasteboard(value), forType: .html)
    }
    board.setString(value, forType: .string)
    return put
}

typealias AXWindowGetter = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
/// Looked up once, not on every call.
let axWindowGetter: AXWindowGetter? = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow")
    .map { unsafeBitCast($0, to: AXWindowGetter.self) }

func axWindowID(_ element: AXUIElement) -> CGWindowID? {
    guard let getter = axWindowGetter else { return nil }
    var wid: CGWindowID = 0
    if getter(element, &wid) != .success || wid == 0 { return nil }
    return wid
}

/// One window's record. Asking for that window alone returns the same record as finding it
/// in the whole list ([.optionAll]), without copying and bridging every window on the system.
func cgWindowRecord(_ wid: CGWindowID) -> [String: Any]? {
    let matches: ([String: Any]) -> Bool = { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == wid }
    if wid != 0, let one = CGWindowListCopyWindowInfo([.optionIncludingWindow], wid) as? [[String: Any]],
       let record = one.first(where: matches) {
        return record
    }
    // Nothing for that window alone (a parked or minimized window can answer so): the whole
    // list, as before, so a window that is there is never missed.
    guard let all = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] else { return nil }
    let record = all.first(where: matches)
    if traceCachedOn { trace("cgRecordFallback", "wid=\(wid) found=\(record != nil)") }
    return record
}

func imageIsBlank(_ image: CGImage) -> Bool {
    let sampleW = min(max(image.width, 1), 24)
    let sampleH = min(max(image.height, 1), 24)
    var pixels = [UInt8](repeating: 0, count: sampleW * sampleH * 4)
    let blank = pixels.withUnsafeMutableBytes { raw -> Bool in
        guard let context = CGContext(
            data: raw.baseAddress,
            width: sampleW,
            height: sampleH,
            bitsPerComponent: 8,
            bytesPerRow: sampleW * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return false }
        context.interpolationQuality = .none
        context.draw(image, in: CGRect(x: 0, y: 0, width: sampleW, height: sampleH))
        var low = 255
        var high = 0
        var index = 0
        while index + 2 < raw.count {
            let red = Int(raw[index])
            let green = Int(raw[index + 1])
            let blue = Int(raw[index + 2])
            low = min(low, min(red, min(green, blue)))
            high = max(high, max(red, max(green, blue)))
            index += 4
        }
        return high - low <= 14
    }
    return blank
}

/// Retag pixels with the main display profile. ImageIO then writes that profile into an APP2 ICC segment.
/// The profile's description is "Display". The samples themselves are unchanged.
func imageTaggedWithDisplayProfile(_ image: CGImage) -> CGImage {
    let space = CGDisplayCopyColorSpace(CGMainDisplayID())
    guard let data = image.dataProvider?.data,
          let provider = CGDataProvider(data: data) else { return image }
    let info = CGBitmapInfo(rawValue: image.bitmapInfo.rawValue | image.alphaInfo.rawValue)
    return CGImage(
        width: image.width,
        height: image.height,
        bitsPerComponent: image.bitsPerComponent,
        bitsPerPixel: image.bitsPerPixel,
        bytesPerRow: image.bytesPerRow,
        space: space,
        bitmapInfo: info,
        provider: provider,
        decode: nil,
        shouldInterpolate: image.shouldInterpolate,
        intent: image.renderingIntent
    ) ?? image
}

func jpegEncoded(_ image: CGImage) -> Data? {
    spanned(.encode) { jpegEncodedTimed(image) }
}

func jpegEncodedTimed(_ image: CGImage) -> Data? {
    let tagged = imageTaggedWithDisplayProfile(image)
    let data = NSBitmapImageRep(cgImage: tagged).representation(using: .jpeg, properties: [.compressionFactor: 0.80])
    if let data {
        trace("jpeg", "w=\(image.width) h=\(image.height) bytes=\(data.count)")
    }
    return data
}

func jpegData(_ image: CGImage, _ width: Int, _ height: Int) -> Data? {
    let targetW = max(width, 1)
    let targetH = max(height, 1)
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    if let context = CGContext(
        data: nil,
        width: targetW,
        height: targetH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: bitmapInfo
    ) {
        // Keep the captured aspect. Short frames sit at the top; the remainder is white.
        let srcW = max(CGFloat(image.width), 1)
        let srcH = max(CGFloat(image.height), 1)
        let fit = min(CGFloat(targetW) / srcW, CGFloat(targetH) / srcH)
        let drawW = srcW * fit
        let drawH = srcH * fit
        context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: CGFloat(targetW), height: CGFloat(targetH)))
        context.interpolationQuality = .medium
        context.draw(image, in: CGRect(x: 0, y: CGFloat(targetH) - drawH, width: drawW, height: drawH))
        if let copy = context.makeImage(), let data = jpegEncoded(copy) {
            return data
        }
    }
    return jpegEncoded(image)
}

/// What another task makes, and whoever waits for it: each goes on the moment it is there, or at a limit of their own.
class Awaited: @unchecked Sendable {
    private let lock = NSLock()
    private var waiting: [Int: CheckedContinuation<Void, Never>] = [:]
    private var tickets = 0
    private var over = Set<Int>()
    private var finished = false

    var done: Bool {
        lock.lock()
        defer { lock.unlock() }
        return finished
    }

    func finish() {
        lock.lock()
        finished = true
        let all = Array(waiting.values)
        waiting = [:]
        lock.unlock()
        for one in all { one.resume() }
    }

    func wait(_ bound: Double) async {
        let ticket = draw()
        let limit = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(max(bound, 0) * 1_000_000_000))
            if !Task.isCancelled { self?.leave(ticket) }
        }
        await withCheckedContinuation { join(ticket, $0) }
        limit.cancel()
    }

    private func draw() -> Int {
        lock.lock()
        defer { lock.unlock() }
        tickets += 1
        return tickets
    }

    private func join(_ ticket: Int, _ one: CheckedContinuation<Void, Never>) {
        lock.lock()
        let now = finished || over.remove(ticket) != nil
        if !now { waiting[ticket] = one }
        lock.unlock()
        if now { one.resume() }
    }

    private func leave(_ ticket: Int) {
        lock.lock()
        let one = waiting.removeValue(forKey: ticket)
        if one == nil && !finished { over.insert(ticket) }
        lock.unlock()
        one?.resume()
    }
}

final class CapturedShot: Awaited, @unchecked Sendable {
    var data: Data?
    var message: String?
    var width = 0
    var height = 0
}

func connectWindowServer() {
    let app = NSApplication.shared
    if app.activationPolicy() != .accessory {
        _ = app.setActivationPolicy(.accessory)
    }
    _ = CGMainDisplayID()
    _ = CGSessionCopyCurrentDictionary()
    _ = CGEvent(source: nil)?.location
}

func backingScale(_ frame: CGRect) -> CGFloat {
    let screen = NSScreen.screens.first { $0.frame.intersects(frame) } ?? NSScreen.main
    let scale = screen?.backingScaleFactor ?? 2
    return scale > 0 ? scale : 2
}

func singleFault(_ message: String) -> String {
    let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return "Could not capture the window." }
    if trimmed.contains("CGS_REQUIRE_INIT") {
        return "CoreGraphics was not initialized (CGS_REQUIRE_INIT)."
    }
    let line = trimmed.split(whereSeparator: \.isNewline).first.map(String.init) ?? trimmed
    if line.count > 300 { return String(line.prefix(300)) }
    return line
}

func captureFailure(_ error: Error) -> String {
    let text = error.localizedDescription
    let folded = text.lowercased()
    if folded.contains("invalid parameter") || folded.contains("invalid argument") {
        return "Could not capture this window. ScreenCaptureKit rejected the capture (invalid parameter)."
    }
    return singleFault(text)
}

func oneCaptureLine(_ value: String) -> String {
    value.split(whereSeparator: \.isNewline).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
}

func appendCaptureError(_ existing: String?, _ next: String) -> String {
    let addition = oneCaptureLine(next)
    let current = oneCaptureLine(existing ?? "")
    if current.isEmpty { return addition }
    if addition.isEmpty || current.contains(addition) { return current }
    let marker = " Fallback: "
    let suffix = marker + addition
    if let range = current.range(of: marker) {
        let prior = String(current[..<range.lowerBound])
        let ending = String(current[range.lowerBound...]) + suffix
        let room = max(0, 300 - ending.count)
        return String(prior.prefix(room)) + ending
    }
    let room = max(0, 300 - suffix.count)
    return String(current.prefix(room)) + suffix
}

func windowFacts(_ window: SCWindow, _ record: [String: Any]?) -> String {
    let layer = (record?[kCGWindowLayer as String] as? NSNumber)?.intValue ?? window.windowLayer
    let sharing = (record?[kCGWindowSharingState as String] as? NSNumber)?.intValue
    let width = Int(window.frame.width.rounded())
    let height = Int(window.frame.height.rounded())
    var parts = ["layer \(layer)", window.isOnScreen ? "on-screen" : "off-screen", "frame \(width)x\(height)"]
    if let sharing {
        let name: String
        switch sharing {
        case 0: name = "none"
        case 1: name = "read-only"
        case 2: name = "read-write"
        default: name = "\(sharing)"
        }
        parts.append("sharing \(name)")
    }
    return parts.joined(separator: ", ")
}

func withWindowFacts(_ message: String, _ facts: String) -> String {
    guard !facts.isEmpty, message.lowercased().contains("invalid parameter"), !message.contains(facts) else { return message }
    return message + " Window: " + facts + "."
}

func displayCropRect(_ window: SCWindow, _ axFrame: CGRect, _ display: SCDisplay?) -> CGRect? {
    guard window.isOnScreen, let display else { return nil }
    let sc = window.frame
    let rect = (sc.width >= 2 && sc.height >= 2) ? sc : axFrame
    if rect.width < 2 || rect.height < 2 { return nil }
    if !display.frame.intersects(rect) { return nil }
    return rect
}

func cgWindowList() -> [[String: Any]] {
    CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
}

func cgBounds(_ value: Any?) -> CGRect? {
    guard let dict = value as? [String: Any] else { return nil }
    func number(_ key: String) -> Double? {
        (dict[key] as? NSNumber)?.doubleValue
    }
    guard let x = number("X"), let y = number("Y"), let width = number("Width"), let height = number("Height") else {
        return nil
    }
    return CGRect(x: x, y: y, width: width, height: height)
}

func cgOnScreen(_ record: [String: Any]) -> Bool {
    let value = record[kCGWindowIsOnscreen as String]
    if let number = value as? NSNumber { return number.boolValue }
    if let flag = value as? Bool { return flag }
    return false
}

func cgLayer(_ record: [String: Any]) -> Int? {
    (record[kCGWindowLayer as String] as? NSNumber)?.intValue
}

func cgWindowID(_ record: [String: Any]) -> CGWindowID {
    (record[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0
}

func cgOwnerName(_ record: [String: Any]) -> String {
    (record[kCGWindowOwnerName as String] as? String) ?? ""
}

func cgWindowTitle(_ record: [String: Any]) -> String {
    (record[kCGWindowName as String] as? String) ?? ""
}

func isIgnoredCover(_ record: [String: Any], _ frame: CGRect) -> Bool {
    if pointers.numbers.contains(Int(cgWindowID(record))) { return true }
    let owner = cgOwnerName(record).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let name = cgWindowTitle(record).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if owner == "dock" || name == "dock" { return true }
    if owner == "notification center" || name == "notification center" { return true }
    if owner == "control center" || owner == "controlcenter" { return true }
    if owner == "systemuiserver" { return true }
    if owner == "window server" && (name.contains("menu") || name == "cursor" || name == "menubar") { return true }
    if owner == "windowmanager" || owner == "window manager" { return true }
    // Another computer-use app's on-screen cursor overlay, matched by its owner name: it is not content.
    if owner == "chatgpt computer use" && name == "software cursor" { return true }
    let layer = cgLayer(record) ?? 0
    let systemOwner = owner.isEmpty || owner == "window server" || owner == "dock"
        || owner == "notification center" || owner == "control center" || owner == "systemuiserver"
        || owner == "windowmanager" || owner == "window manager"
    if layer >= 20, systemOwner, let bounds = cgBounds(record[kCGWindowBounds as String]),
       bounds.width >= frame.width, bounds.height >= frame.height, frame.intersects(bounds) {
        return true
    }
    return false
}

func overlapCovers(_ frame: CGRect, _ record: [String: Any]) -> String? {
    if isIgnoredCover(record, frame) { return nil }
    guard let bounds = cgBounds(record[kCGWindowBounds as String]) else { return "unknown" }
    if bounds.isEmpty || frame.isEmpty { return nil }
    if frame.intersects(bounds) { return "covered" }
    return nil
}

func windowCoverage(_ wid: CGWindowID, _ frame: CGRect) -> String {
    guard let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], wid) as? [[String: Any]] else {
        return "unknown"
    }
    for record in above {
        if cgWindowID(record) == wid { continue }
        if let verdict = overlapCovers(frame, record) { return verdict }
    }
    guard let onScreen = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
        return "unknown"
    }
    guard let target = onScreen.first(where: { cgWindowID($0) == wid }), let targetLayer = cgLayer(target) else {
        return "unknown"
    }
    for record in onScreen {
        if cgWindowID(record) == wid { continue }
        if isIgnoredCover(record, frame) { continue }
        guard let bounds = cgBounds(record[kCGWindowBounds as String]) else { return "unknown" }
        if bounds.isEmpty || frame.isEmpty || !frame.intersects(bounds) { continue }
        guard let layer = cgLayer(record) else { return "unknown" }
        if layer > targetLayer { return "covered" }
    }
    return "clear"
}

func stripThumbnail(_ onScreenW: Int, _ onScreenH: Int, _ reportedW: Int, _ reportedH: Int) -> Bool {
    reportedW >= 200 && reportedH >= 200 && onScreenW <= 140 && onScreenH <= 140
}

func onScreenStrip(_ window: SCWindow, _ record: [String: Any]?, _ reportedW: Int, _ reportedH: Int) -> Bool {
    let scW = max(Int(window.frame.width.rounded()), 1)
    let scH = max(Int(window.frame.height.rounded()), 1)
    if stripThumbnail(scW, scH, reportedW, reportedH) { return true }
    if let bounds = record.flatMap({ cgBounds($0[kCGWindowBounds as String]) }) {
        let cgW = max(Int(bounds.width.rounded()), 1)
        let cgH = max(Int(bounds.height.rounded()), 1)
        if stripThumbnail(cgW, cgH, reportedW, reportedH) { return true }
    }
    return false
}

func captureSaysNotVisible(_ message: String?) -> Bool {
    message?.contains("The window is not visible.") == true
}

func windowIsCovered(_ wid: CGWindowID, _ frame: CGRect) -> Bool {
    windowCoverage(wid, frame) != "clear"
}

func coveredCropMessage(_ coverage: String) -> String? {
    switch coverage {
    case "covered":
        return "The window is covered by another window."
    case "unknown":
        return "Could not determine whether the window is covered."
    default:
        return nil
    }
}

@MainActor
func captureConfigured(_ window: SCWindow, _ pixelW: Int, _ pixelH: Int, _ display: SCDisplay?, _ thumbnail: Bool, _ flipY: Bool = false, _ ignoreShadows: Bool = true, _ scaleToFit: Bool = true) async throws -> CGImage {
    let filter: SCContentFilter
    let config = SCStreamConfiguration()
    config.width = max(pixelW, 1)
    config.height = max(pixelH, 1)
    config.preservesAspectRatio = true
    config.showsCursor = false
    config.capturesAudio = false
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.scalesToFit = scaleToFit
    if thumbnail, let display {
        filter = SCContentFilter(display: display, including: [window])
        let width = max(window.frame.width, 1)
        let height = max(window.frame.height, 1)
        let x = window.frame.minX - display.frame.minX
        let y = flipY ? display.frame.maxY - window.frame.maxY : window.frame.minY - display.frame.minY
        let bounds = CGRect(x: 0, y: 0, width: max(display.frame.width, 1), height: max(display.frame.height, 1))
        let clipped = CGRect(x: x, y: y, width: width, height: height).intersection(bounds)
        if clipped.width < 1 || clipped.height < 1 {
            throw NSError(domain: "opensky.capture", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Could not capture this window. ScreenCaptureKit rejected the capture (invalid parameter).",
            ])
        }
        config.sourceRect = clipped
        config.width = max(Int((CGFloat(pixelW) * clipped.width / width).rounded()), 1)
        config.height = max(Int((CGFloat(pixelH) * clipped.height / height).rounded()), 1)
    } else {
        filter = SCContentFilter(desktopIndependentWindow: window)
        config.ignoreShadowsSingleWindow = ignoreShadows
    }
    return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
}

@MainActor
func captureDisplayCrop(_ display: SCDisplay, _ window: SCWindow, _ rect: CGRect, _ pixelW: Int, _ pixelH: Int, _ flipY: Bool, _ windowOnly: Bool) async throws -> CGImage {
    if !windowOnly { pointers.beginPicture() }
    defer { if !windowOnly { pointers.endPicture() } }
    let filter: SCContentFilter
    if windowOnly {
        filter = SCContentFilter(display: display, including: [window])
    } else {
        filter = SCContentFilter(display: display, excludingWindows: try await signWindows())
    }
    let config = SCStreamConfiguration()
    config.preservesAspectRatio = true
    config.showsCursor = false
    config.capturesAudio = false
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.scalesToFit = true
    let width = max(rect.width, 1)
    let height = max(rect.height, 1)
    let x = rect.minX - display.frame.minX
    let y = flipY ? display.frame.maxY - rect.maxY : rect.minY - display.frame.minY
    let bounds = CGRect(x: 0, y: 0, width: max(display.frame.width, 1), height: max(display.frame.height, 1))
    let clipped = CGRect(x: x, y: y, width: width, height: height).intersection(bounds)
    if clipped.width < 1 || clipped.height < 1 {
        throw NSError(domain: "opensky.capture", code: 1, userInfo: [
            NSLocalizedDescriptionKey: "Could not capture this window. ScreenCaptureKit rejected the capture (invalid parameter).",
        ])
    }
    config.sourceRect = clipped
    config.width = max(Int((CGFloat(pixelW) * clipped.width / width).rounded()), 1)
    config.height = max(Int((CGFloat(pixelH) * clipped.height / height).rounded()), 1)
    return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
}

@MainActor
func captureOne(_ window: SCWindow, _ pixelW: Int, _ pixelH: Int, _ display: SCDisplay?, _ thumbnail: Bool, _ flipY: Bool, _ ignoreShadows: Bool = true, _ facts: String = "", _ scaleToFit: Bool = true) async -> (CGImage?, String?) {
    do {
        return (try await captureConfigured(window, pixelW, pixelH, display, thumbnail, flipY, ignoreShadows, scaleToFit), nil)
    } catch {
        return (nil, withWindowFacts(captureFailure(error), facts))
    }
}

@MainActor
func captureCrop(_ display: SCDisplay, _ window: SCWindow, _ rect: CGRect, _ pixelW: Int, _ pixelH: Int, _ flipY: Bool, _ facts: String, _ windowOnly: Bool) async -> (CGImage?, String?) {
    do {
        return (try await captureDisplayCrop(display, window, rect, pixelW, pixelH, flipY, windowOnly), nil)
    } catch {
        return (nil, withWindowFacts(captureFailure(error), facts))
    }
}

typealias WindowImageFn = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?

func captureWindowBacking(_ wid: CGWindowID, nominal: Bool = false) -> CGImage? {
    guard let symbol = dlsym(dlopen(nil, RTLD_NOW), "CGWindowListCreateImage") else { return nil }
    let create = unsafeBitCast(symbol, to: WindowImageFn.self)
    let list: UInt32 = 1 << 3
    // nominal is kCGWindowImageNominalResolution (1 << 4). The default path keeps
    // boundsIgnoreFraming | bestResolution.
    let imageOptions: UInt32 = nominal ? ((1 << 0) | (1 << 4)) : ((1 << 0) | (1 << 3))
    return create(.null, list, UInt32(wid), imageOptions)?.takeRetainedValue()
}

func contentRect(_ image: CGImage) -> CGRect {
    let width = image.width
    let height = image.height
    let full = CGRect(x: 0, y: 0, width: width, height: height)
    if width < 2 || height < 2 { return full }
    let step = max(1, max(width, height) / 160)
    let sampleW = max(1, (width + step - 1) / step)
    let sampleH = max(1, (height + step - 1) / step)
    var pixels = [UInt8](repeating: 255, count: sampleW * sampleH * 4)
    let rect: CGRect? = pixels.withUnsafeMutableBytes { raw in
        guard let context = CGContext(
            data: raw.baseAddress,
            width: sampleW,
            height: sampleH,
            bitsPerComponent: 8,
            bytesPerRow: sampleW * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        context.interpolationQuality = .none
        context.draw(image, in: CGRect(x: 0, y: 0, width: sampleW, height: sampleH))
        var minX = sampleW
        var minY = sampleH
        var maxX = 0
        var maxY = 0
        var index = 0
        var pixel = 0
        while index + 2 < raw.count {
            let red = Int(raw[index])
            let green = Int(raw[index + 1])
            let blue = Int(raw[index + 2])
            if red < 248 || green < 248 || blue < 248 {
                let x = pixel % sampleW
                let y = pixel / sampleW
                minX = min(minX, x)
                minY = min(minY, y)
                maxX = max(maxX, x + 1)
                maxY = max(maxY, y + 1)
            }
            index += 4
            pixel += 1
        }
        if maxX <= minX || maxY <= minY { return full }
        return CGRect(x: minX * step, y: minY * step, width: (maxX - minX) * step, height: (maxY - minY) * step).intersection(full)
    }
    return rect ?? full
}

func croppedContent(_ image: CGImage) -> CGImage {
    let rect = contentRect(image)
    let full = CGRect(x: 0, y: 0, width: image.width, height: image.height)
    if rect.width >= full.width * 0.9 && rect.height >= full.height * 0.9 { return image }
    return image.cropping(to: rect) ?? image
}

/// Tight bounds of pixels that are not the capture padding. A near-white edge row or column is padding.
func opaqueBounds(_ image: CGImage) -> CGRect {
    let width = image.width
    let height = image.height
    let full = CGRect(x: 0, y: 0, width: width, height: height)
    if width < 2 || height < 2 { return full }
    var pixels = [UInt8](repeating: 255, count: width * height * 4)
    let found: CGRect? = pixels.withUnsafeMutableBytes { raw in
        guard let context = CGContext(
            data: raw.baseAddress,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        context.interpolationQuality = .none
        context.draw(image, in: full)
        func content(_ pixel: Int) -> Bool {
            let index = pixel * 4
            if index + 2 >= raw.count { return false }
            return Int(raw[index]) < 250 || Int(raw[index + 1]) < 250 || Int(raw[index + 2]) < 250
        }
        var minX = width
        var minY = height
        var maxX = 0
        var maxY = 0
        var pixel = 0
        let count = width * height
        while pixel < count {
            if content(pixel) {
                let x = pixel % width
                let y = pixel / width
                minX = min(minX, x)
                minY = min(minY, y)
                maxX = max(maxX, x + 1)
                maxY = max(maxY, y + 1)
            }
            pixel += 1
        }
        if maxX <= minX || maxY <= minY { return full }
        return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
    }
    return found ?? full
}

func cropOpaque(_ image: CGImage) -> CGImage {
    let rect = opaqueBounds(image)
    let full = CGRect(x: 0, y: 0, width: image.width, height: image.height)
    if rect.equalTo(full) { return image }
    return image.cropping(to: rect) ?? image
}

func captureNote(_ message: String) {
    let line = "opensky capture: \(message)\n"
    try? FileHandle.standardError.write(contentsOf: Data(line.utf8))
}

@MainActor
func captureIndependentWindow(_ wid: CGWindowID, _ axFrame: CGRect) async -> (Data?, String?, Int, Int) {
    connectWindowServer()
    let box = CapturedShot()
    let axW = max(Int(axFrame.width), 1)
    let axH = max(Int(axFrame.height), 1)
    box.width = axW
    box.height = axH
    Task { @MainActor in
        defer { box.finish() }
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            guard let window = content.windows.first(where: { $0.windowID == wid }) else {
                box.message = "Window \(wid) is not in the shareable window list."
                return
            }
            let record = cgWindowRecord(wid)
            let layer = (record?[kCGWindowLayer as String] as? NSNumber)?.intValue ?? window.windowLayer
            if layer != 0 || window.windowLayer != 0 {
                box.message = "Window \(wid) is not a document window."
                return
            }
            let title = (window.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if title == "menu bar" || title == "menubar" {
                box.message = "Window \(wid) is not a document window."
                return
            }
            let parked = onScreenStrip(window, record, axW, axH)
            let liveW = max(Int(window.frame.width.rounded()), 1)
            let liveH = max(Int(window.frame.height.rounded()), 1)
            // While a strip window is growing, AX stays at the final frame. Use the live
            // frame at this moment so the JPEG matches the animation, not 610×860.
            let growing = abs(liveW - axW) > 2 || abs(liveH - axH) > 2
            let basis = (parked || growing) ? window.frame : axFrame
            let scale = backingScale(basis)
            let fullW = max(Int((basis.width * scale).rounded()), 1)
            let fullH = max(Int((basis.height * scale).rounded()), 1)
            let shareArea = max(window.frame.width, 1) * max(window.frame.height, 1)
            let axArea = max(axFrame.width, 1) * max(axFrame.height, 1)
            let sidebar = axArea > 10_000 && shareArea < axArea * 0.75
            let facts = windowFacts(window, record)
            let screen = content.displays.first { $0.frame.intersects(window.frame.width >= 2 ? window.frame : axFrame) } ?? content.displays.first
            let thumbScale = backingScale(window.frame)
            let thumbW = max(Int((window.frame.width * thumbScale).rounded()), 1)
            let thumbH = max(Int((window.frame.height * thumbScale).rounded()), 1)
            let thumbPointW = max(Int(window.frame.width.rounded()), 1)
            let thumbPointH = max(Int(window.frame.height.rounded()), 1)
            func keep(_ image: CGImage, _ pointW: Int, _ pointH: Int) -> Bool {
                if imageIsBlank(image) { return false }
                box.data = jpegData(image, pointW, pointH)
                if box.data == nil {
                    box.message = "The window image could not be encoded."
                } else {
                    box.width = pointW
                    box.height = pointH
                    box.message = nil
                }
                return true
            }
            func kept(_ shot: (CGImage?, String?), _ pointW: Int, _ pointH: Int) -> Bool {
                if let failure = shot.1 { box.message = appendCaptureError(box.message, failure) }
                guard let image = shot.0 else { return false }
                return keep(image, pointW, pointH)
            }
            if sidebar && !parked {
                if kept(await captureOne(window, thumbW, thumbH, screen, true, false, true, facts), thumbPointW, thumbPointH) { return }
                if kept(await captureOne(window, thumbW, thumbH, screen, true, true, true, facts), thumbPointW, thumbPointH) { return }
            }
            if parked, let backing = captureWindowBacking(window.windowID) {
                let image = croppedContent(backing)
                captureNote("CGWindowListCreateImage boundsIgnoreFraming|bestResolution \(image.width)x\(image.height)")
                if !growing && image.width >= 200 && image.height >= 200 {
                    if keep(image, axW, axH) { return }
                } else if keep(image, liveW, liveH) { return }
            }
            let pointW = max(Int(basis.width.rounded()), 1)
            let pointH = max(Int(basis.height.rounded()), 1)
            if kept(await captureOne(window, fullW, fullH, nil, false, false, true, facts, !parked), pointW, pointH) { return }
            if box.message?.lowercased().contains("invalid parameter") == true {
                if kept(await captureOne(window, fullW, fullH, nil, false, false, false, facts, !parked), pointW, pointH) { return }
            }
            var blockedCrop: String?
            let cropSource: CGRect? = parked ? window.frame : displayCropRect(window, axFrame, screen)
            if let screen, let rect = cropSource {
                let cropScale = backingScale(rect)
                let cropW = max(Int((rect.width * cropScale).rounded()), 1)
                let cropH = max(Int((rect.height * cropScale).rounded()), 1)
                let cropPointW = max(Int(rect.width.rounded()), 1)
                let cropPointH = max(Int(rect.height.rounded()), 1)
                if kept(await captureCrop(screen, window, rect, cropW, cropH, false, facts, true), cropPointW, cropPointH) { return }
                if kept(await captureCrop(screen, window, rect, cropW, cropH, true, facts, true), cropPointW, cropPointH) { return }
                let coverage = parked ? "window-only" : windowCoverage(wid, rect)
                if coverage == "clear" {
                    if kept(await captureCrop(screen, window, rect, cropW, cropH, false, facts, false), cropPointW, cropPointH) { return }
                    if kept(await captureCrop(screen, window, rect, cropW, cropH, true, facts, false), cropPointW, cropPointH) { return }
                } else {
                    blockedCrop = coveredCropMessage(coverage)
                }
            }
            if !sidebar && !parked {
                if kept(await captureOne(window, thumbW, thumbH, screen, true, false, true, facts), thumbPointW, thumbPointH) { return }
                if kept(await captureOne(window, thumbW, thumbH, screen, true, true, true, facts), thumbPointW, thumbPointH) { return }
            }
            box.data = nil
            if let blockedCrop {
                box.message = appendCaptureError(box.message, blockedCrop)
            }
            if box.message == nil { box.message = "The window image is blank." }
        } catch {
            box.message = appendCaptureError(box.message, captureFailure(error))
        }
    }
    // (The MainActor capture task runs meanwhile. A nested run loop inside this command never let it.)
    await box.wait(12)
    if !box.done { return (nil, "Screen capture timed out.", axW, axH) }
    return (box.data, box.message, box.width, box.height)
}

func screenshotError(_ message: String, _ width: Int, _ height: Int) -> [String: Any] {
    [
        "error": message,
        "width": width,
        "height": height,
        "fileWritten": false,
        "mimeType": "image/jpeg",
    ]
}

final class ShareBox: Awaited, @unchecked Sendable {
    var content: SCShareableContent?
}

@MainActor
func prefetchShareableWindows() async -> SCShareableContent? {
    try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
}

func kickStageFetch() {
    let box = ShareBox()
    stageFetch = box
    Task { @MainActor in
        box.content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        box.finish()
    }
}

func kickCaptureWarmup(_ window: SCWindow) {
    let box = ShareBox()
    captureWarm = box
    Task { @MainActor in
        defer { box.finish() }
        // FigVideoQueue setup. The pixels are discarded; getScreenshot reads the size later.
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let config = SCStreamConfiguration()
        config.width = 320
        config.height = 240
        config.scalesToFit = true
        config.preservesAspectRatio = true
        config.showsCursor = false
        config.capturesAudio = false
        config.pixelFormat = kCVPixelFormatType_32BGRA
        _ = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        trace("captureWarm", msSinceAddToStage())
    }
}

func awaitShareBox(_ box: ShareBox) async {
    await spannedAsync(.capture) { await box.wait(3) }
}

struct MotionSample {
    var status: Int?
    var width: Double?
    var height: Double?
    var scale: Double?
    var cgWidth: Double? = nil
    var cgHeight: Double? = nil
    var displayValue: Double?
    var displayTimescale: Double?
    var ptsValue: Double? = nil
    var ptsTimescale: Double? = nil
    var arrived: Double? = nil
}

struct MotionBase {
    var width: Double?
    var height: Double?
    var scale: Double?
    var cgWidth: Double? = nil
    var cgHeight: Double? = nil
}

struct MotionClocks {
    var addMach: Double
    var addUptime: Double
    var numer: Double
    var denom: Double
}

struct MotionVerdict {
    var accept: Bool
    var reason: String
    var clock: String
    var display: Double?
    var deltaMs: Double?
}

struct DisplayReading {
    var seconds: Double
    var ref: Double
    var name: String
    var kind: String
    var delta: Double
}

func hostSeconds(_ ticks: Double, _ numer: Double, _ denom: Double) -> Double {
    ticks * numer / denom / 1_000_000_000
}

func timeOptions(_ value: Double, _ timescale: Double?, _ clocks: MotionClocks) -> [(Double, String)] {
    var options: [(Double, String)] = [
        (value, "seconds"),
        (hostSeconds(value, clocks.numer, clocks.denom), "ticks"),
        (value / 1_000_000_000, "ns"),
    ]
    if let timescale, timescale != 0 {
        options.insert((value / timescale, "cmtime"), at: 0)
    }
    return options
}

func resolveTime(_ value: Double?, _ timescale: Double?, _ clocks: MotionClocks) -> DisplayReading? {
    guard let value else { return nil }
    var best: DisplayReading?
    for option in timeOptions(value, timescale, clocks) {
        for (name, ref) in [("mach", clocks.addMach), ("uptime", clocks.addUptime)] {
            let delta = abs(option.0 - ref)
            if best == nil || delta < best!.delta {
                best = DisplayReading(seconds: option.0, ref: ref, name: name, kind: option.1, delta: delta)
            }
        }
    }
    guard let best, best.delta <= 30 else { return nil }
    return best
}

func verdictForTime(_ value: Double?, _ timescale: Double?, _ clocks: MotionClocks) -> MotionVerdict? {
    guard let resolved = resolveTime(value, timescale, clocks) else { return nil }
    let deltaMs = (resolved.seconds - resolved.ref) * 1000
    let clock = resolved.name + "-" + resolved.kind
    if resolved.seconds > resolved.ref {
        return MotionVerdict(accept: true, reason: "display", clock: clock, display: resolved.seconds, deltaMs: deltaMs)
    }
    return MotionVerdict(accept: false, reason: "before", clock: clock, display: resolved.seconds, deltaMs: deltaMs)
}

/// Same rule as src/frame-filter.mjs. Status 0 is SCFrameStatus.complete.
func frameShowsMotion(_ frame: MotionSample, _ baseline: MotionBase, _ clocks: MotionClocks) -> MotionVerdict {
    if let status = frame.status, status != 0 {
        return MotionVerdict(accept: false, reason: "status", clock: "", display: nil, deltaMs: nil)
    }
    let rectChanged = baseline.width != nil && baseline.height != nil && frame.width != nil && frame.height != nil
        && (abs(frame.width! - baseline.width!) > 1 || abs(frame.height! - baseline.height!) > 1)
    let scaleChanged = baseline.scale != nil && frame.scale != nil && abs(frame.scale! - baseline.scale!) > 0.01
    let cgChanged = baseline.cgWidth != nil && baseline.cgHeight != nil && frame.cgWidth != nil && frame.cgHeight != nil
        && (abs(frame.cgWidth! - baseline.cgWidth!) > 1 || abs(frame.cgHeight! - baseline.cgHeight!) > 1)
    if cgChanged {
        return MotionVerdict(accept: true, reason: "cg", clock: "", display: nil, deltaMs: nil)
    }
    if rectChanged || scaleChanged {
        return MotionVerdict(accept: true, reason: rectChanged ? "rect" : "scale", clock: "", display: nil, deltaMs: nil)
    }
    // A timestamp after AXAddToStage is not motion. The on-screen size has to change.
    return MotionVerdict(accept: false, reason: "same", clock: "", display: nil, deltaMs: nil)
}

func runFrameFilterSelfTest() -> Bool {
    let numer = 125.0
    let denom = 3.0
    let addMach = 500_000.0
    let addUptime = 120_000.0
    let clocks = MotionClocks(addMach: addMach, addUptime: addUptime, numer: numer, denom: denom)
    func ticks(_ seconds: Double) -> Double { seconds * 1_000_000_000 * denom / numer }
    var ok = true
    func check(_ name: String, _ condition: Bool) {
        if !condition {
            ok = false
            fputs("frame filter fail \(name)\n", stderr)
        }
    }
    let grown = frameShowsMotion(
        MotionSample(status: 0, width: 140, height: 330, scale: nil, displayValue: ticks(addMach - 0.2), displayTimescale: nil),
        MotionBase(width: 23, height: 124, scale: nil),
        clocks
    )
    check("rect", grown.accept && grown.reason == "rect")
    let early = frameShowsMotion(
        MotionSample(status: 0, width: 23, height: 124, scale: nil, displayValue: ticks(addMach - 0.03), displayTimescale: nil),
        MotionBase(width: 23, height: 124, scale: nil),
        clocks
    )
    check("before", !early.accept && early.reason == "same")
    var later = MotionSample(status: 0, width: 170, height: 240, scale: nil, displayValue: ticks(addMach + 0.02), displayTimescale: nil)
    later.cgWidth = 64
    later.cgHeight = 127
    var laterBase = MotionBase(width: 170, height: 240, scale: nil)
    laterBase.cgWidth = 64
    laterBase.cgHeight = 127
    let still = frameShowsMotion(later, laterBase, clocks)
    check("time-not-motion", !still.accept && still.reason == "same")
    var moved = later
    moved.cgWidth = 112
    moved.cgHeight = 294
    let cg = frameShowsMotion(moved, laterBase, clocks)
    check("cg", cg.accept && cg.reason == "cg")
    let cmtime = resolveTime((addMach + 0.04) * 1_000_000_000, 1_000_000_000, clocks)
    check("cmtime", cmtime?.name == "mach" && cmtime?.kind == "cmtime")
    for status in [1, 2, 3, 4, 5] {
        let idle = frameShowsMotion(
            MotionSample(status: status, width: 200, height: 400, scale: nil, displayValue: ticks(addMach + 1), displayTimescale: nil),
            MotionBase(width: 23, height: 124, scale: nil),
            clocks
        )
        check("status\(status)", !idle.accept && idle.reason == "status")
    }
    let unknown = frameShowsMotion(
        MotionSample(status: nil, width: 80, height: 244, scale: nil, displayValue: nil, displayTimescale: nil),
        MotionBase(width: 23, height: 124, scale: nil),
        clocks
    )
    check("unknown", unknown.accept && unknown.reason == "rect")
    let scaled = frameShowsMotion(
        MotionSample(status: 0, width: 23, height: 124, scale: 1, displayValue: ticks(addMach - 1), displayTimescale: nil),
        MotionBase(width: 23, height: 124, scale: 2),
        clocks
    )
    check("scale", scaled.accept && scaled.reason == "scale")
    let neither = frameShowsMotion(
        MotionSample(status: 0, width: 23, height: 124, scale: nil, displayValue: 12, displayTimescale: nil),
        MotionBase(width: 23, height: 124, scale: nil),
        clocks
    )
    check("clock", !neither.accept && neither.reason == "same")
    let uptime = resolveTime(addUptime + 0.03, nil, clocks)
    check("uptime", uptime?.name == "uptime" && uptime?.kind == "seconds")
    let noTimeGrown = frameShowsMotion(
        MotionSample(status: 0, width: 182, height: 386, scale: nil, displayValue: nil, displayTimescale: nil),
        MotionBase(width: 170, height: 240, scale: nil),
        clocks
    )
    check("no-time-rect", noTimeGrown.accept && noTimeGrown.reason == "rect")
    let noTimeSame = frameShowsMotion(
        MotionSample(status: 0, width: 170, height: 240, scale: nil, displayValue: nil, displayTimescale: nil),
        MotionBase(width: 170, height: 240, scale: nil),
        clocks
    )
    check("no-time-same", !noTimeSame.accept && noTimeSame.reason == "same")
    check("min-ax", minimizedDecision(true, false, nil, true, false, 610, 860, 610, 860).minimized)
    let parked = minimizedDecision(false, false, nil, true, false, 610, 860, 64, 127)
    check("parked", !parked.minimized && parked.reason == "parked")
    let frontParked = minimizedDecision(false, false, false, true, false, 610, 860, 64, 127)
    check("front-parked", !frontParked.minimized && frontParked.reason == "parked")
    let offscreen = minimizedDecision(false, false, nil, false, false, 610, 860, 610, 860)
    check("offscreen", offscreen.minimized && offscreen.reason == "offscreen")
    let hidden = minimizedDecision(false, false, nil, false, true, 610, 860, 64, 127)
    check("hidden", !hidden.minimized && hidden.reason == "hidden")
    let docked = minimizedDecision(false, true, false, true, false, 610, 860, 64, 130)
    check("dock", docked.minimized && docked.reason == "dock")
    let sls = minimizedDecision(false, false, true, true, false, 610, 860, 610, 860)
    check("sls", sls.minimized && sls.reason == "sls")
    let thumbnail = minimizedDecision(false, false, nil, true, false, 64, 130, 64, 130)
    check("min-thumb", !thumbnail.minimized && thumbnail.reason == "shown")
    let stage = minimizedDecision(false, false, nil, true, false, 610, 860, 610, 860)
    check("min-stage", !stage.minimized && stage.reason == "shown")
    let tickTime = resolveTime(ticks(addMach + 0.04), 1, clocks)
    check("tick-cmtime", tickTime?.name == "mach" && tickTime?.kind == "ticks")
    let badAttachment = resolveTime(12, nil, clocks)
    let pts = resolveTime(ticks(addMach + 0.05), nil, clocks)
    check("pts-fallback", badAttachment == nil && pts?.kind == "ticks" && (pts?.seconds ?? 0) > addMach)
    return ok
}

/// OPENSKY_SELF_TEST=1: the helper's decision logic, run with fake clocks and fake elements.
/// Needs no grant and touches no app.
func runSelfTest() -> Bool {
    var ok = true
    func check(_ name: String, _ condition: Bool) {
        print("self-test \(condition ? "pass" : "FAIL") \(name)")
        if !condition { ok = false }
    }
    check("only the same process and window can reuse a staged picture", matchesStage(88, 31, 88, 31)
        && !matchesStage(88, 31, 89, 31) && !matchesStage(88, 31, 88, 32) && !matchesStage(88, 31, 88, nil))
    let observed: [String: Any] = ["pid": 88, "id": 31, "screenX": 100, "screenY": 80, "width": 320, "height": 200, "sheet": ""]
    var moved = observed
    moved["screenX"] = -410
    moved["screenY"] = -10
    let requested: [String: Any] = ["windowRef": observed, "x": 160, "y": 262, "fromX": 160, "fromY": 262, "toX": 200, "toY": 272]
    let translated = try? aimedInput(requested, moved)
    var screenRequest = requested
    screenRequest["cmd"] = "screen_input"
    check("a numbered screen act stays at the listed window", (try? aimedInput(screenRequest, observed)) != nil
        && (try? aimedInput(screenRequest, moved)) == nil)
    check("both drag ends and a click follow the same moved window",
          number(translated?["x"]) == -350 && number(translated?["y"]) == 172 &&
          number(translated?["fromX"]) == -350 && number(translated?["fromY"]) == 172 &&
          number(translated?["toX"]) == -310 && number(translated?["toY"]) == 182)
    let english = ["unexpectedly_quit_header": "%@ quit unexpectedly.", "unexpectedly_quit_message": "Click Report.", "unexpectedly_quit_ignore_button": "Ignore",
                   "unexpectedly_quit_report_button": "Report\u{2026}", "unexpectedly_quit_reopen_button": "Reopen", "unexpectedly_quit_3rd_party_header": "%@ quit unexpectedly while using the %@ plug-in."]
    let japanese = ["unexpectedly_quit_header": "%[tt]@\u{304C}\u{7D42}\u{4E86}\u{3057}\u{307E}\u{3057}\u{305F}\u{3002}", "unexpectedly_quit_message": "B", "unexpectedly_quit_ignore_button": "I", "unexpectedly_quit_report_button": "R",
                    "unexpectedly_quit_3rd_party_header": "%2$@\u{306E}\u{4F7F}\u{7528}\u{4E2D}\u{306B}%1$@\u{7D42}\u{4E86}"]
    let both = crashWords(english) + crashWords(japanese)
    let full = ["Ignore", "Report\u{2026}", "Reopen"]
    check("a crash alert is known by its sentence, the words below and its buttons", crashAlertSays(["Notes quit unexpectedly.", "Click Report."], full + [""], both) == "an alert that Notes quit unexpectedly"
        && crashAlertSays(["\u{2068}Notes\u{2069} quit unexpectedly.", "Click Report."], ["Report\u{2026}", "Ignore"], both) == "an alert that Notes quit unexpectedly"
        && crashAlertSays(["Notes\u{304C}\u{7D42}\u{4E86}\u{3057}\u{307E}\u{3057}\u{305F}\u{3002}", "B"], ["R", "I"], both) == "an alert that Notes quit unexpectedly"
        && crashAlertSays(["P\u{306E}\u{4F7F}\u{7528}\u{4E2D}\u{306B}Notes\u{7D42}\u{4E86}", "B"], ["R", "I"], both) == "an alert that Notes quit unexpectedly")
    let notAlerts: [([String], [String])] = [
        (["\u{201C}Notes\u{201D} would like to access your contacts.", "Click Report."], ["Don\u{2019}t Allow", "Allow", ""]),
        (["\u{201C}Notes quit unexpectedly.\u{201D} would like to access your contacts.", "Click Report."], full), (["Notes quit unexpectedly.", "Click Report."], ["Allow", "Ignore"]),
        (["Notes quit unexpectedly.", "Click Report."], full + ["Allow"]), (["Notes quit unexpectedly.", "Click Report."], ["Ignore"]), (["Notes quit unexpectedly.", "Click Report."], full + ["", ""]),
        (["Notes quit unexpectedly.", "Something else."], full), (["Notes quit unexpectedly."], full), (["Notes quit unexpectedly.", "Click Report.", "More."], full), ([" quit unexpectedly.", "Click Report."], full),
        (["Notes quit unexpectedly.\nAllow it?", "Click Report."], full), (["Notes quit unexpectedly.", "B"], ["R", "I"]), ([], []),
    ]
    check("nothing else is one", notAlerts.allSatisfy { crashAlertSays($0.0, $0.1, both) == nil } && crashAlertSays(["Notes quit unexpectedly.", "Click Report."], full, []) == nil)
    let asked = questionText(["", "\u{201C}claude\u{201D} is an app downloaded from the Internet.\nAre you sure you want to open it?", "Chrome downloaded this file today.", "Chrome downloaded this file today."], ["Cancel", "", "Open"])
    check("a question is told in its own words and buttons", asked.asks == "\u{201C}claude\u{201D} is an app downloaded from the Internet. Are you sure you want to open it? Chrome downloaded this file today." && asked.buttons == ["Cancel", "Open"])
    let question = SystemQuestion(id: 7, box: CGRect(x: 10, y: 20, width: 300, height: 200), asks: asked.asks, buttons: asked.buttons)
    check("the words say where and whose it is", questionWords(question, "is there") == "A question of macOS is there: \"\(asked.asks)\" (buttons: \"Cancel\", \"Open\")." && keysHeld(question).contains("Only the person answers it. Keys could go to it, so none was sent. Presses beside it go on"))
    check("one that can't be read says so", questionWords(nil, "is open") == "A question of macOS is open; its text can't be read." && questionText([" "], [""]).asks.isEmpty && questionText([String(repeating: "a", count: 900)], []).asks.count == 400)
    check("the client hears where it lies", number(question.row["x"]) == 10 && number(question.row["height"]) == 200 && question.row["keys"] as? Bool == true)
    var askable = question
    (askable.pid, askable.program, askable.words, askable.may) = (41, "com.apple.coreservices.uiagent", asked.asks, true)
    func asShown(_ change: [String: Any] = [:]) -> [String: Any] { askable.row.merging(change) { $1 } }
    check("an answer is pressed only on the question that was shown", sameQuestion(askable, asShown()))
    for (what, change) in [("text", ["words": "Another?"]), ("buttons", ["buttons": ["Open", "Cancel"]]), ("program", ["program": "com.apple.UserNotificationCenter"]), ("process", ["pid": 42])] as [(String, [String: Any])] {
        check("one with another \(what) is not that question", !sameQuestion(askable, asShown(change)))
    }
    let may = { (program: String, words: String, buttons: [String], field: Bool, all: Bool) in canBeAsked(program, words: words, buttons: buttons, field: field, all: all) }
    check("a question with buttons alone can be answered elsewhere", may("com.apple.UserNotificationCenter", "May it?", ["Don\u{2019}t Allow", "Allow"], false, true))
    check("one that takes a password or Touch ID is answered at the Mac", !may("com.apple.UserNotificationCenter", "May it?", ["Cancel", "OK"], true, true)
        && !may("com.apple.SecurityAgent", "May it?", ["Cancel", "OK"], false, true) && !may("com.apple.LocalAuthentication.UIAgent", "May it?", ["Cancel"], false, true))
    check("so is one that can't be shown whole", !may("com.apple.UserNotificationCenter", "", ["OK"], false, true) && !may("com.apple.UserNotificationCenter", "May it?", ["OK"], false, false)
        && !may("com.apple.UserNotificationCenter", "May it?", ["OK", "OK"], false, true) && !may("com.apple.UserNotificationCenter", String(repeating: "a", count: 1501), ["OK"], false, true))
    check("without macOS's words there is no crash alert", crashWords([:]).isEmpty && crashWords(["unexpectedly_quit_header": "%@"]).isEmpty)
    check("this macOS has them in many languages (\(allCrashWords.count))", allCrashWords.count >= 40)
    func shown(_ id: Int, _ pid: Int, _ layer: Int, _ x: Int, _ y: Int, _ width: Int, _ height: Int, alpha: Double = 1) -> [String: Any] {
        [kCGWindowNumber as String: id, kCGWindowOwnerPID as String: pid, kCGWindowLayer as String: layer, kCGWindowAlpha as String: alpha,
         kCGWindowBounds as String: ["X": x, "Y": y, "Width": width, "Height": height]]
    }
    let stack = [shown(1, 9, 25, 0, 0, 1000, 700), shown(2, 88, 101, 90, 100, 60, 90), shown(3, 88, 25, 500, 0, 30, 24), shown(4, 9, 3, 300, 200, 90, 90),
                 shown(5, 88, 0, 120, 90, 300, 200), shown(6, 88, 0, 130, 120, 100, 50, alpha: 0), shown(7, 88, 0, 100, 80, 320, 200), shown(8, 9, 0, 0, 0, 500, 500)]
    let around = WindowSurroundings(stack, 7, 88, others: [5], displays: [CGRect(x: 0, y: 0, width: 1000, height: 700)])
    check("a window's menu belongs to it; its status item, a clear cover, and what can't be seen or lies under it do not",
          around?.parts.map(\.id) == [2] && around?.above.map(cgWindowID) == [4, 5] && around?.at == CGRect(x: 100, y: 80, width: 320, height: 200))
    check("a window that is not on the screen has no surroundings", WindowSurroundings(stack, 12, 88, others: [], displays: []) == nil
        && WindowSurroundings(stack, 7, 9, others: [], displays: []) == nil)
    for field in ["pid", "id", "width", "height", "sheet"] {
        var changed = moved
        changed[field] = field == "sheet" ? "another" as Any : 42 as Any
        check("a changed window refuses input: " + field, (try? aimedInput(requested, changed)) == nil)
    }
    check("a text is found at its place behind emoji and a line's end", textPlaces("\u{1F338}\u{1F338} \r\nhello \u{1F1EF}\u{1F1F5} world", "world", nil, nil) == [NSRange(location: 18, length: 5)])
    check("the text around it picks one of several places", textPlaces("a b a b", "b", "a b a ", nil) == [NSRange(location: 6, length: 1)]
        && textPlaces("a b a b", "b", nil, " a") == [NSRange(location: 2, length: 1)] && textPlaces("a b a b", "b", nil, nil).count == 2 && textPlaces("a b", "c", nil, nil).isEmpty)
    let board = NSPasteboard.withUniqueName()
    let copied = NSPasteboardItem()
    copied.setData(Data([0x89, 0x50, 0x4E, 0x47]), forType: .png)
    copied.setString("<b>kept</b>", forType: .html)
    let second = NSPasteboardItem()
    second.setString("file:///kept.txt", forType: .fileURL)
    board.clearContents()
    board.writeObjects([copied, second])
    let kept = KeptClipboard(board)
    board.clearContents()
    board.setString("pasted", forType: .string)
    kept.putBack(board)
    check("a picture, a formatted text and a file come back to the clipboard after a paste", board.pasteboardItems?.count == 2 && board.string(forType: .string) == nil
        && board.pasteboardItems?.first?.data(forType: .png) == Data([0x89, 0x50, 0x4E, 0x47]) && board.pasteboardItems?.first?.string(forType: .html) == "<b>kept</b>"
        && board.pasteboardItems?.last?.string(forType: .fileURL) == "file:///kept.txt")
    // What is put back only takes the place of the script's own text.
    keptClipboard = (7, kept)
    _ = clipboardSet(["text": "pasted"], board)
    check("what was copied comes back over the script's text", kept.rich && clipboardSet(["kept": 7, "over": "pasted"], board) == "whole" && board.pasteboardItems?.count == 2)
    keptClipboard = (8, kept)
    _ = clipboardSet(["text": "pasted"], board)
    board.clearContents()
    board.setString("copied meanwhile", forType: .string)
    check("a newer copy stays, and another one's kept copy with it", clipboardSet(["kept": 4, "over": "pasted"], board) == "newer" && keptClipboard.whole != nil
        && clipboardSet(["kept": 8, "over": "pasted"], board) == "newer" && keptClipboard.whole == nil && board.string(forType: .string) == "copied meanwhile")
    keptClipboard = (9, kept)
    _ = clipboardSet(["text": "pasted"], board)
    board.clearContents()
    board.setString("pasted", forType: .string)
    check("the script's words written there anew by a program are still the script's", clipboardSet(["kept": 9, "over": "pasted"], board) == "whole" && board.pasteboardItems?.count == 2)
    keptClipboard = (10, kept)
    _ = clipboardSet(["text": "pasted"], board)
    let anew = NSPasteboardItem()
    anew.setString("pasted", forType: .string)
    anew.setString("<b>pasted</b>", forType: .html)
    board.clearContents()
    board.writeObjects([anew])
    check("the same words copied with more to them stay, and that is said", clipboardSet(["kept": 10, "over": "pasted"], board) == "left" && board.string(forType: .html) == "<b>pasted</b>")
    check("a clipboard that macOS keeps closed is said to be that, with where to allow it", !macOSAsks(board)
        && clipboardUnread(macOSAsks: true).contains("macOS did not let OpenSky Helper read the clipboard") && clipboardUnread(macOSAsks: true).contains("Paste from Other Apps")
        && !clipboardUnread(macOSAsks: false).contains("macOS"))
    _ = clipboardSet(["text": "pasted"], board)
    check("a helper that no longer has it puts the text back and says that it is a part", clipboardSet(["kept": 5, "over": "pasted", "text": "its text", "rich": true], board) == "part"
        && board.string(forType: .string) == "its text")
    board.releaseGlobally()
    let crop = SCStreamConfiguration()
    let secondary: [String: Any] = ["x": -1440, "y": -100, "width": 1440, "height": 900,
        "area": ["x": 51, "y": 17, "width": 300, "height": 200], "output": ["width": 600, "height": 400]]
    configureScreenPicture(crop, secondary)
    check("display-local source, sharp output", crop.sourceRect == CGRect(x: 51, y: 17, width: 300, height: 200)
        && crop.width == 600 && crop.height == 400 && crop.showsCursor && !crop.capturesAudio)
    // A fake clock. `idle` sleeps its full slice unless an event (the window) comes first,
    // the way pump returns early on a notification.
    func windowWait(appearsAt: Double?) -> (ready: Bool, at: Double, checks: Int) {
        var clock = 0.0
        var checks = 0
        let ready = waitUntil(bound: keyWindowWaitBound, poll: 0.1, now: { clock }, done: {
            checks += 1
            return appearsAt.map { clock >= $0 } ?? false
        }, idle: { slice in
            if let at = appearsAt, at > clock, at < clock + slice { clock = at } else { clock += slice }
        })
        return (ready, clock, checks)
    }
    // An act as to the active app, with fakes for what it sends and asks.
    func asActive(told: Bool = true, refusedAt: Int = 0, stoppedAt: Int = 0) -> String {
        var log: [String] = [], checks = 0, asked = 0
        do {
            try asIfActive(notice: { log.append($0 ? "on" : "off"); return told }, check: {
                checks += 1
                if checks == refusedAt { try fail("window_changed", changedWindowMessage) }
            }, stopped: { asked += 1; return asked == stoppedAt }, wait: { _ in }, press: { log.append("press") })
        } catch { log.append("refused") }
        return log.joined(separator: " ")
    }
    check("the app is told that it is active, pressed, and told that it no longer is", asActive() == "on press off")
    check("a press that is refused or stopped before the app is told sends nothing", asActive(refusedAt: 1) == "refused" && asActive(stoppedAt: 1) == "")
    check("one that is refused or stopped after it is no press, and the app is told that it no longer is", asActive(refusedAt: 2) == "on off refused" && asActive(stoppedAt: 2) == "on off")
    check("a notice that macOS didn't pass on is taken back, and nothing is pressed", asActive(told: false) == "on off refused")
    let record = activeRecord(0x01020304, true)
    check("the notice names the window and which of the two it is", record.count == 248 && Array(record[60..<64]) == [4, 3, 2, 1] && record[4] == 248 && record[8] == 13
        && record[138] == 1 && activeRecord(1, false)[138] == 2 && record.filter { $0 != 0 }.count == 7)
    let blank = WindowLook(width: 400, height: 300, grey: [UInt8](repeating: 40, count: 120_000))
    func painted(_ x: Int, _ y: Int, _ w: Int, _ h: Int) -> WindowLook {
        var look = blank
        for row in y..<(y + h) { for column in x..<(x + w) { look.grey[row * 400 + column] = 200 } }
        return look
    }
    var movingTiles = Set<Int>()
    let hit = CGPoint(x: 60, y: 200)
    let clock = painted(360, 4, 24, 10)
    check("the same picture twice is no change", lookChange(blank, blank, at: hit, ignoring: &movingTiles) == .still)
    check("a clock far from the click is no answer to it", lookChange(blank, clock, at: hit, ignoring: &movingTiles) == .still)
    let quiet = QuietWindow(wid: 11, moving: movingTiles, digest: quietDigest(blank, movingTiles))
    check("an unchanged target skips the wait through clock ticks", quiet.matches(11, clock) && !quiet.matches(12, blank))
    let small = painted(56, 196, 8, 8)
    check("a change near the click ends the quiet period", !quiet.matches(11, small) && lookChange(blank, small, at: hit, ignoring: &movingTiles) == .local)
    check("a video far from the click is inconclusive", lookChange(blank, painted(200, 0, 200, 60), at: hit, ignoring: &movingTiles) == .uncertain)
    var sides = painted(0, 0, 40, 80)
    for i in 119_200..<120_000 { sides.grey[i] = 200 }
    check("two far changes around a still target are inconclusive", lookChange(blank, sides, at: hit, ignoring: &movingTiles) == .uncertain)
    check("the place in a window can be given to an event", setWindowLocation != nil)
    check("a person typing now is active", personIsActive(sinceAny: 0.2, sinceOwn: .infinity))
    check("a person who stopped a second ago is not", !personIsActive(sinceAny: 1.0, sinceOwn: .infinity))
    check("the helper's own click is not the person", !personIsActive(sinceAny: 0.3, sinceOwn: 0.3))
    check("a person who moves after the helper's click is active", personIsActive(sinceAny: 0.1, sinceOwn: 0.6))
    let wide = CGRect(x: 0, y: 0, width: 1512, height: 982), pillSize = CGSize(width: 275, height: 36)
    let home = pillPlace(display: wide, top: 41, size: pillSize, card: nil, points: [])
    check("the pill is at the top centre", home == CGRect(x: 619, y: 41, width: 275, height: 36))
    check("the pill goes below the host's card", pillPlace(display: wide, top: 41, size: pillSize, card: CGRect(x: 556, y: 0, width: 400, height: 180), points: [])?.minY == 188)
    check("a card elsewhere moves nothing", pillPlace(display: wide, top: 41, size: pillSize, card: CGRect(x: 0, y: 0, width: 300, height: 180), points: []) == home)
    let under = CGPoint(x: 850, y: 60)
    check("the pill stands off an act's place", pillPlace(display: wide, top: 41, size: pillSize, card: nil, points: [under])?.contains(under) == false)
    let narrow = CGRect(x: 0, y: 0, width: 640, height: 480), ends = [CGPoint(x: 320, y: 26), CGPoint(x: 460, y: 146)]
    let clear = pillPlace(display: narrow, top: 8, size: CGSize(width: 360, height: 36), card: nil, points: ends)
    check("on a narrow display the pill is off both ends of a drag", clear != nil && !ends.contains { clear!.insetBy(dx: -12, dy: -12).contains($0) })
    check("where no place is clear of them it stays away", pillPlace(display: narrow, top: 8, size: CGSize(width: 620, height: 36), card: nil, points: ends) == nil)
    check("the pill stays for an act elsewhere", pillPlace(display: wide, top: 41, size: pillSize, card: nil, points: [CGPoint(x: 700, y: 500)]) == home)
    for color in ["#A97715", "#EC421E", "#1981E7", "#2E906A", "#8B68EE", "#198E97", "#708A27", "#BE54CE", "#D15F0C", "#5F70E2", "#141414", "#FAFAFA", "#1767D2", "#FFFF00", "nothing"] {
        let (ground, ink) = pillColors(color)
        let one = luminance(ground), other = luminance(ink.usingColorSpace(.sRGB)!)
        check("the pill's words are read on \(color)", (max(one, other) + 0.05) / (min(one, other) + 0.05) >= 4.5)
    }
    stoppedActs.current = 7
    let heldFrom = ProcessInfo.processInfo.systemUptime
    hold(0.12)
    check("a hold lasts as long as it was asked to", ProcessInfo.processInfo.systemUptime - heldFrom >= 0.12 && !stoppedActs.now)
    DispatchQueue.global().asyncAfter(deadline: .now() + 0.1) { stoppedActs.note("{\"id\":8,\"cmd\":\"stop_act\",\"acts\":[7]}") }
    let stoppedFrom = ProcessInfo.processInfo.systemUptime
    hold(5)
    check("a stopped call lets go of what it holds", ProcessInfo.processInfo.systemUptime - stoppedFrom < 1 && stoppedActs.now)
    stoppedActs.current = 9
    check("another call's act goes on", !stoppedActs.now)
    stoppedActs.note("{\"id\":10,\"cmd\":\"type_text\",\"text\":\"stop_act\",\"acts\":[9]}")
    check("a text about stopping stops nothing", !stoppedActs.now)
    var dragEvents: [CGEventType] = [], dragPoints: [CGPoint] = []
    dragSteps(.zero, CGPoint(x: 160, y: 80), steps: 16, edge: 0, interval: 0) { kind, point in
        dragEvents.append(kind)
        dragPoints.append(point)
        if kind == .leftMouseDragged { stoppedActs.note("{\"cmd\":\"stop_act\",\"acts\":[9]}") }
    }
    check("Stop releases a drag at the last point", dragEvents == [.leftMouseDown, .leftMouseDragged, .leftMouseUp]
        && dragPoints == [.zero, CGPoint(x: 10, y: 5), CGPoint(x: 10, y: 5)])
    stoppedActs.begin(6, 100)
    stoppedActs.stoppedOwner = 100
    check("the person's Stop ends the act of the one it named", stoppedActs.now)
    stoppedActs.begin(11, 101)
    check("and not the one's after it, nor a background act", !stoppedActs.now && { stoppedActs.begin(12, nil); return !stoppedActs.now }())
    stoppedActs.end(12)
    stoppedActs.clear()
    stoppedActs.begin(6, 100)
    check("another client's requests are its own", !stoppedActs.now)
    stoppedActs.end(6)
    check("command-v writes text, command-c does not", writesText(.maskCommand, [("v", 9)]) && !writesText(.maskCommand, [("c", 8)]))
    check("a letter writes text, Return does not", writesText([], [("a", 0)]) && !writesText([], [("return", 36)]))
    check("an app is identified without being opened", identifyApp("com.apple.TextEdit")?["id"] as? String == "com.apple.TextEdit")
    check("name, path and case are the same app", ["TextEdit", "textedit", "/System/Applications/TextEdit.app", "/system/applications/textedit.app", "/System/Library/../Applications/TextEdit.app"].allSatisfy { identifyApp($0)?["id"] as? String == "com.apple.TextEdit" })
    check("an app that is not there is not identified", identifyApp("com.example.missing") == nil && identifyApp("/Applications/Missing.app") == nil && identifyApp("/etc/hosts") == nil)

    let late = windowWait(appearsAt: 1.0)
    check("a window that appears after 1 s is waited for and read at 1 s", late.ready && abs(late.at - 1.0) < 0.000_001)
    let never = windowWait(appearsAt: nil)
    check("no window within the bound gives up at the bound (no_window follows)", !never.ready && abs(never.at - keyWindowWaitBound) < 0.000_001)
    let already = windowWait(appearsAt: 0)
    check("a window that is already there costs one check and no wait", already.ready && already.at == 0 && already.checks == 1)
    let beyond = windowWait(appearsAt: keyWindowWaitBound + 0.5)
    check("a window after the bound is not waited for", !beyond.ready && abs(beyond.at - keyWindowWaitBound) < 0.000_001)

    // A press's settle: the change at 4 ms ends a 20 ms cap there; no change waits the cap.
    func pressSettle(changeAt: Double?) -> Double {
        var clock = 0.0
        _ = waitUntil(bound: 0.02, poll: 0.02, now: { clock }, done: { changeAt.map { clock >= $0 } ?? false }, idle: { slice in
            if let at = changeAt, at > clock, at < clock + slice { clock = at } else { clock += slice }
        })
        return clock
    }
    check("a press whose change shows at 4 ms waits 4 ms, not 20", abs(pressSettle(changeAt: 0.004) - 0.004) < 0.000_001)
    check("a press with no change to see waits the old 20 ms", abs(pressSettle(changeAt: nil) - 0.02) < 0.000_001)

    // A scroll that keeps moving: positions over time; the settle must end at the final one.
    func stillSettle(_ path: [(Double, Double)], cap: Double) -> (at: Double, value: Double) {
        var clock = 0.0
        let valueAt: (Double) -> Double = { t in path.last(where: { $0.0 <= t + 0.000_000_1 })?.1 ?? 0 }
        settleWhenStill(nil, before: 0, cap: cap, quiet: scrollQuietSeconds, poll: 0.005, now: { clock }, read: { valueAt(clock) }, idle: { clock += $0 })
        return (clock, valueAt(clock))
    }
    let smooth = stillSettle([(0, 0), (0.010, 0.1), (0.027, 0.2), (0.044, 0.3), (0.060, 0.35)], cap: 0.5)
    check("a smooth scroll is read at its end (0.35), not at its first step", abs(smooth.value - 0.35) < 0.000_001 && smooth.at >= 0.060 + scrollQuietSeconds - 0.000_001)
    let jump = stillSettle([(0, 0), (0.005, 0.4)], cap: 0.5)
    check("a scroll that lands in one step ends one quiet period after it", abs(jump.value - 0.4) < 0.000_001 && jump.at < 0.005 + scrollQuietSeconds + 0.006)
    let stuck = stillSettle([(0, 0)], cap: 0.08)
    check("a scroll that never moves waits the cap", abs(stuck.at - 0.08) < 0.000_001)

    let pane = CGRect(x: 100, y: 100, width: 400, height: 300), left = CGRect(x: 0, y: 0, width: 300, height: 500)
    let right = CGRect(x: 290, y: 90, width: 300, height: 400), apart = CGRect(x: 310, y: 90, width: 300, height: 400)
    check("two windows that cover a part each leave nothing of it to see", leftToSee([pane], under: [left, right]).isEmpty)
    check("a gap between them is seen", leftToSee([pane], under: [left, apart]) == [CGRect(x: 300, y: 100, width: 10, height: 300)])
    var seen: CGFloat = 0
    for part in leftToSee([pane], under: [CGRect(x: 200, y: 200, width: 50, height: 50)]) { seen += part.width * part.height }
    check("all around a small window is seen", seen == 117_500)

    // Waiting for what another task makes. (Off the main thread, which this row holds.)
    func waited(_ bound: Double, finish: Double?, waiters: Int = 1) -> [Double] {
        let made = Awaited(), lock = NSLock(), all = DispatchGroup()
        var took: [Double] = []
        let from = ProcessInfo.processInfo.systemUptime
        for _ in 0..<waiters {
            all.enter()
            Task.detached {
                await made.wait(bound)
                lock.withLock { took.append(ProcessInfo.processInfo.systemUptime - from) }
                all.leave()
            }
        }
        if let finish { DispatchQueue.global().asyncAfter(deadline: .now() + finish) { made.finish() } }
        return all.wait(timeout: .now() + 5) == .success ? lock.withLock { took } : []
    }
    let joined = waited(4, finish: 0.1, waiters: 3)
    check("everyone who waits for a picture goes on when it is there, not at their limit", joined.count == 3 && joined.allSatisfy { $0 >= 0.09 && $0 < 2 })
    let limit = waited(0.1, finish: nil)
    check("one that never comes ends the wait at its limit", limit.count == 1 && limit[0] >= 0.09 && limit[0] < 2)

    // Index resolution on fake elements: an Int id, a role per id (nil = gone).
    struct Ref { var id: Int; var role: String }
    func resolve(_ index: Int, published: [Ref]?, live: [Int: String], fresh: [Int]) -> (found: Int?, walks: Int, changed: Bool) {
        var walks = 0
        let outcome = resolveIndexed(index, published: published, reference: { $0.id }, role: { $0.role },
                                   liveRole: { live[$0] }, walk: { walks += 1; return fresh })
        switch outcome {
        case .found(let id): return (id, walks, false)
        case .changed: return (nil, walks, true)
        case .missing: return (nil, walks, false)
        }
    }
    let read = [Ref(id: 10, role: "AXButton"), Ref(id: 11, role: "AXButton"), Ref(id: 12, role: "AXTextArea")]
    let alive = resolve(1, published: read, live: [10: "AXButton", 11: "AXButton", 12: "AXTextArea"], fresh: [10, 11, 12])
    check("a live reference with its role is used without a walk", alive.found == 11 && alive.walks == 0)
    // Element 11 is gone. Another button of its name, as in another row of a list, may not be the one that was meant.
    let gone = resolve(1, published: read, live: [10: "AXButton", 21: "AXButton", 12: "AXTextArea"], fresh: [10, 21, 12])
    check("an element that is gone is not replaced by a like one: nothing is acted on (window changed)", gone.found == nil && gone.changed && gone.walks == 0)
    let swapped = resolve(1, published: read, live: [10: "AXButton", 11: "AXGroup", 12: "AXTextArea"], fresh: [10, 11, 12])
    check("a live reference whose role changed is not used either", swapped.found == nil && swapped.changed)
    let none = resolve(5, published: read, live: [:], fresh: [40, 41])
    check("an index past the read is looked up in one walk, and past both resolves to nothing (element_not_found)", none.found == nil && none.walks == 1)
    let unpublished = resolve(1, published: nil, live: [50: "AXButton", 51: "AXButton"], fresh: [50, 51])
    check("with no published read the walk's own index is used", unpublished.found == 51 && unpublished.walks == 1)
    return ok
}

struct MinimizedRead {
    var minimized: Bool
    var reason: String
}

func isStripTile(_ axW: Int, _ axH: Int, _ cgW: Int, _ cgH: Int) -> Bool {
    guard axW >= 200, axH >= 200, cgW > 0, cgH > 0 else { return false }
    let same = abs(cgW - axW) <= 2 && abs(cgH - axH) <= 2
    return !same && (cgW <= 200 || cgH <= 200)
}

func minimizedDecision(_ axMinimized: Bool, _ inDock: Bool, _ slsMinimized: Bool?, _ onScreen: Bool?, _ appHidden: Bool, _ axW: Int, _ axH: Int, _ cgW: Int, _ cgH: Int) -> MinimizedRead {
    if appHidden { return MinimizedRead(minimized: false, reason: "hidden") }
    if axMinimized { return MinimizedRead(minimized: true, reason: "ax") }
    if inDock { return MinimizedRead(minimized: true, reason: "dock") }
    if slsMinimized == true { return MinimizedRead(minimized: true, reason: "sls") }
    if onScreen == false { return MinimizedRead(minimized: true, reason: "offscreen") }
    if isStripTile(axW, axH, cgW, cgH) { return MinimizedRead(minimized: false, reason: "parked") }
    return MinimizedRead(minimized: false, reason: "shown")
}

struct StreamFrameInfo {
    var sample: MotionSample
    var keys: String
    var timeSource: String
    var rawDisplay: String
    var ptsText: String
}

func rectFromAttachment(_ value: Any?) -> CGRect? {
    guard let value else { return nil }
    if let value = value as? NSValue { return value.rectValue }
    if let dict = value as? NSDictionary, let rect = CGRect(dictionaryRepresentation: dict as CFDictionary) {
        return rect
    }
    return nil
}

func fillDisplay(_ value: Any?, _ sample: inout MotionSample) -> Bool {
    if let time = value as? CMTime, time.isValid, time.timescale != 0 {
        sample.displayValue = Double(time.value)
        sample.displayTimescale = Double(time.timescale)
        return true
    }
    if let value = value as? NSValue {
        var time = CMTime.zero
        value.getValue(&time)
        if time.isValid, time.timescale != 0 {
            sample.displayValue = Double(time.value)
            sample.displayTimescale = Double(time.timescale)
            return true
        }
    }
    if let dict = value as? NSDictionary,
       let raw = (dict["value"] as? NSNumber)?.doubleValue,
       let scale = (dict["timescale"] as? NSNumber)?.doubleValue, scale != 0 {
        sample.displayValue = raw
        sample.displayTimescale = scale
        return true
    }
    if let number = value as? NSNumber {
        sample.displayValue = number.doubleValue
        sample.displayTimescale = nil
        return true
    }
    return false
}

func applyTime(_ value: CMTime, _ sample: inout MotionSample) -> Bool {
    guard value.isValid, value.timescale != 0 else { return false }
    sample.displayValue = Double(value.value)
    sample.displayTimescale = Double(value.timescale)
    return true
}

func rawTimeText(_ value: Any?) -> String {
    guard let value else { return "none" }
    if let number = value as? NSNumber { return "number=\(number.stringValue)" }
    if let dict = value as? NSDictionary {
        let raw = (dict["value"] as? NSNumber)?.stringValue ?? "?"
        let scale = (dict["timescale"] as? NSNumber)?.stringValue ?? "?"
        return "cmtime=\(raw)/\(scale)"
    }
    if let boxed = value as? NSValue {
        var time = CMTime.zero
        boxed.getValue(&time)
        return "nsvalue=\(time.value)/\(time.timescale) valid=\(time.isValid)"
    }
    return "type=\(type(of: value))"
}

func streamFrameInfo(_ sampleBuffer: CMSampleBuffer) -> StreamFrameInfo {
    var sample = MotionSample(status: nil, width: nil, height: nil, scale: nil, displayValue: nil, displayTimescale: nil)
    var keys = "none"
    var timeSource = "none"
    var rawDisplay = "none"
    var ptsHolder = MotionSample(status: nil, width: nil, height: nil, scale: nil, displayValue: nil, displayTimescale: nil)
    if applyTime(CMSampleBufferGetPresentationTimeStamp(sampleBuffer), &ptsHolder)
        || applyTime(CMSampleBufferGetOutputPresentationTimeStamp(sampleBuffer), &ptsHolder) {
        sample.ptsValue = ptsHolder.displayValue
        sample.ptsTimescale = ptsHolder.displayTimescale
        timeSource = "pts"
    }
    let ptsText = sample.ptsValue.map { value in
        "\(value)/\(sample.ptsTimescale.map { String($0) } ?? "none")"
    } ?? "none"
    let array = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as NSArray?
    if let raw = array?.firstObject as? NSDictionary {
        keys = raw.allKeys.map { "\($0)" }.joined(separator: ",")
        func field(_ key: SCStreamFrameInfo) -> Any? {
            raw.object(forKey: key.rawValue) ?? raw.object(forKey: key.rawValue as NSString)
        }
        if let number = field(.status) as? NSNumber {
            sample.status = number.intValue
        }
        if let rect = rectFromAttachment(field(.contentRect)) ?? rectFromAttachment(field(.boundingRect)) {
            sample.width = Double(rect.width)
            sample.height = Double(rect.height)
        }
        if let number = field(.scaleFactor) as? NSNumber ?? field(.contentScale) as? NSNumber {
            sample.scale = number.doubleValue
        }
        if let attached = field(.displayTime) {
            rawDisplay = rawTimeText(attached)
            var parsed = MotionSample(status: nil, width: nil, height: nil, scale: nil, displayValue: nil, displayTimescale: nil)
            if fillDisplay(attached, &parsed) {
                sample.displayValue = parsed.displayValue
                sample.displayTimescale = parsed.displayTimescale
                timeSource = "attachment"
            } else if timeSource == "none" {
                timeSource = "attachment-unparsed"
            }
        }
    }
    return StreamFrameInfo(sample: sample, keys: keys, timeSource: timeSource, rawDisplay: rawDisplay, ptsText: ptsText)
}

/// A capture stream opened before AXAddToStage. The parked walk waits until it is up.
/// After the unpark, getApp waits for a frame that is not the pre-unpark picture.
final class LiveCapture: NSObject, SCStreamOutput, @unchecked Sendable {
    private let lock = NSLock()
    private var frames = 0
    private var unparkMark = -1
    private var target = Int.max
    private var continuation: CheckedContinuation<Void, Never>?
    private var failed = false
    private var ready = false
    private var wantReady = false
    private var wantMotion = false
    private var moved = false
    var trackedWindow: CGWindowID = 0
    private var cgBaseW: Double?
    private var cgBaseH: Double?
    private var baseline = MotionBase(width: nil, height: nil, scale: nil)
    private var motionDetail = ""
    private var lastSee = ""
    private var seeLogs = 0
    private var loggedKeys = false
    private var attachmentKeys = "none"
    private var stream: SCStream?

    var hasStream: Bool {
        lock.lock()
        let open = stream != nil
        lock.unlock()
        return open
    }

    func stamp() {
        let cg = stagePointSize(trackedWindow)
        lock.lock()
        unparkMark = frames
        if let cg {
            cgBaseW = Double(cg.0)
            cgBaseH = Double(cg.1)
        }
        lock.unlock()
    }

    func unparkFrames() -> Int {
        lock.lock()
        let mark = unparkMark
        lock.unlock()
        return mark
    }

    func fail() {
        lock.lock()
        failed = true
        wantReady = false
        wantMotion = false
        let pending = continuation
        continuation = nil
        lock.unlock()
        pending?.resume()
    }

    func finish() {
        lock.lock()
        wantReady = false
        wantMotion = false
        let pending = continuation
        continuation = nil
        lock.unlock()
        pending?.resume()
    }

    func detail() -> String {
        lock.lock()
        let text = motionDetail
        lock.unlock()
        return text
    }

    func didMove() -> Bool {
        lock.lock()
        let value = moved
        lock.unlock()
        return value
    }

    func takeStream() -> SCStream? {
        lock.lock()
        let current = stream
        stream = nil
        lock.unlock()
        return current
    }

    func storeStream(_ opened: SCStream) {
        lock.lock()
        stream = opened
        lock.unlock()
    }

    func signalReady() {
        lock.lock()
        ready = true
        let pending = wantReady ? continuation : nil
        if pending != nil {
            continuation = nil
            wantReady = false
        }
        lock.unlock()
        pending?.resume()
    }

    /// Parked walk: the stream's pipeline is up. A frame is enough, and so is startCapture returning.
    func waitUntilReady() async {
        await parkedWait {
            self.wantReady = true
        } done: {
            self.failed || self.ready || self.frames >= 1
        }
    }

    func wait(until count: Int) async {
        await parkedWait {
            self.target = count
        } done: {
            self.failed || self.frames >= count
        }
    }

    /// The next sample after AXAddToStage is still the strip. Wait until a frame's own
    /// attachments say the window has moved.
    func waitForMotion() async {
        await parkedWait {
            self.wantMotion = true
        } done: {
            self.failed || self.moved
        }
    }

    private func parkedWait(_ arm: @escaping () -> Void, done: @escaping () -> Bool) async {
        let sleeper = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            if Task.isCancelled { return }
            self?.finish()
        }
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            lock.lock()
            if done() {
                lock.unlock()
                c.resume()
                return
            }
            arm()
            continuation = c
            lock.unlock()
        }
        sleeper.cancel()
    }

    func clocks() -> MotionClocks {
        let parts = timebaseParts()
        return MotionClocks(addMach: addToStageMach, addUptime: addToStageAt, numer: parts.numer, denom: parts.denom)
    }

    func remember(_ sample: MotionSample) {
        if let width = sample.width { baseline.width = width }
        if let height = sample.height { baseline.height = height }
        if let scale = sample.scale { baseline.scale = scale }
    }

    func pair(_ width: Double?, _ height: Double?) -> String {
        guard let width, let height else { return "none" }
        return "\(Int(width.rounded()))x\(Int(height.rounded()))"
    }

    func describe(_ sample: MotionSample, _ verdict: MotionVerdict) -> String {
        let statusText = sample.status.map { String($0) } ?? "none"
        var text = " status=" + statusText
        text += " rect=" + pair(sample.width, sample.height)
        text += " ref=" + pair(baseline.width, baseline.height)
        text += " cg=" + pair(sample.cgWidth, sample.cgHeight)
        text += " refCg=" + pair(baseline.cgWidth, baseline.cgHeight)
        text += " scale=\(sample.scale.map { String(format: "%.3f", $0) } ?? "none")"
        text += " refScale=\(baseline.scale.map { String(format: "%.3f", $0) } ?? "none")"
        text += " display=\(verdict.display.map { String(format: "%.3f", $0) } ?? "none")"
        text += " clock=\(verdict.clock.isEmpty ? "none" : verdict.clock)"
        text += String(format: " addMach=%.3f addUptime=%.3f", addToStageMach, addToStageAt)
        text += " deltaMs=\(verdict.deltaMs.map { String(format: "%.0f", $0) } ?? "none")"
        text += " accept=\(verdict.accept ? 1 : 0) reason=\(verdict.reason)"
        return text
    }

    func baselineTrace() -> String {
        lock.lock()
        let text = "rect=" + pair(baseline.width, baseline.height)
            + " cg=" + pair(cgBaseW, cgBaseH)
            + " scale=\(baseline.scale.map { String(format: "%.3f", $0) } ?? "none")"
            + " frames=\(frames) keys=\(attachmentKeys)"
            + String(format: " addMach=%.3f addUptime=%.3f", addToStageMach, addToStageAt)
        lock.unlock()
        return text
    }

    func timeoutTrace() -> String {
        lock.lock()
        let text = "frames=\(frames) ref=" + pair(baseline.width, baseline.height) + " last=" + (lastSee.isEmpty ? "none" : lastSee)
        lock.unlock()
        return text
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        let info = streamFrameInfo(sampleBuffer)
        let cgNow = stagePointSize(trackedWindow)
        lock.lock()
        frames += 1
        attachmentKeys = info.keys
        let beforeUnpark = unparkMark < 0 || frames <= unparkMark
        var line: String?
        if beforeUnpark {
            remember(info.sample)
            if let cgNow {
                cgBaseW = Double(cgNow.0)
                cgBaseH = Double(cgNow.1)
            }
        } else {
            var sample = info.sample
            if let cgNow {
                sample.cgWidth = Double(cgNow.0)
                sample.cgHeight = Double(cgNow.1)
            }
            sample.arrived = machSecondsNow()
            baseline.cgWidth = cgBaseW
            baseline.cgHeight = cgBaseH
            let verdict = frameShowsMotion(sample, baseline, clocks())
            let described = describe(sample, verdict) + " time=" + info.timeSource + " raw=" + info.rawDisplay + " pts=" + info.ptsText
            lastSee = described
            if !moved && verdict.accept {
                moved = true
                motionDetail = described
            }
            if seeLogs < 6 || verdict.accept {
                seeLogs += 1
                line = described + (loggedKeys ? "" : " keys=\(info.keys)")
                loggedKeys = true
            }
        }
        let hit = frames >= target || (wantReady && frames >= 1) || (wantMotion && moved)
        let pending = hit ? continuation : nil
        if pending != nil {
            continuation = nil
            wantReady = false
            wantMotion = false
        }
        lock.unlock()
        if let line { trace("frameSee", line + msSinceAddToStage()) }
        pending?.resume()
    }

    @MainActor
    func open(_ wid: CGWindowID, _ generation: Int) async {
        trackedWindow = wid
        guard generation == streamGeneration else { return }
        guard let listed = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false),
              let scWindow = listed.windows.first(where: { $0.windowID == wid })
        else {
            fail()
            return
        }
        guard generation == streamGeneration else { return }
        let filter = SCContentFilter(desktopIndependentWindow: scWindow)
        let config = SCStreamConfiguration()
        config.width = 320
        config.height = 240
        config.scalesToFit = true
        config.preservesAspectRatio = true
        config.showsCursor = false
        config.capturesAudio = false
        config.pixelFormat = kCVPixelFormatType_32BGRA
        let opened = SCStream(filter: filter, configuration: config, delegate: nil)
        try? opened.addStreamOutput(self, type: .screen, sampleHandlerQueue: DispatchQueue.global(qos: .userInteractive))
        storeStream(opened)
        markStreamStart(generation)
        try? await opened.startCapture()
        if generation != streamGeneration {
            try? await opened.stopCapture()
            return
        }
        signalReady()
    }
}

/// Switch-park getApp, and a minimized getAXState, need a stream that is already
/// delivering frames when AXAddToStage runs. Front-app getApp keeps its discarded
/// capture. Switch-park getAXState keeps the shareable-window list.
func kickParkedStream(_ app: NSRunningApplication, _ tail: String) -> Bool {
    if earlyHidden { return false }
    guard tail == "auto" || tail == "list" else { return false }
    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
    guard let window = windowForRestore(app) ?? focusedWindow(elementApp(app)), let wid = axWindowID(window) else { return false }
    let appFront = NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
    let fresh = shelvedRead(window, appFront).0.minimized
    let minimized = (earlyMinimized == true && (earlyMinimizedWid == 0 || earlyMinimizedWid == wid)) ? true : fresh
    // Front-app getApp keeps the discarded capture. Switch-park getAXState (parked, not
    // minimized, another app front) keeps the shareable-window list. A minimized window
    // still needs the stream when that app is not front.
    if tail == "auto" && front { return false }
    if tail == "list" && !front && !minimized { return false }
    if !minimized && !windowIsParked(window) { return false }
    retireLiveCapture()
    streamGeneration += 1
    streamStartAt = 0
    streamStartTraced = false
    stageNoted = false
    let generation = streamGeneration
    let capture = LiveCapture()
    liveCapture = capture
    streamArmed = true
    Task { @MainActor in
        await capture.open(wid, generation)
    }
    return true
}

func awaitParkedStreamWarm() async {
    guard let live = liveCapture else { return }
    await live.waitUntilReady()
}

func retireLiveCapture() {
    guard let live = liveCapture else { return }
    liveCapture = nil
    streamGeneration += 1
    live.fail()
    if let stream = live.takeStream() {
        Task { try? await stream.stopCapture() }
    }
}

/// The next frame from the stream that was already running before the unpark.
/// A stream that is not warm yet is started here and still has to deliver a frame.
/// Returning on the shareable-window list alone was early and produced an empty frame.
func captureReadyAfterUnpark(_ window: AXUIElement) async {
    if liveCapture?.hasStream != true {
        liveCapture?.fail()
        liveCapture = nil
        streamGeneration += 1
        streamStartAt = 0
        streamStartTraced = false
        let generation = streamGeneration
        let capture = LiveCapture()
        liveCapture = capture
        if let wid = axWindowID(window) {
            await capture.open(wid, generation)
        } else {
            capture.fail()
        }
    }
    guard let live = liveCapture, live.hasStream else {
        trace("captureReady", "miss armed=\(streamArmed) live=\(liveCapture != nil)" + msSinceAddToStage())
        streamArmed = false
        return
    }
    await live.waitForMotion()
    if live.didMove() {
        trace("captureReady", "frame" + live.detail() + msSinceAddToStage())
    } else {
        trace("captureReady", "timeout " + live.timeoutTrace() + msSinceAddToStage())
    }
    streamArmed = false
    retireLiveCapture()
}

func warmAfterUnpark(_ window: AXUIElement) async {
    if stageFetch == nil { kickStageFetch() }
    await waitForStageContent()
    guard let wid = axWindowID(window),
          let listed = stageFetch?.content,
          let scWindow = shareableWindow(listed, wid) else { return }
    kickCaptureWarmup(scWindow)
    if let box = captureWarm {
        await awaitShareBox(box)
        captureWarm = nil
    }
}

func waitForStageContent() async {
    await spannedAsync(.capture) { await waitForStageContentBody() }
}

// (The list of windows is looked for, not waited for as a picture is: its answer left a little sooner then, in the middle of the person's window coming back, and
// the next request paid for that with more than was won; bench/RESULTS-eyes.md.)
func waitForStageContentBody() async {
    let deadline = Date().addingTimeInterval(0.5)
    while stageFetch != nil && stageFetch?.content == nil && stageFetch?.done != true && Date() < deadline {
        await Task.yield()
        if stageFetch?.content != nil || stageFetch?.done == true { break }
        try? await Task.sleep(nanoseconds: 2_000_000)
    }
}

@MainActor
func takeStageWindows() async -> SCShareableContent? {
    await spannedMain(.capture) { await takeStageWindowsBody() }
}

@MainActor
func takeStageWindowsBody() async -> SCShareableContent? {
    if let box = stageFetch {
        let deadline = Date().addingTimeInterval(1.5)
        while !box.done && Date() < deadline {
            await Task.yield()
            if box.done { break }
            try? await Task.sleep(nanoseconds: 2_000_000)
        }
        stageFetch = nil
        if let content = box.content { return content }
    }
    return await prefetchShareableWindows()
}

struct LiveFrame {
    var image: CGImage
    var pointW: Int
    var pointH: Int
}

func shareableWindow(_ content: SCShareableContent, _ wid: CGWindowID) -> SCWindow? {
    content.windows.first { $0.windowID == wid }
}

/// The output size is the CGWindowList frame from when the screenshot request arrived.
/// The captured window keeps its aspect and sits at the top; any shortfall is white along the bottom.
@MainActor
func captureLiveConfigured(_ window: SCWindow, _ element: AXUIElement, _ wid: CGWindowID, _ fixed: (Int, Int)) async throws -> LiveFrame {
    let anchor = axFrame(element) ?? .zero
    let screen = NSScreen.screens.first { $0.frame.intersects(anchor) } ?? NSScreen.main
    let scale = max(screen?.backingScaleFactor ?? 2, 1)
    let pixelW = max(Int((CGFloat(fixed.0) * scale).rounded()), 1)
    let pixelH = max(Int((CGFloat(fixed.1) * scale).rounded()), 1)
    let filter = SCContentFilter(desktopIndependentWindow: window)
    trace("filter", "px=\(pixelW)x\(pixelH)" + msSinceAddToStage())
    let config = SCStreamConfiguration()
    config.width = pixelW
    config.height = pixelH
    config.scalesToFit = true
    config.preservesAspectRatio = true
    config.showsCursor = false
    config.capturesAudio = false
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.ignoreShadowsSingleWindow = true
    trace("captureStart", "cg=\(wid) px=\(pixelW)x\(pixelH)" + msSinceAddToStage())
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    let cropped = cropOpaque(image)
    trace("liveFrame", "image=\(cropped.width)x\(cropped.height) reported=\(fixed.0)x\(fixed.1)" + msSinceAddToStage())
    return LiveFrame(image: cropped, pointW: fixed.0, pointH: fixed.1)
}

/// One read, at send. A parked get_app_state keeps the strip tile this returns.
func lockShotSize(_ wid: CGWindowID, _ fallbackW: Int, _ fallbackH: Int) -> (Int, Int) {
    let live = stagePointSize(wid) ?? (fallbackW, fallbackH)
    let width = max(live.0, 1)
    let height = max(live.1, 1)
    trace("shotSize", "cg=\(width)x\(height)" + msSinceAddToStage())
    return (width, height)
}

@MainActor
func captureLiveWindow(_ window: SCWindow, _ element: AXUIElement, _ wid: CGWindowID, _ fixed: (Int, Int)) async -> (Data, Int, Int)? {
    await spannedMain(.capture) { await captureLiveWindowBody(window, element, wid, fixed) }
}

@MainActor
func captureLiveWindowBody(_ window: SCWindow, _ element: AXUIElement, _ wid: CGWindowID, _ fixed: (Int, Int)) async -> (Data, Int, Int)? {
    func store(_ frame: LiveFrame) -> (Data, Int, Int)? {
        guard let encoded = jpegData(frame.image, frame.pointW, frame.pointH) else {
            trace("captureEnd", "encodeFailed image=\(frame.image.width)x\(frame.image.height)")
            return nil
        }
        trace("captureEnd", "reported=\(frame.pointW)x\(frame.pointH) image=\(frame.image.width)x\(frame.image.height)" + msSinceAddToStage())
        return (encoded, frame.pointW, frame.pointH)
    }
    trace("handoff", "wid=\(wid)" + msSinceAddToStage())
    var retried = false
    do {
        var frame = try await captureLiveConfigured(window, element, wid, fixed)
        if isStripTile((frame.image.width, frame.image.height)) {
            retried = true
            trace("captureRetry", "cg=\(frame.pointW)x\(frame.pointH)" + msSinceAddToStage())
            if let again = try? await captureLiveConfigured(window, element, wid, fixed) {
                frame = again
            }
        }
        return store(frame)
    } catch {
        let message = captureFailure(error)
        trace("captureEnd", "error=\(message)")
        if !retried {
            trace("captureRetry", "error=1" + msSinceAddToStage())
            if let frame = try? await captureLiveConfigured(window, element, wid, fixed) {
                return store(frame)
            }
        }
        return nil
    }
}

/// What is left to see of these places under windows that lie over them.
func leftToSee(_ places: [CGRect], under covers: [CGRect]) -> [CGRect] {
    covers.reduce(places.filter { !$0.isEmpty }) { left, cover in
        left.flatMap { place -> [CGRect] in
            let over = place.intersection(cover)
            if over.isNull || over.isEmpty { return [place] }
            return [
                CGRect(x: place.minX, y: place.minY, width: place.width, height: over.minY - place.minY),
                CGRect(x: place.minX, y: over.maxY, width: place.width, height: place.maxY - over.maxY),
                CGRect(x: place.minX, y: over.minY, width: over.minX - place.minX, height: over.height),
                CGRect(x: over.maxX, y: over.minY, width: place.maxX - over.maxX, height: over.height),
            ].filter { $0.width > 0 && $0.height > 0 }
        }
    }
}

/// Whether Chromium draws this app's windows: Chrome and its like, and apps built on Electron.
func drawnByChromium(_ app: NSRunningApplication) -> Bool {
    guard let inside = app.bundleURL?.appendingPathComponent("Contents/Frameworks") else { return false }
    let names = (try? FileManager.default.contentsOfDirectory(atPath: inside.path)) ?? []
    return names.contains { $0.hasSuffix("Framework.framework") && FileManager.default.fileExists(atPath: inside.appendingPathComponent($0 + "/Resources/resources.pak").path) }
}

/// Chromium stops to draw a window as soon as others cover all of it: its picture stays what it was then, which macOS gives without a word (bench/eyes.mjs, on
/// macOS 15 and 26). Safari and apps of AppKit's own go on drawing.
func stoppedUnseen(_ app: NSRunningApplication, _ wid: CGWindowID) -> Bool {
    guard drawnByChromium(app), let frame = cgWindowRecord(wid).flatMap({ cgBounds($0[kCGWindowBounds as String]) }),
          let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], wid) as? [[String: Any]] else { return false }
    let covers = above.filter { !isIgnoredCover($0, frame) && !pill.numbers.contains(Int(cgWindowID($0))) && (($0[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1) >= 1 }
        .compactMap { cgBounds($0[kCGWindowBounds as String]) }
    let places = displayFrames().map { $0.intersection(frame) }.filter { !$0.isEmpty }
    return !places.isEmpty && leftToSee(places, under: covers).isEmpty
}

/// A window that isn't shown: its app may have stopped to draw it, and macOS makes no new picture of it by itself.
func restingState(_ app: NSRunningApplication, _ window: AXUIElement, _ wid: CGWindowID) -> String? {
    if appIsHidden(app) { return "hidden" }
    if minimizedFlag(window) { return "minimized" }
    if let record = cgWindowRecord(wid), !cgOnScreen(record) { return "elsewhere" }
    return nil
}

let restingWords = ["hidden": "The app is hidden", "minimized": "The window is minimised", "elsewhere": "The window is not on the screen now"]
/// How long macOS has for the picture of a window that isn't shown. macOS 15 never answers such a request; macOS 26 does, within 0.1 s, with what the window drew last.
let restingBound = 1.0

@MainActor
func restingPicture(_ window: SCWindow, _ element: AXUIElement, _ wid: CGWindowID, _ fixed: (Int, Int)) async -> CapturedShot {
    await spannedMain(.capture) {
        let box = CapturedShot()
        Task { @MainActor in
            defer { box.finish() }
            guard let frame = try? await captureLiveConfigured(window, element, wid, fixed), !imageIsBlank(frame.image) else { return }
            box.data = jpegData(frame.image, frame.pointW, frame.pointH)
            box.width = frame.pointW
            box.height = frame.pointH
        }
        await box.wait(restingBound)
        return box
    }
}

// A successful picture owns its own geometry. A restored or animating window can
// have a different size from the AX list. Such a picture cannot target a larger frame.
func pictureReply(_ path: String, _ width: Int, _ height: Int, _ reference: [String: Any]) -> [String: Any] {
    var ref = reference
    ref["width"] = width
    ref["height"] = height
    return ["path": path, "width": width, "height": height, "fileWritten": true, "mimeType": "image/jpeg", "windowRef": ref]
}

@MainActor
func screenshot(_ message: [String: Any], _ app: NSRunningApplication, _ tree: BuiltTree) async -> [String: Any] {
    await spannedMain(.capture) { await screenshotBody(message, app, tree) }
}

@MainActor
func screenshotBody(_ message: [String: Any], _: NSRunningApplication, _ tree: BuiltTree) async -> [String: Any] {
    connectWindowServer()
    let requested = text(message["path"]) ?? defaultScreenshotPath()
    let path = requested.hasSuffix(".png") ? String(requested.dropLast(4)) + ".jpeg" : requested
    let width = max(Int(tree.window.width), 1)
    let height = max(Int(tree.window.height), 1)
    let title = (tree.snapshot["windowTitle"] as? String) ?? ""
    if message["forceError"] as? Bool == true {
        return screenshotError(singleFault(text(message["forceMessage"]) ?? "Could not capture the window."), width, height)
    }
    guard let wid = axWindowID(tree.windowElement) else {
        return screenshotError("Could not find window id \(title). The window is not in the window list.", width, height)
    }
    if !CGPreflightScreenCaptureAccess() {
        return screenshotError("Screen Recording is not granted to this helper.", width, height)
    }
    let frame = tree.window
    let reference = windowReference(tree.windowElement, frame, wid)
    let restoreShot = message["restore"] as? Bool != false
    if restoreShot && windowIsParked(tree.windowElement) {
        // Un-park first. The size is the CG frame once the request is in, and the capture scales into it.
        _ = restoreMinimizedWindow(tree.windowElement, false)
        let axBox = axFrame(tree.windowElement)
        let fixed = lockShotSize(wid, Int(axBox?.width.rounded() ?? CGFloat(width)), Int(axBox?.height.rounded() ?? CGFloat(height)))
        let listed = await prefetchShareableWindows()
        trace("windowList", "ready=\(listed != nil)")
        let scWindow = listed.flatMap { shareableWindow($0, wid) }
        trace("scWindow", "hit=\(scWindow != nil) n=\(listed?.windows.count ?? 0)")
        if let scWindow, let shot = await captureLiveWindow(scWindow, tree.windowElement, wid, fixed) {
            do {
                try shot.0.write(to: URL(fileURLWithPath: path))
            } catch {
                return screenshotError("Could not write the screenshot.", shot.1, shot.2)
            }
            return pictureReply(path, shot.1, shot.2, reference)
        }
    }
    let (data, captureMessage, shotW, shotH) = await captureIndependentWindow(wid, frame)
    guard let data else {
        return screenshotError(singleFault(captureMessage ?? "Could not capture window \(wid)."), width, height)
    }
    do {
        try data.write(to: URL(fileURLWithPath: path))
    } catch {
        return screenshotError("Could not write the screenshot.", width, height)
    }
    return pictureReply(path, shotW, shotH, reference)
}

func framesDiffer(_ before: CGRect?, _ after: CGRect?) -> Bool {
    guard let before, let after else { return false }
    return abs(before.width - after.width) > 1
        || abs(before.height - after.height) > 1
        || abs(before.minX - after.minX) > 1
        || abs(before.minY - after.minY) > 1
}

func owningWindow(_ element: AXUIElement) -> AXUIElement? {
    var current: AXUIElement? = element
    var depth = 0
    while let item = current, depth < 40 {
        if roleName(item) == "AXWindow" { return item }
        current = axElement(item, AX.parent)
        depth += 1
    }
    return nil
}

func zoomButton(_ window: AXUIElement) -> AXUIElement? {
    var seen = 0
    func visit(_ element: AXUIElement) -> AXUIElement? {
        if seen >= 80 { return nil }
        seen += 1
        if roleName(element) == "AXButton" {
            let subrole = axString(element, "AXSubrole")
            if subrole == "AXZoomButton" || subrole == "AXFullScreenButton" { return element }
        }
        for child in children(element) {
            if let found = visit(child) { return found }
        }
        return nil
    }
    return visit(window)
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

func knobFraction(_ bar: AXUIElement) -> Double? {
    guard let barFrame = axFrame(bar) else { return nil }
    let track = max(barFrame.width, barFrame.height)
    if track <= 1 { return nil }
    for child in children(bar) where roleName(child) == "AXValueIndicator" {
        guard let knob = axFrame(child) else { continue }
        let span = max(knob.width, knob.height)
        if span <= 0 { continue }
        let ratio = Double(span / track)
        if ratio > 0 && ratio < 0.95 { return ratio }
    }
    return nil
}

func contentSpan(_ area: AXUIElement, _ vertical: Bool, _ viewport: Double) -> Double {
    var best = viewport
    var looked = 0
    func visit(_ element: AXUIElement, _ depth: Int) {
        if depth > 6 || looked > 80 { return }
        looked += 1
        let role = roleName(element)
        if role == "AXScrollBar" || role == "AXLink" || role == "AXImage" { return }
        if let frame = axFrame(element) {
            let span = Double(vertical ? frame.height : frame.width)
            if span > best { best = span }
        }
        if depth == 6 { return }
        for child in children(element).prefix(12) {
            visit(child, depth + 1)
        }
    }
    for child in children(area).prefix(12) {
        visit(child, 0)
    }
    return best
}

func textPageFraction(_ area: AXUIElement) -> Double? {
    var looked = 0
    func visit(_ element: AXUIElement, _ depth: Int) -> Double? {
        if depth > 5 || looked > 30 { return nil }
        looked += 1
        let role = roleName(element)
        if role == "AXTextArea" || role == "AXTextField" {
            if let rawCount = axCopy(element, "AXNumberOfCharacters") as? NSNumber,
               let rawRange = axCopy(element, "AXVisibleCharacterRange") {
                var range = CFRange(location: 0, length: 0)
                if AXValueGetValue(rawRange as! AXValue, .cfRange, &range) {
                    let total = rawCount.doubleValue
                    if total > 1 && range.length > 0 && Double(range.length) < total {
                        return min(0.95, Double(range.length) / total)
                    }
                }
            }
        }
        if depth == 5 { return nil }
        for child in children(element).prefix(6) {
            if let found = visit(child, depth + 1) { return found }
        }
        return nil
    }
    return visit(area, 0)
}

func pageFraction(_ area: AXUIElement, _ bar: AXUIElement, _ vertical: Bool, _ viewport: Double) -> Double? {
    let content = contentSpan(area, vertical, viewport)
    if content > viewport * 1.05 {
        return min(0.95, viewport / content)
    }
    if let text = textPageFraction(area) { return text }
    return knobFraction(bar)
}

func scrollByAccessibility(_ tree: ActionTree, _ point: CGPoint, _ direction: String, _ pages: Double) throws -> Bool {
    var area: AXUIElement?
    var best = CGFloat.greatestFiniteMagnitude
    for element in try tree.elements(role: "AXScrollArea") {
        guard let frame = axFrame(element), frame.contains(point) else { continue }
        let size = max(frame.width, 1) * max(frame.height, 1)
        if size < best {
            best = size
            area = element
        }
    }
    guard let area, let areaFrame = axFrame(area) else { return false }
    let vertical = direction == "up" || direction == "down"
    trace("scrollArea", "frame=\(areaFrame) bar=\(scrollBar(area, vertical) != nil) value=\(String(describing: scrollBar(area, vertical).flatMap(scrollValue)))")
    guard let bar = scrollBar(area, vertical), let current = scrollValue(bar) else { return false }
    let forward = direction == "down" || direction == "right"
    let viewport = Double(max(vertical ? areaFrame.height : areaFrame.width, 1))
    let fractional = current >= 0 && current <= 1
    let atEnd = fractional && ((forward && current >= 0.999) || (!forward && current <= 0.001))
    if atEnd { return true }
    let page: Double
    if boolAttr(bar, AX.enabled) == false {
        return false
    }
    if fractional {
        guard let fraction = pageFraction(area, bar, vertical, viewport) else {
            try fail("scroll_failed", "The scroll bar did not move")
        }
        page = fraction
    } else {
        page = viewport
    }
    var target = current + (forward ? pages * page : -pages * page)
    if fractional { target = min(1, max(0, target)) }
    // The bar's value-changed notification wakes the wait; the value is still what decides.
    let watch = AxWatch(elementPid(bar))
    watch.watch(bar, ["AXValueChanged"])
    defer { watch.stop() }
    if abs(target - current) >= 0.0001 {
        let boxed = NSNumber(value: target)
        if AXUIElementSetAttributeValue(bar, AX.value as CFString, boxed) != .success {
            try fail("scroll_failed", "The scroll bar did not move")
        }
    }
    // Same 0.5 s cap; the value is re-read every 5 ms (was 30 ms) or on the notification, and
    // the wait ends once it has moved and held still for scrollQuietSeconds (an animated
    // scroll keeps moving after its first change).
    settleWhenStill(watch, before: current, cap: 0.5, quiet: scrollQuietSeconds, poll: 0.005, read: { scrollValue(bar) })
    let after = scrollValue(bar) ?? current
    if abs(after - current) < 0.0001 {
        let atEnd = fractional && ((forward && current >= 0.999) || (!forward && current <= 0.001))
        if atEnd { return true }
        try fail("scroll_failed", "The scroll bar did not move")
    }
    return true
}

/// Scrolls a web page that shows no scroll bar, by bringing the element about that many pages further into view. false when
/// there is none or the page did not move.
func scrollWebPage(_ tree: ActionTree, _ point: CGPoint, _ direction: String, _ pages: Double) throws -> Bool {
    let vertical = direction == "up" || direction == "down"
    let forward = direction == "down" || direction == "right"
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier != tree.pid, let view = try webView(tree, point) else { return false }
    func middle(_ frame: CGRect) -> CGFloat { vertical ? frame.midY : frame.midX }
    let span = vertical ? view.frame.height : view.frame.width
    let goal = middle(view.frame) + (forward ? 1 : -1) * CGFloat(pages) * span * 0.9
    var best: (element: AXUIElement, frame: CGRect)?
    var left = 1500
    func look(_ element: AXUIElement) {
        for child in children(element) {
            left -= 1
            if left < 0 { return }
            if let frame = axFrame(child), frame.width > 0, frame.height > 0, (vertical ? frame.height : frame.width) < span {
                let further = forward ? middle(frame) > (vertical ? view.frame.maxY : view.frame.maxX) : middle(frame) < (vertical ? view.frame.minY : view.frame.minX)
                if further, abs(middle(frame) - goal) < abs((best.map { middle($0.frame) } ?? .greatestFiniteMagnitude) - goal) { best = (child, frame) }
            }
            look(child)
        }
    }
    look(view.page)
    trace("scrollWebPage", "view=\(view.frame) goal=\(goal) best=\(String(describing: best?.frame)) looked=\(1500 - left)")
    guard let best else { return false }
    let status = AXUIElementPerformAction(best.element, "AXScrollToVisible" as CFString)
    let did = status == .success && moved(best.element, from: best.frame)
    trace("scrollWebPage", "status=\(status.rawValue) moved=\(did) now=\(String(describing: axFrame(best.element)))")
    return did
}

/// The web page under a point and the part of the screen it is seen through.
func webView(_ tree: ActionTree, _ point: CGPoint) throws -> (page: AXUIElement, frame: CGRect)? {
    let window = try tree.window
    for page in try tree.elements(role: "AXWebArea") {
        guard let frame = axFrame(page), let seen = enclosingScrollArea(page).flatMap(axFrame) ?? Optional(frame) else { continue }
        let visible = seen.intersection(window)
        if visible.contains(point) { return (page, visible) }
    }
    return nil
}

func moved(_ element: AXUIElement, from before: CGRect) -> Bool {
    let deadline = Date().addingTimeInterval(0.5)
    while Date() < deadline {
        if let now = axFrame(element), abs(now.minX - before.minX) > 1 || abs(now.minY - before.minY) > 1 { pump(0.08); return true }
        pump(0.02)
    }
    return false
}

/// Some browsers take a wheel turn from the real pointer only. The app comes forward for a moment and the page is scrolled
/// with its keys: whole pages with Page Up and Page Down, less than one with the arrows.
func scrollWebBriefly(_ app: NSRunningApplication, _ tree: ActionTree, _ point: CGPoint, _ direction: String, _ pages: Double) throws -> Bool {
    guard !appIsFrontmost(app), let view = try webView(tree, point) else { return false }
    let vertical = direction == "up" || direction == "down"
    let byPage = vertical && pages >= 0.75
    let span = Double(vertical ? view.frame.height : view.frame.width)
    let code: CGKeyCode
    switch direction {
    case "up": code = byPage ? 116 : 126
    case "left": code = 123
    case "right": code = 124
    default: code = byPage ? 121 : 125
    }
    let times = max(1, min(Int((byPage ? pages : pages * span / 40).rounded()), 200))
    try briefly(app) {
        // The keys go to the page, also when the address field had them.
        if let focused = focusedBelongsToApp(app), webAncestor(focused) == nil, roleName(focused) != "AXWebArea" {
            _ = AXUIElementSetAttributeValue(view.page, "AXFocused" as CFString, kCFBooleanTrue)
        }
        for _ in 0..<times {
            if stoppedActs.now { return }
            try postChord(app, [], [code], 0)
            pump(0.03)
        }
        pump(0.15)
    }
    return true
}

func enclosingScrollArea(_ element: AXUIElement) -> AXUIElement? {
    if roleName(element) == "AXScrollArea" { return element }
    var current: AXUIElement? = element
    var depth = 0
    while let item = current, depth < 14 {
        if roleName(item) == "AXScrollArea" { return item }
        current = axElement(item, AX.parent)
        depth += 1
    }
    if roleName(element) == "AXWebArea" {
        for child in children(element).prefix(30) where roleName(child) == "AXScrollArea" {
            return child
        }
    }
    return nil
}

func visiblePoint(_ element: AXUIElement, _ window: CGRect, _ fallback: CGPoint) -> CGPoint {
    guard let frame = axFrame(element) else { return fallback }
    let visible = frame.intersection(window)
    if visible.isNull || visible.isEmpty { return fallback }
    return CGPoint(x: visible.midX, y: visible.midY)
}

/// The smallest scroll area under the point and its span along the scroll; the window's
/// span and no area when none is there.
func scrollTarget(_ tree: ActionTree, _ message: [String: Any], _ vertical: Bool) throws -> (span: CGFloat, area: AXUIElement?) {
    let window = try tree.window
    let point = CGPoint(x: number(message["x"]) ?? Double(window.midX), y: number(message["y"]) ?? Double(window.midY))
    var best = CGFloat.greatestFiniteMagnitude
    var span = vertical ? window.height : window.width
    var area: AXUIElement?
    for element in try tree.elements(role: "AXScrollArea") {
        guard let frame = axFrame(element), frame.contains(point) else { continue }
        let size = max(frame.width, 1) * max(frame.height, 1)
        if size < best {
            best = size
            span = vertical ? frame.height : frame.width
            area = element
        }
    }
    return (max(span, 1), area)
}

func scrollWheel(_ message: [String: Any], _ app: NSRunningApplication, _ tree: ActionTree) throws {
    let direction = text(message["direction"]) ?? "down"
    let pages = number(message["pages"]) ?? 1
    let vertical = direction == "up" || direction == "down"
    let target = try scrollTarget(tree, message, vertical)
    let viewport = target.span
    let window = try tree.window
    // The scroll bar of the area under the point, when there is one, shows the scroll landed.
    let bar = target.area.flatMap { scrollBar($0, vertical) }
    let before = bar.flatMap(scrollValue)
    let pixels = Int32(max(1, Int((pages * Double(max(viewport, 1))).rounded())))
    var wheel1: Int32 = 0
    var wheel2: Int32 = 0
    switch direction {
    case "up": wheel1 = pixels
    case "down": wheel1 = -pixels
    case "left": wheel2 = pixels
    case "right": wheel2 = -pixels
    default: wheel1 = -pixels
    }
    let event = CGEvent(scrollWheelEvent2Source: source(), units: .pixel, wheelCount: 2, wheel1: wheel1, wheel2: wheel2, wheel3: 0)
    let x = number(message["x"]) ?? Double(window.midX)
    let y = number(message["y"]) ?? Double(window.midY)
    event?.location = CGPoint(x: x, y: y)
    let address = try tree.pointerAddress()
    try address.checkBeforePress()
    guard let bar, let before else {
        // Nothing accessible shows a wheel scroll here (no scroll area under the point, as
        // over Calculator's keypad, or a bar without a value), so the fixed 80 ms stays.
        post(event, address)
        pump(0.08)
        return
    }
    let watch = AxWatch(app.processIdentifier)
    watch.watch(bar, ["AXValueChanged"])
    defer { watch.stop() }
    post(event, address)
    // At most the old 80 ms; ends once the bar's value has moved and then held still for
    // scrollQuietSeconds, so a smooth scroll is not read half-way. At the end of the content
    // it never moves, and the wait is the 80 ms as before.
    settleWhenStill(watch, before: before, cap: 0.08, quiet: scrollQuietSeconds, poll: 0.005, read: { scrollValue(bar) })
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

func loadingNode(_ node: [String: Any]) -> Bool {
    let role = (text(node["role"]) ?? "").lowercased()
    let name = (text(node["name"]) ?? "").lowercased()
    return role.contains("progress") || name.contains("loading") || name.contains("spinner")
}

func isLoading(_ tree: BuiltTree) -> Bool {
    (tree.snapshot["nodes"] as? [[String: Any]] ?? []).contains(where: loadingNode)
}

func isoDate(_ date: Date) -> String {
    ISO8601DateFormatter().string(from: date)
}

// MARK: - Spotlight cache
//
// `list_apps` asks Spotlight for apps used in the last 30 days (installed apps with their
// last-used date and use count). The query takes ~130-150 ms, so its result is kept. Running
// apps are never cached: `listApps` reads NSWorkspace on every call. The kept result is
// dropped when an app launches, quits or comes to the front (any of which can change
// last-used dates, use counts and the order), and after `spotlightCacheSeconds` at most,
// which bounds what no notification announces: an app installed, removed or renamed, and
// Spotlight's own index catching up. A query that did not finish is never kept.
let spotlightCacheSeconds: TimeInterval = 10
var spotlightCache: (items: [[String: Any]], at: TimeInterval)? = nil
var spotlightGeneration = 0

func invalidateSpotlightCache() {
    spotlightGeneration += 1
    spotlightCache = nil
}

@MainActor
func spotlightApps() async -> [[String: Any]] {
    await spannedMain(.wait) {
        let now = ProcessInfo.processInfo.systemUptime
        if let kept = spotlightCache, now - kept.at >= 0, now - kept.at < spotlightCacheSeconds {
            return kept.items
        }
        let generation = spotlightGeneration
        let asked = now
        guard let items = await spotlightAppsBody() else { return [] }
        // An app launched, quit or came forward while the query ran: answer with it, keep nothing.
        if generation == spotlightGeneration { spotlightCache = (items, asked) }
        return items
    }
}

/// Nil when the query could not start or did not finish in time (the reply then lists no recent apps).
@MainActor
func spotlightAppsBody() async -> [[String: Any]]? {
    let gather = SpotlightGather()
    let query = gather.query
    query.searchScopes = [NSMetadataQueryLocalComputerScope]
    // 30 days is inside the 3–86 day window that gave the expected app set in testing.
    // This is Spotlight's ranking predicate, not a client-side date cut.
    let spotlight = "kMDItemContentType == 'com.apple.application-bundle' && kMDItemFSName == '*.app' && kMDItemLastUsedDate_Ranking >= $time.today(-30)"
    query.predicate = NSPredicate(fromMetadataQueryString: spotlight) ?? NSPredicate(value: false)
    query.sortDescriptors = [NSSortDescriptor(key: "kMDItemLastUsedDate", ascending: false)]
    if !gather.start() { return nil }
    let deadline = Date().addingTimeInterval(1.5)
    while !gather.box.done && Date() < deadline {
        await Task.yield()
        if gather.box.done { break }
        try? await Task.sleep(nanoseconds: 20_000_000)
    }
    gather.stop()
    if !gather.box.done { return nil }
    var items: [[String: Any]] = []
    for index in 0..<query.resultCount {
        guard let item = query.result(at: index) as? NSMetadataItem else { continue }
        let path = item.value(forAttribute: "kMDItemPath") as? String ?? ""
        if !path.hasSuffix(".app") || path.contains(".app/") { continue }
        let bundle = Bundle(url: URL(fileURLWithPath: path))
        let id = bundle?.bundleIdentifier
            ?? (item.value(forAttribute: "kMDItemCFBundleIdentifier") as? String)
            ?? path
        if backgroundBundles.contains(id) { continue }
        let fallback = URL(fileURLWithPath: path).deletingPathExtension().lastPathComponent
        let name = (item.value(forAttribute: "kMDItemDisplayName") as? String)
            ?? (bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String)
            ?? fallback
        let count = item.value(forAttribute: "kMDItemUseCount") as? NSNumber
        var entry: [String: Any] = [
            "id": id,
            "displayName": name,
            "path": path,
            "isRunning": false,
        ]
        if let count { entry["useCount"] = count.intValue }
        if let date = item.value(forAttribute: "kMDItemLastUsedDate") as? Date {
            entry["lastUsedDate"] = isoDate(date)
        }
        items.append(entry)
    }
    return items
}

func suppressesUsage(_ bundle: Bundle?) -> Bool {
    guard let info = bundle?.infoDictionary else { return false }
    func flag(_ key: String) -> Bool {
        if let value = info[key] as? Bool { return value }
        if let value = info[key] as? NSNumber { return value.boolValue }
        if let value = info[key] as? String {
            let folded = value.lowercased()
            return folded == "1" || folded == "true" || folded == "yes"
        }
        return false
    }
    return flag("LSUIElement") || flag("LSBackgroundOnly")
}

func isBrowserBundle(_ id: String) -> Bool {
    let browsers: Set<String> = [
        "com.apple.safari",
        "org.mozilla.firefox",
        "com.microsoft.edgemac",
        "com.brave.browser",
        "com.operasoftware.opera",
        "com.vivaldi.vivaldi",
        "company.thebrowser.browser",
        "org.chromium.chromium",
        "com.google.chrome.canary",
        "com.google.chrome.dev",
        "com.google.chrome.beta",
    ]
    return browsers.contains(id.lowercased())
}

func isCoreServicesHelper(_ path: String) -> Bool {
    path.contains("/System/Library/CoreServices/") || path.contains("/System/Library/PrivateFrameworks/")
}

@MainActor
func listApps(_ runningOnly: Bool = true) async -> [[String: Any]] {
    let recent = await spotlightApps()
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
        if !suppressesUsage(app.bundleURL.flatMap { Bundle(url: $0) }), let extra = byPath[path] {
            if let count = extra["useCount"] { entry["useCount"] = count }
            if let date = extra["lastUsedDate"] { entry["lastUsedDate"] = date }
        }
        apps.append(entry)
    }
    if !runningOnly {
        for item in recent {
            guard let path = item["path"] as? String, !path.isEmpty, !seen.contains(path) else { continue }
            if item["lastUsedDate"] == nil { continue }
            let bundle = Bundle(url: URL(fileURLWithPath: path))
            let id = (item["id"] as? String) ?? bundle?.bundleIdentifier ?? ""
            if isBrowserBundle(id) || isCoreServicesHelper(path) { continue }
            if suppressesUsage(bundle) { continue }
            seen.insert(path)
            apps.append(item)
        }
    }
    apps.sort { left, right in
        let leftRunning = (left["isRunning"] as? Bool ?? false) ? 1 : 0
        let rightRunning = (right["isRunning"] as? Bool ?? false) ? 1 : 0
        if leftRunning != rightRunning { return leftRunning > rightRunning }
        let leftDate = left["lastUsedDate"] as? String
        let rightDate = right["lastUsedDate"] as? String
        if (leftDate == nil) != (rightDate == nil) { return leftDate != nil }
        if let leftDate, let rightDate, leftDate != rightDate { return leftDate > rightDate }
        let leftCount = left["useCount"] as? Int
        let rightCount = right["useCount"] as? Int
        if (leftCount == nil) != (rightCount == nil) { return leftCount != nil }
        if let leftCount, let rightCount, leftCount != rightCount { return leftCount > rightCount }
        return (left["displayName"] as? String ?? "") < (right["displayName"] as? String ?? "")
    }
    var seenIds = Set<String>()
    var unique: [[String: Any]] = []
    for app in apps {
        let id = app["id"] as? String ?? ""
        if !id.isEmpty {
            if seenIds.contains(id) { continue }
            seenIds.insert(id)
        }
        unique.append(app)
    }
    return unique
}

var overlayPanel: NSPanel?

func driverIsMainThread() -> Bool {
    Thread.isMainThread
}

func setOverlay(_ active: Bool) {
    // The panel is AppKit. This runs on the main thread via CFRunLoopPerformBlock, not DispatchQueue.main.
    if !Thread.isMainThread {
        trace("overlay", "offmain=1")
    }
    if !active {
        overlayPanel?.orderOut(nil)
        return
    }
    NSApplication.shared.setActivationPolicy(.accessory)
    if overlayPanel == nil {
        let panel = NSPanel(
            contentRect: NSRect(x: 80, y: 80, width: 66, height: 20),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.title = "Window"
        panel.isFloatingPanel = true
        panel.level = .statusBar
        panel.backgroundColor = NSColor(calibratedRed: 0.48, green: 0.28, blue: 0.86, alpha: 0.95)
        panel.isOpaque = false
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary]
        overlayPanel = panel
    }
    overlayPanel?.orderFrontRegardless()
}

// MARK: - The attached pointer

private func pointerPoint(_ raw: Any?) -> CGPoint? {
    guard let pair = raw as? [NSNumber], pair.count == 2 else { return nil }
    return CGPoint(x: pair[0].doubleValue, y: pair[1].doubleValue)
}

private struct PointerFrame {
    let ms: Int
    let x, y, angle, size, stretch, progress, arc, turn, tip: CGFloat
    let layers: [(Int, CGFloat)]

    init(_ row: [String: Any]) {
        ms = whole(row["ms"]) ?? 0
        x = number(row["x"]) ?? 0
        y = number(row["y"]) ?? 0
        angle = number(row["angle"]) ?? 0
        size = number(row["size"]) ?? 1
        stretch = number(row["stretch"]) ?? 0
        progress = number(row["progress"]) ?? 1
        arc = number(row["arc"]) ?? 0
        turn = number(row["turn"]) ?? 0
        tip = number(row["tip"]) ?? 0
        layers = (row["layers"] as? [[NSNumber]] ?? []).compactMap {
            $0.count == 2 ? ($0[0].intValue, CGFloat($0[1].doubleValue)) : nil
        }
    }

    func offset(_ delta: CGPoint) -> CGPoint {
        CGPoint(x: delta.x * progress - delta.y * arc, y: delta.y * progress + delta.x * arc)
    }
}

private final class PointerPaint {
    var tracks: [String: [PointerFrame]] = [:]
    var slots: [Int: [CGImage]] = [:]

    func install(_ event: [String: Any]) {
        if let motion = event["motion"] as? [String: [[String: Any]]] {
            tracks = motion.mapValues { $0.map(PointerFrame.init) }
        }
        for (slot, pictures) in event["install"] as? [String: [String]] ?? [:] {
            guard let index = Int(slot), (0..<16).contains(index), pictures.count == 20 else { continue }
            let images = pictures.compactMap { encoded -> CGImage? in
                guard let data = Data(base64Encoded: encoded),
                      let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
                return CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
            }
            slots[index] = images.count == pictures.count ? images : nil
        }
    }
}

private let pointerPaint = PointerPaint()

private final class PointerView: NSView {
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func isAccessibilityElement() -> Bool { false }
    var images: [CGImage] = []
    var pose = PointerFrame([:])
    var delta = CGPoint.zero
    var kind = "rest"
    var reduce = false
    var clip = CGRect(x: -52, y: -52, width: 104, height: 104)
    var flipX: CGFloat = 1, flipY: CGFloat = 1
    var tip = CGPoint(x: 52, y: 52)

    // Return the next change, including the end of a static hold.
    func sample(_ ms: Int) -> Int? {
        let action = kind == "move" ? (hypot(delta.x, delta.y) < 150 ? "short" : "long") : kind
        let key = (reduce ? "quiet-" : "") + action
        guard let rows = pointerPaint.tracks[key], let i = rows.lastIndex(where: { $0.ms <= ms }) else { return nil }
        pose = rows[i]
        return i+1 < rows.count ? rows[i+1].ms : nil
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let c = NSGraphicsContext.current?.cgContext else { return }
        c.clear(bounds)
        c.saveGState()
        c.translateBy(x: tip.x, y: tip.y)
        c.clip(to: clip)
        c.scaleBy(x: flipX, y: flipY)
        stamp(c, window?.backingScaleFactor ?? 1)
        c.restoreGState()
    }

    // Quartz can sample an unscaled, rotated image at the nearest pixel
    // even at high interpolation quality. Give just the moving rim four
    // samples per pixel. Reuse this surface and the same cached paintings.
    private var turnBuffer: CGContext?
    func stamp(_ c: CGContext, _ scale: CGFloat) {
        if pose.angle != 0 || pose.stretch != 0 || pose.tip != 0 || pose.turn != 0 {
            let pixels = Int(ceil(104 * scale * 2))
            if turnBuffer?.width != pixels {
                turnBuffer = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: 0,
                                       space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            }
            if let buffer = turnBuffer {
                let side = CGFloat(pixels)
                buffer.clear(CGRect(x: 0, y: 0, width: side, height: side))
                buffer.saveGState()
                buffer.translateBy(x: side/2, y: side/2)
                buffer.scaleBy(x: side/104, y: -side/104)
                paint(buffer, scale * 2)
                buffer.restoreGState()
                if let image = buffer.makeImage() {
                    c.scaleBy(x: 1, y: -1)
                    c.interpolationQuality = .high
                    c.draw(image, in: CGRect(x: -52, y: -52, width: 104, height: 104))
                    return
                }
            }
        }
        paint(c, scale)
    }

    private func paint(_ c: CGContext, _ scale: CGFloat) {
        let dir = atan2(delta.y, delta.x)
        let turn = dir + .pi * 0.75
        let rotation = max(-1.15, min(1.15, 0.62 * atan2(sin(turn), cos(turn))))
        c.translateBy(x: pose.x, y: pose.y)
        if pose.stretch != 0 {
            c.rotate(by: dir)
            c.scaleBy(x: 1 + pose.stretch, y: 1 - 0.7 * pose.stretch)
            c.rotate(by: -dir)
        }
        c.rotate(by: pose.angle + pose.turn * rotation + (delta.x < 0 ? -pose.tip : pose.tip))
        c.scaleBy(x: pose.size, y: -pose.size)
        c.interpolationQuality = .high
        let base = 5 * max(0, min(2, Int(ceil(scale)) - 1))
        for (layer, alpha) in pose.layers {
            let image = layer < 5 ? base + layer : layer
            guard images.indices.contains(image) else { continue }
            c.setAlpha(alpha)
            let rect = layer < 5 ? CGRect(x: -3, y: -29, width: 32, height: 32) : CGRect(x: -16, y: -40, width: 56, height: 56)
            c.draw(images[image], in: rect)
        }
    }
}

private final class PointerPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    override func isAccessibilityElement() -> Bool { false }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

private final class AppPointer {
    let id: String
    let wid: CGWindowID
    let pid: pid_t
    let view = PointerView(frame: CGRect(x: 0, y: 0, width: 104, height: 104))
    let panel: PointerPanel
    private let watch: AxWatch
    private var observers: [NSObjectProtocol] = []
    private var menuObservers: [NSObjectProtocol] = []
    private var frameCommit: Timer?
    private var tick: Timer?
    private var expiry: Timer?
    private var started = 0.0
    private var point: CGPoint?
    private var departure: CGPoint?
    private var frame = CGRect.zero
    private var reported = CGSize.zero
    private var shelved = false
    private var closed = false
    private var shown = false
    private var menu = false
    private var now: Double { ProcessInfo.processInfo.systemUptime }

    init(_ id: String, _ pid: pid_t, _ wid: CGWindowID, _ element: AXUIElement) {
        self.id = id
        self.pid = pid
        self.wid = wid
        watch = AxWatch(pid)
        // connectWindowServer already made this an accessory. This passive
        // window never needs the application's interactive launch sequence.
        panel = PointerPanel(contentRect: view.bounds, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.isMovable = false
        panel.level = .normal
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.animationBehavior = .none
        panel.ignoresMouseEvents = true
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        panel.contentView = view
        // Track the actual window, never the next key window of this app.
        watch.signal.changed = { [weak self] source, name in
            if CFEqual(element, source) {
                if name == "AXUIElementDestroyed" { pointers.remove(id); return }
                if name == "AXWindowMiniaturized" { self?.shelved = true }
                if name == "AXWindowDeminiaturized" { self?.shelved = false }
            }
            if name == "AXMenuOpened" || name == "AXMenuClosed" {
                self?.trackingMenu(name == "AXMenuOpened")
                return
            }
            self?.place(reorder: name == "AXMainWindowChanged")
            self?.afterWindowChange()
        }
        // AppKit announces a window move separately from an element move.
        // Some toolkits only publish the notification on the application.
        let geometry = ["AXWindowMoved", "AXWindowResized", "AXWindowMiniaturized", "AXWindowDeminiaturized"]
        watch.watch(element, geometry + ["AXMoved", "AXResized", "AXUIElementDestroyed"])
        watch.watch(AXUIElementCreateApplication(pid), geometry + ["AXMenuOpened", "AXMenuClosed", "AXMainWindowChanged"])
        // Some standard menus are tracked by the system before the app
        // publishes their accessibility elements. Only inspect the stack
        // for the active app and require its own menu at the arrow's tip.
        for phase in ["begin", "end"] {
            let name = Notification.Name("com.apple.HIToolbox.\(phase)MenuTrackingNotification")
            menuObservers.append(DistributedNotificationCenter.default().addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                self?.trackingMenu(phase == "begin")
            })
        }
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didHideApplicationNotification,
                     NSWorkspace.didUnhideApplicationNotification, NSWorkspace.activeSpaceDidChangeNotification,
                     NSWorkspace.didTerminateApplicationNotification, NSWorkspace.accessibilityDisplayOptionsDidChangeNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                self?.place(reorder: true)
                self?.afterWindowChange()
            })
        }
    }

    // An AX notification describes the app's new geometry. WindowServer
    // can still be composing the preceding frame, especially when a menu
    // closes during a move. Coalesce each burst into one final placement.
    // There is no repeating observer or window query while at rest.
    private func afterWindowChange(menuClosing: Bool = false) {
        guard !closed else { return }
        frameCommit?.invalidate()
        let settle = menuClosing ? 0.18 : 1.0 / 30
        frameCommit = Timer.scheduledTimer(withTimeInterval: settle, repeats: false) { [weak self] _ in
            self?.place(reorder: true)
        }
    }

    private func trackingMenu(_ opened: Bool) {
        guard !closed, menu || NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return }
        menu = opened
        trace("pointerMenu", "wid=\(wid) opened=\(opened)")
        place(reorder: true)
        afterWindowChange(menuClosing: !opened)
    }

    func close() {
        closed = true
        tick?.invalidate()
        expiry?.invalidate()
        frameCommit?.invalidate()
        for observer in menuObservers { DistributedNotificationCenter.default().removeObserver(observer) }
        for observer in observers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        watch.stop()
        panel.orderOut(nil)
        panel.close()
    }

    func place(reorder: Bool = false) {
        guard !closed else { return }
        if pointers.deferPlacement(id) { return }
        guard !shelved, let record = cgWindowRecord(wid), (record[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              cgOnScreen(record), let bounds = cgBounds(record[kCGWindowBounds as String]), !bounds.isEmpty,
              !stripThumbnail(Int(bounds.width), Int(bounds.height), Int(reported.width), Int(reported.height)),
              !NSScreen.screens.isEmpty else {
            panel.orderOut(nil)
            shown = false
            return
        }
        frame = bounds
        view.reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if point == nil { point = CGPoint(x: bounds.width / 2, y: bounds.height / 2) }
        position(reorder: reorder)
    }

    private func position(reorder: Bool = false) {
        guard let point, let main = NSScreen.screens.first, !closed, !pointers.deferPlacement(id) else { return }
        let at = CGPoint(x: frame.minX + point.x, y: frame.minY + point.y)
        // A menu can extend outside the app frame. Only its own visible
        // popup at the tip, during menu tracking, can change our level.
        var above = wid, visible = frame
        if menu, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
           let list = CGWindowListCopyWindowInfo(.optionOnScreenAboveWindow, wid) as? [[String: Any]],
           let item = list.first(where: { ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid &&
               (cgLayer($0) ?? 0) >= NSWindow.Level.popUpMenu.rawValue && cgBounds($0[kCGWindowBounds as String])?.contains(at) == true }),
           let bounds = cgBounds(item[kCGWindowBounds as String]) {
            above = cgWindowID(item)
            visible = bounds
        }
        guard visible.contains(at) else { panel.orderOut(nil); shown = false; return }
        let origin = CGPoint(x: floor(at.x) - 52, y: main.frame.maxY - floor(at.y) - 52)
        view.tip = CGPoint(x: 52 + at.x - floor(at.x), y: 52 + at.y - floor(at.y))
        view.clip = visible.offsetBy(dx: -at.x, dy: -at.y)
        view.flipX = view.clip.maxX < 42 && view.clip.minX <= -42 ? -1 : 1
        view.flipY = view.clip.maxY < 42 && view.clip.minY <= -42 ? -1 : 1
        if panel.frame.origin != origin { panel.setFrameOrigin(origin) }
        view.display()
        if shown && !menu && !reorder { return }
        // Normal level, immediately above the target. Windows in front cover
        // even part of the drawing without any sampling of their contents.
        let level: NSWindow.Level = above == wid ? .normal : NSWindow.Level(rawValue: NSWindow.Level.popUpMenu.rawValue + 1)
        if panel.level != level { panel.level = level }
        if above == wid {
            panel.order(.above, relativeTo: Int(wid))
        } else {
            trace("pointerMenu", "wid=\(wid) above=\(above)")
            panel.orderFrontRegardless()
        }
        shown = true
    }

    func update(_ event: [String: Any], window: [String: Any]? = nil) {
        guard !closed, let kind = text(event["kind"]) else { return }
        if let window {
            reported = CGSize(width: number(window["width"]) ?? 0, height: number(window["height"]) ?? 0)
            if kind != "think" { shelved = false }
        }
        let dark = NSApplication.shared.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        if let slot = whole(event[dark ? "night" : "day"]), let art = pointerPaint.slots[slot] { view.images = art }
        guard !view.images.isEmpty else { return }
        expiry?.invalidate()
        if kind != "done" {
            expiry = Timer.scheduledTimer(withTimeInterval: 30, repeats: false) { [weak self] _ in self?.update(["kind": "done"]) }
        }
        // A read immediately following input must not cut off a press or a refusal.
        if kind == "think" && shown && tick != nil && view.kind != "done" { return }
        tick?.invalidate()
        tick = nil
        departure = nil
        view.delta = .zero
        view.reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if let next = pointerPoint(event["at"]) {
            if kind == "move", let point, shown, !view.reduce, hypot(point.x - next.x, point.y - next.y) > 2 {
                departure = point
                view.delta = CGPoint(x: next.x - point.x, y: next.y - point.y)
            } else { point = next }
        }
        view.kind = !shown && kind == "think" && !view.reduce ? "appear" : kind == "move" && departure == nil ? "rest" : kind
        started = now
        draw(first: true)
    }

    // Only the live drag advances the pointer. Neither a dropped frame nor a
    // stopped act can leave a second, queued drag playing behind the real one.
    func drag(_ at: CGPoint, up: Bool) {
        guard !closed, view.kind == "drag" else { return }
        let next = CGPoint(x: at.x - frame.minX, y: at.y - frame.minY)
        point = next
        if up { update(["kind": "drop"]); return }
        if shown && !view.reduce { position() }
    }

    private func draw(first: Bool = false) {
        guard !closed else { return }
        tick = nil
        let ms = max(0, Int((now - started) * 1000))
        let next = view.sample(ms)
        if let from = departure {
            let offset = view.pose.offset(view.delta)
            point = CGPoint(x: min(frame.width - 1, max(0, from.x + offset.x)),
                            y: min(frame.height - 1, max(0, from.y + offset.y)))
        }
        if next == nil && view.kind == "done" { pointers.remove(id); return }
        if first { place() }
        else if departure != nil { position() }
        else if shown { view.display() }
        if let next {
            let delay = shown ? max(1.0 / 60, Double(next - ms) / 1000) : 1.5
            tick = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in self?.draw() }
            return
        }
        departure = nil
        if !view.reduce && ["appear", "click", "double", "move", "drop"].contains(view.kind) {
            view.kind = "think"
            view.delta = .zero
            started = now
            tick = Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: false) { [weak self] _ in self?.draw() }
        } else if !["drag", "wait"].contains(view.kind) { view.kind = "rest" }
    }
}

private final class AppPointers {
    private var items: [String: AppPointer] = [:]
    // A read can be suspended while a later input or a release arrives on
    // the same connection. Only its newest request may draw for a session.
    private var reading: [String: Int] = [:]
    func begin(_ message: [String: Any]) {
        guard let event = message["pointer"] as? [String: Any], let id = text(event["id"]) else { return }
        pointerPaint.install(event)
        reading[id] = text(message["cmd"]) == "pointer" ? nil : whole(message["id"])
    }
    func finish(_ message: [String: Any]) {
        guard let event = message["pointer"] as? [String: Any], let id = text(event["id"]) else { return }
        if reading[id] == whole(message["id"]) { reading[id] = nil }
    }
    // A display capture's exclusion list is a snapshot. Don't order a new
    // pointer onto the display between taking that list and getting pixels.
    private var pictures = 0
    private var pending = Set<String>()
    func beginPicture() { pictures += 1 }
    func deferPlacement(_ id: String) -> Bool {
        guard pictures > 0 else { return false }
        pending.insert(id)
        return true
    }
    func endPicture() {
        pictures -= 1
        if pictures == 0 {
            for id in pending { items[id]?.place() }
            pending.removeAll()
        }
    }
    var numbers: [Int] { items.values.map { $0.panel.windowNumber } }
    func remove(_ id: String) { items.removeValue(forKey: id)?.close() }
    func clear() { reading.removeAll(); for id in Array(items.keys) { remove(id) } }

    @discardableResult
    func show(_ message: [String: Any], _ element: AXUIElement, _ reference: Any?, at: CGPoint? = nil) -> AppPointer? {
        guard var event = message["pointer"] as? [String: Any], let id = text(event["id"]),
              reading[id] == whole(message["id"]),
              let ref = reference as? [String: Any], let wid = (ref["id"] as? NSNumber)?.uint32Value, wid != 0,
              let pid = (ref["pid"] as? NSNumber)?.int32Value, pid > 0 else { return nil }
        if items[id]?.wid != wid || items[id]?.pid != pid {
            remove(id)
            items[id] = AppPointer(id, pid, wid, element)
        }
        if let at { event["at"] = [at.x - (number(ref["screenX"]) ?? 0), at.y - (number(ref["screenY"]) ?? 0)] }
        items[id]?.update(event, window: ref)
        return items[id]
    }

    func signal(_ message: [String: Any]) {
        guard let event = message["pointer"] as? [String: Any], let id = text(event["id"]) else { return }
        if let ref = event["window"] as? [String: Any],
           items[id]?.wid != (ref["id"] as? NSNumber)?.uint32Value || items[id]?.pid != (ref["pid"] as? NSNumber)?.int32Value { return }
        if text(event["kind"]) == "hide" { remove(id) }
        else { items[id]?.update(event) }
    }
}
private let pointers = AppPointers()

private func editingTree(_ message: [String: Any], _ app: NSRunningApplication) throws -> ActionTree {
    let tree = try ActionTree.forAction(app)
    if let event = message["pointer"] as? [String: Any], let ref = event["window"] as? [String: Any],
       let window = try? tree.keyWindow(), let wid = axWindowID(window.element),
       Int(wid) == whole(ref["id"]), Int(app.processIdentifier) == whole(ref["pid"]) {
        pointers.show(message, window.element, ref)
    }
    return tree
}

// Sample the live renderer with a deterministic clock in a bitmap, without
// touching a display. The proof runner supplies geometry and sample times.
private func pointerPictures(_ folder: String) throws {
    let proof = try JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile()) as! [String: Any]
    pointerPaint.install(proof)
    for (i, event) in (proof["cells"] as! [[String: Any]]).enumerated() {
        let view = PointerView(frame: .zero)
        view.images = pointerPaint.slots[whole(event["day"])!]!
        view.kind = text(event["kind"])!
        view.reduce = event["reduce"] as? Bool ?? false
        view.delta = pointerPoint(event["delta"]) ?? .zero
        _ = view.sample(whole(event["ms"])!)
        let offset = view.pose.offset(view.delta)
        let s = whole(event["scale"])!, width = whole(event["width"])!, height = whole(event["height"])!
        let c = CGContext(data: nil, width: width*s, height: height*s, bitsPerComponent: 8, bytesPerRow: 0,
                          space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        c.translateBy(x: 0, y: CGFloat(height*s))
        c.scaleBy(x: CGFloat(s), y: -CGFloat(s))
        c.translateBy(x: number(event["x"])! + offset.x, y: number(event["y"])! + offset.y)
        c.scaleBy(x: number(event["flip"]) ?? 1, y: 1)
        view.stamp(c, CGFloat(s))
        let bitmap = NSBitmapImageRep(cgImage: c.makeImage()!)
        try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: folder).appendingPathComponent("frame-\(i).png"))
    }
}

// MARK: - The pill: who is using this computer

/// Who the pill names, and in what colour. The host hands over both; without them it is OpenSky, in blue.
struct PillWho {
    var name = "OpenSky"
    var color = "#1767D2"
    /// The colour where the system is dark, when it is another one.
    var darkColor: String?
}

func pillColor(_ hex: String) -> NSColor? {
    let digits = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
    guard digits.count == 6, let value = UInt32(digits, radix: 16) else { return nil }
    return NSColor(srgbRed: CGFloat(value >> 16 & 255) / 255, green: CGFloat(value >> 8 & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: 1)
}

func luminance(_ color: NSColor) -> Double {
    func part(_ value: CGFloat) -> Double { value <= 0.04045 ? Double(value) / 12.92 : pow((Double(value) + 0.055) / 1.055, 2.4) }
    return 0.2126 * part(color.redComponent) + 0.7152 * part(color.greenComponent) + 0.0722 * part(color.blueComponent)
}

/// The pill's ground and its words: white words, on the colour made as much darker as they need to be read (4.5 to 1), or dark words on a colour
/// that is nearly white.
func pillColors(_ hex: String) -> (ground: NSColor, words: NSColor) {
    let given = pillColor(hex) ?? pillColor(PillWho().color)!
    if luminance(given) > 0.7 { return (given, NSColor(white: 0.08, alpha: 1)) }
    var ground = given
    var keep: CGFloat = 1
    while 1.05 / (luminance(ground) + 0.05) < 4.5, keep > 0 {
        keep -= 0.02
        ground = NSColor(srgbRed: given.redComponent * keep, green: given.greenComponent * keep, blue: given.blueComponent * keep, alpha: 1)
    }
    return (ground, .white)
}

/// "Maple using your computer" and its Stop, with the shadow they cast.
final class PillView: NSView {
    static let height: CGFloat = 36
    /// Room for the shadow on every side.
    static let around: CGFloat = 24
    static let widestName: CGFloat = 240
    static let stopInset: CGFloat = 4
    static let font = NSFont.systemFont(ofSize: 13, weight: .medium)

    var who = PillWho() { didSet { needsDisplay = true } }
    var dark = false { didSet { needsDisplay = true } }
    var pointerOnStop = false { didSet { needsDisplay = true } }

    private static func words(_ text: String, _ color: NSColor) -> NSAttributedString {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        return NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: color, .paragraphStyle: style])
    }

    private static func width(_ text: String) -> CGFloat { ceil(words(text, .white).size().width) }
    /// The name, cut where a very long one would make the pill too wide.
    private var name: String {
        guard Self.width(who.name) > Self.widestName else { return who.name }
        var kept = who.name
        while !kept.isEmpty, Self.width(kept + "…") > Self.widestName { kept.removeLast() }
        return kept.trimmingCharacters(in: .whitespaces) + "…"
    }
    private static let restWidth = width(" using your computer")
    private static let stopWidth = 12 + 10 + 7 + width("Stop") + 12

    /// The whole pill's size, without its shadow.
    var pillSize: NSSize { NSSize(width: 16 + Self.width(name) + Self.restWidth + 14 + Self.stopWidth + Self.stopInset, height: Self.height) }
    var sizeWithShadow: NSSize { NSSize(width: pillSize.width + 2 * Self.around, height: pillSize.height + 2 * Self.around) }
    /// Where Stop is, in this view.
    var stopFrame: NSRect {
        NSRect(x: Self.around + pillSize.width - Self.stopInset - Self.stopWidth, y: Self.around + Self.stopInset, width: Self.stopWidth, height: Self.height - 2 * Self.stopInset)
    }

    override func draw(_ dirtyRect: NSRect) {
        let colors = pillColors(dark ? who.darkColor ?? who.color : who.color)
        let body = NSRect(origin: NSPoint(x: Self.around, y: Self.around), size: pillSize)
        let shape = NSBezierPath(roundedRect: body, xRadius: Self.height / 2, yRadius: Self.height / 2)
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = NSColor(white: 0, alpha: dark ? 0.5 : 0.28)
        shadow.shadowBlurRadius = 14
        shadow.shadowOffset = NSSize(width: 0, height: -4)
        shadow.set()
        colors.ground.setFill()
        shape.fill()
        NSGraphicsContext.restoreGraphicsState()
        // A fine line keeps a dark pill apart from a dark ground.
        colors.words.withAlphaComponent(0.16).setStroke()
        let line = NSBezierPath(roundedRect: body.insetBy(dx: 0.5, dy: 0.5), xRadius: Self.height / 2 - 0.5, yRadius: Self.height / 2 - 0.5)
        line.lineWidth = 1
        line.stroke()

        // The letters' own middle (half their capitals' height) lies on the pill's.
        let baseline = body.midY - Self.font.capHeight / 2
        func put(_ text: String, x: CGFloat, width: CGFloat) {
            let lineHeight = ceil(Self.font.ascender - Self.font.descender + Self.font.leading)
            Self.words(text, colors.words).draw(with: NSRect(x: x, y: baseline + Self.font.descender, width: width, height: lineHeight), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
        }
        put(name, x: body.minX + 16, width: Self.width(name) + 1)
        put(" using your computer", x: body.minX + 16 + Self.width(name), width: Self.restWidth + 1)

        let stop = stopFrame
        // Towards black, so that white words on it are read even better than on the pill; on a pill that is nearly black itself, towards white.
        NSColor(white: luminance(colors.ground) < 0.03 ? 1 : 0, alpha: pointerOnStop ? 0.34 : 0.18).setFill()
        NSBezierPath(roundedRect: stop, xRadius: stop.height / 2, yRadius: stop.height / 2).fill()
        colors.words.setFill()
        NSBezierPath(roundedRect: NSRect(x: stop.minX + 12, y: stop.midY - 5, width: 10, height: 10), xRadius: 2.5, yRadius: 2.5).fill()
        put("Stop", x: stop.minX + 12 + 10 + 7, width: Self.stopWidth)
    }
}

/// Where the pill stands, in the screen's own points (y goes down): at the top centre, `top` below the display's edge, or below the host's card that is
/// open there. Where an act is about to press, it stands aside; nil where there is no place clear of that.
func pillPlace(display: CGRect, top: CGFloat, size: CGSize, card: CGRect?, points: [CGPoint]) -> CGRect? {
    var home = CGRect(x: (display.midX - size.width / 2).rounded(), y: display.minY + top, width: size.width, height: size.height)
    if let card, home.insetBy(dx: -8, dy: -8).intersects(card) { home.origin.y = card.maxY + 8 }
    let places = [0, 120].flatMap { down in [home.minX, display.minX + 16, display.maxX - 16 - size.width].map { CGRect(x: $0, y: home.minY + down, width: size.width, height: size.height) } }
    return places.first { place in !points.contains { place.insetBy(dx: -12, dy: -12).contains($0) } }
}

/// Whether the app in front fills its screen the macOS way, with its own bar at the top.
func frontIsFullScreen() -> Bool {
    guard let app = NSWorkspace.shared.frontmostApplication, let window = focusedWindow(elementApp(app)) else { return false }
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(window, "AXFullScreen" as CFString, &value) == .success && (value as? Bool) == true
}

/// The pill's Stop, which takes the pointer where the pill's words let it through.
final class StopView: NSView {
    let pill: PillView
    var pressed: () -> Void = {}
    private var down = false

    init(_ pill: PillView) {
        self.pill = pill
        super.init(frame: .zero)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel("Stop")
    }
    required init?(coder: NSCoder) { nil }

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        // Only Stop itself: outside of its round ends the pill below shows.
        NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2).addClip()
        context.translateBy(x: -pill.stopFrame.minX, y: -pill.stopFrame.minY)
        pill.draw(pill.bounds)
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func accessibilityPerformPress() -> Bool { pressed(); return true }
    override func updateTrackingAreas() {
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self))
        super.updateTrackingAreas()
    }
    private func point(_ over: Bool) {
        pill.pointerOnStop = over
        needsDisplay = true
    }
    override func mouseEntered(with event: NSEvent) { point(true) }
    override func mouseExited(with event: NSEvent) { point(false) }

    /// A press this helper sent itself is the agent's, not the person's.
    private func isThePersons(_ event: NSEvent) -> Bool { event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) != Int64(getpid()) }
    override func mouseDown(with event: NSEvent) { down = isThePersons(event) }
    override func mouseUp(with event: NSEvent) {
        defer { down = false }
        if down, isThePersons(event), bounds.contains(convert(event.locationInWindow, from: nil)) { pressed() }
    }
}

/// A panel that stays where it is put: its shadow may lie over the menu bar, and macOS would push the whole window down for that.
final class PillPanel: NSPanel {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

/// The pill on the screen the agent works on. Its words let every click through; its Stop doesn't. It never takes the focus, and it is in no picture.
final class Pill {
    private let view = PillView(frame: .zero)
    private lazy var stopView = StopView(view)
    private var words: NSPanel?
    private var stop: NSPanel?
    private var display: CGDirectDisplayID?
    private var card: CGRect?
    private var points: [CGPoint] = []
    private var until: TimeInterval = 0
    private var ticks: Timer?
    /// Whose name it shows, and the newest word about that: an older one changes nothing.
    private var owner = 0
    private var newest = 0
    private(set) var shown = false
    /// There is no place for it that is clear of the act that runs.
    private var away = false

    /// The two windows' numbers, for a picture to leave them out.
    var numbers: [Int] { shown || (words?.isVisible ?? false) ? [words, stop].compactMap { $0?.windowNumber } : [] }

    private func panel(_ content: NSView, letsThrough: Bool) -> NSPanel {
        let panel = PillPanel(contentRect: NSRect(x: 0, y: 0, width: 10, height: 10), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.title = "\(helperName): Stop"
        panel.isFloatingPanel = true
        // Over every app's windows, under the menu bar and what opens from it.
        panel.level = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue - 1)
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.animationBehavior = .none
        panel.ignoresMouseEvents = letsThrough
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        panel.contentView = content
        return panel
    }

    private var screen: NSScreen? {
        NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == display } ?? NSScreen.screens.first
    }

    /// Puts both windows where they belong now; says whether they moved.
    @discardableResult
    private func place() -> Bool {
        guard let words, let stop, let screen, let main = NSScreen.screens.first else { return false }
        let bounds = CGRect(x: screen.frame.minX, y: main.frame.maxY - screen.frame.maxY, width: screen.frame.width, height: screen.frame.height)
        let bar = max(screen.safeAreaInsets.top, screen.frame.maxY - screen.visibleFrame.maxY)
        guard let at = pillPlace(display: bounds, top: bar + (frontIsFullScreen() ? 60 : 8), size: view.pillSize, card: card, points: points) else {
            away = true
            stop.orderOut(nil)
            words.orderOut(nil)
            return false
        }
        defer {
            if away {
                away = false
                words.orderFrontRegardless()
                stop.orderFrontRegardless()
            }
        }
        let whole = NSRect(x: at.minX - PillView.around, y: main.frame.maxY - at.maxY - PillView.around, width: view.sizeWithShadow.width, height: view.sizeWithShadow.height)
        guard whole != words.frame else { return false }
        view.setFrameSize(whole.size)
        words.setFrame(whole, display: true)
        let part = view.stopFrame
        stop.setFrame(NSRect(x: whole.minX + part.minX, y: whole.minY + part.minY, width: part.width, height: part.height), display: true)
        stopView.updateTrackingAreas()
        return true
    }

    /// Who uses the screen now, or nobody.
    func isNow(_ message: [String: Any]) -> [String: Any] {
        let word = whole(message["number"]) ?? 0, owner = whole(message["owner"]) ?? 0
        if word > 0, word <= newest { return ["applied": false] }
        newest = word
        let stopped = owner > 0 && owner <= stoppedActs.stoppedOwner
        guard owner > 0, !stopped, let name = text(message["name"]), let seconds = number(message["seconds"]), seconds > 0 else {
            hide()
            return ["applied": owner == 0, "stopped": stopped]
        }
        self.owner = owner
        let display = number(message["display"]).map { CGDirectDisplayID($0) }
        show(PillWho(name: name, color: text(message["color"]) ?? PillWho().color, darkColor: text(message["darkColor"])), seconds: seconds, on: display, card: pillCard(message["card"]))
        return ["applied": true, "windows": numbers]
    }

    private func show(_ who: PillWho, seconds: Double, on display: CGDirectDisplayID?, card: CGRect?) {
        if words == nil {
            NSApplication.shared.setActivationPolicy(.accessory)
            NSApplication.shared.finishLaunching()
            words = panel(view, letsThrough: true)
            stop = panel(stopView, letsThrough: false)
            stopView.pressed = { [weak self] in self?.press() }
        }
        view.who = who
        view.dark = NSApplication.shared.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        stopView.needsDisplay = true
        self.card = card
        if let display { self.display = display }
        until = ProcessInfo.processInfo.systemUptime + seconds
        place()
        if ticks == nil {
            let timer = Timer(timeInterval: 0.03, repeats: true) { [weak self] _ in self?.tick() }
            RunLoop.main.add(timer, forMode: .common)
            ticks = timer
        }
        guard !shown else { return }
        shown = true
        for window in [words, stop].compactMap({ $0 }) {
            window.alphaValue = 0
            if !away { window.orderFrontRegardless() }
        }
        fade(to: 1)
    }

    /// The host's card opened or closed.
    func cardIs(_ rect: CGRect?) {
        card = rect
        if shown { place() }
    }

    private func fade(to alpha: CGFloat, then: @escaping () -> Void = {}) {
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = 0.18
            words?.animator().alphaValue = alpha
            stop?.animator().alphaValue = alpha
        }, completionHandler: then)
    }

    func hide(atOnce: Bool = false) {
        guard shown else { return }
        shown = false
        points = []
        view.pointerOnStop = false
        let away = { [weak self] in
            guard let self, !self.shown else { return }
            self.ticks?.invalidate()
            self.ticks = nil
            self.stop?.orderOut(nil)
            self.words?.orderOut(nil)
        }
        // From here on nothing presses it any more, also while it fades.
        stop?.orderOut(nil)
        if atOnce { away() } else { fade(to: 0, then: away) }
    }

    /// The act is over: a pill that found no place is there again.
    func back() {
        guard shown, away else { return }
        points = []
        place()
    }

    /// An act is about to look up or press these places: the pill is off them, on the screen itself too, when this returns, or not there at all while it lasts.
    func standClear(of points: [CGPoint]) {
        guard shown else { return }
        self.points = points
        guard place(), !away, let stop, let main = NSScreen.screens.first else { return }
        let wanted = CGPoint(x: stop.frame.minX, y: main.frame.maxY - stop.frame.maxY)
        for _ in 0..<20 {
            let record = (CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(stop.windowNumber)) as? [[String: Any]])?.first
            if let now = record.flatMap({ cgBounds($0[kCGWindowBounds as String]) }), abs(now.minX - wanted.x) < 1, abs(now.minY - wanted.y) < 1 { return }
            pump(0.01)
        }
    }

    private func press() {
        guard shown else { return }
        stoppedActs.stoppedOwner = max(stoppedActs.stoppedOwner, owner)
        hide(atOnce: true)
        tell("stop_pressed", ["owner": owner])
    }

    /// Another client: nobody's sign, and its words count from the beginning.
    func clear() {
        hide(atOnce: true)
        newest = 0
        stoppedActs.clear()
    }

    private func tick() {
        hearThePerson()
        if shown, ProcessInfo.processInfo.systemUptime >= until { hide() }
    }

    /// The helper's main loop is a plain run loop, so while the pill is there what the window server sends is taken here. A request may begin inside of it;
    /// that one's own waits (`pump`) come here again, so the Stop is heard during a long act too.
    func hearThePerson() {
        guard ticks != nil, Thread.isMainThread else { return }
        while let event = NSApplication.shared.nextEvent(matching: .any, until: .distantPast, inMode: .default, dequeue: true) {
            NSApplication.shared.sendEvent(event)
        }
    }
}
let pill = Pill()

/// A card's place as the client says it, in the screen's own points.
func pillCard(_ value: Any?) -> CGRect? {
    guard let place = value as? [String: Any], let x = number(place["x"]), let y = number(place["y"]), let width = number(place["width"]), let height = number(place["height"]) else { return nil }
    return CGRect(x: x, y: y, width: width, height: height)
}

/// All our signs including the attached pointers. The caller only needs
/// this list for the display fallback, never for a single-window capture.
@MainActor
func signWindows() async throws -> [SCWindow] {
    let numbers = pill.numbers + pointers.numbers
    guard !numbers.isEmpty else { return [] }
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    return content.windows.filter { numbers.contains(Int($0.windowID)) }
}

/// OPENSKY_PILL_PICTURES=<folder>: the pill as it is drawn, at two pixels a point, with no window. The list on standard input says which:
/// [{ file, name?, color?, darkColor?, dark?, pointer? }].
func drawPillPictures(into folder: String) -> Bool {
    guard let list = (try? JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile())) as? [[String: Any]] else { return false }
    for one in list {
        let view = PillView(frame: .zero)
        view.who = PillWho(name: one["name"] as? String ?? PillWho().name, color: one["color"] as? String ?? PillWho().color, darkColor: one["darkColor"] as? String)
        view.dark = one["dark"] as? Bool ?? false
        view.pointerOnStop = one["pointer"] as? Bool ?? false
        let size = view.sizeWithShadow
        view.setFrameSize(size)
        guard let file = one["file"] as? String,
              let picture = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width) * 2, pixelsHigh: Int(size.height) * 2, bitsPerSample: 8, samplesPerPixel: 4,
                  hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
              let context = { picture.size = size; return NSGraphicsContext(bitmapImageRep: picture) }() else { return false }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        view.draw(view.bounds)
        NSGraphicsContext.restoreGraphicsState()
        guard let png = picture.representation(using: .png, properties: [:]) else { return false }
        do { try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent(file)) } catch { return false }
    }
    return true
}

// MARK: - Foreground mode: the person's own mouse and keyboard

/// How long the person must have left the mouse and keyboard alone before foreground input is sent.
let personQuietSeconds = 0.8
/// Input this helper posts reaches the same counter as the person's; anything later than this is theirs.
let ownInputMargin = 0.15
var foregroundHeld: [(CGKeyCode, Bool)] = []

/// Whether the last input on this Mac was the person's and is recent. `sinceAny` is seconds since any input,
/// `sinceOwn` seconds since this helper last posted some.
func personIsActive(sinceAny: Double, sinceOwn: Double) -> Bool {
    sinceAny < personQuietSeconds && sinceAny < sinceOwn - ownInputMargin
}

func personIsActiveNow() -> Bool {
    guard let any = CGEventType(rawValue: ~0) else { return false }
    let sinceAny = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: any)
    let sinceOwn = lastOwnInput < 0 ? .infinity : ProcessInfo.processInfo.systemUptime - lastOwnInput
    return personIsActive(sinceAny: sinceAny, sinceOwn: sinceOwn)
}

/// The person may be working in the very app an act is for; then the act is not sent.
func leaveAppToPerson(_ app: NSRunningApplication) throws {
    if appIsFrontmost(app) && personIsActiveNow() { try fail("person_active", "The person is using this app") }
    lastActHow = "background"
    let front = NSWorkspace.shared.frontmostApplication
    actBehind = front.flatMap { $0.processIdentifier == app.processIdentifier ? nil : ActBehind(pid: app.processIdentifier, front: $0) }
}

/// An act in an app that is not in front, and the app that has to stay there.
struct ActBehind {
    var pid: pid_t
    var front: NSRunningApplication
    var until = TimeInterval.infinity
    /// The app had come forward, and the person's window was given the front back.
    var gaveBack = false
    /// The person went to the app themselves while it was acted on. It is theirs then, and nothing is given back.
    var personThere = false
}
var actBehind: ActBehind?

/// Whether a change of the app in front was the person's own doing: a click or a Command key just before.
func personSwitched() -> Bool {
    func since(_ type: CGEventType) -> Double { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: type) }
    return since(.leftMouseDown) < 0.6 || since(.flagsChanged) < 0.3
}

/// Some apps come to the front by themselves when they are acted on; Safari does when a field of a page gets the focus. The
/// window the person had in front goes back there, unless the person made the switch with a click or a Command key.
func keepBehind(_ app: NSRunningApplication) {
    guard let act = actBehind, app.processIdentifier == act.pid, ProcessInfo.processInfo.systemUptime < act.until, !act.front.isTerminated else { return }
    if act.personThere || personSwitched() {
        actBehind?.personThere = true
        return
    }
    if act.until == .infinity { lastActHow = "brief" }
    reactivatePrevious(act.front)
    actBehind?.gaveBack = true
    trace("keepBehind", "pid=\(act.pid)")
}

func postForeground(_ event: CGEvent?) {
    event?.post(tap: .cghidEventTap)
    noteOwnInput()
}

func rectDictionary(_ rect: CGRect) -> [String: Any] {
    ["x": Int(rect.minX), "y": Int(rect.minY), "width": Int(rect.width), "height": Int(rect.height)]
}

func screenScale(_ id: CGDirectDisplayID) -> Double {
    guard let mode = CGDisplayCopyDisplayMode(id), mode.width > 0 else {
        // Some displays that a program makes name no mode. AppKit still knows what is drawn for them.
        let screen = NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id }
        return Double(screen?.backingScaleFactor ?? 1)
    }
    return Double(mode.pixelWidth) / Double(mode.width)
}

func screenStillThere(_ place: [String: Any]) -> Bool {
    let id = CGDirectDisplayID(number(place["id"]) ?? 0)
    let frame = CGDisplayBounds(id)
    return CGDisplayIsActive(id) != 0 && number(place["x"]) == Double(frame.minX) && number(place["y"]) == Double(frame.minY)
        && number(place["width"]) == Double(frame.width) && number(place["height"]) == Double(frame.height)
        && (number(place["scale"]) ?? 1) == screenScale(id)
}

/// A display that came after this helper started is known to AppKit, its scale to Quartz too, only once the window server's word about it was taken from the
/// queue. This program's own loop doesn't do that (macOS 26 shows it), so what waits there is taken here, for a moment at most.
func hearOfDisplays() {
    guard Thread.isMainThread else { return }
    let deadline = Date().addingTimeInterval(0.5)
    func known() -> Bool {
        let shown = Set(NSScreen.screens.compactMap { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value })
        var ids = [CGDirectDisplayID](repeating: 0, count: 16)
        var count: UInt32 = 0
        CGGetActiveDisplayList(UInt32(ids.count), &ids, &count)
        // (Of mirrored displays AppKit has one.)
        return ids.prefix(Int(count)).allSatisfy { shown.contains($0) || CGDisplayMirrorsDisplay($0) != kCGNullDirectDisplay }
    }
    while !known() && Date() < deadline {
        while let event = NSApplication.shared.nextEvent(matching: .any, until: Date().addingTimeInterval(0.02), inMode: .default, dequeue: true) {
            NSApplication.shared.sendEvent(event)
            if Date() > deadline { break }
        }
    }
}

func screenInfo() -> [String: Any] {
    hearOfDisplays()
    var ids = [CGDirectDisplayID](repeating: 0, count: 16)
    var count: UInt32 = 0
    CGGetActiveDisplayList(UInt32(ids.count), &ids, &count)
    let displays = ids.prefix(Int(count)).map { id -> [String: Any] in
        var entry = rectDictionary(CGDisplayBounds(id))
        entry["id"] = Int(id)
        entry["scale"] = screenScale(id)
        entry["main"] = CGDisplayIsMain(id) != 0
        // Without the menu bar and the Dock.
        let screen = NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id }
        if let free = screen?.visibleFrame, let top = NSScreen.screens.first?.frame.maxY {
            entry["work"] = rectDictionary(CGRect(x: free.minX, y: top - free.maxY, width: free.width, height: free.height))
        }
        return entry
    }
    var info: [String: Any] = ["displays": displays, "front": NSNull()]
    let alerts = crashAlerts()
    if !alerts.isEmpty { info["alerts"] = alerts.sorted { $0.key < $1.key }.map(\.value) }
    let questions = systemQuestions()
    if !questions.isEmpty { info["questions"] = questions.map(\.row) }
    if let app = NSWorkspace.shared.frontmostApplication {
        var front = describedApp(app, onlyCrashAlerts(app))
        if let window = focusedWindow(elementApp(app)), let frame = axFrame(window) { front["window"] = rectDictionary(frame) }
        info["front"] = front
    }
    return info
}

/// The app that would get a click at this point.
func appAt(_ point: CGPoint) -> NSRunningApplication? {
    var hit: AXUIElement?
    let wide = AXUIElementCreateSystemWide()
    if AXUIElementCopyElementAtPosition(wide, Float(point.x), Float(point.y), &hit) == .success, let hit {
        if elementPid(hit) != getpid(), let app = NSRunningApplication(processIdentifier: elementPid(hit)) { return app }
    }
    for record in cgWindowList() where cgOnScreen(record) && cgLayer(record) == 0 {
        if pointers.numbers.contains(Int(cgWindowID(record))) { continue }
        guard let bounds = cgBounds(record[kCGWindowBounds as String]), bounds.contains(point) else { continue }
        if let pid = record[kCGWindowOwnerPID as String] as? pid_t { return NSRunningApplication(processIdentifier: pid) }
    }
    return nil
}

/// What a picture of a whole display shows: everything on it but the windows with these numbers, which the host named as its own small window over
/// the person's screen, and the pill's. A number no window has now is no window.
func screenFilter(_ display: SCDisplay, _ content: SCShareableContent, leavingOut numbers: [Int]) -> SCContentFilter {
    let out = Set(numbers + pill.numbers + pointers.numbers)
    return SCContentFilter(display: display, excludingWindows: content.windows.filter { out.contains(Int($0.windowID)) })
}

func configureScreenPicture(_ config: SCStreamConfiguration, _ place: [String: Any]) {
    let output = place["output"] as? [String: Any] ?? place
    config.width = Int(number(output["width"]) ?? 0)
    config.height = Int(number(output["height"]) ?? 0)
    config.showsCursor = true
    config.capturesAudio = false
    if let area = place["area"] as? [String: Any] {
        // ScreenCaptureKit takes points relative to this display, even on a display left of the main one.
        config.sourceRect = CGRect(x: number(area["x"]) ?? 0, y: number(area["y"]) ?? 0,
            width: number(area["width"]) ?? 0, height: number(area["height"]) ?? 0)
        config.scalesToFit = true
        config.preservesAspectRatio = false
    }
}

@MainActor
func screenPicture(_ message: [String: Any]) async -> [String: Any] {
    pointers.beginPicture()
    defer { pointers.endPicture() }
    let place = message["display"] as? [String: Any] ?? [:]
    let path = text(message["path"]) ?? defaultScreenshotPath()
    let width = Int(number(place["width"]) ?? 0)
    let height = Int(number(place["height"]) ?? 0)
    do {
        if let windows = message["windows"] as? [NSNumber], !windows.isEmpty {
            return try await screenWindowPicture(message, windows.map(\.uint32Value), place, path)
        }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let id = CGDirectDisplayID(number(place["id"]) ?? 0)
        guard let display = content.displays.first(where: { $0.displayID == id }), width > 0, height > 0 else {
            return ["error": "That display is no longer there."]
        }
        let config = SCStreamConfiguration()
        guard screenStillThere(place) else { return ["error": "Display changed. Look at the screen again."] }
        configureScreenPicture(config, place)
        let filter = screenFilter(display, content, leavingOut: (message["leaveOut"] as? [NSNumber] ?? []).map(\.intValue))
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        guard let data = jpegEncoded(image) else { return ["error": "Could not encode the picture of the screen."] }
        try data.write(to: URL(fileURLWithPath: path))
        return ["path": path, "width": image.width, "height": image.height, "fileWritten": true, "mimeType": "image/jpeg", "area": place["area"] != nil]
    } catch {
        return ["error": captureFailure(error)]
    }
}

func releaseForegroundKeys() {
    for (code, _) in foregroundHeld.reversed() {
        postForeground(CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: false))
    }
    foregroundHeld.removeAll()
}

func modifierCodes(_ flags: CGEventFlags) -> [(CGKeyCode, CGEventFlags)] {
    [(55, .maskCommand), (56, .maskShift), (58, .maskAlternate), (59, .maskControl)].filter { flags.contains($0.1) }
}

/// Holds the modifiers (and keys) as a person does, runs `body`, and lets them go again.
func holdingKeys(_ flags: CGEventFlags, _ codes: [CGKeyCode], _ body: () throws -> Void) rethrows {
    var down = CGEventFlags()
    defer { releaseForegroundKeys() }
    for (code, flag) in modifierCodes(flags) {
        if stoppedActs.now { return }
        down.insert(flag)
        let event = CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: true)
        event?.flags = down
        foregroundHeld.append((code, true))
        postForeground(event)
    }
    for code in codes {
        if stoppedActs.now { return }
        let event = CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: true)
        event?.flags = flags
        foregroundHeld.append((code, false))
        postForeground(event)
    }
    try body()
}

func foregroundMouse(_ kind: CGEventType, _ point: CGPoint, _ button: CGMouseButton, _ flags: CGEventFlags = [], clicks: Int = 1) {
    let event = CGEvent(mouseEventSource: source(), mouseType: kind, mouseCursorPosition: point, mouseButton: button)
    event?.flags = flags
    event?.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
    postForeground(event)
}

func foregroundType(_ value: String) {
    for character in value {
        if stoppedActs.now { return }
        let code: CGKeyCode? = character == "\n" || character == "\r" ? 36 : (character == "\t" ? 48 : nil)
        for down in [true, false] {
            let event = CGEvent(keyboardEventSource: source(), virtualKey: code ?? 0, keyDown: down)
            if code == nil {
                var units = Array(String(character).utf16)
                event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            }
            postForeground(event)
        }
        pump(0.008)
    }
}

/// Whether this key chord would put a character, or the clipboard, into the focused field.
func writesText(_ flags: CGEventFlags, _ keys: [(String, Int?)]) -> Bool {
    if flags.contains(.maskCommand) { return keys.contains { $0.0.lowercased() == "v" } }
    if flags.contains(.maskControl) { return false }
    return keys.contains { keyGlyph($0.0) != nil }
}

/// The programs that show macOS's own permission and password windows (src/app-rules.mjs holds the rule).
let systemPromptBundles: Set<String> = ["com.apple.SecurityAgent", "com.apple.UserNotificationCenter", "com.apple.LocalAuthentication.UIAgent", "com.apple.accessibility.universalAccessAuthWarn", "com.apple.coreservices.uiagent"]

/// The program that shows macOS's permission questions shows its crash alerts as well.
let alertProgram = "com.apple.UserNotificationCenter"

/// macOS's words for one language: what a crash alert says first, and below, and on its buttons.
struct CrashWords {
    var headers: [(shape: NSRegularExpression, says: String)]
    var below: Set<String>
    var ignore: String, report: String, reopen: String?
}

/// Without the marks nobody sees that direction and spelling put in, and with one kind of space.
func plainWords(_ value: String) -> String {
    var out = String.UnicodeScalarView()
    for one in value.unicodeScalars where one.properties.generalCategory != .format { out.append(one.properties.generalCategory == .spaceSeparator ? " " : one) }
    return String(out).trimmingCharacters(in: .whitespacesAndNewlines)
}

/// A sentence of macOS with the app's name open in it: the whole of it has to be there, from its first letter to its last.
func sentenceShape(_ format: String) -> NSRegularExpression? {
    let holes = try! NSRegularExpression(pattern: "%([0-9]+\\$)?(\\[[^\\]]*\\])?@")
    let whole = format as NSString
    var pattern = "^", from = 0, count = 0, fixed = 0
    for hole in holes.matches(in: format, range: NSRange(location: 0, length: whole.length)) {
        let words = whole.substring(with: NSRange(location: from, length: hole.range.location - from))
        fixed += words.trimmingCharacters(in: .whitespacesAndNewlines).count
        count += 1
        let number = hole.range(at: 1).location == NSNotFound ? count : Int(whole.substring(with: hole.range(at: 1)).dropLast()) ?? count
        pattern += NSRegularExpression.escapedPattern(for: words) + "(?<a\(number)>[^\\n\\r]{1,200})"
        from = hole.range.location + hole.range.length
    }
    let rest = whole.substring(from: from)
    fixed += rest.trimmingCharacters(in: .whitespacesAndNewlines).count
    // One without a name in it, or with nothing but the name, tells nothing.
    guard count > 0, fixed >= 4 else { return nil }
    return try? NSRegularExpression(pattern: pattern + NSRegularExpression.escapedPattern(for: rest) + "$")
}

func crashWords(_ strings: [String: String]) -> [CrashWords] {
    func said(_ key: String) -> String? { strings[key].map(plainWords).flatMap { $0.isEmpty ? nil : $0 } }
    func family(_ headers: [(String, String)], _ below: [String], _ ignore: String, _ report: String, _ reopen: String?) -> CrashWords? {
        let shapes = headers.compactMap { key, says in said(key).flatMap(sentenceShape).map { (shape: $0, says: says) } }
        let texts = Set(below.compactMap(said))
        guard !shapes.isEmpty, !texts.isEmpty, let ignore = said(ignore), let report = said(report) else { return nil }
        return CrashWords(headers: shapes, below: texts, ignore: ignore, report: report, reopen: reopen.flatMap(said))
    }
    return [
        family([("unexpectedly_quit_header", "quit unexpectedly"), ("unexpectedly_quit_3rd_party_header", "quit unexpectedly")],
               ["unexpectedly_quit_message", "unexpectedly_quit_message_can_reopen", "unexpectedly_quit_beta_message", "unexpectedly_quit_beta_message_can_reopen"],
               "unexpectedly_quit_ignore_button", "unexpectedly_quit_report_button", "unexpectedly_quit_reopen_button"),
        family([("hung_app_header", "was forced to quit")], ["hung_app_message"], "hung_ignore_button", "hung_report_button", nil),
    ].compactMap { $0 }
}

/// In every language this macOS has. Where the file isn't there or reads otherwise, there are none, and every window of that program is the person's.
let allCrashWords: [CrashWords] = {
    let folder = "/System/Library/PrivateFrameworks/CrashReporterSupport.framework/Resources"
    return (try? FileManager.default.contentsOfDirectory(atPath: folder))?.filter { $0.hasSuffix(".lproj") }.sorted().flatMap { language -> [CrashWords] in
        guard let strings = NSDictionary(contentsOfFile: "\(folder)/\(language)/Localizable.strings") as? [String: String] else { return [] }
        return crashWords(strings)
    } ?? []
}()

/// "an alert that Notes quit unexpectedly", where everything in the window says so in one language: its sentence, the words below, and exactly its buttons.
/// Nil for anything else. `buttons` has the title of each; the one without a title is macOS's round help button.
func crashAlertSays(_ texts: [String], _ buttons: [String], _ known: [CrashWords]) -> String? {
    let texts = texts.map(plainWords), buttons = buttons.map(plainWords)
    guard texts.count == 2, buttons.filter(\.isEmpty).count <= 1 else { return nil }
    let named = buttons.filter { !$0.isEmpty }.sorted()
    for words in known where words.below.contains(texts[1]) {
        guard named == [words.ignore, words.report].sorted() || (words.reopen.map { named == [words.ignore, words.report, $0].sorted() } ?? false) else { continue }
        for header in words.headers {
            guard let match = header.shape.firstMatch(in: texts[0], range: NSRange(location: 0, length: (texts[0] as NSString).length)) else { continue }
            let name = (texts[0] as NSString).substring(with: match.range(withName: "a1"))
            return "an alert that \(name.prefix(80)) \(header.says)"
        }
    }
    return nil
}

func isAlertProgram(_ app: NSRunningApplication?) -> Bool {
    app?.bundleIdentifier == alertProgram && app?.executableURL?.path.hasPrefix("/System/") == true
}

/// What a window of that program is, if it is a crash alert. Anything in it that can't be read, or that such an alert doesn't have, makes it none.
func crashAlert(_ window: AXUIElement) -> String? {
    guard roleName(window) == "AXWindow", isAlertProgram(NSRunningApplication(processIdentifier: elementPid(window))) else { return nil }
    var texts: [String] = [], buttons: [String] = []
    let parts = children(window)
    guard (4...12).contains(parts.count) else { return nil }
    for part in parts {
        switch roleName(part) {
        case "AXImage": continue
        case "AXStaticText":
            guard let value = axCopy(part, AX.value) as? String else { return nil }
            texts.append(value)
        case "AXButton": buttons.append(axString(part, AX.title))
        default: return nil
        }
    }
    return crashAlertSays(texts, buttons, allCrashWords)
}

/// The crash alerts on the screen, by the numbers of their windows.
func crashAlerts() -> [CGWindowID: String] {
    var found: [CGWindowID: String] = [:]
    for app in NSRunningApplication.runningApplications(withBundleIdentifier: alertProgram) where isAlertProgram(app) {
        for window in cfChildren(axCopy(elementApp(app), AX.windows)) {
            if let id = axWindowID(window), let says = crashAlert(window) { found[id] = says }
        }
    }
    return found
}

/// The program itself as an app to attach to: only while all it shows are crash alerts.
func onlyCrashAlerts(_ app: NSRunningApplication?) -> String? {
    guard let app, isAlertProgram(app) else { return nil }
    let shown = windowStack().filter { cgOwnerPid($0) == app.processIdentifier && cgSeen($0) }.map(cgWindowID)
    let alerts = crashAlerts()
    guard !shown.isEmpty, shown.allSatisfy({ alerts[$0] != nil }) else { return nil }
    return shown.compactMap { alerts[$0] }.first
}

func alertApp(_ query: String) -> NSRunningApplication? {
    NSRunningApplication.runningApplications(withBundleIdentifier: alertProgram).first { isAlertProgram($0) && !$0.isTerminated && match($0, query) }
}

/// An app for the client, with what it shows where that is a crash alert (src/app-rules.mjs), or a question for the person.
func describedApp(_ app: NSRunningApplication, _ says: String?, at point: CGPoint? = nil) -> [String: Any] {
    var about = publicApp(app)
    if let says { about["alert"] = says }
    else if systemPromptBundles.contains(app.bundleIdentifier ?? ""), let question = systemQuestions(at: point).first { about["question"] = question.row }
    return about
}

/// The crash alert that would get a press at this point: accessibility and the window list have to name the same window there.
func crashAlertAt(_ point: CGPoint) -> String? {
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success, let hit,
          let window = owningWindow(hit), let id = axWindowID(window) else { return nil }
    let own = Set(pill.numbers + pointers.numbers)
    let top = windowStack().first { record in
        guard !own.contains(Int(cgWindowID(record))), cgSeen(record), let owner = NSRunningApplication(processIdentifier: cgOwnerPid(record)), systemPromptBundles.contains(owner.bundleIdentifier ?? "") else { return false }
        return cgBounds(record[kCGWindowBounds as String])?.contains(point) == true
    }
    guard let top, cgWindowID(top) == id else { return nil }
    return crashAlert(window)
}

/// The last look before a press: a permission question can have come to the place of a crash alert, and both are the same program's.
func refusePrompt(at points: [CGPoint]) throws {
    for point in points {
        guard let app = appAt(point), systemPromptBundles.contains(app.bundleIdentifier ?? "") else { continue }
        if crashAlertAt(point) == nil {
            let question = systemQuestions(at: point).first
            try fail("off_limits", "\(questionWords(question, "is there")) Only the person answers it; nothing was done. \(besideQuestion)")
        }
    }
}

/// Such a window on the screen, and what it asks. It can take the keys without its program being the one in front.
struct SystemQuestion {
    var id: CGWindowID
    var box: CGRect
    /// Its title and its text, and the titles of its buttons, as accessibility tells them; empty where it tells nothing.
    var asks: String
    var buttons: [String]
    /// The program that shows it, and all of its text, a line for each part, as `answerQuestion` compares it.
    var pid: pid_t = 0
    var program = ""
    var words = ""
    /// The person can be asked for its answer somewhere else (`canBeAsked`). Without it, it is answered at the Mac alone.
    var may = false
    var presses: [(title: String, element: AXUIElement)] = []

    /// For the client. `keys`: none are sent while it is open.
    var row: [String: Any] {
        var row = rectDictionary(box)
        row["id"] = Int(id)
        row["asks"] = asks
        row["buttons"] = buttons
        row["keys"] = true
        row["pid"] = Int(pid)
        row["program"] = program
        row["words"] = words
        row["may"] = may
        return row
    }
}

/// The programs whose questions have buttons for an answer. The ones that take a password, a passcode or Touch ID are not among them.
let askedPrograms: Set<String> = ["com.apple.UserNotificationCenter", "com.apple.accessibility.universalAccessAuthWarn", "com.apple.coreservices.uiagent"]

/// Whether the person can be shown the whole of a question elsewhere and press one of its buttons there. `field`: it has something to type in. `all`: every
/// part of it was read. A question that can't be told whole, or has two buttons of one name, is not one.
func canBeAsked(_ program: String, words: String, buttons: [String], field: Bool, all: Bool) -> Bool {
    askedPrograms.contains(program) && !field && all && !words.isEmpty && words.count <= 1500
        && (1...6).contains(buttons.count) && Set(buttons).count == buttons.count && buttons.allSatisfy { $0.count <= 60 }
}

/// The windows of those programs that are a question; with `at`, those that are there.
func systemQuestionRecords(at point: CGPoint? = nil) -> [[String: Any]] {
    var alerts: [CGWindowID: String]?
    return cgWindowList().filter { record in
        guard cgOnScreen(record), let pid = record[kCGWindowOwnerPID as String] as? pid_t,
              let bounds = cgBounds(record[kCGWindowBounds as String]), bounds.width > 60, bounds.height > 60, point.map(bounds.contains) ?? true else { return false }
        guard let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier, systemPromptBundles.contains(bundle) else { return false }
        if bundle != alertProgram { return true }
        // A crash alert asks for nothing, and keeps no keys from other apps.
        if alerts == nil { alerts = crashAlerts() }
        return alerts?[cgWindowID(record)] == nil
    }
}

func systemQuestions(at point: CGPoint? = nil) -> [SystemQuestion] { systemQuestionRecords(at: point).map(readQuestion) }

func systemQuestion() -> SystemQuestion? { systemQuestionRecords().first.map(readQuestion) }

/// Reads a question's words and the names of its buttons. What a field in it holds is never read.
func readQuestion(_ record: [String: Any]) -> SystemQuestion {
    let id = cgWindowID(record), program = AXUIElementCreateApplication(cgOwnerPid(record))
    var question = SystemQuestion(id: id, box: cgBounds(record[kCGWindowBounds as String]) ?? .zero, asks: "", buttons: [])
    question.pid = cgOwnerPid(record)
    let app = NSRunningApplication(processIdentifier: question.pid)
    question.program = app?.bundleIdentifier ?? ""
    // One that doesn't answer isn't waited for.
    _ = AXUIElementSetMessagingTimeout(program, 0.5)
    guard let window = cfChildren(axCopy(program, AX.windows)).first(where: { axWindowID($0) == id }) else { return question }
    _ = AXUIElementSetMessagingTimeout(window, 0.5)
    var texts = [axString(window, AX.title)], left = 60, field = false, deeper = false
    func read(_ element: AXUIElement, _ depth: Int) {
        for part in children(element) where left > 0 {
            left -= 1
            switch roleName(part) {
            case "AXStaticText": texts.append(axCopy(part, AX.value) as? String ?? axString(part, AX.title))
            case "AXButton":
                question.buttons.append(axString(part, AX.title))
                question.presses.append((questionLine(axString(part, AX.title)), part))
            case "AXTextField", "AXTextArea", "AXComboBox": field = true
            default: if depth < 5 { read(part, depth + 1) } else if !children(part).isEmpty { deeper = true }
            }
        }
    }
    read(window, 0)
    let titles = question.buttons.map(questionLine).filter { !$0.isEmpty }
    question.words = questionLines(texts).joined(separator: "\n")
    (question.asks, question.buttons) = questionText(texts, question.buttons)
    question.presses.removeAll { $0.title.isEmpty }
    // (macOS's own copy of that program, by where it is: its name alone says nothing.)
    question.may = app?.bundleURL?.path.hasPrefix("/System/Library/") == true && canBeAsked(question.program, words: question.words, buttons: titles, field: field, all: left > 0 && !deeper)
    return question
}

/// One of its texts on one line.
func questionLine(_ text: String) -> String { plainWords(text.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")) }

/// Its texts, each said once.
func questionLines(_ texts: [String]) -> [String] {
    var said: [String] = []
    for text in texts.map(questionLine) where !text.isEmpty && !said.contains(text) { said.append(text) }
    return said
}

/// A question's words on one line, each said once and none too long: an app may have written a part of them.
func questionText(_ texts: [String], _ buttons: [String]) -> (asks: String, buttons: [String]) {
    (String(questionLines(texts).joined(separator: " ").prefix(400)), buttons.map(questionLine).filter { !$0.isEmpty }.prefix(6).map { String($0.prefix(60)) })
}

/// What a question has to be still when its answer is pressed: what the person, or whoever they let answer, was shown.
func sameQuestion(_ question: SystemQuestion, _ shown: [String: Any]) -> Bool {
    question.may && Int(question.pid) == whole(shown["pid"]) && question.program == text(shown["program"]) && question.words == text(shown["words"])
        && question.buttons == shown["buttons"] as? [String]
}

/// Whether that window is what a press at this point would reach, as accessibility says it, and is the first of those programs' windows there.
func questionOnTop(_ id: CGWindowID, at point: CGPoint) -> Bool {
    pill.standClear(of: [point])
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success, let hit,
          let window = owningWindow(hit), axWindowID(window) == id else { return false }
    let first = windowStack().first { record in
        guard cgSeen(record), let owner = NSRunningApplication(processIdentifier: cgOwnerPid(record)), systemPromptBundles.contains(owner.bundleIdentifier ?? "") else { return false }
        return cgBounds(record[kCGWindowBounds as String])?.contains(point) == true
    }
    return first.map(cgWindowID) == id
}

/// Presses one button of one question, once, for an answer that was given: the host asks for it (src/access.mjs), never a script. `end` says how it went.
/// Where macOS takes no press from a program the question stays, and nothing else is tried.
@MainActor
func answerQuestion(_ message: [String: Any]) throws -> [String: Any] {
    guard AXIsProcessTrusted() else { try fail("permission_missing", "\(helperName) does not have Accessibility yet.") }
    guard CGSessionCopyCurrentDictionary().map({ (($0 as? [String: Any])?["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue ?? false }) == false else { return ["end": "locked"] }
    let id = CGWindowID(whole(message["window"]) ?? 0), name = text(message["button"]) ?? ""
    func now() -> SystemQuestion? { systemQuestionRecords().first { cgWindowID($0) == id }.map(readQuestion) }
    // (A question that only just came is still growing to its size, its buttons outside it: it is looked at again for a moment, all of it each time.)
    let settled = Date().addingTimeInterval(1.5)
    var pressed: AXUIElement?
    while pressed == nil {
        guard let question = now() else { return ["end": "gone"] }
        guard sameQuestion(question, message), let button = question.presses.first(where: { $0.title == name })?.element, let frame = axFrame(button) else { return ["end": "changed"] }
        if questionOnTop(id, at: CGPoint(x: frame.midX, y: frame.midY)) { pressed = button; break }
        if Date() >= settled { return ["end": "covered"] }
        pump(0.1)
    }
    guard let button = pressed else { return ["end": "covered"] }
    _ = AXUIElementSetMessagingTimeout(button, 3)
    _ = AXUIElementPerformAction(button, "AXPress" as CFString)
    let until = Date().addingTimeInterval(4)
    while Date() < until {
        pump(0.15)
        // (Another question can come in the same window: this one was answered then too.)
        guard let still = now(), still.words.isEmpty || sameQuestion(still, message) else { return ["end": "pressed"] }
    }
    return ["end": "stands"]
}

/// As: A question of macOS is there: "Open it?" (buttons: "Cancel", "Open").
func questionWords(_ question: SystemQuestion?, _ what: String) -> String {
    func quoted(_ text: String) -> String { "\"\(text.replacingOccurrences(of: "\"", with: "'"))\"" }
    guard let question, !question.asks.isEmpty || !question.buttons.isEmpty else { return "A question of macOS \(what); its text can't be read." }
    let asks = question.asks.isEmpty ? "" : ": \(quoted(question.asks))"
    return "A question of macOS \(what)\(asks)\(question.buttons.isEmpty ? "" : " (buttons: \(question.buttons.map(quoted).joined(separator: ", ")))")."
}

let besideQuestion = "Go on with your own work beside it. Tell the person only if it stands in the way of the task: what it asks, and which answer you need."

func keysHeld(_ question: SystemQuestion) -> String {
    "\(questionWords(question, "is open")) Only the person answers it. Keys could go to it, so none was sent. Presses beside it go on, and a text field of an app from cua.getApp(name) takes typeText without keys. Tell the person only if it stands in the way of the task: what it asks, and which answer you need."
}

/// What this program is called where the person sees it: the name the host gave it, its app's own, or OpenSky Helper.
let helperName: String = {
    let given = [ProcessInfo.processInfo.environment["OPENSKY_HELPER_NAME"], text(Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName")), text(Bundle.main.object(forInfoDictionaryKey: "CFBundleName"))]
    return given.compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty && $0.count <= 60 } ?? "OpenSky Helper"
}()

// MARK: - Foreground mode on one window

/// The windows on the screen, the front one first.
func windowStack() -> [[String: Any]] {
    CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
}

func cgOwnerPid(_ record: [String: Any]) -> pid_t {
    (record[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
}

func cgSeen(_ record: [String: Any]) -> Bool {
    let alpha = (record[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
    guard alpha > 0.01, let box = cgBounds(record[kCGWindowBounds as String]) else { return false }
    return box.width >= 4 && box.height >= 4
}

/// What stands over a window: what belongs to it (its app's menus, sheets, dialogs, popups) and everything else. `others` are the numbers of the app's
/// further ordinary windows, `displays` the frames of the displays.
struct WindowSurroundings {
    var at: CGRect
    var layer: Int
    var parts: [(id: CGWindowID, box: CGRect)] = []
    var above: [[String: Any]] = []

    init?(_ stack: [[String: Any]], _ id: CGWindowID, _ pid: pid_t, others: Set<CGWindowID>, displays: [CGRect]) {
        guard let place = stack.firstIndex(where: { cgWindowID($0) == id && cgOwnerPid($0) == pid }),
              let box = cgBounds(stack[place][kCGWindowBounds as String]) else { return nil }
        at = box
        layer = cgLayer(stack[place]) ?? 0
        for record in stack[..<place] where cgSeen(record) {
            guard let own = cgBounds(record[kCGWindowBounds as String]) else { continue }
            let height = cgLayer(record) ?? 0
            // Something clear over the whole display, as some helpers keep it, is neither. (A press asks what takes it at its place.)
            if height > layer, displays.contains(where: { own.contains($0) }) { continue }
            if cgOwnerPid(record) != pid { above.append(record); continue }
            // 25: the app's own item in the menu bar.
            if height == 25 { continue }
            if others.contains(cgWindowID(record)) { above.append(record) } else { parts.append((cgWindowID(record), own)) }
        }
    }
}

func displayFrames() -> [CGRect] {
    var ids = [CGDirectDisplayID](repeating: 0, count: 16)
    var count: UInt32 = 0
    CGGetActiveDisplayList(UInt32(ids.count), &ids, &count)
    return ids.prefix(Int(count)).map(CGDisplayBounds)
}

struct AppWindow {
    var id: CGWindowID
    var title: String
    var state: String
    var element: AXUIElement?
    var ordinary: Bool
}

/// The windows of an app somebody would name: what accessibility lists, and what a program shows without telling accessibility.
func appWindows(_ app: NSRunningApplication, _ stack: [[String: Any]]) -> [AppWindow] {
    let pid = app.processIdentifier
    let shown = Set(stack.map(cgWindowID))
    var found: [AppWindow] = []
    let hidden = appIsHidden(app)
    for element in cfChildren(axCopy(elementApp(app), AX.windows)) where !isDesktopWindow(element) {
        guard let id = axWindowID(element), !found.contains(where: { $0.id == id }) else { continue }
        let state = minimizedFlag(element) ? "minimized" : hidden ? "hidden" : !shown.contains(id) || windowIsParked(element) ? "elsewhere" : "open"
        let subrole = axString(element, "AXSubrole")
        found.append(AppWindow(id: id, title: axString(element, AX.title), state: state, element: element,
            ordinary: subrole == "AXStandardWindow" && boolAttr(element, "AXModal") != true))
    }
    let known = found
    func add(_ record: [String: Any], _ state: String) {
        guard cgOwnerPid(record) == pid, cgSeen(record), let box = cgBounds(record[kCGWindowBounds as String]), box.width >= 100, box.height >= 60,
              !found.contains(where: { $0.id == cgWindowID(record) }) else { return }
        found.append(AppWindow(id: cgWindowID(record), title: cgWindowTitle(record), state: state, element: nil, ordinary: false))
    }
    // One accessibility doesn't know, beside those it does, is a popup of theirs.
    if known.isEmpty { for record in stack { add(record, "open") } }
    if found.isEmpty { for record in cgWindowList() where cgLayer(record) == 0 && !cgWindowTitle(record).isEmpty { add(record, hidden ? "hidden" : "elsewhere") } }
    let order = Dictionary(stack.enumerated().map { (cgWindowID($1), $0) }, uniquingKeysWith: { first, _ in first })
    let named = found.filter { $0.ordinary || known.isEmpty || known.allSatisfy { !$0.ordinary } }
    return (named.isEmpty ? found : named).sorted { (order[$0.id] ?? .max) < (order[$1.id] ?? .max) }
}

func appOfPid(_ message: [String: Any]) -> NSRunningApplication? {
    guard let pid = whole(message["pid"]), let app = NSRunningApplication(processIdentifier: pid_t(pid)), !app.isTerminated else { return nil }
    return app
}

/// Where a window is, what of its app belongs to it, and what lies over it. With `front` it is brought there first.
func screenWindow(_ message: [String: Any]) throws -> [String: Any] {
    guard AXIsProcessTrusted() else { try fail("permission_missing", "\(helperName) does not have Accessibility yet.") }
    let query = text(message["query"]) ?? ""
    guard let app = appOfPid(message) ?? (message["pid"] == nil ? firstRunning(where: { match($0, query) }) : nil) else {
        return ["app": NSNull(), "windows": [], "now": NSNull()]
    }
    let id = CGWindowID(whole(message["window"]) ?? 0)
    if message["front"] as? Bool == true { try bringWindowForward(app, id) }
    let stack = windowStack()
    let windows = appWindows(app, stack)
    let main = focusedWindow(elementApp(app)).flatMap(axWindowID)
    var said: [String: Any] = ["app": publicApp(app), "now": NSNull(), "windows": windows.map { one -> [String: Any] in
        ["id": Int(one.id), "title": one.title, "state": one.state, "main": one.id == main]
    }]
    let own = windows.first { $0.id == id }
    guard id != 0, own == nil || own?.state == "open" else { return said }
    let others = Set(windows.filter { $0.ordinary && $0.id != id }.map(\.id))
    guard let around = WindowSurroundings(stack, id, app.processIdentifier, others: others, displays: displayFrames()) else { return said }
    let signs = pill.numbers, arrows = pointers.numbers, alerts = crashAlerts()
    let above = around.above.compactMap { record -> [String: Any]? in
        let number = Int(cgWindowID(record))
        if arrows.contains(number) { return nil }
        let sign = signs.contains(number)
        let owner = NSRunningApplication(processIdentifier: cgOwnerPid(record))
        let says = isAlertProgram(owner) ? alerts[cgWindowID(record)] : nil
        let prompt = says == nil && systemPromptBundles.contains(owner?.bundleIdentifier ?? "")
        if !sign && !prompt && (isIgnoredCover(record, around.at) || cgOwnerName(record) == "Window Server") { return nil }
        var one = rectDictionary(cgBounds(record[kCGWindowBounds as String]) ?? .zero)
        one["id"] = number
        one["app"] = owner.map { describedApp($0, says) } ?? ["id": cgOwnerName(record), "displayName": cgOwnerName(record)]
        one["stays"] = (cgLayer(record) ?? 0) > around.layer
        one["sign"] = sign
        one["prompt"] = prompt
        return one
    }
    func settable(_ attribute: String) -> Bool {
        var can = DarwinBoolean(false)
        guard let element = own?.element else { return false }
        return AXUIElementIsAttributeSettable(element, attribute as CFString, &can) == .success && can.boolValue
    }
    var now = rectDictionary(around.at)
    now["id"] = Int(id)
    now["title"] = own?.title ?? ""
    now["front"] = appIsFrontmost(app)
    now["fullScreen"] = own?.element.map { boolAttr($0, "AXFullScreen") == true } ?? false
    now["movable"] = settable(AX.position)
    now["resizable"] = settable(AX.size)
    now["parts"] = around.parts.map { part -> [String: Any] in
        var one = rectDictionary(part.box)
        one["id"] = Int(part.id)
        return one
    }
    now["above"] = above
    // Wherever they are: over this window, beside it or behind it.
    now["questions"] = systemQuestions().map(\.row)
    said["now"] = now
    return said
}

func bringWindowForward(_ app: NSRunningApplication, _ id: CGWindowID) throws {
    if personIsActiveNow() { try fail("person_active", "The person is using the mouse or keyboard") }
    // An attached act a moment ago may still hold another app in front.
    actBehind = nil
    if appIsHidden(app) { _ = app.unhide() }
    let windows = appWindows(app, windowStack())
    let element = windows.first { $0.id == id }?.element
    let named = Set(windows.filter { $0.ordinary || $0.id == id }.map(\.id))
    func raise() {
        guard let element else { return }
        raiseMinimized(element)
        _ = AXUIElementSetAttributeValue(element, "AXMain" as CFString, kCFBooleanTrue)
        _ = AXUIElementPerformAction(element, "AXRaise" as CFString)
    }
    raise()
    reactivatePrevious(app)
    let deadline = Date().addingTimeInterval(2.5)
    var again = Date().addingTimeInterval(0.4)
    while Date() < deadline {
        pump(0.03)
        if stoppedActs.now { try fail("stopped", "The call was stopped.") }
        let stack = windowStack()
        // The app's windows come forward together; this one has to be the first of them, below a dialog of its own.
        if appIsFrontmost(app) && stack.first(where: { named.contains(cgWindowID($0)) }).map(cgWindowID) == id { break }
        if Date() > again { raise(); reactivatePrevious(app); again = Date().addingTimeInterval(0.6) }
    }
    if !appIsFrontmost(app) { try fail("not_in_front", "\(app.localizedName ?? "The app") did not come to the front. Nothing was done.") }
}

/// Puts a window at a place, and says where it is once it stays there: an app or macOS may have a word in it.
func placeScreenWindow(_ message: [String: Any]) throws -> [String: Any] {
    let back = message["back"] as? Bool == true
    if !back && personIsActiveNow() { try fail("person_active", "The person is using the mouse or keyboard") }
    let id = CGWindowID(whole(message["window"]) ?? 0)
    guard let app = appOfPid(message), let element = appWindows(app, windowStack()).first(where: { $0.id == id })?.element,
          let x = number(message["x"]), let y = number(message["y"]), let width = number(message["width"]), let height = number(message["height"]),
          let before = axFrame(element) else { try fail("window_changed", changedWindowMessage) }
    let to = CGRect(x: x, y: y, width: width, height: height)
    // macOS keeps a window on its display at each step: smaller before it moves, larger after.
    if abs(before.width - width) > 0.5 || abs(before.height - height) > 0.5 { setWindowFrame(element, CGRect(origin: before.origin, size: to.size)) }
    setWindowFrame(element, to)
    let deadline = Date().addingTimeInterval(1)
    var last = CGRect.null
    var still = 0
    while Date() < deadline && still < 3 {
        pump(0.03)
        guard let now = cgWindowRecord(id).flatMap({ cgBounds($0[kCGWindowBounds as String]) }) else { break }
        still = now == last ? still + 1 : 0
        last = now
    }
    if last.isNull { try fail("window_changed", changedWindowMessage) }
    return rectDictionary(last)
}

/// Whose window takes a press at this point, and whether it is this window or something of it.
func windowHit(_ point: CGPoint, _ id: CGWindowID, _ pid: pid_t) -> (app: NSRunningApplication?, part: Bool) {
    let stack = windowStack()
    let app = NSRunningApplication(processIdentifier: pid)
    let others = Set((app.map { appWindows($0, stack) } ?? []).filter { $0.ordinary && $0.id != id }.map(\.id))
    guard let around = WindowSurroundings(stack, id, pid, others: others, displays: []) else { return (nil, false) }
    let ours = Set((pill.numbers + pointers.numbers).map { CGWindowID($0) })
    let here = stack.filter { record in
        !ours.contains(cgWindowID(record)) && cgSeen(record) && cgOwnerName(record) != "Window Server"
            && cgBounds(record[kCGWindowBounds as String])?.contains(point) == true
    }
    let mine = Set(around.parts.map(\.id) + [id])
    let own = here.first { cgOwnerPid($0) == pid }
    let isPart = own.map { mine.contains(cgWindowID($0)) } ?? false
    // Accessibility knows what lets a press through. It is believed over the order of the windows where it names one that has a window here.
    var hit: AXUIElement?
    if AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success, let hit {
        let taker = elementPid(hit)
        if taker == pid { return (app, isPart) }
        if taker != getpid(), let over = here.first(where: { cgOwnerPid($0) == taker }) {
            let depth = { (one: [String: Any]) in stack.firstIndex { cgWindowID($0) == cgWindowID(one) } ?? .max }
            if own == nil || depth(over) < depth(own!) { return (NSRunningApplication(processIdentifier: taker), false) }
        }
    }
    guard let top = here.first(where: { cgOwnerPid($0) == pid || !isIgnoredCover($0, around.at) }) else { return (nil, false) }
    if cgOwnerPid(top) != pid { return (NSRunningApplication(processIdentifier: cgOwnerPid(top)), false) }
    return (app, isPart)
}

/// The message with its places where the window is now, once nothing else takes a press there and the window has the keys for typing.
func aimedAtWindow(_ message: [String: Any], onKeys: Bool) throws -> [String: Any] {
    guard let window = message["inWindow"] as? [String: Any] else { return message }
    let id = CGWindowID(whole(window["id"]) ?? 0), pid = pid_t(whole(window["pid"]) ?? 0)
    guard let record = windowStack().first(where: { cgWindowID($0) == id && cgOwnerPid($0) == pid }), let box = cgBounds(record[kCGWindowBounds as String]),
          let x = number(window["x"]), let y = number(window["y"]), number(window["width"]) == Double(Int(box.width)), number(window["height"]) == Double(Int(box.height)) else {
        try fail("window_changed", changedWindowMessage)
    }
    var aimed = message
    if onKeys {
        guard let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier == pid else {
            try fail("front_changed", "Another app is in front now. Nothing was done. Attach the window again to bring it to the front.")
        }
        // A program that tells accessibility nothing has its front window for it.
        let stack = windowStack()
        let others = Set(appWindows(front, stack).filter { $0.ordinary && $0.id != id }.map(\.id))
        let focused = attachedWindow(elementApp(front)).flatMap(axWindowID)
        if let focused, focused != id, others.contains(focused) {
            try fail("front_changed", "Another window of this app has the keyboard now. Nothing was done. Attach the window again to bring it to the front.")
        }
        return aimed
    }
    let moved = CGPoint(x: Double(Int(box.minX)) - x, y: Double(Int(box.minY)) - y)
    var places: [CGPoint] = []
    for (across, down) in [("x", "y"), ("toX", "toY")] {
        guard let left = number(message[across]), let top = number(message[down]) else { continue }
        aimed[across] = left + moved.x
        aimed[down] = top + moved.y
        places.append(CGPoint(x: left + moved.x, y: top + moved.y))
    }
    pill.standClear(of: places)
    for place in places {
        let there = windowHit(place, id, pid)
        if !there.part {
            try fail("front_changed", "\(there.app?.localizedName ?? "Something else") covers that place now. Nothing was done. Look again.")
        }
    }
    return aimed
}

/// The window alone, wherever it is and whatever covers it; with menus and dialogs of its app, the part of the display they take up together.
@MainActor
func screenWindowPicture(_ message: [String: Any], _ numbers: [CGWindowID], _ place: [String: Any], _ path: String) async throws -> [String: Any] {
    let expected = message["window"] as? [String: Any] ?? [:]
    let together = numbers.count > 1
    func unchanged() -> Bool {
        guard let box = windowStack().first(where: { cgWindowID($0) == numbers[0] }).flatMap({ cgBounds($0[kCGWindowBounds as String]) }).map(rectDictionary) else { return false }
        return (together ? ["x", "y", "width", "height"] : ["width", "height"]).allSatisfy { number(box[$0]) == number(expected[$0]) }
    }
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    let windows = numbers.compactMap { number in content.windows.first { $0.windowID == number } }
    guard windows.count == numbers.count, unchanged() else { return ["changed": true] }
    let config = SCStreamConfiguration()
    configureScreenPicture(config, place)
    config.ignoreShadowsSingleWindow = true
    config.ignoreShadowsDisplay = true
    config.captureResolution = .best
    if #available(macOS 14.2, *) { config.includeChildWindows = false }
    let filter: SCContentFilter
    if together {
        let id = CGDirectDisplayID(number(place["id"]) ?? 0)
        guard let display = content.displays.first(where: { $0.displayID == id }), screenStillThere(place) else { return ["changed": true] }
        filter = SCContentFilter(display: display, including: windows)
    } else {
        config.sourceRect = .zero
        filter = SCContentFilter(desktopIndependentWindow: windows[0])
    }
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    guard unchanged() else { return ["changed": true] }
    guard let data = jpegEncoded(image) else { return ["error": "Could not encode the picture of the window."] }
    try data.write(to: URL(fileURLWithPath: path))
    var reply: [String: Any] = ["path": path, "width": image.width, "height": image.height, "fileWritten": true, "mimeType": "image/jpeg", "area": true]
    if let pid = windows[0].owningApplication?.processID, let app = NSRunningApplication(processIdentifier: pid), stoppedUnseen(app, numbers[0]) { reply["old"] = "covered" }
    return reply
}

func screenInput(_ request: [String: Any]) throws {
    var message = request
    if let display = message["display"] as? [String: Any], !screenStillThere(display) {
        try fail("display_changed", "Display changed. Look at the screen again.")
    }
    guard AXIsProcessTrusted() else { try fail("permission_missing", "\(helperName) does not have Accessibility yet.") }
    let kind = text(message["kind"]) ?? ""
    let onKeys = kind == "typeText" || kind == "pressKey" || kind == "pasteText"
    if personIsActiveNow() { try fail("person_active", "The person is using the mouse or keyboard") }
    if onKeys, let question = systemQuestion() { try fail("off_limits", keysHeld(question)) }
    if !onKeys && message["inWindow"] == nil { pill.standClear(of: kind == "drag" ? [CGPoint(x: number(message["x"]) ?? 0, y: number(message["y"]) ?? 0), CGPoint(x: number(message["toX"]) ?? 0, y: number(message["toY"]) ?? 0)] : [CGPoint(x: number(message["x"]) ?? 0, y: number(message["y"]) ?? 0)]) }
    // In an attached window the places are the window's, wherever it is by now.
    message = try aimedAtWindow(message, onKeys: onKeys)
    let inWindow = (message["inWindow"] as? [String: Any]).flatMap { whole($0["pid"]) }.flatMap { NSRunningApplication(processIdentifier: pid_t($0)) }
    let point = CGPoint(x: number(message["x"]) ?? 0, y: number(message["y"]) ?? 0)
    let ends = onKeys ? [] : kind == "drag" ? [point, CGPoint(x: number(message["toX"]) ?? 0, y: number(message["toY"]) ?? 0)] : [point]
    try refusePrompt(at: ends)
    // The answer was given for the app that was there a moment ago.
    let there = onKeys ? NSWorkspace.shared.frontmostApplication : inWindow ?? appAt(point)
    if let expected = text(message["expect"]), there.map(appIdentifier) != expected {
        try fail("front_changed", "Another app is there now. Nothing was done; look at the screen again.")
    }
    if message["windowRef"] != nil {
        guard let front = NSWorkspace.shared.frontmostApplication, let window = attachedWindow(elementApp(front)),
              let frame = axFrame(window), let wid = axWindowID(window), !minimizedFlag(window) else {
            try fail("window_changed", changedWindowMessage)
        }
        _ = try aimedInput(message, windowReference(window, frame, wid))
    }
    let (eventFlags, keys) = combo(from: message)
    if kind == "typeText" || kind == "pasteText" || (kind == "pressKey" && writesText(eventFlags, keys)) {
        let focused = there.flatMap(focusedBelongsToApp)
        try refuseSecureField(focused)
        if focused == nil && IsSecureEventInputEnabled() { try fail("secure_field", "A password field may have the focus") }
    }
    switch kind {
    case "move":
        foregroundMouse(.mouseMoved, point, .left)
    case "click":
        let (flags, codes) = try resolvedKeys(message)
        let mapped = buttonKind(text(message["button"]) ?? "left")
        let count = max(Int(number(message["count"]) ?? 1), 1)
        let held = min(number(message["duration"]) ?? 0, 10)
        foregroundMouse(.mouseMoved, point, .left)
        pump(0.03)
        try refusePrompt(at: ends)
        holdingKeys(flags, codes) {
            for click in 1...count where !stoppedActs.now {
                foregroundMouse(mapped.1, point, mapped.0, flags, clicks: click)
                hold(max(held, 0.02))
                foregroundMouse(mapped.2, point, mapped.0, flags, clicks: click)
                if click < count { pump(0.05) }
            }
        }
    case "drag":
        let end = CGPoint(x: number(message["toX"]) ?? 0, y: number(message["toY"]) ?? 0)
        foregroundMouse(.mouseMoved, point, .left)
        hold(0.05)
        try refusePrompt(at: ends)
        dragSteps(point, end, steps: 16, edge: 0.1, interval: 0.012) { kind, at in
            foregroundMouse(kind, at, .left)
        }
    case "scroll":
        let direction = text(message["direction"]) ?? "down"
        let vertical = direction == "up" || direction == "down"
        let frame = there.flatMap { focusedWindow(elementApp($0)) }.flatMap(axFrame)
        let span = Double(vertical ? frame?.height ?? 600 : frame?.width ?? 800) * 0.8
        let pixels = Int32(max(1, min(((number(message["pages"]) ?? 1) * span).rounded(), 100_000)))
        let signed = direction == "up" || direction == "left" ? pixels : -pixels
        foregroundMouse(.mouseMoved, point, .left)
        pump(0.03)
        try refusePrompt(at: ends)
        if stoppedActs.now { return }
        let event = CGEvent(scrollWheelEvent2Source: source(), units: .pixel, wheelCount: 2, wheel1: vertical ? signed : 0, wheel2: vertical ? 0 : signed, wheel3: 0)
        event?.location = point
        postForeground(event)
    case "typeText":
        foregroundType(text(message["text"]) ?? "")
    case "pasteText":
        pasteTaken = try there.map { try pasteDirectly(text(message["text"]) ?? "", $0, sure: true) } ?? false
    case "pressKey":
        let (flags, codes) = try resolvedKeys(message)
        if codes.isEmpty {
            for key in keys { foregroundType(keyGlyph(key.0) ?? key.0) }
            return
        }
        let press = { holdingKeys(flags, codes) { hold(max(min(number(message["duration"]) ?? 0, 10), 0.02)) } }
        if message["paste"] as? Bool == true { seeingPaste(there, press) } else { press() }
    default:
        try fail("unknown_command", "Unknown screen input \(kind)")
    }
}

// MOSS asks on each operation. Notifications only invalidate previous reads
// (including a lock and unlock between calls). The dictionary decides every time.
private final class LoginChanges {
    private let mutex = NSLock()
    private var last: Bool?
    private var stamp = UUID().uuidString
    private var observers: [NSObjectProtocol] = []

    init() {
        for (name, locked) in [("com.apple.screenIsLocked", true), ("com.apple.screenIsUnlocked", false)] {
            observers.append(DistributedNotificationCenter.default().addObserver(
                forName: Notification.Name(name), object: nil, queue: nil
            ) { [weak self] _ in _ = self?.observe(locked) })
        }
    }

    func observe(_ locked: Bool) -> String {
        mutex.lock(); defer { mutex.unlock() }
        if last != locked { last = locked; stamp = UUID().uuidString }
        return stamp
    }
}

private let loginChanges = LoginChanges()
private var lastLoginStamp: String?

private func currentLogin() throws -> (locked: Bool, stamp: String) {
    guard let info = CGSessionCopyCurrentDictionary() as? [String: Any],
          (info["kCGSSessionOnConsoleKey"] as? NSNumber)?.boolValue != false else {
        try fail("no_session", "This Mac session is not on the screen. Nothing was done.")
    }
    let locked = (info["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue ?? false
    let stamp = loginChanges.observe(locked)
    if lastLoginStamp != stamp {
        // A previous foreground claim (including its 30-second tail) has ended.
        if locked || lastLoginStamp != nil { pill.hide(atOnce: true); pointers.clear() }
        lastLoginStamp = stamp
        publishedByPid.removeAll()
        publishedWindowByPid.removeAll()
        lastSheet.removeAll()
        recentMenus.removeAll()
        stagedWindow = nil
        stagedCapture = nil
        stageWindowPending = false
        warmFrontRestore = false
        preStreamMain = nil
        earlyMinimized = nil
        stageFetch = nil
        captureWarm = nil
        retireLiveCapture()
    }
    return (locked, stamp)
}

private func requireLogin(_ locked: Bool, _ stamp: String) throws {
    let now = try currentLogin()
    if stoppedActs.now { try fail("stopped", "The call was stopped.") }
    guard now.locked == locked, now.stamp == stamp else {
        try fail("lock_changed", "The Mac's lock state changed. Read the app again before acting.")
    }
}

// Only descend from the app's own menu bar. AXWindows/AXChildren on the
// application itself can lead back to the application while locked.
private func visitAppMenus(_ app: NSRunningApplication, path: [Int]? = nil,
                           visit: ([Int], [String], Bool, AXUIElement) throws -> Void) rethrows {
    guard let bar = axElement(elementApp(app), AX.menuBar), roleName(bar) == "AXMenuBar" else { return }
    let deadline = Date().addingTimeInterval(3)
    var left = 900
    func walk(_ parent: AXUIElement, _ at: [Int], _ names: [String]) throws {
        guard at.count < 12 else { return }
        for (index, child) in children(parent).enumerated() {
            guard left > 0, !stoppedActs.now, Date() < deadline else { return }
            let next = at + [index]
            if let path, !path.starts(with: next) { continue }
            left -= 1
            guard elementPid(child) == app.processIdentifier else { continue }
            let role = roleName(child)
            if role == "AXMenu" { try walk(child, next, names); continue }
            guard role == "AXMenuBarItem" || role == "AXMenuItem" else { continue }
            let name = axString(child, AX.title)
            guard !name.isEmpty, !(role == "AXMenuBarItem" && name == "Apple") else { continue }
            let labels = names + [name]
            if role == "AXMenuItem" && children(child).isEmpty {
                try visit(next, labels, boolAttr(child, AX.enabled) == true, child)
            } else {
                try walk(child, next, labels)
            }
        }
    }
    try walk(bar, [], [])
}

private func pressLockedMenu(_ message: [String: Any], _ stamp: String) throws -> [String: Any] {
    guard let id = text(message["query"]), let pid = message["pid"] as? Int,
          let app = firstRunning(where: { $0.processIdentifier == pid_t(pid) && appIdentifier($0) == id }),
          let item = message["item"] as? [String: Any], let path = item["path"] as? [Int],
          let names = item["names"] as? [String] else { try fail("menu_changed", "Read the app's menus again.") }
    var pressed = false
    try visitAppMenus(app, path: path) { at, labels, enabled, element in
        guard enabled, at == path, labels == names else { return }
        try leaveAppToPerson(app)
        try requireLogin(true, stamp)
        guard AXUIElementPerformAction(element, "AXPress" as CFString) == .success else {
            try fail("menu_refused", "The app did not accept the menu press.")
        }
        pressed = true
    }
    guard pressed else { try fail("menu_changed", "The menu changed. Read the app's menus again.") }
    return ["ok": true]
}

private func lockedWindow(_ pid: pid_t) -> [String: Any]? {
    var largest: [String: Any]?
    var area: CGFloat = 0
    for row in cgWindowList() where cgLayer(row) == 0 && cgWindowID(row) != 0 {
        guard (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              let frame = cgBounds(row[kCGWindowBounds as String]), frame.width * frame.height > area else { continue }
        area = frame.width * frame.height
        largest = row
    }
    return largest
}

// Some sleeping displays never answer. Don't await cancellation of a stuck
// ScreenCaptureKit request. Only the caller, while still current, may write.
@MainActor
private func lockedPicture(_ pid: pid_t, _ wid: CGWindowID, _ stamp: String) async throws -> CapturedShot {
    guard CGDisplayIsAsleep(CGMainDisplayID()) == 0 else {
        try fail("display_asleep", "No window picture while the display is asleep. The app's menus are still available.")
    }
    let box = CapturedShot()
    let task = Task { @MainActor in
        defer { box.finish() }
        guard let content = await prefetchShareableWindows(), !Task.isCancelled,
              let window = content.windows.first(where: { $0.windowID == wid && $0.windowLayer == 0 && $0.owningApplication?.processID == pid }),
              (try? requireLogin(true, stamp)) != nil else { return }
        let w = Int(window.frame.width.rounded()), h = Int(window.frame.height.rounded())
        guard let image = try? await captureConfigured(window, w, h, nil, false),
              !Task.isCancelled, !imageIsBlank(image) else { return }
        box.width = image.width
        box.height = image.height
        box.data = jpegEncoded(image)
    }
    defer { task.cancel() }
    let deadline = Date().addingTimeInterval(5)
    while !box.done && !stoppedActs.now && Date() < deadline { try await Task.sleep(nanoseconds: 10_000_000) }
    try requireLogin(true, stamp)
    guard box.done else { try fail("capture_timeout", "Window picture timed out. The display may be asleep. The app's menus are still available.") }
    return box
}

@MainActor
private func lockedAppState(_ message: [String: Any], _ stamp: String) async throws -> [String: Any] {
    guard let query = text(message["query"]), let id = text(message["appId"]),
          let known = identifyApp(query), known["id"] as? String == id,
          message["pid"] == nil || known["pid"] as? Int == message["pid"] as? Int else {
        try fail("app_changed", "The app changed. Read it again.")
    }
    let app = try resolve(query, launch: true, lockedStamp: stamp)
    guard appIdentifier(app) == id, !backgroundBundles.contains(id) else { try fail("app_changed", "The app changed. Read it again.") }
    let pid = app.processIdentifier
    let start = Date()
    var window = lockedWindow(pid)
    while window == nil && known["isRunning"] as? Bool == false && Date().timeIntervalSince(start) < 4 {
        try requireLogin(true, stamp)
        try await Task.sleep(nanoseconds: 80_000_000)
        window = lockedWindow(pid)
    }
    try requireLogin(true, stamp)
    var menus: [[String: Any]] = []
    if message["pictureOnly"] as? Bool != true {
        visitAppMenus(app) { path, names, enabled, _ in menus.append(["path": path, "names": names, "enabled": enabled]) }
    }
    var result: [String: Any] = ["app": publicApp(app), "stamp": stamp, "menus": menus, "title": window.map(cgWindowTitle) ?? ""]
    try requireLogin(true, stamp)
    if let file = text(message["path"]) {
        guard let window else { try fail("no_window", "The app has no window to show. Its menus are still available.") }
        let wid = cgWindowID(window)
        let picture = try await lockedPicture(pid, wid, stamp)
        guard let data = picture.data, !app.isTerminated,
              (cgWindowRecord(wid)?[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid else {
            try fail("capture_failed", "Could not capture this app's window. The display may be asleep. The app's menus are still available.")
        }
        try data.write(to: URL(fileURLWithPath: file))
        result["fileWritten"] = true
        result["width"] = picture.width
        result["height"] = picture.height
    }
    return result
}

@MainActor
func handle(_ message: [String: Any]) async throws -> [String: Any] {
    let cmd = text(message["cmd"]) ?? ""
    if stoppedActs.now { try fail("stopped", "The call was stopped.") }
    if cmd == "app_lock" {
        let state = try currentLogin()
        return ["locked": state.locked, "stamp": state.stamp]
    }
    if cmd == "locked_app_state" || cmd == "locked_menu" {
        let stamp = text(message["stamp"]) ?? ""
        try requireLogin(true, stamp)
        if cmd == "locked_menu" { return try pressLockedMenu(message, stamp) }
        return try await lockedAppState(message, stamp)
    }
    if let stamp = text(message["openStamp"]) { try requireLogin(false, stamp) }
    if message["query"] != nil { keepStagedWindow() }
    switch cmd {
    case "pointer":
        pointers.signal(message)
        return [:]
    case "pill":
        return pill.isNow(message)
    case "pill_card":
        pill.cardIs(pillCard(message["card"]))
        return [:]
    case "overlay":
        setOverlay(message["active"] as? Bool ?? false)
        return ["ok": true, "main": driverIsMainThread()]
    case "main_actor_ping":
        let box = ShareBox()
        let started = Date()
        Task { @MainActor in
            box.finish()
        }
        let deadline = Date().addingTimeInterval(2)
        while !box.done && Date() < deadline {
            await Task.yield()
            if box.done { break }
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
        return ["ok": box.done, "main": driverIsMainThread(), "ms": Int(Date().timeIntervalSince(started) * 1000)]
    case "app_terminated":
        let pid = pid_t(number(message["pid"]) ?? 0)
        let query = text(message["query"]) ?? ""
        return ["terminated": cachedAppIsTerminated(pid, query)]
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
        let runningOnly = message["runningOnly"] as? Bool ?? true
        return ["apps": await listApps(runningOnly)]
    case "ensure_app":
        let query = text(message["query"]) ?? ""
        // An act on an app that was read and has quit since says so; it does not open it again.
        if message["launch"] as? Bool == false, alertApp(query) == nil, firstRunning(where: { match($0, query) }) == nil {
            try fail("app_not_running", "\(applicationURL(query)?.deletingPathExtension().lastPathComponent ?? query) is not running, so nothing was done. Reading it again opens it.")
        }
        let app = try resolve(query, launch: true)
        pointers.signal(message)
        return ["app": describedApp(app, onlyCrashAlerts(app))]
    case "identify_app":
        return ["app": identifyApp(text(message["query"]) ?? "") ?? NSNull()]
    case "app_icon":
        return ["png": appIcon(text(message["query"]) ?? "") ?? NSNull()]
    case "screen_info":
        return screenInfo()
    case "system_questions":
        return ["questions": systemQuestions().map(\.row)]
    case "answer_question":
        return try answerQuestion(message)
    case "person_idle":
        guard let any = CGEventType(rawValue: ~0) else { return ["seconds": NSNull()] }
        return ["seconds": CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: any)]
    case "screen_app_at":
        let point = CGPoint(x: number(message["x"]) ?? 0, y: number(message["y"]) ?? 0)
        pill.standClear(of: [point])
        if let window = message["inWindow"] as? [String: Any] {
            let there = windowHit(point, CGWindowID(whole(window["id"]) ?? 0), pid_t(whole(window["pid"]) ?? 0))
            return ["app": there.app.map { describedApp($0, isAlertProgram($0) ? crashAlertAt(point) : nil, at: point) } ?? NSNull(), "part": there.part]
        }
        let there = appAt(point)
        return ["app": there.map { describedApp($0, isAlertProgram($0) ? crashAlertAt(point) : nil, at: point) } ?? NSNull()]
    case "screen_window":
        return try screenWindow(message)
    case "screen_window_place":
        return try placeScreenWindow(message)
    case "screen_picture":
        return await screenPicture(message)
    case "screen_input":
        try screenInput(message)
        return ["ok": true]
    case "lookup_running":
        let query = text(message["query"]) ?? ""
        if let app = alertApp(query) { return ["app": describedApp(app, onlyCrashAlerts(app))] }
        if let app = firstRunning(where: { match($0, query) }) {
            return ["app": publicApp(app)]
        }
        return ["app": NSNull()]
    case "tree":
        finishPendingUndo()
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        // An app opened from outside (open -g, the person) can be running before its window.
        waitForKeyWindow(app)
        // The parked walk runs before AXAddToStage. Start the capture stream here so the
        // unpark does not pay stream startup. Front-app and list-only reads do not.
        let tail = text(message["tail"]) ?? ""
        preStreamMain = nil
        streamArmed = false
        earlyMinimized = nil
        earlyMinimizedWid = 0
        if tail == "auto" || tail == "list" {
            _ = rememberShelved(app)
        }
        // Minimised-into-the-strip: that app was already front, so this getAXState pays the same
        // discarded capture as getApp. Switch-park (another app was front) does not.
        let requested = message["warm"] as? Bool == true
        let warmFromFront = warmFrontRestore
        warmFrontRestore = false
        let warm = requested || warmFromFront
        if stageWindowPending {
            // Switch-park getAXState. A list kicked at AXAddToStage is joined below.
            // Starting another one after it had already finished held the return back.
            if !warm && stageFetch == nil {
                kickStageFetch()
            }
            // getApp keeps the list after AXAddToStage and lets the warm-up overlap the tree.
            // Waiting for that list first pulled minpre forward by 50–80 ms.
            // A front-app getAXState does wait, so its discarded capture can start.
            if warmFromFront && !requested && stageFetch != nil && stageFetch?.content == nil {
                await waitForStageContent()
            }
            await Task.yield()
            await Task.yield()
            if warm, let content = stageFetch?.content, let window = focusedWindow(elementApp(app)),
               let wid = axWindowID(window), let scWindow = shareableWindow(content, wid) {
                kickCaptureWarmup(scWindow)
                await Task.yield()
            }
        }
        if warmFromFront && !requested {
            // Discarded capture first. The accessibility tree is what getAXState still
            // has to do after FigVideoQueue; overlapping it returned at +82..+97,
            // 22–38 ms sooner than without the overlap.
            if captureWarm == nil, let window = focusedWindow(elementApp(app)),
               let wid = axWindowID(window) {
                if stageFetch?.content == nil {
                    await waitForStageContent()
                }
                if let listed = stageFetch?.content, let scWindow = shareableWindow(listed, wid) {
                    kickCaptureWarmup(scWindow)
                }
            }
            if let warmBox = captureWarm {
                await awaitShareBox(warmBox)
                captureWarm = nil
            }
        }
        let built = try buildTree(app)
        publishTree(built)
        pointers.show(message, built.windowElement, built.snapshot["windowRef"])
        if requested && captureWarm == nil, let window = focusedWindow(elementApp(app)),
           let wid = axWindowID(window) {
            let listed: SCShareableContent?
            if let ready = stageFetch?.content {
                listed = ready
            } else {
                listed = await takeStageWindows()
            }
            if let listed, let scWindow = shareableWindow(listed, wid) {
                kickCaptureWarmup(scWindow)
            }
        }
        if !(warmFromFront && !requested), let warmBox = captureWarm {
            await awaitShareBox(warmBox)
            captureWarm = nil
        }
        if stageWindowPending {
            stageWindowPending = false
            if let window = focusedWindow(elementApp(app)) {
                let listed = await takeStageWindows()
                trace("windowList", "ready=\(listed != nil)")
                let wid = axWindowID(window)
                if let listed, let wid, let scWindow = shareableWindow(listed, wid) {
                    stagedCapture = StagedCapture(window: scWindow, element: window, pid: app.processIdentifier, wid: wid, at: Date())
                    trace("scWindow", "hit=1")
                } else {
                    trace("scWindow", "hit=0")
                }
            }
        }
        // The walk above is the pre-stream snapshot. Opening the stream first was making
        // a minimized window AXMain, so getAXState grew a focus line.
        let warming = kickParkedStream(app, tail)
        if warming {
            await Task.yield()
            await awaitParkedStreamWarm()
        } else {
            streamArmed = false
            retireLiveCapture()
        }
        trace("treeDone", msSinceAddToStage())
        trace("getAppReturn", "driver" + msSinceAddToStage())
        return ["snapshot": built.snapshot]
    case "unminimize":
        trace("getAppStart", "driver")
        getAppStartedAt = ProcessInfo.processInfo.systemUptime
        let app = try resolve(text(message["query"]) ?? "", launch: false)
        let settle = message["settle"] as? Bool ?? true
        let early = message["early"] as? Bool == true
        let tail = text(message["tail"]) ?? ""
        var decision: [String: Any] = ["ok": true, "omitFocus": false, "main": false, "front": false, "restored": false]
        if let window = windowForRestore(app) {
            decision = restoreMinimizedWindow(window, settle, early)
            if decision["restored"] as? Bool == true {
                stageWindowPending = true
                let front = decision["front"] as? Bool == true
                let minimized = earlyMinimized ?? (decision["minimized"] as? Bool == true)
                warmFrontRestore = front
                trace("unminBranch", "restored=1 front=\(front) tail=\(tail) minimized=\(minimized) armed=\(streamArmed) live=\(liveCapture != nil)")
                let motion = streamArmed || liveCapture != nil || (tail == "auto" && !front) || (tail == "list" && (front || minimized))
                if motion {
                    // A stream opened during the walk stays here even if front flips.
                    // Dropping it returned the strip tile and never logged captureReady.
                    await captureReadyAfterUnpark(window)
                } else if tail == "warm" || (tail == "auto" && front) {
                    retireLiveCapture()
                    await warmAfterUnpark(window)
                } else if tail == "list" {
                    retireLiveCapture()
                    if stageFetch == nil { kickStageFetch() }
                    await waitForStageContent()
                } else {
                    retireLiveCapture()
                    kickStageFetch()
                }
            } else {
                warmFrontRestore = false
                trace("unminBranch", "restored=0 armed=\(streamArmed) live=\(liveCapture != nil)")
                streamArmed = false
                retireLiveCapture()
            }
        } else {
            trace("unminBranch", "window=0 armed=\(streamArmed)")
            streamArmed = false
            retireLiveCapture()
        }
        trace("unparkDone", msSinceGetAppStart() + msSinceAddToStage())
        // dt is ms after AXAddToStage. The window's first motion is a few ms after that.
        trace("getAppReturn", "unminimize" + msSinceAddToStage())
        decision["ok"] = true
        return decision
    case "screenshot":
        trace("shotReceived", "armed=\(streamArmed)" + msSinceAddToStage())
        if let staged = stagedCapture, addToStageWall > 0, staged.at.timeIntervalSince1970 < addToStageWall {
            stagedCapture = nil
            trace("handoff", "stale=1" + msSinceAddToStage())
        }
        let restoreShot = message["restore"] as? Bool != false
        let requested = text(message["path"]) ?? defaultScreenshotPath()
        let path = requested.hasSuffix(".png") ? String(requested.dropLast(4)) + ".jpeg" : requested
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        let stagedCandidate = stagedCapture
        stagedCapture = nil
        if let staged = stagedCandidate, Date().timeIntervalSince(staged.at) < 2,
           let current = attachedWindow(elementApp(app)), CFEqual(current, staged.element),
           matchesStage(staged.pid, staged.wid, app.processIdentifier, axWindowID(current)),
           staged.window.owningApplication?.processID == app.processIdentifier,
           staged.window.windowID == staged.wid {
            let stagedWindow = staged.window
            let stagedElement = staged.element
            let stagedWid = staged.wid
            let axBox = axFrame(stagedElement)
            let reference = windowReference(stagedElement, axBox ?? .zero, stagedWid)
            pointers.show(message, stagedElement, reference)
            let fixed = lockShotSize(stagedWid, Int(axBox?.width.rounded() ?? 1), Int(axBox?.height.rounded() ?? 1))
            trace("handoff", "staged=1" + msSinceAddToStage())
            if let shot = await captureLiveWindow(stagedWindow, stagedElement, stagedWid, fixed) {
                do {
                    try shot.0.write(to: URL(fileURLWithPath: path))
                    return pictureReply(path, shot.1, shot.2, reference)
                } catch {
                    return screenshotError("Could not write the screenshot.", shot.1, shot.2)
                }
            }
        }
        if let window = attachedWindow(elementApp(app)), let wid = axWindowID(window) {
            let broughtBack = restoreShot && windowIsParked(window)
            if broughtBack {
                _ = restoreMinimizedWindow(window, false)
            }
            let axBox = axFrame(window)
            let reference = windowReference(window, axBox ?? .zero, wid)
            pointers.show(message, window, reference)
            let fixed = lockShotSize(wid, Int((axBox?.width ?? 1).rounded()), Int((axBox?.height ?? 1).rounded()))
            trace("handoff", "fresh=1" + msSinceAddToStage())
            let listed = await takeStageWindows()
            // (One that was brought back a moment ago is on its way to the screen.)
            if let rests = restingState(app, window, wid), !broughtBack || rests != "elsewhere" {
                guard CGPreflightScreenCaptureAccess() else { return screenshotError("Screen Recording is not granted to this helper.", fixed.0, fixed.1) }
                var shot: CapturedShot?
                if let scWindow = listed.flatMap({ shareableWindow($0, wid) }) { shot = await restingPicture(scWindow, window, wid, fixed) }
                trace("pictureAge", "rests=\(rests) there=\(shot?.data != nil)")
                // Shown again meanwhile: what was taken can be from before.
                if restingState(app, window, wid) == nil, let listed, let scWindow = shareableWindow(listed, wid), let now = await captureLiveWindow(scWindow, window, wid, fixed) {
                    do { try now.0.write(to: URL(fileURLWithPath: path)) } catch { return screenshotError("Could not write the screenshot.", now.1, now.2) }
                    return pictureReply(path, now.1, now.2, reference)
                }
                guard let shot, let data = shot.data else {
                    return screenshotError("\(restingWords[rests] ?? ""), and macOS gives no picture of it until it is shown again. Its elements can still be read.", fixed.0, fixed.1)
                }
                do { try data.write(to: URL(fileURLWithPath: path)) } catch { return screenshotError("Could not write the screenshot.", shot.width, shot.height) }
                var reply = pictureReply(path, shot.width, shot.height, reference)
                reply["old"] = rests
                return reply
            }
            if let listed, let scWindow = shareableWindow(listed, wid),
               let shot = await captureLiveWindow(scWindow, window, wid, fixed) {
                do {
                    try shot.0.write(to: URL(fileURLWithPath: path))
                    var reply = pictureReply(path, shot.1, shot.2, reference)
                    if stoppedUnseen(app, wid) { reply["old"] = "covered" }
                    return reply
                } catch {
                    return screenshotError("Could not write the screenshot.", shot.1, shot.2)
                }
            }
        }
        return await screenshot(message, app, try buildTree(app))
    case "settle_window":
        let app = try resolve(text(message["query"]) ?? "", launch: false)
        if let window = focusedWindow(elementApp(app)), let wid = axWindowID(window) {
            waitUntilCGMatchesAX(window, wid)
        }
        return ["ok": true]
    case "click", "click_as_active":
        let (app, tree, aimed) = try pointerTarget(message)
        let address = try tree.pointerAddress()
        // While typing, show the press only if the app actually took it
        // through accessibility. The initial move can still start at once.
        let deferPress = message["pointer"] != nil && typingPauseMs(address.pid) > 0
        if !deferPress { pointers.show(aimed, address.element, aimed["windowRef"]) }
        let changed = try click(aimed, app, tree, asActive: cmd == "click_as_active")
        if deferPress { pointers.show(aimed, address.element, aimed["windowRef"]) }
        return changed ?? ["ok": true]
    case "drag", "drag_as_active":
        let (app, tree, aimed) = try pointerTarget(message)
        let address = try tree.pointerAddress()
        let from = CGPoint(x: number(aimed["fromX"]) ?? 0, y: number(aimed["fromY"]) ?? 0)
        let to = CGPoint(x: number(aimed["toX"]) ?? 0, y: number(aimed["toY"]) ?? 0)
        let asActive = cmd == "drag_as_active", behind = !appIsFrontmost(app)
        var said: [String: Any] = asActive ? ["asActive": "front"] : [:]
        let changed = try lookingFor(aimed, address.element, to, page: tree.observedPage()) {
            func send() { dragInApp(from, to, address, pointers.show(aimed, address.element, aimed["windowRef"])) }
            if asActive && behind { said = try pressAsActive(app, address, send) } else {
                try beforeMouseDown(address)
                send()
            }
        }
        return (changed ?? ["ok": true]).merging(said) { $1 }
    case "scroll":
        let (app, tree, input) = try pointerTarget(message)
        let window = try tree.window
        var point = CGPoint(x: number(input["x"]) ?? Double(window.midX), y: number(input["y"]) ?? Double(window.midY))
        let direction = text(input["direction"]) ?? "down"
        let pages = number(input["pages"]) ?? 1
        let elementWindow = try tree.pointerAddress().element
        if input["elementIndex"] == nil { pointers.show(input, elementWindow, input["windowRef"], at: point) }
        if let rawIndex = number(input["elementIndex"]) {
            let index = Int(rawIndex)
            // The index names the last read's element, resolved (and refused) like every
            // other action's index.
            do {
                let element = try elementAt(tree, index)
                point = visiblePoint(element, window, point)
                pointers.show(input, elementWindow, input["windowRef"], at: point)
                if let area = enclosingScrollArea(element) ?? (roleName(element) == "AXScrollArea" ? element : nil) {
                    if try scrollByAccessibility(tree, CGPoint(x: point.x, y: point.y), direction, pages) {
                        return ["ok": true]
                    }
                    if roleName(element) == "AXWebArea" || roleName(area) == "AXScrollArea" {
                        var aimed = input
                        aimed["x"] = point.x
                        aimed["y"] = point.y
                        if try !scrollWebPage(tree, point, direction, pages), try !scrollWebBriefly(app, tree, point, direction, pages) {
                            try scrollWheel(aimed, app, tree)
                        }
                        return ["ok": true]
                    }
                }
            }
        }
        if try scrollByAccessibility(tree, point, direction, pages) { return ["ok": true] }
        if try !scrollWebPage(tree, point, direction, pages), try !scrollWebBriefly(app, tree, point, direction, pages) {
            try scrollWheel(input, app, tree)
        }
        return ["ok": true]
    case "type_text":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        try leaveAppToPerson(app)
        try typeText(message, app, try editingTree(message, app))
        return ["ok": true]
    case "press_key":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        try leaveAppToPerson(app)
        if message["pointer"] != nil { _ = try? editingTree(message, app) }
        try pressKey(message, app)
        return ["ok": true, "targeted": true]
    case "paste_text":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        try leaveAppToPerson(app)
        if message["pointer"] != nil { _ = try? editingTree(message, app) }
        return ["ok": true, "put": try pasteDirectly(text(message["text"]) ?? "", app)]
    case "set_value":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        try leaveAppToPerson(app)
        let holds = try setValue(message, try editingTree(message, app))
        return holds.map { ["ok": true, "holds": $0] } ?? ["ok": true]
    case "select_text":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        try leaveAppToPerson(app)
        return try selectText(message, try editingTree(message, app))
    case "secondary":
        let app = try resolve(text(message["query"]) ?? "", launch: true)
        try leaveAppToPerson(app)
        try secondary(message, try editingTree(message, app))
        return ["ok": true]
    case "clipboard_get":
        return try clipboardGet()
    case "clipboard_set":
        return ["ok": true, "put": clipboardSet(message)]
    case "is_loading":
        let app = try resolve(text(message["query"]) ?? "", launch: false)
        return ["loading": cheapLoading(app)]
    case "stop_act":
        stoppedActs.forget((message["acts"] as? [Any] ?? []).compactMap { ($0 as? NSNumber)?.intValue })
        return ["ok": true]
    case "release_keys":
        releaseForegroundKeys()
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let pids = keyedPids
        keyedPids.removeAll()
        for pid in pids where pid == front {
            for code: CGKeyCode in [55, 56, 58, 59, 63] {
                let event = CGEvent(keyboardEventSource: source(), virtualKey: code, keyDown: false)
                event?.postToPid(pid)
            }
        }
        return ["ok": true]
    case "typing_pause":
        guard let pid = (message["pid"] as? NSNumber)?.int32Value, pid > 0 else { try fail("invalid_argument", "A target app is required.") }
        return ["ms": typingPauseMs(pid)]
    case "cursor":
        let point = CGEvent(source: nil)?.location ?? .zero
        return ["X": Int(point.x), "Y": Int(point.y)]
    default:
        try fail("unknown_command", "Unknown command \(cmd)")
    }
}

// --data <dir>: screenshot files go here instead of the temp folder.
var dataDirectory: String? = nil
var idleTimer: DispatchSourceTimer? = nil
var releaseTask: Task<Void, Never>? = nil
var parentWatch: DispatchSourceProcess? = nil

func defaultScreenshotPath() -> String {
    if let dir = dataDirectory {
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        return (dir as NSString).appendingPathComponent("opensky.jpeg")
    }
    return NSTemporaryDirectory() + "opensky.jpeg"
}

func argumentValue(_ name: String) -> String? {
    let args = CommandLine.arguments
    guard let index = args.firstIndex(of: name), index + 1 < args.count else { return nil }
    return args[index + 1]
}

@MainActor
func processCommandLine(_ line: String, _ generation: Int, _ receivedUptime: Double = 0) async {
    // A client that just left has its held keys released first; this client's commands wait for it.
    if let release = releaseTask { await release.value }
    // The main loop may have taken the disconnect between receiving this
    // line and starting its task. Leave the departed client's signs down.
    guard generation == clientGeneration else { return }
    let startedUptime = ProcessInfo.processInfo.systemUptime
    let overlappedAtStart = requestsInFlight > 0
    requestsInFlight += 1
    requestsStarted += 1
    let startedSeq = requestsStarted
    defer { requestsInFlight -= 1 }
    if !overlappedAtStart { spanReset() }
    let parseStarted = spanNowNs()
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return }
    guard let data = trimmed.data(using: .utf8),
          let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        emit(nil, false, error: ["code": "bad_json", "message": "Invalid JSON"], generation: generation)
        return
    }
    let parseNs = spanNowNs() - parseStarted
    let cmd = text(message["cmd"]) ?? ""
    let handleStarted = spanNowNs()
    var result: [String: Any]? = nil
    var failure: [String: Any]? = nil
    let asked = (message["id"] as? NSNumber)?.intValue
    pointers.begin(message)
    defer { pointers.finish(message) }
    do {
        lastActHow = nil
        pasteTaken = nil
        stoppedActs.begin(asked, cmd == "screen_input" ? whole(message["owner"]) : nil)
        result = try await handle(message)
        if let how = lastActHow { result?["how"] = how }
        if let pasteTaken { result?["taken"] = pasteTaken }
    } catch let error as DriverError {
        failure = ["code": error.code, "message": error.message]
        if let typing = error.typing {
            failure?["typingInFront"] = ["pid": Int(typing.pid), "ms": typing.ms]
        }
        if let typed = error.typed { failure?["typed"] = ["count": typed.count, "of": typed.of] }
    } catch {
        failure = ["code": "driver_error", "message": error.localizedDescription]
    }
    stoppedActs.end(asked)
    if cmd == "screen_input" { pill.back() }
    if actBehind?.until == .infinity { actBehind?.until = ProcessInfo.processInfo.systemUptime + 1 }
    var timing: [String: Any]? = nil
    if timingReplies || traceCachedOn {
        let handleNs = spanNowNs() - handleStarted
        var split = spanFinish(receivedUptime: receivedUptime > 0 ? receivedUptime : startedUptime, startedUptime: startedUptime, parseNs: parseNs, handleNs: handleNs)
        split["cmd"] = cmd
        split["overlapped"] = overlappedAtStart || requestsStarted != startedSeq
        if traceCachedOn {
            let parts = ["handleMs", "selfMs", "axMs", "axCalls", "waitMs", "captureMs", "encodeMs", "walkMs", "walkNodes", "queueMs", "parseMs"]
                .map { "\($0)=\(split[$0] ?? 0)" }.joined(separator: " ")
            trace("req", "cmd=\(cmd) " + parts)
        }
        if timingReplies { timing = split }
    } else {
        spanStack = []
    }
    if let failure {
        emit(message["id"], false, error: failure, generation: generation, timing: timing)
    } else {
        emit(message["id"], true, result: result, generation: generation, timing: timing)
    }
}

connectWindowServer()
// Without somebody who asks for it, a program isn't told that the displays changed.
CGDisplayRegisterReconfigurationCallback({ _, _, _ in }, nil)
for name in [NSWorkspace.didLaunchApplicationNotification, NSWorkspace.didTerminateApplicationNotification, NSWorkspace.didActivateApplicationNotification] {
    NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: .main) { _ in
        invalidateSpotlightCache()
    }
}
NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: nil) { note in
    if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication { keepBehind(app) }
}
NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.didTerminateApplicationNotification,
    object: nil,
    queue: nil
) { note in
    guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
    noteTerminated(app)
    let id = app.bundleIdentifier ?? ""
    trace("terminated", "id=\(id) pid=\(app.processIdentifier)")
}

func gitHead() -> String {
    var dir = FileManager.default.currentDirectoryPath
    for _ in 0..<8 {
        let headPath = dir + "/.git/HEAD"
        if let text = try? String(contentsOfFile: headPath, encoding: .utf8) {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("ref:") {
                let ref = trimmed.dropFirst(4).trimmingCharacters(in: .whitespaces)
                let refPath = dir + "/.git/" + ref
                if let sha = try? String(contentsOfFile: refPath, encoding: .utf8) {
                    return String(sha.trimmingCharacters(in: .whitespacesAndNewlines).prefix(40))
                }
            } else if trimmed.count >= 7 {
                return String(trimmed.prefix(40))
            }
        }
        let parent = (dir as NSString).deletingLastPathComponent
        if parent == dir { break }
        dir = parent
    }
    return "unknown"
}

// Baked into this binary. git= is the checkout HEAD when the process starts.
let driverBuild = "motion-clock-7"
traceBoot("windowServer")
fputs("opensky driver build=\(driverBuild) git=\(gitHead())\n", stderr)

if ProcessInfo.processInfo.environment["OPENSKY_SELF_TEST"] == "1" {
    exit(runSelfTest() ? 0 : 1)
}

if ProcessInfo.processInfo.environment["OPENSKY_FRAME_FILTER_TEST"] == "1" {
    exit(runFrameFilterSelfTest() ? 0 : 1)
}

if let folder = ProcessInfo.processInfo.environment["OPENSKY_PILL_PICTURES"] {
    exit(drawPillPictures(into: folder) ? 0 : 1)
}
if let folder = ProcessInfo.processInfo.environment["OPENSKY_POINTER_PICTURES"] {
    try pointerPictures(folder)
    exit(0)
}

let mainLoop = CFRunLoopGetMain()
let mainMode = CFRunLoopMode.commonModes.rawValue
dataDirectory = argumentValue("--data")
let socketPath = argumentValue("--socket")
var socketToRemove: String? = nil

var pidFileToRemove: String? = nil

// Removes helper.pid only while it still holds this process's pid.
func removeOwnPidFile() {
    guard let path = pidFileToRemove else { return }
    var buffer = [UInt8](repeating: 0, count: 32)
    let fd = open(path, O_RDONLY)
    if fd < 0 { return }
    let n = read(fd, &buffer, buffer.count)
    close(fd)
    if n > 0, String(decoding: buffer[0..<n], as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) == String(getpid()) {
        unlink(path)
    }
}

// Socket mode: publish this process's pid as <socket folder>/helper.pid (temp file, then rename).
func writeOwnPidFile(socketPath: String) {
    let dir = (socketPath as NSString).deletingLastPathComponent
    let path = (dir.isEmpty ? "." : dir) + "/helper.pid"
    let temp = path + ".\(getpid()).tmp"
    let fd = open(temp, O_WRONLY | O_CREAT | O_TRUNC, 0o600)
    if fd < 0 {
        stderrLine("cannot write \(path): \(String(cString: strerror(errno)))")
        return
    }
    let text = Array("\(getpid())\n".utf8)
    let ok = write(fd, text, text.count) == text.count
    close(fd)
    if !ok || rename(temp, path) != 0 {
        stderrLine("cannot write \(path): \(String(cString: strerror(errno)))")
        unlink(temp)
        return
    }
    pidFileToRemove = path
}

func removeOwnSocket() {
    if let path = socketToRemove { unlink(path) }
    removeOwnPidFile()
}

// TERM/INT/HUP exit immediately (and remove the socket file in socket mode).
func armExitSignal(_ sig: Int32) -> DispatchSourceSignal {
    signal(sig, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .global(qos: .userInteractive))
    source.setEventHandler {
        removeOwnSocket()
        exit(0)
    }
    source.resume()
    return source
}
// Retained for the process lifetime.
let exitSignals = [armExitSignal(SIGTERM), armExitSignal(SIGINT), armExitSignal(SIGHUP)]

func dispatchLine(_ line: String) {
    stoppedActs.note(line)
    let receivedUptime = ProcessInfo.processInfo.systemUptime
    CFRunLoopPerformBlock(mainLoop, mainMode) {
        // The generation is read here, on the main thread in arrival order, so a reply
        // can only go to the client that sent the line.
        let generation = clientGeneration
        Task { @MainActor in
            await processCommandLine(line, generation, receivedUptime)
        }
    }
    CFRunLoopWakeUp(mainLoop)
}

func stderrLine(_ text: String) {
    fputs("opensky helper: \(text)\n", stderr)
}

func socketAddress(_ path: String) -> sockaddr_un? {
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8)
    let capacity = MemoryLayout.size(ofValue: addr.sun_path)
    if bytes.count >= capacity { return nil }
    withUnsafeMutableBytes(of: &addr.sun_path) { raw in
        for (i, b) in bytes.enumerated() { raw[i] = b }
        raw[bytes.count] = 0
    }
    return addr
}

func listenOnSocket(_ path: String) -> Int32 {
    let parent = (path as NSString).deletingLastPathComponent
    var isDirectory: ObjCBool = false
    if parent.isEmpty || !FileManager.default.fileExists(atPath: parent, isDirectory: &isDirectory) || !isDirectory.boolValue {
        stderrLine("the folder for the socket does not exist: \(parent.isEmpty ? "." : parent)")
        exit(2)
    }
    guard var addr = socketAddress(path) else {
        stderrLine("the socket path is too long: \(path)")
        exit(2)
    }
    var info = stat()
    if lstat(path, &info) == 0 {
        if (info.st_mode & S_IFMT) != S_IFSOCK {
            stderrLine("\(path) exists and is not a socket")
            exit(2)
        }
        // A live helper already answers there: leave it alone.
        let probe = socket(AF_UNIX, SOCK_STREAM, 0)
        let connected = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(probe, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        close(probe)
        if connected == 0 {
            stderrLine("another helper is already listening on \(path)")
            exit(3)
        }
        unlink(path)
    }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    if fd < 0 {
        stderrLine("socket() failed: \(String(cString: strerror(errno)))")
        exit(2)
    }
    let previous = umask(0o177)
    let bound = withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    umask(previous)
    if bound != 0 {
        stderrLine("cannot bind \(path): \(String(cString: strerror(errno)))")
        exit(2)
    }
    chmod(path, 0o600)
    if listen(fd, 4) != 0 {
        stderrLine("listen failed: \(String(cString: strerror(errno)))")
        unlink(path)
        exit(2)
    }
    socketToRemove = path
    writeOwnPidFile(socketPath: path)
    return fd
}

func serveClient(_ client: Int32) {
    var buffer = Data()
    var chunk = [UInt8](repeating: 0, count: 65536)
    while true {
        let n = read(client, &chunk, chunk.count)
        if n < 0 && errno == EINTR { continue }
        if n <= 0 { break }
        buffer.append(contentsOf: chunk[0..<n])
        while let newline = buffer.firstIndex(of: 0x0A) {
            let lineData = buffer[buffer.startIndex..<newline]
            buffer.removeSubrange(buffer.startIndex...newline)
            if let line = String(data: lineData, encoding: .utf8) { dispatchLine(line) }
        }
    }
}

if let path = socketPath {
    socketMode = true
    signal(SIGPIPE, SIG_IGN)
    let idleExit = Double(argumentValue("--idle-exit") ?? "0") ?? 0
    let listener = listenOnSocket(path)
    let stateLock = NSLock()
    var connectedClients = 0
    var lastActive = Date()
    stderrLine("listening on \(path)")
    if idleExit > 0 {
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        timer.schedule(deadline: .now() + 1, repeating: 1)
        timer.setEventHandler {
            stateLock.lock()
            let idle = connectedClients == 0 && Date().timeIntervalSince(lastActive) >= idleExit
            stateLock.unlock()
            if idle {
                removeOwnSocket()
                exit(0)
            }
        }
        timer.resume()
        idleTimer = timer
    }
    DispatchQueue.global(qos: .userInitiated).async {
        while true {
            let client = accept(listener, nil, nil)
            if client < 0 {
                if errno == EINTR || errno == ECONNABORTED { continue }
                stderrLine("accept failed: \(String(cString: strerror(errno)))")
                removeOwnSocket()
                exit(1)
            }
            var one: Int32 = 1
            setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
            stateLock.lock()
            connectedClients += 1
            stateLock.unlock()
            CFRunLoopPerformBlock(mainLoop, mainMode) {
                // Main thread, queued ahead of this client's first line.
                clientGeneration += 1
                outputFd = client
            }
            CFRunLoopWakeUp(mainLoop)
            serveClient(client)
            // The client left: let go of held keys, drop replies still in flight, wait for the next.
            CFRunLoopPerformBlock(mainLoop, mainMode) {
                clientGeneration += 1
                outputFd = -1
                pill.clear()
                pointers.clear()
                close(client)
                releaseTask = Task { @MainActor in
                    _ = try? await handle(["cmd": "release_keys"])
                }
            }
            CFRunLoopWakeUp(mainLoop)
            stateLock.lock()
            connectedClients -= 1
            lastActive = Date()
            stateLock.unlock()
        }
    }
} else {
    // Stdio mode. The node client is our parent. A crash closes its end of the pipe and
    // reparents us; either one has to take the helper down, or the helpers pile up.
    let driverParent = getppid()
    let parentExit = DispatchSource.makeProcessSource(identifier: driverParent, eventMask: .exit, queue: .global(qos: .userInteractive))
    parentExit.setEventHandler { exit(0) }
    parentExit.resume()
    parentWatch = parentExit
    DispatchQueue.global(qos: .userInitiated).async {
        while let line = readLine() {
            dispatchLine(line)
        }
        exit(0)
    }
}
traceBoot("ready")
// AppKit stops this loop now and then while it handles an event of the pill's; the helper goes on.
while true {
    CFRunLoopRun()
    usleep(1_000)
}
