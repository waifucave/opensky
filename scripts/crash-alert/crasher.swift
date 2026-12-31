// The app of scripts/crash-alert/run.mjs: a window, and after three seconds what it is told: crash, or contacts (a real permission question of macOS).
import AppKit
import Contacts
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect: NSRect(x: 60, y: 420, width: 240, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Crasher"
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
let what = CommandLine.arguments.last ?? ""
DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
    switch what {
    case "crash": abort()
    case "contacts": CNContactStore().requestAccess(for: .contacts) { _, _ in }
    default: break
    }
}
app.run()
