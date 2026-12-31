// What the program of macOS's alerts and permission questions shows now, read without the helper: one JSON line with, for each window, its texts, its buttons' middles, its frame, and the frames the window list has for that program.
// `seen aside` first moves the crash alerts to the left, off a question under them.
import AppKit
func of(_ element: AXUIElement, _ name: String) -> AnyObject? { var value: CFTypeRef?; AXUIElementCopyAttributeValue(element, name as CFString, &value); return value }
var windows: [[String: Any]] = []
for app in NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.UserNotificationCenter") {
    for window in of(AXUIElementCreateApplication(app.processIdentifier), "AXWindows") as? [AXUIElement] ?? [] {
        var texts: [String] = [], buttons: [String: [Double]] = [:]
        for part in of(window, "AXChildren") as? [AXUIElement] ?? [] {
            if of(part, "AXRole") as? String == "AXStaticText" { texts.append(of(part, "AXValue") as? String ?? "") }
            guard of(part, "AXRole") as? String == "AXButton", let at = of(part, "AXPosition"), let size = of(part, "AXSize") else { continue }
            var point = CGPoint.zero, box = CGSize.zero
            AXValueGetValue(at as! AXValue, .cgPoint, &point)
            AXValueGetValue(size as! AXValue, .cgSize, &box)
            buttons[of(part, "AXTitle") as? String ?? ""] = [point.x + box.width / 2, point.y + box.height / 2]
        }
        if CommandLine.arguments.contains("aside"), buttons["Ignore"] != nil {
            var to = CGPoint(x: 30, y: 330)
            AXUIElementSetAttributeValue(window, "AXPosition" as CFString, AXValueCreate(.cgPoint, &to)!)
        }
        var point = CGPoint.zero, box = CGSize.zero
        if let at = of(window, "AXPosition"), let size = of(window, "AXSize") { AXValueGetValue(at as! AXValue, .cgPoint, &point); AXValueGetValue(size as! AXValue, .cgSize, &box) }
        let shown = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []).filter { $0["kCGWindowOwnerPID"] as? pid_t == app.processIdentifier }.compactMap { $0["kCGWindowBounds"] as? [String: Double] }
        windows.append(["texts": texts, "buttons": buttons, "frame": [point.x, point.y, box.width, box.height], "shown": shown.map { [$0["X"]!, $0["Y"]!, $0["Width"]!, $0["Height"]!] }])
    }
}
print(String(data: try! JSONSerialization.data(withJSONObject: windows), encoding: .utf8)!)
