// The person's window over there: it stays in front. It writes down whenever it loses the front or the keys, or gets text.
// It comes forward when `<argument 1>.front` appears.
import AppKit

let file = CommandLine.arguments[1]
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect: NSRect(x: 560, y: 300, width: 380, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Person"
let box = NSTextField(frame: NSRect(x: 20, y: 50, width: 340, height: 28))
window.contentView?.addSubview(box)
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
var last = ""
FileManager.default.createFile(atPath: file, contents: nil)
let out = FileHandle(forWritingAtPath: file)!
Timer.scheduledTimer(withTimeInterval: 0.005, repeats: true) { _ in
    let place = NSEvent.mouseLocation
    let now = "{\"pid\":\(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0),\"active\":\(app.isActive),\"key\":\(window.isKeyWindow),\"text\":\(box.stringValue.count),\"front\":\"\(NSWorkspace.shared.frontmostApplication?.localizedName ?? "")\",\"pointer\":\"\(Int(place.x)),\(Int(place.y))\"}"
    if now != last { last = now; out.write((now + "\n").data(using: .utf8)!) }
    if FileManager.default.fileExists(atPath: file + ".front") {
        try? FileManager.default.removeItem(atPath: file + ".front")
        app.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(box)
    }
}
app.run()
