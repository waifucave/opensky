// The app bench/eyes.mjs looks at, on a runner only. Opened by the driver it takes its plan from eyes.json beside its bundle and writes when things were there to
// eyes.jsonl; started by the bench with "stdin" it takes commands, one a line, and answers each with one line.
import AppKit
import WebKit

setvbuf(stdout, nil, _IOLBF, 0)
let piped = CommandLine.arguments.contains("stdin")
let cover = CommandLine.arguments.contains("cover")
let folder = Bundle.main.bundleURL.deletingLastPathComponent()
let plan = piped ? [:] : ((try? JSONSerialization.jsonObject(with: Data(contentsOf: folder.appendingPathComponent("eyes.json")))) as? [String: Any] ?? [:])
func ms(_ key: String) -> Double { (plan[key] as? NSNumber)?.doubleValue ?? 0 }
func say(_ row: [String: Any]) {
    var row = row
    row["at"] = Date().timeIntervalSince1970 * 1000
    let line = String(data: try! JSONSerialization.data(withJSONObject: row), encoding: .utf8)! + "\n"
    if piped { print(line, terminator: ""); return }
    let file = folder.appendingPathComponent("eyes.jsonl")
    if !FileManager.default.fileExists(atPath: file.path) { FileManager.default.createFile(atPath: file.path, contents: nil) }
    guard let handle = try? FileHandle(forWritingTo: file) else { return }
    handle.seekToEndOfFile()
    handle.write(line.data(using: .utf8)!)
    handle.closeFile()
}
func after(_ ms: Double, _ act: @escaping () -> Void) {
    let timer = Timer(timeInterval: max(ms, 1) / 1000, repeats: false) { _ in act() }
    RunLoop.main.add(timer, forMode: .common)
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)

final class Ground: NSView {
    var color = NSColor.systemBlue
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) { color.setFill(); bounds.fill() }
}

/// A text area as an editor that draws itself has it: its value can be read and not written, and only a paste gets in.
final class Drawn: NSView {
    var words = ""
    override var acceptsFirstResponder: Bool { true }
    override func draw(_ dirtyRect: NSRect) { NSColor.white.setFill(); bounds.fill(); (words as NSString).draw(at: .zero, withAttributes: nil) }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .textArea }
    override func accessibilityValue() -> Any? { words }
    override func isAccessibilityFocused() -> Bool { window?.firstResponder === self }
    @objc func paste(_ sender: Any?) { words += NSPasteboard.general.string(forType: .string) ?? ""; needsDisplay = true }
}

final class Named: NSView {
    override func draw(_ dirtyRect: NSRect) { NSColor.darkGray.setFill(); bounds.fill() }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .image }
    override func accessibilityLabel() -> String? { "Loading the document" }
}

