import AppKit
import ApplicationServices
import Carbon.HIToolbox

// A typed privacy result is distinct from stale targets, connection loss
// and an ordinary user interruption. Never attach field values to it.
enum ProtectedDesktopStep: Error { case privateInput }

enum ForegroundError: LocalizedError {
    case permission, changed, interrupted, expired, invalid, locked
    var errorDescription: String? {
        switch self {
        case .permission: return "无法检测键鼠接管。请在个人助理的电脑操作设置中检查辅助功能和输入监控权限。"
        case .changed: return "前台应用、窗口或鼠标目标已变化，已停止操作。请核对结果，不要重放。"
        case .interrupted: return "检测到键鼠活动，已停止电脑操作。"
        case .expired: return "前台操作已超时，已停止电脑操作。"
        case .invalid: return "当前操作不支持前台输入。"
        case .locked: return "当前用户桌面尚未解锁或不可用，不能使用前台。"
        }
    }
    var reason: String {
        switch self {
        case .permission: return "permission"
        case .changed: return "changed"
        case .interrupted: return "interrupted"
        case .expired: return "expired"
        case .invalid: return "unavailable"
        case .locked: return "locked"
        }
    }
}

enum ForegroundSafety {
    // macOS omits CGSSessionScreenIsLocked when unlocked. Also require the active
    // local user's logged-in console and a display that is awake.
    static func unlocked(_ session: [String: Any]?, user: uid_t, displayAwake: Bool) -> Bool {
        guard displayAwake, let session, session[kCGSessionOnConsoleKey] as? Bool == true,
              session[kCGSessionLoginDoneKey] as? Bool == true,
              session[kCGSessionUserIDKey] as? uid_t == user else { return false }
        return session["CGSSessionScreenIsLocked"] == nil || session["CGSSessionScreenIsLocked"] as? Bool == false
    }

    static func canPrepare(idle: TimeInterval, afterIdle: Bool) -> Bool {
        idle.isFinite && idle >= (afterIdle ? 30 : 1)
    }

    static func canResume(idle: TimeInterval, unlocked: Bool, held: Bool) -> Bool {
        unlocked && !held && canPrepare(idle: idle, afterIdle: true)
    }

    static var available: Bool {
        AXIsProcessTrusted() && CGPreflightListenEventAccess() && CGPreflightPostEventAccess()
    }

    static var unlocked: Bool {
        unlocked(CGSessionCopyCurrentDictionary() as? [String: Any], user: getuid(),
                 displayAwake: CGDisplayIsAsleep(CGMainDisplayID()) == 0) && !IsSecureEventInputEnabled()
    }

    static var held: Bool {
        CGEventSource.buttonState(.hidSystemState, button: .left) ||
        CGEventSource.buttonState(.hidSystemState, button: .right) ||
        CGEventSource.buttonState(.hidSystemState, button: .center) ||
        !CGEventSource.flagsState(.hidSystemState).intersection([.maskCommand, .maskControl, .maskAlternate, .maskShift]).isEmpty
    }

