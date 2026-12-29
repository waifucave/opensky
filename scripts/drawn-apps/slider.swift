// An app with a slider from 0 to 100, one with five steps, and what the first one's action last heard.
import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect: NSRect(x: 120, y: 120, width: 380, height: 160), styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Sliders"
final class Heard: NSObject {
    let words = NSTextField(labelWithString: "heard nothing")
    @objc func moved(_ slider: NSSlider) { words.stringValue = "heard \(Int(slider.doubleValue))" }
}
let heard = Heard()
let volume = NSSlider(value: 20, minValue: 0, maxValue: 100, target: heard, action: #selector(Heard.moved(_:)))
volume.frame = NSRect(x: 20, y: 110, width: 340, height: 24)
volume.setAccessibilityLabel("Volume")
let steps = NSSlider(value: 0, minValue: 0, maxValue: 100, target: nil, action: nil)
steps.numberOfTickMarks = 5
steps.allowsTickMarkValuesOnly = true
steps.frame = NSRect(x: 20, y: 60, width: 340, height: 28)
steps.setAccessibilityLabel("Steps")
heard.words.frame = NSRect(x: 20, y: 20, width: 340, height: 20)
for view in [volume, steps, heard.words] as [NSView] { window.contentView?.addSubview(view) }
window.makeKeyAndOrderFront(nil)
app.run()
