// Pure checks. Compile alongside Foreground.swift and Freefall/{Keys,InputTap}.swift.
// No live event taps, permission requests, window access or generated input.
import CoreGraphics
import Foundation

@main
enum ForegroundTests {
    static func main() throws {
        var arbiter = InputArbiter()
        let kinds: [ObservedInput.Kind] = [.keyDown, .flagsChanged, .mouseDown, .mouseMove, .mouseDrag, .scroll]
        for kind in kinds {
            let user = ObservedInput(kind: kind, isOurs: false)
            let agent = ObservedInput(kind: kind, isOurs: true)
            precondition(arbiter.observe(user, agentBusy: true) == .interrupt)
            precondition(arbiter.observe(agent, agentBusy: true) == .ignore)
            precondition(arbiter.observe(user, agentBusy: false) == .ignore)
        }
        for kind in [ObservedInput.Kind.keyUp, .mouseUp] {
            precondition(arbiter.observe(.init(kind: kind, isOurs: false), agentBusy: true) == .ignore)
        }
        let redo = try ForegroundInput.shortcut("cmd+shift+z")
        precondition(redo.0 == 6 && redo.1 == [.maskCommand, .maskShift])
        precondition((try? ForegroundInput.shortcut("cmd+q")) == nil)
        precondition((try? ForegroundInput.shortcut("cmd+space")) == nil)

        let opened: [String: Any] = [
            kCGSessionLoginDoneKey: true, kCGSessionOnConsoleKey: true,
            kCGSessionUserIDKey: NSNumber(value: 501)
        ]
        precondition(ForegroundSafety.unlocked(opened, user: 501, displayAwake: true))
        precondition(!ForegroundSafety.unlocked(opened, user: 502, displayAwake: true))
        precondition(!ForegroundSafety.unlocked(opened, user: 501, displayAwake: false))
        precondition(!ForegroundSafety.unlocked(nil, user: 501, displayAwake: true))
        for key in [kCGSessionLoginDoneKey, kCGSessionOnConsoleKey, "CGSSessionScreenIsLocked"] {
            var session = opened
            session[key] = key == "CGSSessionScreenIsLocked"
            precondition(!ForegroundSafety.unlocked(session, user: 501, displayAwake: true))
        }
        precondition(CGEventType(rawValue: UInt32.max) != nil)
        precondition(!ForegroundSafety.canPrepare(idle: 0.99, afterIdle: false))
        precondition(ForegroundSafety.canPrepare(idle: 1, afterIdle: false))
        // The user may act during re-inspection, before the next listener starts.
        precondition(!ForegroundSafety.canPrepare(idle: 2, afterIdle: true))
        precondition(ForegroundSafety.canPrepare(idle: 30, afterIdle: true))
        precondition(ForegroundSafety.canResume(idle: 30, unlocked: true, held: false))
        precondition(!ForegroundSafety.canResume(idle: 29.99, unlocked: true, held: false))
        precondition(!ForegroundSafety.canResume(idle: 32, unlocked: false, held: false))
        precondition(!ForegroundSafety.canResume(idle: 42, unlocked: true, held: true))
        precondition(!ForegroundSafety.canResume(idle: .infinity, unlocked: true, held: false))
        print("Foreground checks passed")
    }
}
