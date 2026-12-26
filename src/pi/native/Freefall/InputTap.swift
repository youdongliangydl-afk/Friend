// Adapted from walidboulanouar/freefall v0.3.1, app/Sources/FreefallClient/InputTap.swift and FreefallCore/Safety.swift.
// Copyright (c) 2026 Freefall contributors. MIT, see LICENSE.txt in this folder.
// A per-request identifier distinguishes Friend's own synthetic input.
import CoreGraphics
import Foundation

/// What the listen-only tap saw, reduced to what the arbiter needs.
public struct ObservedInput: Equatable, Sendable {
    public enum Kind: String, Sendable { case keyDown, keyUp, flagsChanged, mouseDown, mouseUp, mouseMove, mouseDrag, scroll }
    public let kind: Kind
    public let isOurs: Bool
}

/// Stop on the first physical action. Never retain typed characters or pointer positions.
public struct InputArbiter: Sendable {
    public enum Decision: Equatable, Sendable { case ignore, interrupt }

    public mutating func observe(_ e: ObservedInput, agentBusy: Bool) -> Decision {
        if e.isOurs { return .ignore }
        guard agentBusy else { return .ignore }
        switch e.kind {
        case .keyDown, .mouseDown, .scroll, .mouseDrag, .flagsChanged:
            return .interrupt
        case .mouseMove:
            return .interrupt
        case .keyUp, .mouseUp:
            return .ignore
        }
    }
}

final class UserInputTap {
    private let marker: Int64
    private var arbiter = InputArbiter()
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    private(set) var interrupted = false
    private var disabled = false

    var active: Bool {
        guard !disabled, let tap, let source else { return false }
        return CFMachPortIsValid(tap) && CFRunLoopSourceIsValid(source) && CGEvent.tapIsEnabled(tap: tap)
    }

    init(marker: Int64) { self.marker = marker }
    deinit { stop() }

    private static let mask: CGEventMask = {
        let types: [CGEventType] = [.keyDown, .keyUp, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown,
                                    .leftMouseUp, .rightMouseUp, .otherMouseUp, .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel]
        return types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
    }()

    /// Reduce a CGEvent to what the arbiter needs. Pure; tests feed synthetic events.
    private func observe(_ type: CGEventType, _ event: CGEvent) -> ObservedInput? {
        let kind: ObservedInput.Kind
        switch type {
        case .keyDown: kind = .keyDown
        case .keyUp: kind = .keyUp
        case .flagsChanged: kind = .flagsChanged
        case .leftMouseDown, .rightMouseDown, .otherMouseDown: kind = .mouseDown
        case .leftMouseUp, .rightMouseUp, .otherMouseUp: kind = .mouseUp
        case .mouseMoved: kind = .mouseMove
        case .leftMouseDragged, .rightMouseDragged, .otherMouseDragged: kind = .mouseDrag
        case .scrollWheel: kind = .scroll
        default: return nil
        }
        return ObservedInput(kind: kind, isOurs: event.getIntegerValueField(.eventSourceUserData) == marker)
    }

    /// Install on the main run loop. Needs Accessibility or Input Monitoring;
    /// returns false when the system refuses.
    @discardableResult
    public func start() -> Bool {
        guard tap == nil, Thread.isMainThread else { return false }
        let ref = Unmanaged.passUnretained(self).toOpaque()
        let cb: CGEventTapCallBack = { _, type, event, refcon in
            guard let refcon else { return Unmanaged.passUnretained(event) }
            let me = Unmanaged<UserInputTap>.fromOpaque(refcon).takeUnretainedValue()
            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                me.disabled = true
            } else if let input = me.observe(type, event), me.arbiter.observe(input, agentBusy: true) == .interrupt {
                me.interrupted = true
            }
            return Unmanaged.passUnretained(event)
        }
        guard let t = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                                        eventsOfInterest: Self.mask, callback: cb, userInfo: ref)
        else {
            return false
        }
        tap = t
        guard let source = CFMachPortCreateRunLoopSource(nil, t, 0) else { stop(); return false }
        self.source = source
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: t, enable: true)
        guard active else { stop(); return false }
        return true
    }

    public func stop() {
        if let t = tap { CGEvent.tapEnable(tap: t, enable: false) }
        if let s = source { CFRunLoopRemoveSource(CFRunLoopGetMain(), s, .commonModes) }
        if let t = tap { CFMachPortInvalidate(t) }
        tap = nil
        source = nil
    }
}
