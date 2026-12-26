// The person at the mouse, for scripts/pill/run.mjs, and what the screen shows.
//   person click <x> <y> | move <x> <y> | windows <number>... | all | pixel <file> <x> <y> <points wide>
import AppKit

let a = CommandLine.arguments
func send(_ kind: CGEventType, _ at: CGPoint) {
    CGEvent(mouseEventSource: CGEventSource(stateID: .hidSystemState), mouseType: kind, mouseCursorPosition: at, mouseButton: .left)!.post(tap: .cghidEventTap)
    usleep(40_000)
}
switch a[1] {
case "click", "move":
    let at = CGPoint(x: Double(a[2])!, y: Double(a[3])!)
    send(.mouseMoved, CGPoint(x: at.x - 3, y: at.y))
    send(.mouseMoved, at)
    if a[1] == "click" { send(.leftMouseDown, at); send(.leftMouseUp, at) }
case "windows":
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    let mine = all.filter { a[2...].contains("\($0[kCGWindowNumber as String] as? Int ?? -1)") }.map { one -> [String: Any] in
        let box = CGRect(dictionaryRepresentation: one[kCGWindowBounds as String] as! CFDictionary)!
        return ["number": one[kCGWindowNumber as String]!, "layer": one[kCGWindowLayer as String]!, "alpha": one[kCGWindowAlpha as String]!, "x": box.minX, "y": box.minY, "width": box.width, "height": box.height]
    }
    print(String(data: try! JSONSerialization.data(withJSONObject: mine), encoding: .utf8)!)
case "all":
    for one in CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? [] {
        print(one[kCGWindowNumber as String]!, one[kCGWindowOwnerName as String] ?? "", "layer", one[kCGWindowLayer as String]!, "alpha", one[kCGWindowAlpha as String]!, "shown", one[kCGWindowIsOnscreen as String] ?? false, one[kCGWindowBounds as String] as! NSDictionary)
    }
case "pixel":
    let picture = NSBitmapImageRep(data: try! Data(contentsOf: URL(fileURLWithPath: a[2])))!
    let scale = Double(picture.pixelsWide) / Double(a[5])!
    let c = picture.colorAt(x: Int(Double(a[3])! * scale), y: Int(Double(a[4])! * scale))!.usingColorSpace(.sRGB)!
    print("[\(Int(c.redComponent * 255)),\(Int(c.greenComponent * 255)),\(Int(c.blueComponent * 255))]")
default: exit(2)
}
