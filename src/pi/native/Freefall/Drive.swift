import Foundation

/// Friend accepts only a validated single action in window-relative points.
/// The same FreefallCore planner feeds the live poster and the test sink.
enum FreefallDrive {
    static let revision = "9c899c04a16f013cac4e5ec325580dcf4c4253e4"
    enum Invalid: Error { case command, target }
    static func events(_ input: [String: Any], frame: CGRect) throws -> [OSEvent] {
        guard let action = input["inputAction"] as? String, frame.width >= 1, frame.height >= 1,
              frame.width <= 100000, frame.height <= 100000, frame.origin.x.isFinite, frame.origin.y.isFinite
        else { throw Invalid.target }
        func coordinate(_ key: String, _ limit: CGFloat) throws -> Int {
            guard let n = input[key] as? Int, n >= 0, CGFloat(n) < limit else { throw Invalid.target }
            return n
        }
        let command: Command
        switch action {
        case "type":
            guard let value = input["text"] as? String, !value.isEmpty, value.utf16.count <= 4000,
                  !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) ||
                    $0.value == 0x2028 || $0.value == 0x2029 }),
                  value.allSatisfy({ $0.utf16.count <= EventPlanner.typeChunk }) else { throw Invalid.command }
            command = .type(text: value)
        case "key", "shortcut":
            let allowed = action == "shortcut" ? ["cmd+f", "cmd+a", "cmd+z", "cmd+shift+z"] :
                ["tab", "escape", "up", "down", "left", "right", "home", "end", "pageUp", "pageDown"]
            guard let key = input["key"] as? String, allowed.contains(key), let keys = Keys.parseCombo(key)
            else { throw Invalid.command }
            command = .press(keys: keys)
        default:
            let x = try coordinate("x", frame.width), y = try coordinate("y", frame.height)
            switch action {
            case "move": command = .move(x: x, y: y)
            case "click", "rightClick", "doubleClick":
                command = .click(x: x, y: y, button: action == "rightClick" ? .right : .left,
                                 count: action == "doubleClick" ? 2 : 1)
            case "scroll":
                guard let dy = input["dy"] as? Int, dy != 0, (-1200...1200).contains(dy) else { throw Invalid.command }
                command = .scroll(x: x, y: y, dx: 0, dy: dy)
            case "drag":
                command = .drag(x1: x, y1: y, x2: try coordinate("toX", frame.width), y2: try coordinate("toY", frame.height))
            default: throw Invalid.command
            }
        }
        let geometry = DisplayGeometry(id: 0, x: frame.minX, y: frame.minY,
                                       widthPt: frame.width, heightPt: frame.height, scale: 1)
        let mapping = Mapping(shotW: Int(frame.width.rounded(.up)), shotH: Int(frame.height.rounded(.up)), display: geometry)
        var held = HeldState()
        // A modifier is carried as flags on the key itself. Never leave a global modifier held.
        let plan = try EventPlanner.plan(command, mapping: mapping, held: &held)
            .filter { !Keys.isModifier($0.key ?? "") }
        guard !plan.isEmpty, held.isEmpty else { throw Invalid.command }
        return plan
    }

    @discardableResult
    static func execute(_ input: [String: Any], pid: pid_t, frame: CGRect, poster: EventPoster,
                        check: () throws -> Void) throws -> Int {
        guard pid > 0 else { throw Invalid.target }
        let plan = try events(input, frame: frame)
        for event in plan {
            try check()
            try poster.post(event, to: pid)
        }
        return plan.count
    }

    static var ready: Bool {
        let sink = RecordingPoster()
        let n = try? execute(["inputAction":"click","x":2,"y":3], pid: 1,
            frame: CGRect(x: 10, y: 20, width: 50, height: 40), poster: sink, check: {})
        return n == 3 && sink.log.map({ $0.0.kind }) == [.mouseMove, .mouseDown, .mouseUp]
            && sink.log.allSatisfy({ $0.1 == 1 && $0.0.x == 12.5 && $0.0.y == 23.5 })
    }
}
