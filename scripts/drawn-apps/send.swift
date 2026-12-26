// Sends one click to a program, put together one way at a time, for scripts/drawn-apps/run.mjs.
//   send <pid> <window> <x> <y> <window x> <window y> <way,way,…>
//     as-now       the click as the driver has sent it: down, up, addressed to the window
//     move         a mouse move before it
//     inside       the place inside the window as well as on the screen
//     count        said to be the first click of a row
//     held         50 ms between down and up
//     key          the program is told its window has the keys, and told off again afterwards; nothing comes forward
import AppKit

let a = CommandLine.arguments
let pid = pid_t(a[1])!, wid = Int64(a[2])!, point = CGPoint(x: Double(a[3])!, y: Double(a[4])!), inside = CGPoint(x: Double(a[5])!, y: Double(a[6])!)
let ways = Set(a[7].split(separator: ",").map(String.init))
let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)
typealias SetLocation = @convention(c) (CGEvent, CGPoint) -> Void
let setLocation = dlsym(sky, "CGEventSetWindowLocation").map { unsafeBitCast($0, to: SetLocation.self) }

func post(_ kind: CGEventType) {
    let event = CGEvent(mouseEventSource: CGEventSource(stateID: .hidSystemState), mouseType: kind, mouseCursorPosition: point, mouseButton: .left)!
    event.location = point
    event.setIntegerValueField(CGEventField(rawValue: 51)!, value: wid)
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: wid)
    event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: wid)
    if ways.contains("inside") {
        guard let setLocation else { print("no CGEventSetWindowLocation"); exit(3) }
        setLocation(event, inside)
    }
    if ways.contains("count"), kind != .mouseMoved { event.setIntegerValueField(.mouseEventClickState, value: 1) }
    event.postToPid(pid)
}

/// The record macOS sends a program when one of its windows gets or loses the keys.
func keys(_ on: Bool) {
    typealias Get = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Int32
    typealias Post = @convention(c) (UnsafeMutableRawPointer, UnsafeMutableRawPointer) -> Int32
    guard let get = dlsym(dlopen(nil, RTLD_NOW), "GetProcessForPID").map({ unsafeBitCast($0, to: Get.self) }),
          let send = dlsym(sky, "SLPSPostEventRecordTo").map({ unsafeBitCast($0, to: Post.self) }) else { print("no key record"); exit(3) }
    var psn = [UInt32](repeating: 0, count: 2)
    _ = get(pid, &psn)
    var bytes = [UInt8](repeating: 0, count: 0xf8)
    bytes[0x04] = 0xf8; bytes[0x08] = 0x0d; bytes[0x8a] = on ? 1 : 2
    withUnsafeBytes(of: UInt32(wid)) { for (i, byte) in $0.enumerated() { bytes[0x3c + i] = byte } }
    let status = send(&psn, &bytes)
    if status != 0 { print("key record: \(status)") }
}

if ways.contains("key") { keys(true); usleep(60_000) }
if ways.contains("move") { post(.mouseMoved); usleep(30_000) }
post(.leftMouseDown)
if ways.contains("held") { usleep(50_000) }
post(.leftMouseUp)
if ways.contains("key") { usleep(120_000); keys(false) }
usleep(50_000)
