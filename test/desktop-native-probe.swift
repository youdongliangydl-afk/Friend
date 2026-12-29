import Foundation
import CoreGraphics

// This test entry point never calls AXBridge.main, the OS permission APIs,
// a desktop application, the keyboard/mouse or any screen/audio service.
@main
enum DesktopProbe {
    static func main() throws {
        let request: [String: Any] = ["pid": 7, "allowSensitive": true]
        let granted = try DesktopPrivacy.policy(action: "foregroundInput", request: request)
        let guarded = try DesktopPrivacy.policy(action: "foregroundInput", request: ["pid": 7])
        precondition(granted == .authorized && guarded == .guarded)
        for flag in [1, "true", NSNull()] as [Any] {
            precondition((try? DesktopPrivacy.policy(action: "foregroundInput", request: ["pid": 7, "allowSensitive": flag])) == nil)
        }
        precondition((try? DesktopPrivacy.policy(action: "input", request: request)) == nil)
        precondition((try? DesktopPrivacy.policy(action: "inspect", request: request)) == nil)
        for policy in [guarded, granted] {
            precondition(policy.blocks("数字", role: "AXTextField", subrole: "AXSecureTextField"))
            precondition(policy.blocks("口令", role: "AXTextField"))
            precondition(policy.blocks("验证码：000000"))
            for action in ["发送", "授权", "允许", "提交", "删除", "支付", "确认付款", "install"] {
                precondition(!isPressAllowed(role: "AXButton", candidates: [action], identifier: "", privacy: policy))
            }
            precondition(isPressAllowed(role: "AXButton", candidates: ["4"], identifier: "", privacy: policy))
        }
        for title in ["账户安全", "支付明细", "登录记录"] {
            precondition(guarded.blocks(title) && !granted.blocks(title))
            precondition(!isPressAllowed(role: "AXButton", candidates: [title], identifier: "", privacy: guarded))
            precondition(isPressAllowed(role: "AXButton", candidates: [title], identifier: "", privacy: granted))
        }
        // Run the same native planner against a recording sink, then read the
        // state of that isolated target. No live event poster is instantiated.
        for (policy, expected) in [(guarded, 0), (granted, 1)] {
            let sink = RecordingPoster()
            if !policy.blocks("登录记录") {
                try FreefallDrive.execute(["inputAction": "click", "x": 7, "y": 8], pid: 7,
                    frame: CGRect(x: 5, y: 6, width: 100, height: 60), poster: sink, check: {})
            }
            precondition(sink.log.filter { $0.1 == 7 && $0.0.kind == .mouseUp }.count == expected)
            var isolatedDisplay = "3"
            var held = false
            for (event, pid) in sink.log where pid == 7 && event.x == 12.5 && event.y == 14.5 {
                if event.kind == .mouseDown { held = true }
                if event.kind == .mouseUp && held { isolatedDisplay.append("4"); held = false }
            }
            precondition(isolatedDisplay == (policy == .authorized ? "34" : "3"))
            precondition(policy.blocks("内部财务草稿") == (policy == .guarded))
        }
        let frame = CGRect(x: -500, y: 260, width: 200, height: 160)
        let display = CGRect(x: -1024, y: 10, width: 1024, height: 768)
        let region = ["x": 6, "y": 125, "width": 180, "height": 35]
        let crop = try DesktopCaptureArea(["scope": "region", "region": region], frame: frame)
        let source = try crop.source(in: display)
        precondition(source == CGRect(x: 530, y: 375, width: 180, height: 35))
        precondition(crop.region == region)
        let screen = try DesktopCaptureArea(["scope": "screen"], frame: frame).source(in: display)
        precondition(screen == CGRect(origin: .zero, size: display.size))
        let window = try DesktopCaptureArea(["scope": "window"], frame: frame)
        precondition(window.rect == frame && window.region == nil)
        for scope in ["window", "screen", "unknown"] {
            precondition((try? DesktopCaptureArea(["scope": scope, "region": region], frame: frame)) == nil)
        }
        for invalid in [["width": 0], ["height": 36], ["x": -1], ["x": 0.1], ["x": true], ["extra": 2]] as [[String: Any]] {
            var values: [String: Any] = region
            values.merge(invalid) { _, new in new }
            precondition((try? DesktopCaptureArea(["scope": "region", "region": values], frame: frame)) == nil)
        }
        precondition((try? crop.source(in: CGRect(x: -500, y: 300, width: 130, height: 300))) == nil)
        let identity = try NoteIdentity(bundle: "com.apple.Notes", account: "本地", folder: "展览", title: "物料", document: "")
        let other = try NoteIdentity(bundle: "com.apple.Notes", account: "云端", folder: "展览", title: "物料", document: "")
        let local = try NoteIdentity(bundle: "test.editor", account: "", folder: "", title: "草稿", document: "doc-1")
        precondition(identity.targetId != other.targetId)
        precondition(local.matches(["title": "草稿"]))
        precondition(!identity.matches(["title": "物料"]))
        precondition((try? NoteIdentity(bundle: "test.editor", account: "", folder: "", title: "草稿", document: "")) == nil)
        let body = "物料\n原记录 🪁"
        let suffix = "\n总额 4890 元\n平摊 1630 元"
        let before = try NoteContent(identity: identity, element: "one", original: body)
        let requestNote = before.metadata(text: suffix)
        precondition(requestNote["alreadyAppended"] as? Bool == false)
        precondition(!requestNote.values.contains { ($0 as? String)?.contains("原记录") == true })
        precondition(before.accepts(requestNote, suffix: suffix))
        for key in ["originalHash", "targetId", "account", "folder", "title", "element"] {
            var wrong = requestNote
            wrong[key] = "changed"
            precondition(!before.accepts(wrong, suffix: suffix))
        }
        let changed = try NoteContent(identity: identity, element: "one", original: body + "！")
        precondition(!changed.accepts(requestNote, suffix: suffix))
        let after = try NoteContent(identity: identity, element: "one", original: body + suffix)
        precondition(after.originalHash == requestNote["expectedHash"] as? String)
        precondition(after.duplicate(suffix) && !after.accepts(after.metadata(text: suffix), suffix: suffix))
        precondition(!before.accepts(requestNote, suffix: "不换行直接续写"))
        let mismatched = try NoteContent(identity: other, element: "one", original: body)
        precondition(!mismatched.accepts(requestNote, suffix: suffix))
        let interrupted = RecordingPoster()
        do {
            var steps = 0
            try FreefallDrive.execute(["inputAction": "click", "x": 7, "y": 8], pid: 7,
                                      frame: frame, poster: interrupted) {
                if steps > 0 { throw ForegroundError.interrupted }
                steps += 1
            }
            preconditionFailure("takeover ignored")
        } catch ForegroundError.interrupted {
            precondition(interrupted.log.map { $0.0.kind } == [.mouseMove])
        }
        print("ok")
    }
}
