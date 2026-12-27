// Adapted from walidboulanouar/freefall 9c899c04, app/Sources/FreefallCore/Commands.swift.
// Copyright (c) 2026 Freefall contributors. MIT, see LICENSE.txt.
// Only single-step input values. No line parser, task commands or held input.
public enum MouseButton: String, Codable, Sendable { case left, right, middle }

public enum Command: Equatable, Sendable {
    case move(x: Int, y: Int)
    case click(x: Int, y: Int, button: MouseButton, count: Int)
    case double(x: Int, y: Int)
    case drag(x1: Int, y1: Int, x2: Int, y2: Int)
    case scroll(x: Int, y: Int, dx: Int, dy: Int)
    case type(text: String)
    case press(keys: [String])
}
