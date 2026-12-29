import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CryptoKit
import ScreenCaptureKit

private enum SenseLevel: String {
    case app, window, content
}

private struct SensePermit {
    let level: SenseLevel
    let vision: Bool
}

private enum SenseUnavailable: Error {
    case changed, incomplete
}

private struct SenseApp {
    let running: NSRunningApplication
    let bundle: String
    let name: String
    let permit: SensePermit

    var pid: pid_t { running.processIdentifier }
    var metadata: [String: Any] { ["bundle": bundle, "name": String(name.prefix(180))] }
}

private struct SenseWindowSnapshot {
    let element: AXUIElement
    let title: String
    let frame: CGRect
    let number: CGWindowID?

    func token(for app: SenseApp) -> String? {
        guard let number, let launched = app.running.launchDate else { return nil }
        let material = [app.bundle, String(app.pid), String(number),
                        String(launched.timeIntervalSinceReferenceDate.bitPattern), title]
            .joined(separator: "\u{0}")
        let digest = SHA256.hash(data: Data(material.utf8))
        return String(format: "%08x", number) + digest.prefix(28).map { String(format: "%02x", $0) }.joined()
    }
}

private let privateSenseApps: Set<String> = [
    "com.apple.terminal", "com.googlecode.iterm2", "dev.warp.warp-stable",
    "net.kovidgoyal.kitty", "com.apple.passbook", "com.apple.wallet",
    "com.outercorner.secrets",
]

private let privateSenseTitles = [
    "输入密码", "口令", "登录", "付款", "支付", "银行卡", "信用卡", "网上银行", "验证码", "动态码",
    "双重认证", "身份验证", "恢复码", "密钥", "私钥", "钥匙串", "无痕浏览", "无痕窗口", "隐私浏览",
    "私密浏览", "私人浏览", "隐私窗口",
]

private let senseFieldRoles: Set<String> = [
    "AXTextArea", "AXTextField", "AXSecureTextField", "AXSearchField", "AXComboBox",
]

private let senseStaticRoles: Set<String> = ["AXStaticText", "AXHeading", "AXParagraph", "AXTextArea"]
private let senseVisibleChildRoles: Set<String> = ["AXScrollArea", "AXList", "AXTable", "AXOutline"]
private let senseChromeRoles: Set<String> = ["AXToolbar", "AXGroup", "AXSplitGroup"]
private let sensePrivateBrowserLabels = [
    "private browsing", "private window", "incognito", "inprivate",
    "无痕浏览", "无痕窗口", "隐私浏览", "私密浏览", "私人浏览", "隐私窗口",
]

private func senseBlockedApp(_ bundle: String, _ name: String, url: URL? = nil) -> Bool {
    !allowsComputerApp(bundle) || isBlockedApp(bundleId: bundle, name: name, url: url) ||
    privateSenseApps.contains(bundle.lowercased()) ||
    ["wallet", "online banking", "alipay", "身份验证", "银行", "钱包", "支付宝"].contains {
        (bundle + " " + name).localizedCaseInsensitiveContains($0)
    }
}

private func sensePrivateTitle(_ title: String) -> Bool {
    let pattern = #"(?i)\b(?:passwords?|passcode|passphrase|keychain|verification code|recovery code|two-factor|sign[- ]?in|log[- ]?in|authentication|check[- ]?out|payment method|online banking|private browsing|private window|incognito|inprivate|credit card)\b"#
    return title.range(of: pattern, options: .regularExpression) != nil ||
        privateSenseTitles.contains { title.localizedCaseInsensitiveContains($0) }
}

private func sensePrivateText(_ text: String) -> Bool {
    // Recognize sensitive prompts and common credential shapes before releasing even an excerpt.
    let pattern = #"(?i)(-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{15,}|AKIA[A-Z0-9]{16})\b|(?:password|passcode|verification code|recovery code|api[-_ ]?key|access[-_ ]?token|密码|验证码|恢复码|访问令牌|密钥)\s*[:：=]\s*[^\s:：=]{3,}|\bbearer[\t ]+[a-z0-9._~+/=-]{12,}|\benter (?:your )?(?:password|passcode|verification code|card number)\b|请输入(?:验证码|密码|支付口令|银行卡号))"#
    return text.range(of: pattern, options: .regularExpression) != nil
}

