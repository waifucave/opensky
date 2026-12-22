// The person's window on a Mac: a text box that must stay empty. What reaches it is written to argument 1; four times a second
// `<argument 1>.json` says which app is in front, whose windows are on the screen and where the pointer is. It comes to the front when `<argument 1>.front`
// appears, as if the person had clicked it, and quits the programs whose numbers stand in `<argument 1>.quit` the ordinary
// way: an app ended by a signal opens all its windows again the next time.
import AppKit

let file = CommandLine.arguments[1]
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect: NSRect(x: 500, y: 300, width: 420, height: 160), styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Person"
let box = NSTextField(frame: NSRect(x: 20, y: 60, width: 380, height: 28))
window.contentView?.addSubview(box)
window.makeKeyAndOrderFront(nil)
window.makeFirstResponder(box)
app.activate(ignoringOtherApps: true)
var last = "-"
func look() {
    if box.stringValue != last {
        last = box.stringValue
        try? last.write(toFile: file, atomically: true, encoding: .utf8)
    }
    let place = NSEvent.mouseLocation
    let front = NSWorkspace.shared.frontmostApplication
    let shown = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    let owners = Set(shown.compactMap { record -> String? in
        guard let pid = record[kCGWindowOwnerPID as String] as? pid_t, let size = record[kCGWindowBounds as String] as? [String: Double],
              size["Width"] ?? 0 > 60, size["Height"] ?? 0 > 60 else { return nil }
        return NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
    })
    let state: [String: String] = ["owners": owners.sorted().joined(separator: " "), "front": front?.localizedName ?? "", "frontId": front?.bundleIdentifier ?? "", "pointer": "\(Int(place.x)),\(Int(place.y))"]
    if let data = try? JSONSerialization.data(withJSONObject: state) { try? data.write(to: URL(fileURLWithPath: file + ".json"), options: .atomic) }
    if let numbers = try? String(contentsOfFile: file + ".quit", encoding: .utf8) {
        try? FileManager.default.removeItem(atPath: file + ".quit")
        for number in numbers.split(separator: " ") { NSRunningApplication(processIdentifier: Int32(number) ?? -1)?.terminate() }
    }
    if FileManager.default.fileExists(atPath: file + ".front") {
        try? FileManager.default.removeItem(atPath: file + ".front")
        app.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(box)
    }
}
look()
Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in look() }
app.run()
