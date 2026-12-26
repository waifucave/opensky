// A runner's two ordinary apps. The same program under two names.
import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let name = ProcessInfo.processInfo.processName
let left = name == "Maple" ? 70.0 : 490.0
let top = NSScreen.screens.first!.frame.maxY
func report(_ fields: [String: Any]) {
    var entry = fields
    entry["time"] = Date().timeIntervalSince1970
    entry["front"] = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
    let line = try! JSONSerialization.data(withJSONObject: entry)
    FileHandle.standardOutput.write(line + Data([10]))
}
final class Stage: NSWindow {
    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown {
            report(["press": [event.locationInWindow.x, frame.height - event.locationInWindow.y]])
            return
        }
        super.sendEvent(event)
    }
}
let window = Stage(contentRect: CGRect(x: left, y: top - 430, width: 360, height: 260),
                   styleMask: [.titled, .miniaturizable, .resizable], backing: .buffered, defer: false)
window.title = name
window.backgroundColor = NSColor(white: name == "Maple" ? 0.95 : 0.22, alpha: 1)
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
let home = window.frame.origin
var previous = ""
Timer.scheduledTimer(withTimeInterval: 0.01, repeats: true) { _ in
    let current = "\(app.isActive) \(window.isKeyWindow) \(window.frame) \(window.isMiniaturized)"
    if current == previous { return }
    previous = current
    report(["key": window.isKeyWindow && app.isActive, "active": app.isActive, "left": window.frame.minX, "top": top - window.frame.maxY,
            "mini": window.isMiniaturized, "number": window.windowNumber])
}
DispatchQueue.global().async {
    while let line = readLine() {
        DispatchQueue.main.async {
            switch line {
            case "cover": window.setFrameOrigin(CGPoint(x: 70, y: home.y))
            case "home": window.setFrameOrigin(home)
            case "move": window.setFrameOrigin(CGPoint(x: home.x + 60, y: home.y - 36))
            case "mini": window.miniaturize(nil)
            default: break
            }
        }
    }
    exit(0)
}
app.run()