private func sensePermits(_ request: [String: Any]) -> [String: SensePermit] {
    let rules = request["rules"] as? [[String: Any]] ?? []
    let preview = request["manual"] as? Bool == true && request["target"] is [String: Any] && request["previewVision"] as? Bool == true
    var permits: [String: SensePermit] = [:]
    var seen: Set<String> = []
    for entry in rules.prefix(200) {
        guard let bundle = (entry["bundle"] as? String)?.lowercased() else { continue }
        guard seen.insert(bundle).inserted else {
            permits.removeValue(forKey: bundle)
            continue
        }
        guard let name = entry["level"] as? String, let level = SenseLevel(rawValue: name) else { continue }
        permits[bundle] = SensePermit(level: level, vision: preview && (entry["vision"] as? Bool == true))
    }
    return permits
}

private func senseApp(_ running: NSRunningApplication?, permits: [String: SensePermit]) throws -> SenseApp? {
    guard let running, running.processIdentifier > 0, running.activationPolicy == .regular,
          !running.isTerminated, running.isFinishedLaunching, let bundle = running.bundleIdentifier,
          let permit = permits[bundle.lowercased()] else { return nil }
    let name = running.localizedName ?? bundle
    guard !senseBlockedApp(bundle, name, url: running.bundleURL) else { throw ProtectedDesktopStep.privateInput }
    return SenseApp(running: running, bundle: bundle, name: name, permit: permit)
}

private func senseUnlocked() -> Bool {
    ForegroundSafety.unlocked(CGSessionCopyCurrentDictionary() as? [String: Any], user: getuid(),
                             displayAwake: CGDisplayIsAsleep(CGMainDisplayID()) == 0)
}

private func senseSameApp(_ first: NSRunningApplication, _ second: NSRunningApplication?) -> Bool {
    guard let second, !second.isTerminated else { return false }
    return first.processIdentifier == second.processIdentifier && first.bundleIdentifier == second.bundleIdentifier &&
        first.launchDate == second.launchDate
}

private func senseElement(_ raw: CFTypeRef?) -> AXUIElement? {
    guard let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(raw, to: AXUIElement.self)
}

private func senseElements(_ el: AXUIElement, _ attribute: String) throws -> [AXUIElement]? {
    var value: CFTypeRef?
    switch AXUIElementCopyAttributeValue(el, attribute as CFString, &value) {
    case .success:
        guard let children = value as? [AXUIElement] else { throw SenseUnavailable.incomplete }
        return children
    case .noValue, .attributeUnsupported: return nil
    default: throw SenseUnavailable.incomplete
    }
}

private func senseAXApp(_ app: SenseApp) -> AXUIElement {
    let ax = AXUIElementCreateApplication(app.pid)
    _ = AXUIElementSetMessagingTimeout(ax, 0.25)
    return ax
}

private func senseProtect(_ element: AXUIElement, role: String, subrole: String) throws {
    if isSheetLike(role, subrole) || subrole == "AXSystemDialog" ||
        role.localizedCaseInsensitiveContains("secure") || subrole.localizedCaseInsensitiveContains("secure") ||
        (senseFieldRoles.contains(role) && isSecureElement(element, role: role, subrole: subrole)) {
        throw ProtectedDesktopStep.privateInput
    }
}

private func senseFocusedElement(_ app: AXUIElement) throws -> AXUIElement? {
    var raw: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(app, "AXFocusedUIElement" as CFString, &raw)
    if result == .noValue || result == .attributeUnsupported { return nil }
    guard result == .success, let focus = senseElement(raw),
          let role = axString(focus, "AXRole") else { throw SenseUnavailable.incomplete }
    let subrole = axString(focus, "AXSubrole") ?? ""
    try senseProtect(focus, role: role, subrole: subrole)
    return focus
}

