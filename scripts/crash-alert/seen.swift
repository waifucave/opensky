// What the program of macOS's alerts and permission questions shows now, read without the helper: one JSON line with, for each window, its texts and its buttons' middles.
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
        windows.append(["texts": texts, "buttons": buttons])
    }
}
print(String(data: try! JSONSerialization.data(withJSONObject: windows), encoding: .utf8)!)
