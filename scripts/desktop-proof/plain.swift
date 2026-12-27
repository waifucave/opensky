// An ordinary Mac program without a bundle, so without a bundle id: a text field, a password field and a button that
// opens a second window. It comes to the front when `<argument 1>.front` appears and writes its text field to argument 1.
import AppKit

let file = CommandLine.arguments[1]
let app = NSApplication.shared
app.setActivationPolicy(.regular)

final class Actions: NSObject {
    var opened: [NSWindow] = []
    @objc func openAnother() {
        let next = NSWindow(contentRect: NSRect(x: 160, y: 240, width: 360, height: 120), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        next.title = "Second window"
        next.isReleasedWhenClosed = false
        let words = NSTextField(labelWithString: "Text of the second window")
        words.frame = NSRect(x: 20, y: 50, width: 300, height: 22)
        next.contentView?.addSubview(words)
        next.makeKeyAndOrderFront(nil)
        opened.append(next)
    }
}
let actions = Actions()
let window = NSWindow(contentRect: NSRect(x: 120, y: 420, width: 420, height: 180), styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Plain"
let name = NSTextField(frame: NSRect(x: 20, y: 120, width: 380, height: 28))
name.setAccessibilityLabel("Name")
let secret = NSSecureTextField(frame: NSRect(x: 20, y: 76, width: 380, height: 28))
secret.setAccessibilityLabel("Secret")
secret.stringValue = "dummy123"
let button = NSButton(title: "Open another", target: actions, action: #selector(Actions.openAnother))
button.frame = NSRect(x: 16, y: 20, width: 160, height: 32)
[name, secret, button].forEach { window.contentView?.addSubview($0) }
window.makeKeyAndOrderFront(nil)
window.makeFirstResponder(name)
var last = "-"
Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
    if name.stringValue != last { last = name.stringValue; try? last.write(toFile: file, atomically: true, encoding: .utf8) }
    guard FileManager.default.fileExists(atPath: file + ".front") else { return }
    try? FileManager.default.removeItem(atPath: file + ".front")
    app.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(name)
}
app.run()
