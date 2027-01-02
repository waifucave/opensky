// A window that draws itself and lists nothing to press, for scripts/as-active/run.mjs. Its left half goes by a rule of its own: it takes a press only while its app
// is active and its window has the keys. Its right half is a plain view of macOS, which doesn't take the press that would activate its app.
// Argument 1 gets a line of JSON for every mouse event and key that comes, for every press and drag that is taken, and whenever the app becomes active or stops being
// it. `<argument 1>.do` holds one command: what the app does when it is pressed or told that it is active ("plain", "forward", "panel", "moves"), or "mini", "show", "state".
import AppKit

guard ProcessInfo.processInfo.environment["GITHUB_ACTIONS"] == "true" else { exit(2) }
let file = CommandLine.arguments[1]
FileManager.default.createFile(atPath: file, contents: nil)
let out = FileHandle(forWritingAtPath: file)!
func say(_ what: [String: Any]) {
    let line = what.merging(["t": ProcessInfo.processInfo.systemUptime, "active": NSApp.isActive, "key": window?.isKeyWindow ?? false]) { $1 }
    out.write(try! JSONSerialization.data(withJSONObject: line, options: .sortedKeys) + Data("\n".utf8))
}

var mode = "plain"
var window: NSWindow?
var side: NSPanel?

final class Half: NSView {
    let name: String, strict: Bool
    var count = 0, drags = 0, open = false, mark = NSPoint(x: -50, y: -50)
    init(_ name: String, _ frame: NSRect, strict: Bool) { (self.name, self.strict) = (name, strict); super.init(frame: frame) }
    required init?(coder: NSCoder) { fatalError() }
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { strict }
    override func draw(_ dirty: NSRect) {
        NSColor.darkGray.set()
        bounds.fill()
        // A mark where it was pressed last, in one of two places within it, so that every press that is taken is seen.
        NSColor.white.set()
        NSRect(x: mark.x - (count % 2 == 0 ? 10 : 0), y: mark.y - 10, width: 10, height: 20).fill()
    }
    func at(_ event: NSEvent) -> [String: Any] { let p = convert(event.locationInWindow, from: nil); return ["half": name, "x": Int(p.x.rounded()), "y": Int(p.y.rounded())] }
    override func mouseDown(with event: NSEvent) {
        open = !strict || (NSApp.isActive && window?.isKeyWindow == true)
        drags = 0
        say(at(event).merging(["got": "down", "took": open]) { $1 })
        guard open else { return }
        if mode == "forward" { NSApp.activate(ignoringOtherApps: true) }
        if mode == "panel" { side?.makeKeyAndOrderFront(nil) }
    }
    override func mouseDragged(with event: NSEvent) { if open { drags += 1 } }
    override func mouseUp(with event: NSEvent) {
        say(at(event).merging(["got": "up", "took": open, "drags": drags]) { $1 })
        if open { count += 1; mark = convert(event.locationInWindow, from: nil); needsDisplay = true }
        open = false
    }
}

final class Panel: NSPanel { override var canBecomeKey: Bool { true } }

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let made = NSWindow(contentRect: NSRect(x: 80, y: NSScreen.screens[0].frame.height - 440, width: 400, height: 300), styleMask: [.titled, .miniaturizable], backing: .buffered, defer: false)
made.title = "Receiver"
made.contentView?.addSubview(Half("own", NSRect(x: 0, y: 0, width: 200, height: 300), strict: true))
made.contentView?.addSubview(Half("plain", NSRect(x: 200, y: 0, width: 200, height: 300), strict: false))
window = made
made.orderFront(nil)
side = Panel(contentRect: NSRect(x: 100, y: 100, width: 180, height: 80), styleMask: [.titled, .nonactivatingPanel], backing: .buffered, defer: false)
side?.title = "Panel"
side?.hidesOnDeactivate = false

NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp, .leftMouseDragged, .keyDown]) { event in
    say(["event": event.type == .keyDown ? "key" : event.type == .leftMouseDown ? "down" : event.type == .leftMouseUp ? "up" : "drag", "window": event.windowNumber])
    return event
}
NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: nil) { _ in
    say(["became": "active"])
    if mode == "moves" { made.setFrameOrigin(NSPoint(x: made.frame.minX + 30, y: made.frame.minY)) }
}
NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: nil) { _ in say(["became": "inactive"]) }
Timer.scheduledTimer(withTimeInterval: 0.01, repeats: true) { _ in
    guard let wanted = try? String(contentsOfFile: file + ".do", encoding: .utf8) else { return }
    try? FileManager.default.removeItem(atPath: file + ".do")
    switch wanted {
    case "mini": made.miniaturize(nil)
    case "show": made.deminiaturize(nil)
    case "state": break
    default:
        mode = wanted
        side?.orderOut(nil)
    }
    say(["did": wanted])
}
DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
    let top = NSScreen.screens[0].frame.height, content = made.contentView!.frame, frame = made.frame
    say(["ready": true, "pid": Int(getpid()), "window": made.windowNumber, "x": Int(frame.minX), "y": Int(top - frame.minY - content.height), "top": Int(top - frame.maxY)])
}
app.run()