private func senseFrame(_ element: AXUIElement) -> CGRect? {
    guard let origin = axPoint(element, "AXPosition"), let size = axSize(element, "AXSize"),
          origin.x.isFinite, origin.y.isFinite, size.width.isFinite, size.height.isFinite,
          size.width > 0, size.height > 0 else { return nil }
    return CGRect(origin: origin, size: size)
}

private func senseProtectChrome(_ element: AXUIElement, role: String, depth: Int, remaining: inout Int,
                               check: () throws -> Void) throws {
    try check()
    guard remaining > 0 else { throw SenseUnavailable.incomplete }
    remaining -= 1
    if role == "AXToolbar" || role == "AXButton" || role == "AXMenuButton" {
        for attribute in ["AXIdentifier", "AXTitle", "AXDescription"] {
            if let label = axString(element, attribute),
               sensePrivateBrowserLabels.contains(where: { label.localizedCaseInsensitiveContains($0) }) {
                throw ProtectedDesktopStep.privateInput
            }
        }
    }
    // The window title scope can inspect chrome protection metadata without
    // traversing the document, web area or text controls.
    guard depth < 3, senseChromeRoles.contains(role) else { return }
    let children = try senseElements(element, "AXChildren") ?? []
    guard children.count <= remaining else { throw SenseUnavailable.incomplete }
    for child in children {
        guard let role = axString(child, "AXRole") else { continue }
        try senseProtectChrome(child, role: role, depth: depth + 1, remaining: &remaining, check: check)
    }
}

private func senseWindow(_ element: AXUIElement, app: SenseApp, frame: CGRect,
                         number: CGWindowID?, check: () throws -> Void) throws -> SenseWindowSnapshot? {
    var owner: pid_t = 0
    guard AXUIElementGetPid(element, &owner) == .success, owner == app.pid,
          let role = axString(element, "AXRole") else { return nil }
    let subrole = axString(element, "AXSubrole") ?? ""
    try senseProtect(element, role: role, subrole: subrole)
    guard role == "AXWindow", subrole.isEmpty || subrole == "AXStandardWindow",
          axBool(element, "AXHidden") != true, axBool(element, "AXMinimized") != true else { return nil }
    if axBool(element, "AXModal") == true { throw ProtectedDesktopStep.privateInput }
    let children = try senseElements(element, "AXChildren") ?? []
    guard children.count <= 96 else { throw SenseUnavailable.incomplete }
    var chromeBudget = 120
    for child in children {
        try check()
        let role = axString(child, "AXRole") ?? ""
        let subrole = axString(child, "AXSubrole") ?? ""
        if isSheetLike(role, subrole) && axBool(child, "AXHidden") != true {
            throw ProtectedDesktopStep.privateInput
        }
        if role == "AXToolbar" {
            try senseProtectChrome(child, role: role, depth: 0, remaining: &chromeBudget, check: check)
        }
    }
    let title = axString(element, "AXTitle") ?? ""
    guard !sensePrivateTitle(title) else { throw ProtectedDesktopStep.privateInput }
    return SenseWindowSnapshot(element: element, title: title, frame: frame, number: number)
}

private func senseLocateWindow(_ app: SenseApp, ax: AXUIElement, token: String?,
                               check: () throws -> Void) throws -> SenseWindowSnapshot? {
    try check()
    if let token {
        guard token.count == 64, let expected = UInt32(token.prefix(8), radix: 16) else { return nil }
        for element in (try senseElements(ax, "AXWindows") ?? []).prefix(24) {
            try check()
            guard let frame = senseFrame(element), windowNumber(pid: app.pid, frame: frame) == expected else { continue }
            guard let snapshot = try senseWindow(element, app: app, frame: frame, number: expected, check: check),
                  snapshot.token(for: app) == token else { return nil }
            return snapshot
        }
        return nil
    }
    guard let element = senseElement(axCopy(ax, "AXFocusedWindow")), let frame = senseFrame(element) else { return nil }
    return try senseWindow(element, app: app, frame: frame, number: windowNumber(pid: app.pid, frame: frame),
                           check: check)
}

