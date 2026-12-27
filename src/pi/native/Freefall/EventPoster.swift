// Adapted from walidboulanouar/freefall 9c899c04, app/Sources/FreefallClient/EventPoster.swift.
// Copyright (c) 2026 Freefall contributors. MIT, see LICENSE.txt.
import ApplicationServices
import CoreGraphics
import Foundation

public protocol EventPoster: AnyObject {
    func post(_ e: OSEvent, to target: pid_t) throws
}

public enum PostError: Error, CustomStringConvertible, Equatable {
    case createFailed(String)
    public var description: String {
        switch self {
        case .createFailed(let k): return "could not create \(k) event"
        }
    }
}

/// Records events instead of posting them (dry-run and tests).
public final class RecordingPoster: EventPoster {
    public private(set) var log: [(OSEvent, pid_t)] = []
    public init() {}
    public func post(_ e: OSEvent, to target: pid_t) throws { log.append((e, target)) }
    public func clear() { log.removeAll() }
}

/// The native driver has only one destination. The host checks its AX window
/// again immediately before every post. There is no unrestricted HID target.
final class CGEventPoster: EventPoster {
    let source: CGEventSource
    let marker: Int64
    let pid: pid_t
    let deliver: (CGEvent, Bool) throws -> Void
    private var release: CGEvent?

    init(pid: pid_t, marker: Int64, deliver: @escaping (CGEvent, Bool) throws -> Void) throws {
        guard let source = CGEventSource(stateID: .privateState), pid > 0, marker > 0 else {
            throw PostError.createFailed("source")
        }
        self.pid = pid
        self.marker = marker
        self.deliver = deliver
        self.source = source
        source.userData = marker
        source.localEventsSuppressionInterval = 0
    }

    // An interruption may only release an already-held key/button to its old
    // process, never to a newly focused app. No input is retried on failure.
    func releaseHeldInput() {
        release?.postToPid(pid)
        release = nil
    }

    private func tag(_ ev: CGEvent, flags: UInt64) {
        ev.setIntegerValueField(.eventSourceUserData, value: marker)
        ev.flags = CGEventFlags(rawValue: flags)
    }

    func mouseTypes(_ b: MouseButton) -> (down: CGEventType, up: CGEventType, drag: CGEventType, cg: CGMouseButton) {
        switch b {
        case .left: return (.leftMouseDown, .leftMouseUp, .leftMouseDragged, .left)
        case .right: return (.rightMouseDown, .rightMouseUp, .rightMouseDragged, .right)
        case .middle: return (.otherMouseDown, .otherMouseUp, .otherMouseDragged, .center)
        }
    }

    func post(_ e: OSEvent, to target: pid_t) throws {
        guard target == pid else { throw PostError.createFailed("target") }
        let point = CGPoint(x: e.x ?? 0, y: e.y ?? 0)
        switch e.kind {
        case .sleep:
            if e.ms > 0 { usleep(useconds_t(e.ms) * 1000) }
        case .mouseMove, .mouseDown, .mouseUp, .mouseDrag:
            let t = mouseTypes(e.button)
            let type: CGEventType
            switch e.kind {
            case .mouseMove: type = .mouseMoved
            case .mouseDown: type = t.down
            case .mouseUp: type = t.up
            default: type = t.drag
            }
            guard let ev = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: t.cg) else {
                throw PostError.createFailed(e.kind.rawValue)
            }
            if e.kind == .mouseDown || e.kind == .mouseUp {
                ev.setIntegerValueField(.mouseEventClickState, value: Int64(e.clickState))
            }
            tag(ev, flags: e.flags)
            if e.kind == .mouseDown {
                guard let up = CGEvent(mouseEventSource: source, mouseType: t.up, mouseCursorPosition: point, mouseButton: t.cg)
                else { throw PostError.createFailed("mouseUp") }
                tag(up, flags: e.flags)
                try deliver(ev, true)
                release = up
            } else {
                try deliver(ev, true)
                if e.kind == .mouseDrag { release?.location = point }
                if e.kind == .mouseUp { release = nil }
            }
        case .keyDown, .keyUp:
            guard let code = e.keyCode,
                  let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: e.kind == .keyDown),
                  let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
            else { throw PostError.createFailed(e.kind.rawValue) }
            tag(ev, flags: e.flags)
            tag(up, flags: e.flags)
            try deliver(ev, false)
            release = e.kind == .keyDown ? up : nil
        case .unicode:
            let units = Array((e.text ?? "").utf16)
            guard !units.isEmpty, units.count <= EventPlanner.typeChunk,
                  let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
            else { throw PostError.createFailed("unicode") }
            for ev in [down, up] {
                units.withUnsafeBufferPointer { ev.keyboardSetUnicodeString(stringLength: units.count, unicodeString: $0.baseAddress) }
                tag(ev, flags: e.flags)
            }
            try deliver(down, false)
            release = up
            try deliver(up, false)
            release = nil
        case .scroll:
            guard let ev = CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2, wheel1: Int32(e.dy), wheel2: Int32(e.dx), wheel3: 0) else {
                throw PostError.createFailed("scroll")
            }
            ev.location = point
            tag(ev, flags: e.flags)
            try deliver(ev, true)
        }
    }
}
