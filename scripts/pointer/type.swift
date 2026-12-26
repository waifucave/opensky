// Untargeted keystrokes, like the person's keyboard. No app or window ID
// is given to the events. Both runner windows record what they receive.
import CoreGraphics
import Foundation

guard ProcessInfo.processInfo.environment["GITHUB_ACTIONS"] == "true",
      ProcessInfo.processInfo.environment["RUNNER_ENVIRONMENT"] == "github-hosted" else { exit(2) }
let source = CGEventSource(stateID: .hidSystemState)
let codes: [Character: CGKeyCode] = ["a": 0, "s": 1, "d": 2, "f": 3, "j": 38, "k": 40, "l": 37]
for letter in CommandLine.arguments[1] {
    let code = codes[letter]!
    let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true)!
    down.flags = []
    let time = ProcessInfo.processInfo.systemUptime
    down.post(tap: .cghidEventTap)
    usleep(11_000)
    CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)!.post(tap: .cghidEventTap)
    FileHandle.standardOutput.write(Data("\(time)\n".utf8))
    usleep(48_000)
}
