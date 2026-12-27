import Foundation
import CoreGraphics

// No AX, input tap, capture, app launch, or system posting. This isolated receiver
// is the only consumer of CGEvents built by the same poster as the Window binary.
@main
enum Probe {
    static func main() throws {
        let raw = FileHandle.standardInput.readDataToEndOfFile()
        let req = try JSONSerialization.jsonObject(with: raw) as! [String: Any]
        let frame = CGRect(x: -200, y: 50, width: 180, height: 240)
        let pid = pid_t(911)
        let recording = RecordingPoster()
        var checks = 0
        do {
            let n = try FreefallDrive.execute(req, pid: pid, frame: frame, poster: recording) {
                if checks == req["interruptAt"] as? Int { throw FreefallDrive.Invalid.target }
                checks += 1
            }
            var pressed = false, displayed = "", delivered = 0
            let poster = try CGEventPoster(pid: pid, marker: 727) { event, mouse in
                guard event.getIntegerValueField(.eventSourceUserData) == 727 else { throw FreefallDrive.Invalid.command }
                delivered += 1
                if mouse, CGRect(x: -180, y: 80, width: 20, height: 20).contains(event.location) {
                    if event.type == .leftMouseDown { pressed = true }
                    if pressed && event.type == .leftMouseUp { displayed += "3"; pressed = false }
                }
            }
            let posted = try FreefallDrive.execute(req, pid: pid, frame: frame, poster: poster) {}
            precondition(n == posted && recording.log.allSatisfy({ $0.1 == pid }))
            let plans = recording.log.map { $0.0 }
            let result: [String: Any] = ["revision":FreefallDrive.revision,"ready":FreefallDrive.ready,
                "sink":"isolated","count":n,"events":plans.map({$0.kind.rawValue}),
                "unicode":plans.compactMap({$0.text}).joined(), "delivered":delivered, "display":displayed,
                "scroll":plans.map({$0.dy}).reduce(0,+)]
            FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: result))
        } catch {
            FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject:
                ["stopped":true,"plannedBeforeStop":recording.log.count] as [String:Any]))
        }
    }
}
