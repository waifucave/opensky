// A runner's two ordinary apps. The same program under two names.
import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let name = ProcessInfo.processInfo.processName
let left = name == "Maple" ? 70.0 : 490.0
let top = NSScreen.screens.first!.frame.maxY
let editor = NSTextView(frame: CGRect(x: 12, y: 8, width: 336, height: 66))
editor.isRichText = false
editor.isAutomaticTextReplacementEnabled = false
editor.isAutomaticSpellingCorrectionEnabled = false
editor.isContinuousSpellCheckingEnabled = false
func contents() -> [String: Any] {
    let range = editor.selectedRange()
    return ["value": editor.string, "selection": [range.location, range.length],
            "editing": window.firstResponder === editor]
}
func report(_ fields: [String: Any]) {
    var entry = fields
    entry["uptime"] = ProcessInfo.processInfo.systemUptime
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
        if event.type == .leftMouseUp { report(["up": true]) }
        if event.type == .keyDown {
            var sample = contents()
            sample["typed"] = Int(event.keyCode)
            sample["posted"] = event.timestamp
            report(sample)
        }
    }
}
let window = Stage(contentRect: CGRect(x: left, y: top - 430, width: 360, height: 260),
                   styleMask: [.titled, .miniaturizable, .resizable], backing: .buffered, defer: false)
window.title = name
final class Save: NSObject {
    @objc func pressed() { report(["saved": true]) }
}
let save = Save()
if name == "Fig" {
    window.contentView?.addSubview(editor)
} else {
    let button = NSButton(title: "Save", target: save, action: #selector(Save.pressed))
    button.frame = NSRect(x: 264, y: 24, width: 88, height: 34)
    window.contentView?.addSubview(button)
}
window.backgroundColor = NSColor(white: name == "Maple" ? 0.95 : 0.22, alpha: 1)
for note in [NSWindow.didResignKeyNotification, NSWindow.didBecomeKeyNotification] {
    NotificationCenter.default.addObserver(forName: note, object: window, queue: nil) { change in
        var sample = contents()
        sample["key"] = change.name == NSWindow.didBecomeKeyNotification
        sample["event"] = change.name.rawValue
        sample["active"] = app.isActive
        report(sample)
    }
}
window.makeKeyAndOrderFront(nil)
if name == "Fig" { window.makeFirstResponder(editor) }
app.activate(ignoringOtherApps: true)
let home = window.frame.origin
var previous = ""
Timer.scheduledTimer(withTimeInterval: 0.01, repeats: true) { _ in
    let current = "\(app.isActive) \(window.isKeyWindow) \(window.frame) \(window.isMiniaturized)"
    if current == previous { return }
    previous = current
    report(["key": window.isKeyWindow && app.isActive, "active": app.isActive, "left": window.frame.minX, "top": top - window.frame.maxY,
            "mini": window.isMiniaturized, "height": window.frame.height, "number": window.windowNumber])
}
DispatchQueue.global().async {
    while let line = readLine() {
        DispatchQueue.main.async {
            switch line {
            case "select", "caret", "keys":
                if line != "keys" {
                    editor.string = "left middle right"
                    editor.setSelectedRange(NSRange(location: 5, length: line == "select" ? 6 : 0))
                }
                var sample = contents()
                sample[line] = true
                sample["key"] = window.isKeyWindow && app.isActive
                report(sample)
            case "cover": window.setFrameOrigin(CGPoint(x: 70, y: home.y))
            case "home": window.setFrameOrigin(home)
            case "move": window.setFrameOrigin(CGPoint(x: home.x + 60, y: home.y - 36))
            case "mini": window.miniaturize(nil)
            case "menu":
                let menu = NSMenu()
                menu.minimumWidth = 210
                for title in ["New", "Open", "Close", "Save", "Duplicate", "Print", "Share"] {
                    menu.addItem(withTitle: title, action: nil, keyEquivalent: "")
                }
                let check = Timer(timeInterval: 0.05, repeats: true) { _ in
                    let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] ?? []
                    for item in windows where (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == getpid() {
                        guard let layer = item[kCGWindowLayer as String] as? Int, layer > 0,
                              let rect = item[kCGWindowBounds as String] as? NSDictionary,
                              let frame = CGRect(dictionaryRepresentation: rect as CFDictionary),
                              frame.contains(CGPoint(x: window.frame.midX + 6, y: top - window.frame.midY + 10)) else { continue }
                        let signs = windows.compactMap { row -> Int? in
                            guard let b = row[kCGWindowBounds as String] as? NSDictionary,
                                  let area = CGRect(dictionaryRepresentation: b as CFDictionary),
                                  area.width == 104, area.height == 104, area.intersects(frame) else { return nil }
                            return row[kCGWindowLayer as String] as? Int
                        }
                        report(["menu": layer, "signs": signs])
                    }
                }
                RunLoop.main.add(check, forMode: .eventTracking)
                RunLoop.main.add(Timer(timeInterval: 2, repeats: false) { _ in menu.cancelTracking() }, forMode: .eventTracking)
                menu.popUp(positioning: nil, at: NSPoint(x: 80, y: 205), in: window.contentView)
                check.invalidate()
                report(["closed": true])
            default: break
            }
        }
    }
    exit(0)
}
app.run()