private func senseVisibleTree(_ window: SenseWindowSnapshot, pid: pid_t,
                               check: () throws -> Void) throws -> [(AXUIElement, String)] {
    var queue = [(window.element, 0)]
    var visible: [(AXUIElement, String)] = []
    var cursor = 0
    let deadline = ProcessInfo.processInfo.systemUptime + 2.4
    while cursor < queue.count {
        try check()
        guard queue.count <= 800, ProcessInfo.processInfo.systemUptime < deadline else { throw SenseUnavailable.incomplete }
        let (element, depth) = queue[cursor]
        cursor += 1
        var owner: pid_t = 0
        guard depth <= 24, AXUIElementGetPid(element, &owner) == .success, owner == pid else {
            throw SenseUnavailable.incomplete
        }
        if axBool(element, "AXHidden") == true { continue }
        guard let role = axString(element, "AXRole") else { throw SenseUnavailable.incomplete }
        let subrole = depth == 0 ? "" : axString(element, "AXSubrole") ?? ""
        try senseProtect(element, role: role, subrole: subrole)
        if senseStaticRoles.contains(role), let frame = senseFrame(element), window.frame.intersects(frame) {
            visible.append((element, role))
        }
        let onscreen = senseVisibleChildRoles.contains(role) ? try senseElements(element, "AXVisibleChildren") : nil
        let children = try onscreen ?? senseElements(element, "AXChildren") ?? []
        guard children.count <= 800 - queue.count else { throw SenseUnavailable.incomplete }
        queue.append(contentsOf: children.map { ($0, depth + 1) })
    }
    return visible
}

private func senseExcerpt(_ visible: [(AXUIElement, String)], selected: AXUIElement?,
                           window: SenseWindowSnapshot, check: () throws -> Void) throws -> String? {
    if let selected, axString(selected, "AXRole") == "AXTextArea",
       let owner = senseElement(axCopy(selected, "AXWindow")), CFEqual(owner, window.element),
       let text = axString(selected, "AXSelectedText")?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
        try check()
        guard !sensePrivateText(text) else { throw ProtectedDesktopStep.privateInput }
        return String(text.prefix(6000))
    }
    var lines: [String] = []
    var included: Set<String> = []
    var remaining = 6000
    for (element, role) in visible {
        try check()
        if role == "AXTextArea" {
            var editable = DarwinBoolean(true)
            guard AXUIElementIsAttributeSettable(element, "AXValue" as CFString, &editable) == .success,
                  !editable.boolValue else { continue }
        }
        guard let raw = axString(element, "AXValue") ?? axString(element, "AXTitle") else { continue }
        let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sensePrivateText(line) else { throw ProtectedDesktopStep.privateInput }
        guard !line.isEmpty, included.insert(line).inserted else { continue }
        let clipped = String(line.prefix(remaining))
        lines.append(clipped)
        remaining -= clipped.count + 1
        if remaining <= 0 { break }
    }
    let excerpt = lines.joined(separator: "\n")
    guard !sensePrivateText(excerpt) else { throw ProtectedDesktopStep.privateInput }
    return excerpt.isEmpty ? nil : excerpt
}

// ScreenCaptureKit must be called for a single verified window. This wait
// checks the host and desktop while callbacks are pending.
private final class SenseReply<Value>: @unchecked Sendable {
    private let ready = DispatchSemaphore(value: 0)
    private var value: Value?

    func finish(_ value: Value?) {
        self.value = value
        ready.signal()
    }

    func wait(until deadline: TimeInterval, check: () throws -> Void) throws -> Value? {
        while ProcessInfo.processInfo.systemUptime < deadline {
            try check()
            if ready.wait(timeout: .now() + 0.035) == .success {
                try check()
                return value
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.01))
        }
        return nil
    }
}

