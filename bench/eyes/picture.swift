// How a window's picture can be had while the window is covered, minimised or hidden, and what each way says of its age. A runner only (bench/eyes.mjs).
//   picture <window number> <width> <height> <tries>      one JSON line a try and way: milliseconds, the colour in the middle, and for a stream every status it gave
import AppKit
import CoreMedia
import ScreenCaptureKit

guard ProcessInfo.processInfo.environment["GITHUB_ACTIONS"] == "true" else { exit(2) }
_ = NSApplication.shared
_ = CGMainDisplayID()
let args = CommandLine.arguments, id = CGWindowID(args[1])!, width = Int(args[2])!, height = Int(args[3])!, tries = Int(args[4])!
func now() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000 }
func say(_ row: [String: Any]) { print(String(data: try! JSONSerialization.data(withJSONObject: row), encoding: .utf8)!) }
func middle(_ image: CGImage) -> [Int] {
    var pixel = [UInt8](repeating: 0, count: 4)
    let context = CGContext(data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.draw(image, in: CGRect(x: -CGFloat(image.width) / 2, y: -CGFloat(image.height) * 0.25, width: CGFloat(image.width), height: CGFloat(image.height)))
    return pixel.prefix(3).map(Int.init)
}
func config() -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    config.width = width; config.height = height
    config.showsCursor = false; config.capturesAudio = false
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.ignoreShadowsSingleWindow = true
    config.minimumFrameInterval = CMTime(value: 1, timescale: 60)
    return config
}
final class Output: NSObject, SCStreamOutput {
    let lock = NSLock()
    var seen: [(at: Double, status: Int, shown: Double)] = []
    var image: CGImage?
    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        let at = now()
        let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first
        let status = (info?[.status] as? NSNumber)?.intValue ?? -1
        var made: CGImage?
        if status == 0, let buffer = CMSampleBufferGetImageBuffer(sample) {
            let picture = CIImage(cvPixelBuffer: buffer)
            made = CIContext().createCGImage(picture, from: picture.extent)
        }
        lock.lock(); defer { lock.unlock() }
        seen.append((at, status, (info?[.displayTime] as? NSNumber)?.doubleValue ?? 0))
        if let made { image = made }
    }
    func read<T>(_ body: (Output) -> T) -> T { lock.lock(); defer { lock.unlock() }; return body(self) }
}
final class Shot: @unchecked Sendable {
    private let lock = NSLock()
    private var made: (image: CGImage?, error: String?)?
    func set(_ image: CGImage?, _ error: String?) { lock.lock(); made = (image, error); lock.unlock() }
    private var now: (image: CGImage?, error: String?)? { lock.lock(); defer { lock.unlock() }; return made }
    var done: Bool { now != nil }
    var image: CGImage? { now?.image }
    var error: String? { now?.error }
}
func pause(_ ms: Double) async { try? await Task.sleep(nanoseconds: UInt64(ms * 1_000_000)) }
Task {
    for turn in 0..<tries {
        var start = now()
        guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false), let window = content.windows.first(where: { $0.windowID == id }) else {
            say(["way": "list", "turn": turn, "missing": true]); continue
        }
        let listed = now() - start
        say(["way": "list", "turn": turn, "ms": listed, "onScreen": window.isOnScreen, "frame": [window.frame.width, window.frame.height]])
        let filter = SCContentFilter(desktopIndependentWindow: window)
        start = now()
        // (One that never comes is left behind.)
        let shot = Shot()
        Task.detached { do { shot.set(try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config()), nil) } catch { shot.set(nil, error.localizedDescription) } }
        while !shot.done, now() - start < 2500 { await pause(1) }
        if let image = shot.image { say(["way": "shot", "turn": turn, "ms": now() - start, "middle": middle(image)]) } else { say(["way": "shot", "turn": turn, "error": shot.error ?? "no answer in 2.5 s"]) }
        let output = Output()
        start = now()
        let stream = SCStream(filter: filter, configuration: config(), delegate: nil)
        do {
            try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: DispatchQueue(label: "frames"))
            try await stream.startCapture()
        } catch { say(["way": "stream", "turn": turn, "error": error.localizedDescription]); continue }
        let started = now() - start
        while output.read({ $0.image == nil }), now() - start < 700 { await pause(1) }
        let first = output.read { one in one.seen.first { $0.status == 0 }.map { $0.at - start } }
        await pause(300)
        // A picture asked for of a stream that runs already: when does it say anything that is newer than the question?
        let asked = now()
        while output.read({ ($0.seen.last?.at ?? 0) < asked }), now() - asked < 400 { await pause(1) }
        let next = output.read { one in one.seen.first { $0.at >= asked } }
        say(["way": "stream", "turn": turn, "started": started, "ms": first ?? NSNull(), "middle": output.read { $0.image.map(middle) ?? [] }, "next": next.map { $0.at - asked } ?? NSNull(), "nextStatus": next?.status ?? NSNull(),
             "statuses": output.read { one in Dictionary(grouping: one.seen, by: { String($0.status) }).mapValues(\.count) }])
        try? await stream.stopCapture()
    }
    exit(0)
}
RunLoop.main.run()
