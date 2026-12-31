// The app of scripts/crash-alert/run.mjs: a window, and what it is told to do. crash | contacts | documents | alert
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
    case "documents": DispatchQueue.global().async { _ = try? FileManager.default.contentsOfDirectory(atPath: NSHomeDirectory() + "/Documents") }
    case "contacts": CNContactStore().requestAccess(for: .contacts) { _, _ in }
    default: break
    }
}
app.run()
