// Adapted from walidboulanouar/freefall 9c899c04, app/Sources/FreefallCore/EventPlan.swift.
// Copyright (c) 2026 Freefall contributors. MIT, see LICENSE.txt.
import Foundation

/// One OS input event. Pure value, so dry-run, tests and live backends see
/// exactly the same plan. Mirrors `act/events.py`.
public struct OSEvent: Equatable, Sendable {
    public enum Kind: String, Sendable {
        case mouseMove = "mouse_move", mouseDown = "mouse_down", mouseUp = "mouse_up", mouseDrag = "mouse_drag"
        case keyDown = "key_down", keyUp = "key_up", scroll, unicode, sleep
    }

    public var kind: Kind
    public var x: Double?
    public var y: Double?
    public var button: MouseButton = .left
    public var clickState: Int = 1
    public var keyCode: UInt16?
    public var key: String?
    public var flags: UInt64 = 0
    public var text: String?
    public var dx: Int = 0
    public var dy: Int = 0
    public var ms: Int = 0

    public init(_ kind: Kind, x: Double? = nil, y: Double? = nil, button: MouseButton = .left, clickState: Int = 1,
                key: String? = nil, flags: UInt64 = 0, text: String? = nil, dx: Int = 0, dy: Int = 0, ms: Int = 0)
    {
        self.kind = kind
        self.x = x
        self.y = y
        self.button = button
        self.clickState = clickState
        self.key = key
        self.keyCode = key.flatMap { Keys.codes[$0] }
        self.flags = flags
        self.text = text
        self.dx = dx
        self.dy = dy
        self.ms = ms
    }

}

/// Keys and mouse button the agent is holding, in press order.
public struct HeldState: Equatable, Sendable {
    public var keys: [String] = []
    public var button: MouseButton?

    public init() {}

    public var modifiers: [String] { keys.filter(Keys.isModifier) }
    public var flags: UInt64 { Keys.flags(for: modifiers) }
    public var isEmpty: Bool { keys.isEmpty && button == nil }

    /// Names reported in `computer.input.nack.released`, e.g. ["shift", "mouse_left"].
    public var names: [String] { keys + (button.map { ["mouse_\($0.rawValue)"] } ?? []) }
}

public enum EventPlanner {
    public static let scrollPxPerLine = 40
    public static let typeChunk = 20  // CGEventKeyboardSetUnicodeString takes up to 20 UTF-16 units

    public enum PlanError: Error, Equatable { case noMapping }

    /// Translate one command into OS events. The caller never carries held input between commands.
    public static func plan(_ cmd: Command, mapping: Mapping?, held: inout HeldState) throws -> [OSEvent] {
        let f = held.flags
        func g(_ x: Int, _ y: Int) throws -> (Double, Double) {
            guard let m = mapping else { throw PlanError.noMapping }
            let p = m.toGlobal(Double(x), Double(y))
            return (p.x, p.y)
        }
        switch cmd {
        case .move(let x, let y):
            let (gx, gy) = try g(x, y)
            if let b = held.button { return [OSEvent(.mouseDrag, x: gx, y: gy, button: b, flags: f)] }
            return [OSEvent(.mouseMove, x: gx, y: gy, flags: f)]
        case .click(let x, let y, let button, let count):
            let (gx, gy) = try g(x, y)
            var evs = [OSEvent(.mouseMove, x: gx, y: gy, flags: f)]
            for n in 1...count {
                evs.append(OSEvent(.mouseDown, x: gx, y: gy, button: button, clickState: n, flags: f))
                evs.append(OSEvent(.mouseUp, x: gx, y: gy, button: button, clickState: n, flags: f))
            }
            return evs
        case .double(let x, let y):
            return try plan(.click(x: x, y: y, button: .left, count: 2), mapping: mapping, held: &held)
        case .drag(let x1, let y1, let x2, let y2):
            let (ax, ay) = try g(x1, y1)
            let (bx, by) = try g(x2, y2)
            var evs = [OSEvent(.mouseMove, x: ax, y: ay, flags: f), OSEvent(.mouseDown, x: ax, y: ay, flags: f), OSEvent(.sleep, ms: 50)]
            let steps = 8
            for i in 1...steps {
                let t = Double(i) / Double(steps)
                evs.append(OSEvent(.mouseDrag, x: ax + (bx - ax) * t, y: ay + (by - ay) * t, flags: f))
                evs.append(OSEvent(.sleep, ms: 12))
            }
            evs.append(OSEvent(.mouseUp, x: bx, y: by, flags: f))
            return evs
        case .scroll(let x, let y, let dx, let dy):
            let (gx, gy) = try g(x, y)
            func lines(_ d: Int) -> Int {
                guard d != 0 else { return 0 }
                let l = -Int((Double(d) / Double(scrollPxPerLine)).rounded())
                return l != 0 ? l : (d > 0 ? -1 : 1)
            }
            return [OSEvent(.mouseMove, x: gx, y: gy, flags: f), OSEvent(.scroll, x: gx, y: gy, flags: f, dx: lines(dx), dy: lines(dy))]
        case .type(let text):
            var evs: [OSEvent] = []
            var chunk = ""
            var units = 0
            for ch in text {
                let u = ch.utf16.count
                if units + u > typeChunk {
                    evs.append(OSEvent(.unicode, flags: f, text: chunk))
                    chunk = ""
                    units = 0
                }
                chunk.append(ch)
                units += u
            }
            if !chunk.isEmpty { evs.append(OSEvent(.unicode, flags: f, text: chunk)) }
            return evs
        case .press(let keys):
            let mods = keys.filter(Keys.isModifier)
            let mains = keys.filter { !Keys.isModifier($0) }
            let all = f | Keys.flags(for: mods)
            var evs: [OSEvent] = []
            var acc = f
            for m in mods {
                acc |= Keys.flags(for: [m])
                evs.append(OSEvent(.keyDown, key: m, flags: acc))
            }
            for k in mains {
                evs.append(OSEvent(.keyDown, key: k, flags: all))
                evs.append(OSEvent(.keyUp, key: k, flags: all))
            }
            for m in mods.reversed() {
                acc &= ~Keys.flags(for: [m]) | f
                evs.append(OSEvent(.keyUp, key: m, flags: acc))
            }
            return evs
        }
    }
}
