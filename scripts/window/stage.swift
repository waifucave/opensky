// The windows scripts/window/run.mjs works on: a small drawn one with marks at known places and a menu that reaches out of it, or, named Cover, one of
// another app that stays on top. Commands come in on standard input, one a line; what happens goes out as JSON lines.
import AppKit

setvbuf(stdout, nil, _IOLBF, 0)
let cover = CommandLine.arguments.contains("cover")
func say(_ row: [String: Any]) { print(String(data: try! JSONSerialization.data(withJSONObject: row), encoding: .utf8)!) }
let app = NSApplication.shared
app.setActivationPolicy(cover ? .accessory : .regular)

final class Ground: NSView {
    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        if cover { NSColor(srgbRed: 1, green: 0, blue: 1, alpha: 1).setFill(); bounds.fill(); return }
        NSColor(srgbRed: 0.12, green: 0.14, blue: 0.2, alpha: 1).setFill(); bounds.fill()
        NSColor(white: 1, alpha: 0.12).setStroke()
        for x in stride(from: 0, to: bounds.width, by: 20) { NSBezierPath.strokeLine(from: NSPoint(x: x, y: 0), to: NSPoint(x: x, y: bounds.height)) }
        for y in stride(from: 0, to: bounds.height, by: 20) { NSBezierPath.strokeLine(from: NSPoint(x: 0, y: y), to: NSPoint(x: bounds.width, y: y)) }
        for (at, color) in marks { color.setFill(); NSRect(x: at.x - 10, y: at.y - 10, width: 20, height: 20).fill() }
    }
    override func mouseDown(with event: NSEvent) { press(event) }
    override func rightMouseDown(with event: NSEvent) { press(event) }
    func press(_ event: NSEvent) {
        let at = event.locationInWindow
        say(["press": [Int(at.x.rounded()), Int((window!.frame.height - at.y).rounded())], "window": window!.title])
    }
    override func keyDown(with event: NSEvent) { say(["text": event.characters ?? "", "window": window!.title]) }
}
/// From the content's top left.
let marks: [(NSPoint, NSColor)] = cover ? [] : [
    (NSPoint(x: 40, y: 40), NSColor(srgbRed: 1, green: 0, blue: 0, alpha: 1)), (NSPoint(x: 280, y: 40), NSColor(srgbRed: 0, green: 1, blue: 0, alpha: 1)),
    (NSPoint(x: 40, y: 150), NSColor(srgbRed: 0, green: 0, blue: 1, alpha: 1)),
]
final class Listener: NSObject { @objc func chose(_ sender: NSPopUpButton) { say(["choice": sender.titleOfSelectedItem ?? ""]); sender.selectItem(at: 0) } }
let listener = Listener()
func make(_ title: String, _ frame: NSRect) -> NSWindow {
    let window = NSWindow(contentRect: frame, styleMask: cover ? [.borderless] : [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = title
    window.isReleasedWhenClosed = false
    window.contentView = Ground()
    window.collectionBehavior = cover ? [.canJoinAllSpaces, .fullScreenAuxiliary] : [.fullScreenPrimary]
    return window
}
let top = NSScreen.screens[0].frame.maxY
/// A frame counted from the display's top left.
func place(_ window: NSWindow, _ x: Double, _ y: Double, _ width: Double, _ height: Double) {
    window.setFrame(NSRect(x: x, y: top - y - height, width: width, height: height), display: true)
}
func report(_ window: NSWindow) {
    let frame = window.frame, bar = Int(frame.height - window.contentLayoutRect.height)
    var row: [String: Any] = ["frame": [Int(frame.minX), Int(top - frame.maxY), Int(frame.width), Int(frame.height)], "window": window.title, "number": window.windowNumber,
        "active": app.isActive, "full": window.styleMask.contains(.fullScreen), "scale": window.backingScaleFactor]
    if !cover { row["marks"] = marks.map { [Int($0.0.x), Int($0.0.y) + bar] }; row["menu"] = [190, 170 + bar] }
    say(row)
}
let window = make(cover ? "Cover" : "Stage", NSRect(x: 200, y: 300, width: 320, height: 200))
if cover { window.level = .floating } else {
    let menu = NSPopUpButton(frame: NSRect(x: 130, y: 158, width: 120, height: 25), pullsDown: false)
    menu.addItems(withTitles: (1...8).map { "Choice \($0)" })
    menu.target = listener
    menu.action = #selector(Listener.chose(_:))
    window.contentView!.addSubview(menu)
}
window.makeKeyAndOrderFront(nil)
window.makeFirstResponder(window.contentView)
if !cover { app.activate(ignoringOtherApps: true) }
var second: NSWindow?
var panel: NSPanel?
var running: Timer?
func command(_ line: String) {
    let part = line.split(separator: " ").map(String.init), n = part.dropFirst().compactMap(Double.init)
    switch part.first {
    case "place": place(window, n[0], n[1], n[2], n[3])
    case "least": window.contentMinSize = NSSize(width: n[0], height: n[1])
    case "run": // Two points further every 20 ms, there and back.
        var step = 2.0, done = 0
        running = Timer(timeInterval: 0.02, repeats: true) { _ in
            window.setFrameOrigin(NSPoint(x: window.frame.minX + step, y: window.frame.minY)); done += 1
            if done % 100 == 0 { step = -step }
        }
        RunLoop.main.add(running!, forMode: .common)
    case "still": running?.invalidate()
    case "dialog":
        panel = NSPanel(contentRect: NSRect(x: window.frame.minX + 200, y: window.frame.minY - 80, width: 220, height: 160), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        panel!.title = "Dialog"
        panel!.contentView = Ground()
        panel!.isFloatingPanel = true
        panel!.hidesOnDeactivate = false
        panel!.orderFront(nil)
    case "nodialog": panel?.close(); panel = nil
    case "second":
        second = make("Second", NSRect(x: window.frame.minX + 40, y: window.frame.minY + 10, width: 260, height: 160))
        second!.makeKeyAndOrderFront(nil)
    case "nosecond": second?.close(); second = nil
    case "minimize": window.miniaturize(nil)
    case "full": window.toggleFullScreen(nil)
    case "front": app.activate(ignoringOtherApps: true); window.makeKeyAndOrderFront(nil)
    case "level": window.level = NSWindow.Level(rawValue: Int(n[0]))
    case "hide": window.orderOut(nil)
    case "show": window.orderFrontRegardless()
    case "close": window.close()
    case "quit": exit(0)
    default: break
    }
    report(window)
}
// It goes when its runner does.
DispatchQueue.global().async {
    while let line = readLine() { DispatchQueue.main.async { command(line) } }
    exit(0)
}
DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { report(window) }
app.run()
