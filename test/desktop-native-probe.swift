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
        }
        print("ok")
    }
}