final class Menus: NSObject, NSMenuDelegate {
    var delay = 0.0
    func menuNeedsUpdate(_ menu: NSMenu) { if delay > 0 { usleep(useconds_t(delay * 1000)) } }
    func menuWillOpen(_ menu: NSMenu) { say(["menu": "opens"]) }
    func menuDidClose(_ menu: NSMenu) { say(["menu": "closed"]) }
}
let menus = Menus()
menus.delay = ms("menuDelay")
let bar = NSMenu()
for (title, items) in [("Eyes", ["About Eyes", "Quit Eyes"]), ("File", ["New", "Open", "Close"]), ("Edit", ["Copy", "Paste"])] {
    let holder = NSMenuItem(title: title, action: nil, keyEquivalent: ""), menu = NSMenu(title: title)
    for item in items {
        let paste = item == "Paste"
        menu.addItem(NSMenuItem(title: item, action: paste ? #selector(NSText.paste(_:)) : #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: paste ? "v" : ""))
    }
    if title == "File" { menu.delegate = menus }
    holder.submenu = menu
    bar.addItem(holder)
}
app.mainMenu = bar

func make(_ title: String, _ frame: NSRect) -> NSWindow {
    let window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = title
    window.isReleasedWhenClosed = false
    return window
}

final class Page: NSObject, WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { if webView.url?.scheme == "file" { say(["ready": "page"]) } }
}
let page = Page()
var window: NSWindow!
let ground = Ground(frame: NSRect(x: 0, y: 0, width: 640, height: 420))
let plain = NSTextView(frame: NSRect(x: 0, y: 0, width: 280, height: 120)), line = NSTextField(frame: NSRect(x: 330, y: 20, width: 280, height: 24)), drawn = Drawn(frame: NSRect(x: 330, y: 60, width: 280, height: 80))

func open() {
    window = make(cover ? "Cover" : "Eyes", cover ? NSRect(x: 100, y: 100, width: 760, height: 560) : NSRect(x: 160, y: 160, width: 640, height: 420))
    if plan["web"] as? Bool == true {
        let web = WKWebView(frame: ground.bounds)
        web.navigationDelegate = page
        let holder = NSView(frame: ground.bounds)
        window.contentView = holder
        let show = { holder.addSubview(web); web.loadFileURL(folder.appendingPathComponent("page.html"), allowingReadAccessTo: folder) }
        if ms("loading") > 0 { after(ms("loading"), show) } else { show() }
    } else {
        window.contentView = ground
        if cover { ground.color = .systemPink }
        if !cover {
            plain.isRichText = false
            let scroll = NSScrollView(frame: NSRect(x: 20, y: 20, width: 290, height: 120))
            scroll.documentView = plain
            for view in [scroll, line, drawn] as [NSView] { ground.addSubview(view) }
        }
        if ms("loading") > 0 {
            // A bar, or a word, in turn: the two signs the whole list knows.
            let spinner: NSView
            if plan["word"] as? Bool == true { spinner = Named(frame: NSRect(x: 300, y: 200, width: 160, height: 20)) } else {
                let bar = NSProgressIndicator(frame: NSRect(x: 300, y: 200, width: 160, height: 20))
                bar.style = .bar
                bar.isIndeterminate = false
                bar.doubleValue = 40
                spinner = bar
            }
            ground.addSubview(spinner)
            after(ms("loading")) { spinner.removeFromSuperview(); say(["ready": "content"]) }
        }
    }
    if cover { app.activate(ignoringOtherApps: true) }
    window.makeKeyAndOrderFront(nil)
    window.orderFrontRegardless()
    if plan["web"] as? Bool != true && ms("loading") <= 0 { say(["ready": "window", "window": window.windowNumber]) }
}

func command(_ text: String) {
    let part = text.split(separator: " ", maxSplits: 1).map(String.init), rest = part.count > 1 ? part[1] : ""
    var more: [String: Any] = [:]
    switch part.first {
    case "paint":
        let n = rest.split(separator: ",").compactMap { Double($0) }
        ground.color = NSColor(srgbRed: n[0] / 255, green: n[1] / 255, blue: n[2] / 255, alpha: 1)
        ground.needsDisplay = true
        ground.displayIfNeeded()
        CATransaction.flush()
    case "minimize": window.miniaturize(nil)
    case "restore": window.deminiaturize(nil)
    case "hide": app.hide(nil)
    case "unhide": app.unhideWithoutActivation()
    case "front": app.activate(ignoringOtherApps: true); window.makeKeyAndOrderFront(nil)
    case "focus":
        let view: NSView = rest == "line" ? line : rest == "drawn" ? drawn : plain
        plain.string = ""; line.stringValue = ""; drawn.words = ""
        window.makeFirstResponder(view)
    case "wide": window.setFrame(NSScreen.screens[0].visibleFrame, display: true)
    case "half": window.setFrame(NSRect(x: 60, y: 60, width: 360, height: 640), display: true)
    case "small": window.setFrame(NSRect(x: 100, y: 100, width: 760, height: 588), display: true)
    case "full": window.toggleFullScreen(nil)
    case "menuDelay": menus.delay = Double(rest) ?? 0
    case "copy": // What a person copied: formatted text.
        let board = NSPasteboard.general, words = NSAttributedString(string: rest, attributes: [.font: NSFont.boldSystemFont(ofSize: 20)])
        board.clearContents()
        board.writeObjects([words])
    default: break
    }
    more["window"] = window.windowNumber
    more["frame"] = [window.frame.width, window.frame.height]
    more["board"] = NSPasteboard.general.changeCount
    more["fields"] = ["plain": plain.string, "line": line.stringValue, "drawn": drawn.words]
    more["active"] = app.isActive
    more["visible"] = window.occlusionState.contains(.visible)
    more["minimized"] = window.isMiniaturized
    more["did"] = part.first ?? ""
    say(more)
}
NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: nil) { _ in say(["front": true]) }
after(ms("window")) { open() }
if piped {
    DispatchQueue.global().async {
        while let line = readLine() { DispatchQueue.main.async { command(line) } }
        exit(0)
    }
}
app.run()