    // kCGAnyInputEventType includes pointer movements, keyboard and tablet events.
    // No key codes, pointer positions, window contents, or screenshots are needed.
    static func idleSeconds() throws -> TimeInterval {
        guard let anyInput = CGEventType(rawValue: UInt32.max) else { throw ForegroundError.invalid }
        return CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyInput)
    }

    static func waitForIdle(checkHost: () throws -> Void) throws -> Bool {
        let deadline = ContinuousClock.now + .seconds(300)
        while ContinuousClock.now < deadline {
            try checkHost()
            guard available else { throw ForegroundError.permission }
            guard unlocked else { throw ForegroundError.locked }
            if try canResume(idle: idleSeconds(), unlocked: unlocked, held: held) {
                try checkHost()
                return true
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
        return false
    }
}

// The host keeps a listener alive between tool calls, including time spent waiting
// for the model. During input also check locally before each event so IPC latency
// cannot allow an entire drag or a long text insertion after the user intervenes.
final class ForegroundInput {
    let marker: Int64
    private let tap: UserInputTap
    private let checkHost: () throws -> Void
    let validateControl: (AXUIElement, AXUIElement) throws -> Void

    init(_ input: [String: Any], checkHost: @escaping () throws -> Void,
         validateControl: @escaping (AXUIElement, AXUIElement) throws -> Void) throws {
        guard let id = input["marker"] as? Int64, id > 0 else { throw ForegroundError.invalid }
        self.checkHost = checkHost
        self.validateControl = validateControl
        marker = id
        tap = UserInputTap(marker: id)
        if IsSecureEventInputEnabled() { throw ProtectedDesktopStep.privateInput }
        guard ForegroundSafety.available else { throw ForegroundError.permission }
        guard ForegroundSafety.unlocked else { throw ForegroundError.locked }
        guard tap.start() else { throw ForegroundError.permission }
    }

    func check() throws {
        if IsSecureEventInputEnabled() { throw ProtectedDesktopStep.privateInput }
        guard ForegroundSafety.available else { throw ForegroundError.permission }
        guard ForegroundSafety.unlocked else { throw ForegroundError.locked }
        RunLoop.current.run(until: Date().addingTimeInterval(0.001))
        guard tap.active else { throw ForegroundError.permission }
        guard !tap.interrupted, !ForegroundSafety.held else { throw ForegroundError.interrupted }
        try checkHost()
    }

    func watch(_ pid: pid_t, _ window: AXUIElement, ready: () -> Void, validate: () throws -> Void) throws -> Never {
        try check()
        try validate()
        try check()
        ready()
        let deadline = ContinuousClock.now + .seconds(300)
        var nextTargetCheck = ContinuousClock.now
        var observedFocused = false
        while ContinuousClock.now < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
            try check()
            if ContinuousClock.now >= nextTargetCheck {
                try validate()
                let isFocused = focused(pid, window)
                try check()
                guard !observedFocused || isFocused else { throw ForegroundError.changed }
                observedFocused = observedFocused || isFocused
                nextTargetCheck = ContinuousClock.now + .milliseconds(250)
            }
        }
        throw ForegroundError.expired
    }

    private func focused(_ pid: pid_t, _ window: AXUIElement) -> Bool {
        var value: CFTypeRef?
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
              AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute as CFString, &value) == .success,
              let value else { return false }
        return CFEqual(value, window)
    }

    func verify(_ pid: pid_t, _ window: AXUIElement) throws {
        let current = focused(pid, window)
        // AX calls may block while input and cancellation notifications are queued.
        try check()
        guard current, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { throw ForegroundError.changed }
    }

    // Preparation never sends input. A new inspection is mandatory after activation.
    func prepare(_ pid: pid_t, _ window: AXUIElement, afterIdle: Bool, validate: () throws -> Void) throws {
        try validate()
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else { throw ForegroundError.changed }
        try check()
        // A fresh inspection and starting the watcher can take seconds. Recheck
        // the full idle interval here, even if waitForIdle already succeeded.
        guard try ForegroundSafety.canPrepare(idle: ForegroundSafety.idleSeconds(), afterIdle: afterIdle)
        else { throw ForegroundError.interrupted }
        if !app.isActive {
            guard app.activate(options: []) else { throw ForegroundError.changed }
        }
        for _ in 0..<20 {
            try check()
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { break }
            RunLoop.current.run(until: Date().addingTimeInterval(0.025))
        }
        try validate()
        try check()
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { throw ForegroundError.changed }
        if !focused(pid, window) {
            try check()
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { throw ForegroundError.changed }
            guard AXUIElementPerformAction(window, kAXRaiseAction as CFString) == .success else { throw ForegroundError.changed }
            RunLoop.current.run(until: Date().addingTimeInterval(0.08))
        }
        try validate()
        try verify(pid, window)
    }

    static func shortcut(_ key: String) throws -> (Int, CGEventFlags) {
        guard ["cmd+f", "cmd+a", "cmd+s", "cmd+z", "cmd+shift+z"].contains(key),
              let keys = Keys.parseCombo(key), let last = keys.last, let code = Keys.codes[last]
        else { throw ForegroundError.invalid }
        return (Int(code), CGEventFlags(rawValue: Keys.flags(for: keys.dropLast())))
    }

    func mouse(_ event: CGEvent, pid: pid_t, window: AXUIElement, validate: () throws -> Void) throws {
        event.setIntegerValueField(.eventSourceUserData, value: marker)
        try validate()
        let p = event.location
        var leaf: AXUIElement?, owner: pid_t = 0
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(p.x), Float(p.y), &leaf) == .success,
              let leaf, AXUIElementGetPid(leaf, &owner) == .success, owner == pid else { throw ForegroundError.changed }
        try validateControl(leaf, window)
        try verify(pid, window)
        event.post(tap: .cgSessionEventTap)
    }
}
