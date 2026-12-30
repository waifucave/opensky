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
let mode = type("CGVirtualDisplayMode").perform(NSSelectorFromString("alloc")).takeUnretainedValue() as AnyObject
let start = NSSelectorFromString("initWithWidth:height:refreshRate:")
let make = unsafeBitCast(class_getMethodImplementation(object_getClass(mode), start)!, to: Made.self)
let made = make(mode, start, 1280, 800, 60)!.takeUnretainedValue()
let settings = type("CGVirtualDisplaySettings").init()
settings.setValue(1, forKey: "hiDPI")
settings.setValue([made], forKey: "modes")
_ = display.perform(NSSelectorFromString("applySettings:"), with: settings)
let id = (display.value(forKey: "displayID") as! NSNumber).uint32Value
var last = ""
Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { _ in
    let frame = CGDisplayBounds(id), mode = CGDisplayCopyDisplayMode(id)
    let now = "{\"id\":\(id),\"x\":\(Int(frame.minX)),\"y\":\(Int(frame.minY)),\"width\":\(Int(frame.width)),\"height\":\(Int(frame.height)),\"scale\":\(Double(mode?.pixelWidth ?? 0) / Double(max(mode?.width ?? 1, 1)))}"
    if now != last { last = now; print(now) }
}
DispatchQueue.global().async { while readLine() != nil {}; exit(0) }
RunLoop.main.run()