@available(macOS 14.0, *)
private func sensePicture(_ snapshot: SenseWindowSnapshot, app: SenseApp,
                          check: () throws -> Void, revalidate: () throws -> Void) throws -> String? {
    guard let number = snapshot.number, CGPreflightScreenCaptureAccess() else { return nil }
    try revalidate()
    let content = SenseReply<SCShareableContent>()
    let deadline = ProcessInfo.processInfo.systemUptime + 2.6
    SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { result, _ in
        content.finish(result)
    }
    guard let shareable = try content.wait(until: deadline, check: check),
          let candidate = shareable.windows.first(where: {
              $0.windowID == number && $0.owningApplication?.processID == app.pid &&
              $0.owningApplication?.bundleIdentifier == app.bundle && $0.windowLayer == 0
          }) else { return nil }
    try revalidate()
    guard CGPreflightScreenCaptureAccess() else { return nil }
    let settings = SCStreamConfiguration()
    let frame = snapshot.frame
    let scale = min(1, 1440 / max(frame.width, frame.height))
    settings.width = max(1, Int(frame.width * scale))
    settings.height = max(1, Int(frame.height * scale))
    settings.showsCursor = false
    settings.ignoreShadowsSingleWindow = true
    let result = SenseReply<CGImage>()
    SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: candidate),
                                     configuration: settings) { image, _ in result.finish(image) }
    guard let image = try result.wait(until: deadline, check: check) else { return nil }
    try revalidate()
    switch recognizeAccurateText(image, maxLength: 16_000, timeout: 1.6) {
    case .recognized(let text):
        guard !sensePrivateText(text) else { throw ProtectedDesktopStep.privateInput }
    case .empty: break
    case .timedOut, .unavailable: return nil
    }
    try revalidate()
    guard CGPreflightScreenCaptureAccess() else { return nil }
    let bitmap = NSBitmapImageRep(cgImage: image)
    for quality in [0.7, 0.5, 0.35] {
        if let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: quality]),
           jpeg.count <= 160_000 { return jpeg.base64EncodedString() }
    }
    return nil
}

private func senseWindowList(_ permits: [String: SensePermit], front: NSRunningApplication,
                             check: () throws -> Void) throws -> [[String: Any]] {
    guard AXIsProcessTrusted() else { return [] }
    var matches: [[String: Any]] = []
    let deadline = ProcessInfo.processInfo.systemUptime + 3
    let apps = [front] + NSWorkspace.shared.runningApplications.filter { $0.processIdentifier != front.processIdentifier }
    for running in apps {
        try check()
        guard ProcessInfo.processInfo.systemUptime < deadline, matches.count < 24 else { break }
        guard let app = try? senseApp(running, permits: permits), app.permit.level != .app else { continue }
        let ax = senseAXApp(app)
        let windows: [AXUIElement]
        do {
            _ = try senseFocusedElement(ax)
            windows = try senseElements(ax, "AXWindows") ?? []
        } catch {
            continue
        }
        for window in windows.prefix(24) {
            try check()
            guard ProcessInfo.processInfo.systemUptime < deadline, matches.count < 24 else { break }
            guard let frame = senseFrame(window), let number = windowNumber(pid: app.pid, frame: frame),
                  let snapshot = try? senseWindow(window, app: app, frame: frame, number: number, check: check),
                  let token = snapshot.token(for: app) else { continue }
            var entry = app.metadata
            entry["pid"] = Int(app.pid)
            entry["token"] = token
            entry["title"] = String(snapshot.title.prefix(240))
            matches.append(entry)
        }
    }
    try check()
    guard AXIsProcessTrusted() else { return [] }
    return matches
}

