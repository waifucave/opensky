// What lies under the pill: a window over the upper part of the screen that writes down each press it gets, and whenever it loses the front or the keys.
// `<file>.full` puts it in full screen and back.
import AppKit

let file = CommandLine.arguments[1]
let app = NSApplication.shared
app.setActivationPolicy(.regular)
/// Every press on it counts, on its title bar too: that is what lies under the pill.
final class Stage: NSWindow {
    var presses = 0
    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown { presses += 1 }
        super.sendEvent(event)
    }
}
final class Ground: NSView {
    override func draw(_ dirtyRect: NSRect) { NSColor(white: 0.93, alpha: 1).setFill(); bounds.fill() }
}
let frame = NSScreen.main!.visibleFrame
let window = Stage(contentRect: NSRect(x: frame.minX, y: frame.midY, width: frame.width, height: frame.height / 2 - 28), styleMask: [.titled, .resizable], backing: .buffered, defer: false)
window.title = "Stage"
window.collectionBehavior = [.fullScreenPrimary]
let ground = Ground()
window.contentView = ground
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
var last = ""
FileManager.default.createFile(atPath: file, contents: nil)
let out = FileHandle(forWritingAtPath: file)!
Timer.scheduledTimer(withTimeInterval: 0.01, repeats: true) { _ in
    let now = "{\"active\":\(app.isActive),\"key\":\(window.isKeyWindow),\"presses\":\(window.presses),\"full\":\(window.styleMask.contains(.fullScreen))}"
    if now != last { last = now; out.write((now + "\n").data(using: .utf8)!) }
    if FileManager.default.fileExists(atPath: file + ".full") {
        try? FileManager.default.removeItem(atPath: file + ".full")
        window.toggleFullScreen(nil)
    }
}
app.run()
