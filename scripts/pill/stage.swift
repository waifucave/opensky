// What lies under the pill: a window over the upper part of the screen that writes down each press it gets, and whenever it loses the front or the keys.
// `<file>.full` puts it in full screen and back.
import AppKit

let file = CommandLine.arguments[1]
let app = NSApplication.shared
app.setActivationPolicy(.regular)
final class Ground: NSView {
    var presses = 0
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func draw(_ dirtyRect: NSRect) { NSColor(white: 0.93, alpha: 1).setFill(); bounds.fill() }
    override func mouseDown(with event: NSEvent) { presses += 1 }
}
let frame = NSScreen.main!.visibleFrame
let window = NSWindow(contentRect: NSRect(x: frame.minX, y: frame.midY, width: frame.width, height: frame.height / 2 - 28), styleMask: [.titled, .resizable], backing: .buffered, defer: false)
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
    let now = "{\"active\":\(app.isActive),\"key\":\(window.isKeyWindow),\"presses\":\(ground.presses),\"full\":\(window.styleMask.contains(.fullScreen))}"
    if now != last { last = now; out.write((now + "\n").data(using: .utf8)!) }
    if FileManager.default.fileExists(atPath: file + ".full") {
        try? FileManager.default.removeItem(atPath: file + ".full")
        window.toggleFullScreen(nil)
    }
}
app.run()