private func senseCapture(_ permits: [String: SensePermit], target: [String: Any]?, front: NSRunningApplication,
                          manual: Bool, preferSelection: Bool, check: @escaping () throws -> Void) throws -> [String: Any] {
    var token: String?
    var running: NSRunningApplication? = front
    if let target {
        guard manual, let pid = target["pid"] as? Int32, pid > 0,
              let bundle = target["bundle"] as? String, let id = target["token"] as? String,
              let selected = NSRunningApplication(processIdentifier: pid),
              selected.bundleIdentifier?.lowercased() == bundle.lowercased() else { return [:] }
        running = selected
        token = id
    }
    guard let app = try senseApp(running, permits: permits) else { return [:] }
    var context = app.metadata
    var depth = SenseLevel.app
    let vision = app.permit.vision && CGPreflightScreenCaptureAccess()
    if app.permit.level == .app && !vision || !AXIsProcessTrusted() {
        try check()
        return target == nil ? ["context": context, "level": depth.rawValue] : [:]
    }
    let ax = senseAXApp(app)
    _ = try senseFocusedElement(ax)
    guard let window = try senseLocateWindow(app, ax: ax, token: token, check: check) else {
        try check()
        return target == nil ? ["context": context, "level": depth.rawValue] : [:]
    }
    let readsBody = app.permit.level == .content || vision
    let document = readsBody ? axString(window.element, "AXDocument") : nil
    let revalidate = {
        try check()
        guard AXIsProcessTrusted(), senseSameApp(app.running, NSRunningApplication(processIdentifier: app.pid)),
              let latest = try senseLocateWindow(app, ax: ax, token: token, check: check),
              CFEqual(window.element, latest.element), window.title == latest.title,
              window.number == latest.number, window.frame == latest.frame else { throw SenseUnavailable.changed }
        if readsBody && document != axString(latest.element, "AXDocument") { throw SenseUnavailable.changed }
        _ = try senseFocusedElement(ax)
        try check()
    }
    if app.permit.level != .app {
        context["title"] = String(window.title.prefix(240))
        depth = .window
    }
    if readsBody {
        let tree: [(AXUIElement, String)]?
        do {
            tree = try senseVisibleTree(window, pid: app.pid, check: check)
        } catch SenseUnavailable.incomplete {
            tree = nil
        }
        if let tree {
            try revalidate()
            if app.permit.level == .content && !vision {
                let selected = manual || preferSelection ? try senseFocusedElement(ax) : nil
                if let text = try senseExcerpt(tree, selected: selected, window: window, check: check) {
                    context["text"] = text
                    depth = .content
                }
            }
            if #available(macOS 14.0, *), vision,
               let jpeg = try sensePicture(window, app: app, check: check, revalidate: revalidate) {
                context["jpeg"] = jpeg
            }
        }
    }
    try revalidate()
    return ["context": context, "level": depth.rawValue]
}

func companionSense(_ action: String, request: [String: Any], checkHost: @escaping () throws -> Void) throws -> [String: Any] {
    switch action {
    case "companionSenseApps":
        let apps = try listComputerApps(query: "").compactMap { row -> [String: String]? in
            guard let bundle = row["bundleId"] as? String, let name = row["name"] as? String,
                  !senseBlockedApp(bundle, name) else { return nil }
            return ["bundle": bundle, "name": name]
        }
        return ["apps": apps]
    case "companionSenseStatus":
        let ax = AXIsProcessTrusted()
        return ["app": true, "window": ax, "content": ax, "vision": ax && CGPreflightScreenCaptureAccess(),
                "locked": !senseUnlocked()]
    default:
        break
    }
    let permits = sensePermits(request)
    guard !permits.isEmpty, let front = NSWorkspace.shared.frontmostApplication else { return [:] }
    let deadline = ProcessInfo.processInfo.systemUptime + 8
    let check = {
        try checkHost()
        guard ProcessInfo.processInfo.systemUptime < deadline, senseUnlocked(),
              senseSameApp(front, NSWorkspace.shared.frontmostApplication) else { throw SenseUnavailable.changed }
        if IsSecureEventInputEnabled() { throw ProtectedDesktopStep.privateInput }
    }
    do {
        try check()
        switch action {
        case "companionSenseWindows":
            return ["windows": try senseWindowList(permits, front: front, check: check)]
        case "companionSenseCapture":
            let target = request["target"] as? [String: Any]
            guard request["target"] == nil || target != nil else { return [:] }
            return try senseCapture(permits, target: target,
                                    front: front, manual: request["manual"] as? Bool == true,
                                    preferSelection: request["preferSelection"] as? Bool == true, check: check)
        default:
            return [:]
        }
    } catch is ProtectedDesktopStep {
        return ["protected": true]
    } catch is SenseUnavailable {
        return [:]
    }
}
