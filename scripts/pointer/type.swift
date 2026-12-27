// Untargeted keystrokes, like the person's keyboard. No app or window ID
// is given to the events. Both runner windows record what they receive.
import CoreGraphics
import Foundation

guard ProcessInfo.processInfo.environment["GITHUB_ACTIONS"] == "true",
      ProcessInfo.processInfo.environment["RUNNER_ENVIRONMENT"] == "github-hosted" else { exit(2) }
let source = CGEventSource(stateID: .hidSystemState)
let keyCodes: [CGKeyCode] = [0,11,8,2,14,3,5,4,34,38,40,37,46,45,31,35,12,15,1,17,32,9,13,7,16,6,49,43,47]
let codes = Dictionary(uniqueKeysWithValues: zip(Array("abcdefghijklmnopqrstuvwxyz ,."), keyCodes))
let prose = CommandLine.arguments.dropFirst(2).first == "prose"
// Runs of letters, gaps between words and a longer pause between thoughts.
// The report uses the actual times of both halves of each keystroke.
let rhythm: [UInt32] = [95, 155, 110, 82, 130, 176, 89, 205, 121, 102, 235, 149, 98]
let spaces: [UInt32] = [162, 225, 107, 482, 172, 142, 310, 184, 555, 240]
var word = 0
for (i, letter) in CommandLine.arguments[1].enumerated() {
    let code = codes[letter]!
    let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true)!
    down.flags = []
    let time = ProcessInfo.processInfo.systemUptime
    down.post(tap: .cghidEventTap)
    usleep(prose ? UInt32(34 + (i*13)%31) * 1000 : 11_000)
    CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)!.post(tap: .cghidEventTap)
    let up = ProcessInfo.processInfo.systemUptime
    FileHandle.standardOutput.write(Data("\(time) \(up)\n".utf8))
    if prose {
        var ms = rhythm[i % rhythm.count]
        if letter == " " { ms = spaces[word % spaces.count]; word += 1 }
        if letter == "," { ms = 640 }
        if letter == "." { ms = 1120 }
        let left = time + Double(ms)/1000 - ProcessInfo.processInfo.systemUptime
        if left > 0 { usleep(UInt32(left * 1_000_000)) }
    } else { usleep(48_000) }
}
