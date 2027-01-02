// The person's window and the person's typing, for scripts/as-active/run.mjs. Argument 1 gets a line of JSON whenever something of it changes, looked at every
// 4 ms: which app is in front, whether this one is active and its window has the keys, how many letters came, where the pointer is, and whether the other window
// lies over this one. `<argument 1>.do` holds one command: "cover" and "beside" (where this window lies, in front and with the keys), "type" and "rest" (one letter
// every 40 ms to whatever has the keyboard, as a keyboard would), "over <window>", "click <x> <y>" (the person's own mouse, there).
import AppKit

guard ProcessInfo.processInfo.environment["GITHUB_ACTIONS"] == "true" else { exit(2) }
let file = CommandLine.arguments[1]
FileManager.default.createFile(atPath: file, contents: nil)
let out = FileHandle(forWritingAtPath: file)!
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect: NSRect(x: 560, y: 300, width: 460, height: 360), styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Person"
let box = NSTextField(frame: NSRect(x: 20, y: 20, width: 420, height: 320))
window.contentView?.addSubview(box)

var sent = 0, over = 0, typing = false, last = "", did = ""
let keys = CGEventSource(stateID: .privateState)
func letter() {
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: keys, virtualKey: 0, keyDown: down)
        event?.flags = []
        event?.post(tap: .cgSessionEventTap)
    }
    sent += 1
}
func lies() -> Bool {
    guard over != 0 else { return false }
    let order = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []).compactMap { $0[kCGWindowNumber as String] as? Int }
    guard let other = order.firstIndex(of: over), let own = order.firstIndex(of: window.windowNumber) else { return false }
    return other < own
}
func look() {
    let place = NSEvent.mouseLocation, front = NSWorkspace.shared.frontmostApplication
    let text = (box.currentEditor()?.string ?? box.stringValue)
    let now = "\"front\":\(front?.processIdentifier ?? 0),\"active\":\(app.isActive),\"key\":\(window.isKeyWindow),\"text\":\(text.count),\"plain\":\(text.allSatisfy { $0 == "a" }),\"pointer\":\"\(Int(place.x)),\(Int(place.y))\",\"above\":\(lies()),\"did\":\"\(did)\",\"sent\":\(sent)"
    if now != last {
        last = now
        out.write(Data("{\"t\":\(ProcessInfo.processInfo.systemUptime),\(now)}\n".utf8))
    }
}
func obey(_ line: String) {
    let words = line.split(separator: " ").map(String.init)
    switch words.first {
    case "cover", "beside":
        let top = NSScreen.screens[0].frame.height
        window.setFrameTopLeftPoint(NSPoint(x: words[0] == "cover" ? 60 : 560, y: top - 90))
        app.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        // Typing goes on behind the last letter, as it does for a person. (A field that is entered anew has all its text selected.)
        if box.currentEditor() == nil { window.makeFirstResponder(box) }
        box.currentEditor()?.selectedRange = NSRange(location: box.stringValue.utf16.count, length: 0)
    case "type": typing = true
    case "rest": typing = false
    case "over": over = Int(words[1])!
    case "click":
        let at = CGPoint(x: Double(words[1])!, y: Double(words[2])!), mouse = CGEventSource(stateID: .hidSystemState)
        for kind in [CGEventType.leftMouseDown, .leftMouseUp] { CGEvent(mouseEventSource: mouse, mouseType: kind, mouseCursorPosition: at, mouseButton: .left)?.post(tap: .cghidEventTap) }
    default: break
    }
    (did, last) = (line, "")
}
var beat = 0
Timer.scheduledTimer(withTimeInterval: 0.004, repeats: true) { _ in
    beat += 1
    if typing && beat % 10 == 0 { letter() }
    if let line = try? String(contentsOfFile: file + ".do", encoding: .utf8) {
        try? FileManager.default.removeItem(atPath: file + ".do")
        obey(line)
    }
    look()
}
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
app.run()
