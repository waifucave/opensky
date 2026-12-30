// A second display at two pixels a point, for a runner whose own has one: macOS's virtual display, which stays while this program runs. It says where it is.
import AppKit

setvbuf(stdout, nil, _IOLBF, 0)
typealias Made = @convention(c) (AnyObject, Selector, UInt32, UInt32, Double) -> Unmanaged<AnyObject>?
func type(_ name: String) -> NSObject.Type { guard let one = NSClassFromString(name) as? NSObject.Type else { print("{\"error\":\"no \(name)\"}"); exit(1) }; return one }
let about = type("CGVirtualDisplayDescriptor").init()
about.setValue(DispatchQueue.main, forKey: "queue")
about.setValue("Sharp", forKey: "name")
for (key, value) in ["maxPixelsWide": 2560, "maxPixelsHigh": 1600, "productID": 0x1234, "vendorID": 0x3456, "serialNum": 1] { about.setValue(value, forKey: key) }
about.setValue(NSValue(size: NSSize(width: 300, height: 190)), forKey: "sizeInMillimeters")
let display = (type("CGVirtualDisplay").perform(NSSelectorFromString("alloc")).takeUnretainedValue() as AnyObject)
    .perform(NSSelectorFromString("initWithDescriptor:"), with: about).takeUnretainedValue() as! NSObject
func mode(_ width: UInt32, _ height: UInt32) -> AnyObject {
    let empty = type("CGVirtualDisplayMode").perform(NSSelectorFromString("alloc")).takeUnretainedValue() as AnyObject
    let start = NSSelectorFromString("initWithWidth:height:refreshRate:")
    return unsafeBitCast(class_getMethodImplementation(object_getClass(empty), start)!, to: Made.self)(empty, start, width, height, 60)!.takeUnretainedValue()
}
let settings = type("CGVirtualDisplaySettings").init()
settings.setValue(1, forKey: "hiDPI")
settings.setValue([mode(2560, 1600), mode(1280, 800)], forKey: "modes")
_ = display.perform(NSSelectorFromString("applySettings:"), with: settings)
_ = NSApplication.shared // It keeps the list of screens up to date.
let id = (display.value(forKey: "displayID") as! NSNumber).uint32Value
var last = ""
var tries = 0
/// Some versions of macOS begin with one pixel a point there.
func sharpen() {
    let all = CGDisplayCopyAllDisplayModes(id, [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary) as? [CGDisplayMode] ?? []
    tries += 1
    if tries == 10 { fputs("display: its modes \(all.map { "\($0.width)x\($0.height) of \($0.pixelWidth)x\($0.pixelHeight)" })\n", stderr) }
    guard let sharp = all.filter({ $0.pixelWidth == 2 * $0.width }).max(by: { $0.width < $1.width }) else { return }
    CGDisplaySetDisplayMode(id, sharp, nil)
}
Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { _ in
    let frame = CGDisplayBounds(id), mode = CGDisplayCopyDisplayMode(id)
    let screen = NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id }
    let scale = mode.map { Double($0.pixelWidth) / Double(max($0.width, 1)) } ?? Double(screen?.backingScaleFactor ?? 0)
    if scale != 2, tries < 30 { sharpen() }
    let now = "{\"id\":\(id),\"x\":\(Int(frame.minX)),\"y\":\(Int(frame.minY)),\"width\":\(Int(frame.width)),\"height\":\(Int(frame.height)),\"scale\":\(scale),\"mode\":\(mode != nil)}"
    if now != last { last = now; print(now) }
}
DispatchQueue.global().async { while readLine() != nil {}; exit(0) }
RunLoop.main.run()
