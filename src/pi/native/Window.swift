import AppKit
import ScreenCaptureKit
import Carbon.HIToolbox
import CryptoKit
import ApplicationServices
import Security

// MARK: - 契约与限制

private let maxDepth = 24
private let maxNodes = 6000
private let maxElements = 200
private let maxValueChars = 4096
private let maxLabelChars = 200
private let maxInputBytes = 1_048_576
private let maxTraversalSeconds: TimeInterval = 3.0
private let maxCandidateWindows = 16

private let attrRole = "AXRole"
private let attrSubrole = "AXSubrole"
private let attrRoleDescription = "AXRoleDescription"
private let attrTitle = "AXTitle"
private let attrDescription = "AXDescription"
private let attrHelp = "AXHelp"
private let attrValue = "AXValue"
private let attrEnabled = "AXEnabled"
private let attrHidden = "AXHidden"
private let attrPosition = "AXPosition"
private let attrSize = "AXSize"
private let attrChildren = "AXChildren"
private let attrIdentifier = "AXIdentifier"
private let attrPlaceholder = "AXPlaceholderValue"
private let attrSelectedText = "AXSelectedText"
private let attrSelectedTextRange = "AXSelectedTextRange"
private let attrFocusedWindow = "AXFocusedWindow"
private let attrWindows = "AXWindows"
private let attrModal = "AXModal"

private let pressableRoles: Set<String> = [
    "AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton",
    "AXLink", "AXRow", "AXMenuItem", "AXMenuBarItem", "AXDisclosureTriangle",
    "AXCell", "AXTab", "AXScrollBar"
]

private let editableRoles: Set<String> = [
    "AXTextArea", "AXTextField", "AXComboBox", "AXSearchField"
]

private let excludedRoles: Set<String> = [
    "AXGroup", "AXSplitGroup", "AXLayoutArea", "AXLayoutItem",
    "AXScrollArea", "AXUnknown", "AXToolbar", "AXImage", "AXWindow", "AXTabGroup"
]

private struct Failure: Error {
    let message: String
}

private func fail(_ message: String) -> Failure {
    Failure(message: message)
}

// MARK: - 稳定哈希

private struct StableHash {
    private var h: UInt64 = 0xcbf29ce484222325

    mutating func add(_ s: String) {
        for b in s.utf8 {
            h ^= UInt64(b)
            h = h &* 0x100000001b3
        }
        h ^= 0xff
        h = h &* 0x100000001b3
    }

    mutating func add(_ v: Int) {
        add(String(v))
    }

    func hex() -> String {
        let s = String(h, radix: 16)
        return String(repeating: "0", count: max(0, 16 - s.count)) + s
    }
}

private func fixed2(_ v: CGFloat) -> Int {
    Int((v * 100).rounded())
}

private func logicalPoints(_ v: CGFloat) -> Double {
    (Double(v) * 100).rounded() / 100
}

private func clip(_ s: String, _ limit: Int) -> String {
    if s.count <= limit { return s }
    return String(s.prefix(limit)) + "…"
}

private func firstNonEmpty(_ values: [String]) -> String {
    for v in values {
        let t = v.trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { return t }
    }
    return ""
}

// MARK: - AX 读取工具

func axCopy(_ el: AXUIElement, _ attr: String) -> CFTypeRef? {
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &raw) == .success else { return nil }
    return raw
}

private func axElement(_ raw: CFTypeRef) -> AXUIElement {
    unsafeBitCast(raw, to: AXUIElement.self)
}

func axString(_ el: AXUIElement, _ attr: String) -> String? {
    guard let raw = axCopy(el, attr) else { return nil }
    if let s = raw as? String { return s }
    if let n = raw as? NSNumber { return n.stringValue }
    return nil
}

func axBool(_ el: AXUIElement, _ attr: String) -> Bool? {
    guard let raw = axCopy(el, attr) else { return nil }
    if let n = raw as? NSNumber { return n.boolValue }
    return nil
}

private func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    guard let raw = axCopy(el, attrChildren) else { return [] }
    return (raw as? [AXUIElement]) ?? []
}

func axPoint(_ el: AXUIElement, _ attr: String) -> CGPoint? {
    guard let raw = axCopy(el, attr), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
    let v = unsafeBitCast(raw, to: AXValue.self)
    var p = CGPoint.zero
    return AXValueGetValue(v, .cgPoint, &p) ? p : nil
}

func axSize(_ el: AXUIElement, _ attr: String) -> CGSize? {
    guard let raw = axCopy(el, attr), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
    let v = unsafeBitCast(raw, to: AXValue.self)
    var s = CGSize.zero
    return AXValueGetValue(v, .cgSize, &s) ? s : nil
}

private func axRange(_ el: AXUIElement, _ attr: String) -> CFRange? {
    guard let raw = axCopy(el, attr), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
    let v = unsafeBitCast(raw, to: AXValue.self)
    var r = CFRange(location: 0, length: 0)
    return AXValueGetValue(v, .cfRange, &r) ? r : nil
}

private func axSettable(_ el: AXUIElement, _ attr: String) -> Bool {
    var settable = DarwinBoolean(false)
    let err = AXUIElementIsAttributeSettable(el, attr as CFString, &settable)
    return err == .success && settable.boolValue
}

private func axActions(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    let err = AXUIElementCopyActionNames(el, &names)
    guard err == .success, let names = names else { return [] }
    return (names as? [String]) ?? []
}

// MARK: - 目标应用与窗口

private struct TargetApp {
    let pid: pid_t
    let bundleId: String
    let name: String
}

private struct WindowInfo {
    let element: AXUIElement
    let title: String
    let fingerprint: String
    let number: CGWindowID?
}

func isBlockedApp(bundleId: String, name: String, url: URL?) -> Bool {
    let bid = bundleId.lowercased()
    let nm = name.lowercased()
    let path = url?.resolvingSymlinksInPath().path.lowercased() ?? ""

    if let own = Bundle.main.bundleIdentifier?.lowercased(), !own.isEmpty, bid == own {
        return true
    }
    let nameTokens: [String] = [
        "password", "passcode", "passphrase", "keychain", "security agent", "securityagent",
        "loginwindow", "login window", "screen saver", "screensaver", "lock screen",
        "lockscreen", "system settings", "system preferences", "1password", "onepassword",
        "bitwarden", "lastpass", "dashlane", "keepass", "enpass", "roboform",
        "nordpass", "proton pass", "protonpass", "strongbox", "authenticator", "friend", "forest",
        "密码", "口令", "钥匙串", "安全代理", "登录窗口", "锁屏", "系统设置",
        "系统偏好", "偏好设置", "系统安全", "森林"
    ]
    if nameTokens.contains(where: { nm.contains($0) }) { return true }

    let pathTokens: [String] = [
        "/securityagent.app", "/loginwindow.app", "/screensaverengine.app",
        "/system settings.app", "/system preferences.app", "/passwords.app",
        "/keychain access.app", "/systemuiserver.app", "/friend.app", "/forest.app", "/forest pi.app",
        "/openandsavepanel"
    ]
    if pathTokens.contains(where: { path.contains($0) }) { return true }
    return false
}

private func targetApp(expectedPid: pid_t?) throws -> TargetApp {
    let chosen: NSRunningApplication?
    if let pid = expectedPid {
        chosen = NSRunningApplication(processIdentifier: pid)
    } else {
        chosen = NSWorkspace.shared.frontmostApplication
    }
    guard let app = chosen else { throw fail("目标应用已退出，请重新选择。") }
    let pid = app.processIdentifier
    guard pid > 0, !app.isTerminated, app.isFinishedLaunching else {
        throw fail("目标应用尚未就绪")
    }
    guard app.activationPolicy == .regular else {
        throw fail("当前应用不是普通图形界面应用")
    }
    guard let bid = app.bundleIdentifier, !bid.isEmpty else {
        throw fail("当前应用不受支持")
    }
    let name = app.localizedName ?? bid
    guard allowsComputerApp(bid), !isBlockedApp(bundleId: bid, name: name, url: app.bundleURL) else {
        throw ProtectedDesktopStep.privateInput
    }
    return TargetApp(pid: pid, bundleId: bid, name: name)
}

func isSheetLike(_ role: String, _ subrole: String) -> Bool {
    if role == "AXSheet" || role == "AXDialog" { return true }
    if subrole == "AXSheet" || subrole == "AXDialog" || subrole == "AXSystemDialog" { return true }
    return false
}

// A scene classification can be relaxed for this task. Credential fields,
// system dialogs, secure input and actions with separate consent cannot.
enum DesktopPrivacy {
    case legacy, guarded, authorized

    static func policy(action: String, request: [String: Any]) throws -> DesktopPrivacy {
        let allowed = ["freefallTarget", "startForeground", "foregroundInput", "watchInput", "ticketProbe", "ticketOpen",
                       "noteInspect", "noteAppend"].contains(action)
            || (action == "inspect" && request["singleWindow"] as? Bool == true)
            || (action == "screenshot" && request["scope"] != nil)
            || (action == "setText" && request["window"] != nil)
        guard let flag = request["allowSensitive"] else { return allowed && action != "setText" ? .guarded : .legacy }
        guard CFGetTypeID(flag as AnyObject) == CFBooleanGetTypeID() else { throw fail("敏感操作授权参数无效") }
        guard flag as? Bool == true else { return allowed ? .guarded : .legacy }
        let resolving = action == "freefallTarget" && request["perceptionTarget"] as? Bool == true
        guard allowed, resolving || request["pid"] != nil else { throw fail("敏感操作缺少核准目标") }
        return .authorized
    }

    static let fieldKeys = ["password", "passcode", "passphrase", "keychain", "secret", "token", "credential",
                            "密码", "口令", "密钥", "钥匙串", "验证码", "恢复码", "助记词", "银行卡号",
                            "security code", "card number", "one-time code", "verification code", "cvv", "cvc",
                            "api key", "api_key", "private key", "client secret", "私钥", "恢复密钥"]
    private static let sceneKeys = ["secure", "安全", "解锁", "付款", "支付", "转账", "银行卡", "信用卡",
                                    "银行账户", "财务", "financial", "身份验证", "登录", "payment", "checkout", "sign in", "log in",
                                    "online banking", "credit card", "authentication", "sensitive", "敏感"]
    // Compiled once per helper. A classified label alone is not a secret value.
    private static let secrets = try! NSRegularExpression(pattern: #"(?i)(-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{15,}|AKIA[A-Z0-9]{16})\b|\bbearer[\t ]+[a-z0-9._~+/=-]{12,}|(?:password|passcode|passphrase|verification code|recovery code|api[-_ ]?key|access[-_ ]?token|client[-_ ]?secret|密码|口令|验证码|恢复码|访问令牌|密钥|助记词|银行卡号)\s*[:：=]\s*\S+|(?:验证码|动态码|verification code)\s*(?:为|is)?\s*\d{4,8}\b)"#)
    static func containsSecret(_ text: String) -> Bool {
        !text.isEmpty && secrets.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    func blocks(_ text: String, role: String = "", subrole: String = "") -> Bool {
        let type = (role + " " + subrole).lowercased()
        if ["secure", "password", "passcode", "passphrase", "keychain", "secret", "credential"].contains(where: type.contains) { return true }
        let value = text.lowercased()
        if Self.containsSecret(value) { return true }
        let credential = Self.fieldKeys.contains(where: value.contains)
        if credential && (self != .authorized || editableRoles.contains(role)) { return true }
        if self == .legacy { return ["secure", "安全", "解锁"].contains(where: value.contains) }
        return self == .guarded && Self.sceneKeys.contains(where: value.contains)
    }

    func checkTitle(_ title: String) throws {
        if self != .legacy && blocks(title) { throw ProtectedDesktopStep.privateInput }
    }
}

func isSecureElement(_ el: AXUIElement, role: String, subrole: String, privacy: DesktopPrivacy = .legacy) -> Bool {
    // No AXValue reads on a protected control.
    if privacy.blocks("", role: role, subrole: subrole) { return true }
    let meta = [attrRoleDescription, attrTitle, attrDescription, attrPlaceholder, attrHelp, attrIdentifier]
        .compactMap { axString(el, $0) }.joined(separator: " ")
    return privacy.blocks(meta, role: role, subrole: subrole)
}

private func windowFingerprint(_ win: AXUIElement, pid: pid_t, number: CGWindowID?, role: String, subrole: String,
                               title: String, pos: CGPoint, size: CGSize) -> String {
    var h = StableHash()
    h.add("w3")
    h.add(Int(number ?? 0))
    h.add(Int(pid))
    let app = NSRunningApplication(processIdentifier: pid)
    h.add(app?.bundleIdentifier ?? "")
    h.add(String(app?.launchDate?.timeIntervalSinceReferenceDate.bitPattern ?? 0))
    h.add(axString(win, "AXDocument") ?? "")
    h.add(role)
    h.add(subrole)
    h.add(title)
    h.add(fixed2(pos.x))
    h.add(fixed2(pos.y))
    h.add(fixed2(size.width))
    h.add(fixed2(size.height))
    return "win-" + h.hex()
}

private func ensureNoSheet(appEl: AXUIElement) throws {
    if let rawWins = axCopy(appEl, attrWindows), let wins = rawWins as? [AXUIElement] {
        for w in wins {
            if axBool(w, attrHidden) == true { continue }
            let wr = axString(w, attrRole) ?? ""
            let ws = axString(w, attrSubrole) ?? ""
            if isSheetLike(wr, ws) {
                throw ProtectedDesktopStep.privateInput
            }
        }
    }
}

private func validateWindow(_ win: AXUIElement, appPid: pid_t, metadataOnly: Bool = false) throws -> WindowInfo {
    let role = axString(win, attrRole) ?? ""
    let subrole = axString(win, attrSubrole) ?? ""
    if isSheetLike(role, subrole) || role != "AXWindow" {
        throw ProtectedDesktopStep.privateInput
    }
    if subrole != "AXStandardWindow" && subrole != "AXDesktopWindow" && !subrole.isEmpty {
        throw ProtectedDesktopStep.privateInput
    }
    if axBool(win, "AXMinimized") == true { throw fail("目标窗口已最小化，已暂停操作。") }
    if axBool(win, attrHidden) == true || axBool(win, attrModal) == true {
        throw ProtectedDesktopStep.privateInput
    }
    if !metadataOnly {
        for child in axChildren(win) {
            if axBool(child, attrHidden) == true { continue }
            let cr = axString(child, attrRole) ?? ""
            let csr = axString(child, attrSubrole) ?? ""
            if isSheetLike(cr, csr) {
                throw ProtectedDesktopStep.privateInput
            }
        }
    }
    let title = axString(win, attrTitle) ?? ""
    let titleLower = title.lowercased()
    let blockedTitles = ["loginwindow", "登录窗口", "锁屏", "screen locked"]
    if blockedTitles.contains(where: { titleLower.contains($0) }) {
        throw ProtectedDesktopStep.privateInput
    }
    let pos = axPoint(win, attrPosition) ?? .zero
    let size = axSize(win, attrSize) ?? .zero
    let number = windowNumber(pid: appPid, frame: CGRect(origin: pos, size: size))
    let fp = windowFingerprint(win, pid: appPid, number: number, role: role, subrole: subrole, title: title, pos: pos, size: size)
    return WindowInfo(element: win, title: title, fingerprint: fp, number: number)
}

private func focusedWindow(appPid: pid_t, requireNoSheet: Bool = true, metadataOnly: Bool = false) throws -> WindowInfo {
    let appEl = AXUIElementCreateApplication(appPid)
    _ = AXUIElementSetMessagingTimeout(appEl, 1.5)
    guard let raw = axCopy(appEl, attrFocusedWindow) ?? axCopy(appEl, "AXMainWindow") else {
        throw fail("未找到当前聚焦窗口")
    }
    let win = axElement(raw)
    _ = AXUIElementSetMessagingTimeout(win, 1.5)
    let info = try validateWindow(win, appPid: appPid, metadataOnly: metadataOnly)
    if requireNoSheet { try ensureNoSheet(appEl: appEl) }
    return info
}

// Resolve a specific background window by its fingerprint. Never activates the app.
private func matchingWindow(appPid: pid_t, windowFp: String) throws -> WindowInfo {
    let appEl = AXUIElementCreateApplication(appPid)
    _ = AXUIElementSetMessagingTimeout(appEl, 1.5)
    guard let rawWins = axCopy(appEl, attrWindows), let wins = rawWins as? [AXUIElement] else {
        throw fail("窗口指纹不匹配")
    }
    try ensureNoSheet(appEl: appEl)
    var found: WindowInfo?
    for w in wins {
        _ = AXUIElementSetMessagingTimeout(w, 1.5)
        guard let info = try? validateWindow(w, appPid: appPid, metadataOnly: true),
              info.fingerprint == windowFp else { continue }
        if found != nil { throw fail("窗口标识不唯一") }
        let target = try validateWindow(w, appPid: appPid)
        guard target.fingerprint == windowFp else { throw fail("窗口指纹不匹配") }
        found = target
    }
    guard let win = found else { throw fail("窗口指纹不匹配") }
    return win
}

private func verifiedWindow(_ window: AXUIElement, appPid: pid_t) throws -> WindowInfo {
    let appEl = AXUIElementCreateApplication(appPid)
    _ = AXUIElementSetMessagingTimeout(appEl, 1.5)
    guard let rawWins = axCopy(appEl, attrWindows), let wins = rawWins as? [AXUIElement],
          wins.contains(where: { CFEqual($0, window) }) else {
        throw fail("窗口指纹不匹配")
    }
    return try validateWindow(window, appPid: appPid)
}

private func resolveWindow(appPid: pid_t, windowFp: String?) throws -> WindowInfo {
    if let fp = windowFp, !fp.isEmpty {
        return try matchingWindow(appPid: appPid, windowFp: fp)
    }
    return try focusedWindow(appPid: appPid)
}

private func safeCandidateWindows(appPid: pid_t, bundleId: String) -> [WindowInfo] {
    let appEl = AXUIElementCreateApplication(appPid)
    _ = AXUIElementSetMessagingTimeout(appEl, 1.5)
    guard let rawWins = axCopy(appEl, attrWindows), let wins = rawWins as? [AXUIElement] else { return [] }
    var result: [WindowInfo] = []
    let deadline = ProcessInfo.processInfo.systemUptime + 2.0
    for w in wins.prefix(32) {
        if result.count >= maxCandidateWindows || ProcessInfo.processInfo.systemUptime > deadline { break }
        _ = AXUIElementSetMessagingTimeout(w, 1.5)
        guard let info = try? validateWindow(w, appPid: appPid) else { continue }
        let collected = collectElements(win: w, bundleId: bundleId, pid: appPid, windowFp: info.fingerprint)
        if collected.blocked || collected.timedOut { continue }
        result.append(info)
    }
    return result
}

// MARK: - 控件策略

func isPressAllowed(role: String, candidates: [String], identifier: String, privacy: DesktopPrivacy = .legacy) -> Bool {
    guard pressableRoles.contains(role) else { return false }
    let meta = (candidates + [identifier]).joined(separator: " ").lowercased()
    if privacy.blocks(meta, role: role) { return false }
    let denied = [
        "password", "passcode", "passphrase", "keychain",
        "unlock", "authorize", "密码", "口令", "钥匙串", "解锁", "授权",
        "付款", "支付", "购买", "下单", "删除", "移到废纸篓", "覆盖", "替换", "抹掉", "发送", "发布", "提交",
        "分享", "转账", "登录", "允许", "确认", "安装", "保存", "send", "publish", "submit", "delete",
        "trash", "overwrite", "replace", "purchase", "payment", "check out", "buy now", "approve",
        "pay now", "confirm", "allow", "sign in", "install", "save"
    ]
    // An information link in a classified page has no financial side effect.
    // The action itself must be unambiguous, including any hidden AX identifier.
    let navigation = #"^(?:查看|打开)?(?:支付|付款|转账|登录)(?:详情|明细|记录|历史|说明)$|^(?:view )?(?:payment|sign in) (?:details|history)$"#
    if privacy == .authorized && candidates.contains(where: { $0.lowercased().range(of: navigation, options: .regularExpression) != nil }) {
        return (candidates + [identifier]).allSatisfy { candidate in
            let value = candidate.lowercased()
            return value.range(of: navigation, options: .regularExpression) != nil || !denied.contains(where: value.contains)
        }
    }
    if denied.contains(where: { meta.contains($0) }) { return false }
    return true
}

// A hit may land on a title or glyph inside a button. Verify the entire path
// up to the selected window before allowing pointer or keyboard input.
private func validateForegroundControl(_ element: AXUIElement, _ window: AXUIElement, _ privacy: DesktopPrivacy) throws {
    var item = element
    for _ in 0...maxDepth {
        if CFEqual(item, window) { return }
        guard let role = axString(item, attrRole) else { throw ForegroundError.changed }
        let subrole = axString(item, attrSubrole) ?? ""
        guard !isSheetLike(role, subrole), !isSecureElement(item, role: role, subrole: subrole, privacy: privacy)
        else { throw ProtectedDesktopStep.privateInput }
        if pressableRoles.contains(role) {
            let labels = [attrTitle, attrDescription, attrValue].compactMap { axString(item, $0) }
            guard isPressAllowed(role: role, candidates: labels, identifier: axString(item, attrIdentifier) ?? "", privacy: privacy)
            else { throw fail("该位置的控件不允许操作") }
        }
        guard let parent = axCopy(item, kAXParentAttribute as String), CFGetTypeID(parent) == AXUIElementGetTypeID()
        else { throw ForegroundError.changed }
        item = axElement(parent)
    }
    throw ForegroundError.changed
}

// MARK: - 控件收集

private struct ElementRecord {
    let id: String
    let role: String
    let label: String
    let value: String?
    let canPress: Bool
    let canSet: Bool
    let element: AXUIElement
    let position: CGPoint
    let size: CGSize
    var relCenter: CGPoint?
}

private struct CollectResult {
    let elements: [ElementRecord]
    let blocked: Bool
    let timedOut: Bool
}

private func makeRecord(_ el: AXUIElement, role: String, subrole: String, bundleId: String, pid: pid_t, windowFp: String, privacy: DesktopPrivacy = .legacy) -> ElementRecord? {
    makeRecordCore(el, role: role, subrole: subrole, bundleId: bundleId, pid: pid, windowFp: windowFp, prefiltered: false, privacy: privacy)
}

private func makeRecordCore(_ el: AXUIElement, role: String, subrole: String, bundleId: String, pid: pid_t, windowFp: String, prefiltered: Bool, privacy: DesktopPrivacy) -> ElementRecord? {
    if !prefiltered {
        if axBool(el, attrHidden) == true { return nil }
        if isSecureElement(el, role: role, subrole: subrole, privacy: privacy) { return nil }
    }
    guard let pos = axPoint(el, attrPosition),
          let size = axSize(el, attrSize),
          size.width > 0, size.height > 0 else {
        return nil
    }
    let title = axString(el, attrTitle) ?? ""
    let desc = axString(el, attrDescription) ?? ""
    let placeholder = axString(el, attrPlaceholder) ?? ""
    let help = axString(el, attrHelp) ?? ""
    let identifier = axString(el, attrIdentifier) ?? ""
    let rawValue = axString(el, attrValue)
    let valueText = rawValue ?? ""
    if privacy != .legacy && DesktopPrivacy.containsSecret(valueText) { return nil }

    var label = firstNonEmpty([title, desc, placeholder])
    if label.isEmpty {
        if role == "AXStaticText" {
            label = firstNonEmpty([valueText])
        } else if role == "AXTextArea" || role == "AXTextField" {
            label = firstNonEmpty([help])
        } else if pressableRoles.contains(role) {
            label = firstNonEmpty([valueText, help])
        } else {
            label = firstNonEmpty([help, valueText])
        }
    }
    if label.isEmpty {
        label = firstNonEmpty([axString(el, attrRoleDescription) ?? ""])
    }
    label = clip(label, maxLabelChars)

    let enabled = axBool(el, attrEnabled) ?? true
    let candidates = [title, desc, valueText]
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }

    let pressAllowed = isPressAllowed(role: role, candidates: candidates, identifier: identifier, privacy: privacy)
    // A text field can be focused with a single, target-bound Freefall click.
    // Never advertise this as a background AXPress action.
    let focusable = privacy != .legacy && ["AXTextField", "AXTextArea", "AXSearchField"].contains(role) &&
        (axSettable(el, attrValue) || axSettable(el, attrSelectedText))
    let canPress = enabled && (focusable || (pressAllowed && axActions(el).contains("AXPress")))

    var canSet = false
    if editableRoles.contains(role), enabled, axSettable(el, attrValue) {
        canSet = true
        if role == "AXTextArea" {
            canSet = canSet && axSettable(el, attrSelectedText) && axSettable(el, attrSelectedTextRange)
        }
    }

    var shownValue: String?
    if let rawValue = rawValue {
        let textRole = editableRoles.contains(role)
        if textRole {
            shownValue = clip(rawValue, maxValueChars)
        } else if !rawValue.isEmpty && rawValue != label {
            shownValue = clip(rawValue, maxValueChars)
        }
    }

    var h = StableHash()
    h.add("e1")
    h.add(Int(pid))
    h.add(windowFp)
    h.add(role)
    h.add(subrole)
    h.add(title)
    h.add(desc)
    h.add(placeholder)
    h.add(help)
    h.add(identifier)
    h.add(rawValue == nil ? "0" : "1")
    h.add(valueText)
    h.add(fixed2(pos.x))
    h.add(fixed2(pos.y))
    h.add(fixed2(size.width))
    h.add(fixed2(size.height))
    let id = "el-" + h.hex()

    return ElementRecord(
        id: id, role: role, label: label, value: shownValue,
        canPress: canPress, canSet: canSet, element: el,
        position: pos, size: size, relCenter: nil
    )
}

private func collectElements(win: AXUIElement, bundleId: String, pid: pid_t, windowFp: String, privacy: DesktopPrivacy = .legacy, metadataOnly: Bool = false) -> CollectResult {
    var out: [ElementRecord] = []
    var visited = 0
    var blocked = false
    var timedOut = false
    let deadline = ProcessInfo.processInfo.systemUptime + maxTraversalSeconds
    let winPos = axPoint(win, attrPosition) ?? .zero

    func expired() -> Bool {
        ProcessInfo.processInfo.systemUptime > deadline
    }

    func walk(_ el: AXUIElement, depth: Int) {
        if blocked || timedOut { return }
        if expired() {
            timedOut = true
            return
        }
        if depth > maxDepth || visited >= maxNodes { return }
        visited += 1
        if axBool(el, attrHidden) == true { return }
        let role = axString(el, attrRole) ?? ""
        let subrole = axString(el, attrSubrole) ?? ""
        if isSheetLike(role, subrole) {
            blocked = true
            return
        }
        if isSecureElement(el, role: role, subrole: subrole, privacy: privacy) { blocked=true;return }
        if !metadataOnly, privacy != .legacy, ["AXStaticText", "AXHeading"].contains(role),
           let value = axString(el, attrValue), privacy.blocks(value, role: role) {
            blocked = true
            return
        }
        let children = axChildren(el)
        if !metadataOnly, !excludedRoles.contains(role), out.count < maxElements {
            if var rec = makeRecordCore(el, role: role, subrole: subrole, bundleId: bundleId, pid: pid, windowFp: windowFp, prefiltered: true, privacy: privacy) {
                rec.relCenter = CGPoint(
                    x: rec.position.x + rec.size.width / 2 - winPos.x,
                    y: rec.position.y + rec.size.height / 2 - winPos.y
                )
                out.append(rec)
            }
        }
        if privacy != .legacy && depth >= maxDepth && !children.isEmpty { timedOut = true }
        if depth < maxDepth {
            for child in children {
                walk(child, depth: depth + 1)
                if blocked || timedOut || visited >= maxNodes { break }
            }
        }
    }

    for child in axChildren(win) {
        walk(child, depth: 1)
        if blocked || timedOut || visited >= maxNodes { break }
    }
    if privacy != .legacy && visited >= maxNodes { timedOut = true }
    return CollectResult(elements: out, blocked: blocked, timedOut: timedOut)
}

private func resolveElement(collected: CollectResult, id: String) throws -> ElementRecord {
    if collected.blocked {
        throw ProtectedDesktopStep.privateInput
    }
    if collected.timedOut {
        throw fail("界面元素读取超时")
    }
    let matches = collected.elements.filter { $0.id == id }
    if matches.isEmpty {
        throw fail("控件已变化或不存在")
    }
    if matches.count > 1 {
        throw fail("控件标识不唯一")
    }
    return matches[0]
}

private func reverifyElement(_ el: AXUIElement, expectedId: String, windowFp: String, bundleId: String, pid: pid_t, privacy: DesktopPrivacy = .legacy) throws -> ElementRecord {
    let role = axString(el, attrRole) ?? ""
    let subrole = axString(el, attrSubrole) ?? ""
    guard let fresh = makeRecord(el, role: role, subrole: subrole, bundleId: bundleId, pid: pid, windowFp: windowFp, privacy: privacy),
          fresh.id == expectedId else {
        throw fail("控件已变化或不存在")
    }
    return fresh
}

// MARK: - 输入解析

private struct Request {
    let privacy: DesktopPrivacy
    let action: String
    let input:[String:Any]
    let pid: pid_t?
    let window: String?
    let element: String?
    let text: String?
}

private func optionalString(_ dict: [String: Any], _ key: String) throws -> String? {
    guard let v = dict[key], !(v is NSNull) else { return nil }
    guard let s = v as? String else { throw fail("参数格式无效") }
    return s
}

// One request per helper. A post is irrevocable even if final validation fails.
private var freefallPosted = false
private var bridge:FriendBridge?
private var monitorStdin = false
private func checkHost() throws {
    if let bridge=bridge,!bridge.connected {throw fail("已停止本次操作")}
    if monitorStdin {
        // In development the host leaves the one-shot request pipe open. EOF or
        // extra input cancels the operation without killing the release handler.
        var pipe = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
        guard poll(&pipe, 1, 0) == 0 else { throw fail("已停止本次操作") }
    }
}
private func parseRequest() throws -> Request {
    let data:Data
    if let bridge=bridge {
        guard let request=bridge.request() else {throw fail("未收到请求")}
        data=request
    } else {
        guard let line = readLine() else { throw fail("缺少输入") }
        data = Data(line.utf8)
    }
    if data.isEmpty { throw fail("缺少输入") }
    if data.count > maxInputBytes { throw fail("输入过大") }
    let obj: Any
    do {
        obj = try JSONSerialization.jsonObject(with: data, options: [])
    } catch {
        throw fail("输入格式无效")
    }
    guard let dict = obj as? [String: Any] else {
        throw fail("输入格式无效")
    }
    guard let action = dict["action"] as? String, !action.isEmpty else {
        throw fail("缺少操作类型")
    }
    monitorStdin = bridge == nil && ["foregroundInput", "startForeground", "noteAppend", "screenshot", "ticketOpen"].contains(action)
    var pid: pid_t?
    if let rawPid = dict["pid"], !(rawPid is NSNull) {
        guard CFGetTypeID(rawPid as AnyObject) != CFBooleanGetTypeID(),
              let num = rawPid as? NSNumber else {
            throw fail("进程标识无效")
        }
        let d = num.doubleValue
        let i = num.intValue
        guard Double(i) == d, i > 0, i <= Int(Int32.max) else {
            throw fail("进程标识无效")
        }
        pid = pid_t(i)
    }
    return Request(
        privacy: try DesktopPrivacy.policy(action: action, request: dict),
        action: action,
        input:dict,
        pid: pid,
        window: try optionalString(dict, "window"),
        element: try optionalString(dict, "element"),
        text: try optionalString(dict, "text")
    )
}

// MARK: - 操作实现

// Match the complete AX title before reading any controls. A duplicate,
// incomplete enumeration or unverified window must not fall back to the foreground.
private func exactWindow(pid: pid_t, title: String) throws -> WindowInfo {
    let application = AXUIElementCreateApplication(pid)
    _ = AXUIElementSetMessagingTimeout(application, 1.5)
    guard !title.isEmpty, title.count <= 300,
          let candidates = axCopy(application,attrWindows) as? [AXUIElement],
          candidates.count <= 64 else { throw fail("无法核对指定窗口") }
    let matches = candidates.filter { axString($0,attrTitle) == title }
    guard matches.count == 1, let candidate = matches.first else {throw fail("找不到唯一匹配的窗口")}
    let verified = try validateWindow(candidate, appPid:pid)
    guard verified.title == title else { throw fail("窗口标题已变化") }
    return verified
}

private func handleInspect(_ req: Request) throws -> [String: Any] {
    let front = try targetApp(expectedPid: req.pid)
    let requestedBundle = req.input["bundleId"] as? String
    if let bundle = requestedBundle, front.bundleId != bundle {
        throw fail("应用已变化，请重新选择。")
    }
    let multiWindow = req.pid != nil && requestedBundle != nil
    let win: WindowInfo
    let exactTitle = req.input["exactTitle"] as? String
    let singleWindow = req.input["singleWindow"] as? Bool == true
    if singleWindow {
        // Do not search other windows (or traverse any controls) to recover
        // from a changed target. Only the original focused window is eligible.
        let current = try focusedWindow(appPid: front.pid, metadataOnly: true)
        guard multiWindow, exactTitle == nil, current.number != nil,
              req.window == nil || current.fingerprint == req.window else { throw ForegroundError.changed }
        try guardPrivateFocus(front.pid, req.privacy)
        win = try validateWindow(current.element, appPid: front.pid)
        guard current.fingerprint == win.fingerprint else { throw ForegroundError.changed }
    } else if req.input["exactTitle"] != nil {
        guard multiWindow, let title = exactTitle, req.window == nil else {throw fail("缺少目标窗口")}
        win = try exactWindow(pid: front.pid, title:title)
    } else if let token = req.window, !token.isEmpty {
        win = try matchingWindow(appPid: front.pid, windowFp: token)
    } else {
        win = try focusedWindow(appPid: front.pid, requireNoSheet: !multiWindow)
    }
    if IsSecureEventInputEnabled() { throw ProtectedDesktopStep.privateInput }
    try req.privacy.checkTitle(win.title)
    let collected = collectElements(win: win.element, bundleId: front.bundleId, pid: front.pid, windowFp: win.fingerprint, privacy: req.privacy)
    if collected.blocked { throw ProtectedDesktopStep.privateInput }
    if collected.timedOut { throw fail("界面元素读取超时") }
    if singleWindow {
        try checkHost()
        let current = try focusedWindow(appPid: front.pid, metadataOnly: true)
        guard current.fingerprint == win.fingerprint, CFEqual(current.element, win.element) else { throw ForegroundError.changed }
        try guardPrivateFocus(front.pid, req.privacy)
    } else {
        try ensureContext(expectedPid:front.pid,windowFp:win.fingerprint)
    }
    let winPos = axPoint(win.element, attrPosition) ?? .zero
    let winSize = axSize(win.element, attrSize) ?? .zero
    let elements: [[String: Any]] = collected.elements.map { rec in
        var d: [String: Any] = [
            "id": rec.id,
            "role": rec.role,
            "label": rec.label,
            "canPress": rec.canPress,
            "canSet": rec.canSet && rec.role=="AXTextArea"
        ]
        if let v = rec.value { d["value"] = v }
        if singleWindow && editableRoles.contains(rec.role) {
            d["focused"] = axBool(rec.element, "AXFocused") == true
            d["editable"] = rec.canPress
        }
        if let c = rec.relCenter {
            d["x"] = logicalPoints(c.x)
            d["y"] = logicalPoints(c.y)
        }
        return d
    }
    var result: [String: Any] = [
        "app": front.name,
        "frontmost": NSWorkspace.shared.frontmostApplication?.processIdentifier == front.pid,
        "foregroundIdentity": win.number != nil,
        "virtualPointer": virtualPointerAvailable(),
        "edited": axBool(win.element,"AXEdited") ?? false,
        "bundleId": front.bundleId,
        "pid": Int(front.pid),
        "window": win.fingerprint,
        "targetId": SHA256.hash(data:Data((front.bundleId + "\u{0}" + (axString(win.element, "AXDocument") ?? win.fingerprint)).utf8)).map { String(format:"%02x",$0) }.joined(),
        "title": win.title,
        "bounds": [
            "x": logicalPoints(winPos.x),
            "y": logicalPoints(winPos.y),
            "width": logicalPoints(winSize.width),
            "height": logicalPoints(winSize.height)
        ],
        "elements": elements
    ]
    if let title = exactTitle {
        let checked = try exactWindow(pid:front.pid, title:title)
        guard checked.fingerprint == win.fingerprint, CFEqual(checked.element,win.element) else {
            throw fail("目标窗口已变化")
        }
        result["exactTitle"] = true
    } else if multiWindow && req.input["singleWindow"] as? Bool != true {
        let candidates = safeCandidateWindows(appPid: front.pid, bundleId: front.bundleId)
        result["windows"] = candidates.map { ["window": $0.fingerprint, "title": $0.title] }
    }
    return result
}

private func ensureContext(expectedPid: pid_t, windowFp: String) throws {
    try checkHost()
    _ = try targetApp(expectedPid: expectedPid)
    _ = try resolveWindow(appPid: expectedPid, windowFp: windowFp)
}

// Yield to the user. Never raise or re-activate a window to continue an action.
private func requireBackground(_ pid: pid_t) throws {
    guard let current = NSWorkspace.shared.frontmostApplication,
          let target = NSRunningApplication(processIdentifier: pid),
          current.processIdentifier != pid, !target.isActive, !target.isTerminated else {
        throw fail("你正在使用目标应用，已暂停操作。请等待用户允许继续，不要重试或切换前台。")
    }
}

// For controls, resolve the virtual pointer in the target app's own AX tree.
// A submitted press is never followed by a second, speculative click.
func pressAtPoint(_ item: AXUIElement, window: AXUIElement, pid: pid_t, validate: () throws -> Void) throws -> Bool {
    let role = axString(item, attrRole) ?? ""
    let subrole = axString(item, attrSubrole) ?? ""
    guard !isSecureElement(item, role: role, subrole: subrole) else { throw ProtectedDesktopStep.privateInput }
    guard pressableRoles.contains(role), axActions(item).contains("AXPress") else { return false }
    let app = try targetApp(expectedPid: pid)
    let current = try verifiedWindow(window, appPid: pid)
    guard let rec = makeRecord(item, role: role, subrole: subrole, bundleId: app.bundleId,
                               pid: pid, windowFp: current.fingerprint), rec.canPress
    else { throw fail("该位置的控件不允许操作") }
    try validate()
    guard AXUIElementPerformAction(item, "AXPress" as CFString) == .success else {
        throw fail("后台点按未确认，请核对结果，不要重复点击。")
    }
    return true
}

private func handlePress(_ req: Request) throws -> [String: Any] {
    guard let windowFp = req.window, !windowFp.isEmpty else { throw fail("缺少窗口指纹") }
    guard let elementId = req.element, !elementId.isEmpty else { throw fail("缺少控件标识") }
    guard let pid = req.pid else { throw fail("缺少进程标识") }
    let front = try targetApp(expectedPid: pid)
    let win = try resolveWindow(appPid: front.pid, windowFp: windowFp)
    if IsSecureEventInputEnabled() { throw ProtectedDesktopStep.privateInput }
    try req.privacy.checkTitle(win.title)
    let collected = collectElements(win: win.element, bundleId: front.bundleId, pid: front.pid, windowFp: win.fingerprint, privacy: req.privacy)
    let rec = try resolveElement(collected: collected, id: elementId)
    guard rec.canPress else { throw fail("该控件不允许按下") }
    try ensureContext(expectedPid: front.pid, windowFp: windowFp)
    let fresh = try reverifyElement(rec.element, expectedId: elementId, windowFp: windowFp, bundleId: front.bundleId, pid: front.pid)
    guard fresh.canPress else { throw fail("该控件不允许按下") }
    try requireBackground(front.pid)
    let err = AXUIElementPerformAction(fresh.element, "AXPress" as CFString)
    guard err == .success else { throw fail("按下操作失败") }
    return ["ok": true]
}

private func canonicalRegularPath(_ path: String) -> Bool {
    guard let raw = realpath(path, nil) else { return false }
    defer { free(raw) }
    return String(cString: raw) == path
}

private func documentURL(_ window: AXUIElement) -> URL? {
    guard let name = axString(window, "AXDocument"), let url = URL(string: name),
          url.isFileURL, url.host?.isEmpty != false || url.host == "localhost",
          ["txt", "md", "csv", "tsv"].contains(url.pathExtension.lowercased()),
          canonicalRegularPath(url.path),
          let values = try? url.resourceValues(forKeys: [.isRegularFileKey,.volumeIsLocalKey]),
          values.isRegularFile == true, values.volumeIsLocal == true else { return nil }
    return url
}

// Only on an explicit save of an already open TextEdit document. Keep the
// original inode open, compare its entire content and append just the suffix.
// Reject any discrepancy instead of rewriting the file from the AX snapshot.
private final class PlainDocument {
    private let file: FileHandle
    private let initial: stat
    let url: URL
    init?(_ url: URL, before: String) {
        guard !url.pathComponents.contains(where: { $0.hasPrefix(".") }),
              before.utf8.count <= 4194304 else { return nil }
        let fd = open(url.path, O_RDWR | O_APPEND | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { return nil }
        let held = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var attrs = stat()
        guard fstat(fd, &attrs) == 0, (attrs.st_mode & S_IFMT) == S_IFREG,
              attrs.st_nlink == 1, attrs.st_uid == getuid(),
              attrs.st_size == before.utf8.count else { return nil }
        file = held
        initial = attrs
        self.url = url
        guard matches(before) else { return nil }
    }

    private func matches(_ text: String) -> Bool {
        var path = stat()
        guard lstat(url.path, &path) == 0, path.st_dev == initial.st_dev, path.st_ino == initial.st_ino,
              path.st_nlink == 1, path.st_size == text.utf8.count else { return false }
        do {
            try file.seek(toOffset: 0)
            let content = try file.read(upToCount: text.utf8.count+1) ?? Data()
            return content == Data(text.utf8)
        } catch { return false }
    }

    // Let NSDocument observe the single coordinated file change. Editing the AX
    // buffer as well would leave it dirty and provoke a later autosave conflict.
    func append(pid: pid_t, win: WindowInfo, el: AXUIElement, before: String, suffix: String) throws -> [String:Any] {
        let after = before + suffix
        let fd = file.fileDescriptor
        var attempted = false
        var saved = false
        var coordinationError: NSError?
        NSFileCoordinator().coordinate(writingItemAt:url, options:[], error:&coordinationError) { location in
            guard location.path == url.path, flock(fd, LOCK_EX | LOCK_NB) == 0 else { return }
            defer { flock(fd, LOCK_UN) }
            do {
                try ensureContext(expectedPid: pid, windowFp: win.fingerprint)
                guard documentURL(win.element) == url, axString(el, attrValue) == before,
                      let range = axRange(el, attrSelectedTextRange), range.length == 0,
                      matches(before) else { return }
                try checkHost()
                try requireBackground(pid)
                let bytes = Data(suffix.utf8)
                attempted = true
                let count = bytes.withUnsafeBytes { Darwin.write(fd,$0.baseAddress,$0.count) }
                saved = count == bytes.count && fsync(fd) == 0 && matches(after)
            } catch { return }
        }
        guard attempted else {
            return ["ok":false, "rejected":true,"reason":"保存前文稿、权限或窗口状态改变，未执行追加。请重新确认。"]
        }
        guard saved && coordinationError == nil else { return ["ok":true,"saveStatus":"uncertain","windowVerified":false] }
        let deadline = ProcessInfo.processInfo.systemUptime + 2
        repeat {
            try checkHost()
            if documentURL(win.element) == url && axString(el,attrValue) == after { break }
            usleep(50000)
        } while ProcessInfo.processInfo.systemUptime < deadline
        let reflected = documentURL(win.element) == url && axString(el,attrValue) == after
        return ["ok":true,"saveStatus":matches(after) ? "saved" : "uncertain","windowVerified":reflected]
    }

}

private func handleSetText(_ req: Request) throws -> [String: Any] {
    guard let windowFp = req.window, !windowFp.isEmpty else { throw fail("缺少窗口指纹") }
    guard let elementId = req.element, !elementId.isEmpty else { throw fail("缺少控件标识") }
    guard let text = req.text else { throw fail("缺少文本") }
    guard !text.isEmpty else { throw fail("文本不能为空") }
    guard !DesktopPrivacy.containsSecret(text) else { throw ProtectedDesktopStep.privateInput }

    guard let pid = req.pid else { throw fail("缺少进程标识") }
    let front = try targetApp(expectedPid: pid)
    let win = try resolveWindow(appPid: front.pid, windowFp: windowFp)
    if IsSecureEventInputEnabled() { throw ProtectedDesktopStep.privateInput }
    try req.privacy.checkTitle(win.title)
    let collected = collectElements(win: win.element, bundleId: front.bundleId, pid: front.pid, windowFp: win.fingerprint, privacy: req.privacy)
    let rec = try resolveElement(collected: collected, id: elementId)

    if rec.role == "AXTextArea" {
        guard rec.canSet else { throw fail("仅可编辑文本区域支持设置文本") }
        let el = rec.element
        guard let oldValue = axString(el, attrValue) else { throw fail("无法读取文本内容") }
        let wantsSave = req.input["save"] as? Bool ?? false
        var saveTarget: PlainDocument?
        if wantsSave {
            try requireBackground(pid)
            guard front.bundleId == "com.apple.TextEdit",
                  NSRunningApplication(processIdentifier: pid)?.bundleURL?.resolvingSymlinksInPath().path == "/System/Applications/TextEdit.app",
                  let named = try? exactWindow(pid: pid, title: win.title), CFEqual(named.element, win.element),
                  let url = documentURL(win.element), axBool(win.element, "AXEdited") != true else {
                return ["ok":false,"rejected":true,"reason":"仅可保存已打开、无未保存编辑的本地 TextEdit 纯文稿。请确认格式与文件路径。"]
            }
            guard let held = PlainDocument(url, before: oldValue) else {
                return ["ok":false,"rejected":true,"reason":"无法核对磁盘原文，未执行追加。请检查文件访问权限、UTF-8 编码和未保存的更改。"]
            }
            try checkHost()
            saveTarget = held
        }
        guard let selection = axRange(el, attrSelectedTextRange) else { throw fail("无法读取当前选区") }
        if selection.length > 0 { throw fail("当前存在文本选区，已拒绝覆盖") }

        if let target = saveTarget {
            return try target.append(pid:pid,win:win,el:el,before:oldValue,suffix:text)
        }
        func restoreSelection() {
            guard (try? requireBackground(front.pid)) != nil else { return }
            var orig = selection
            if let origValue = AXValueCreate(.cfRange, &orig) {
                _ = AXUIElementSetAttributeValue(el, attrSelectedTextRange as CFString, origValue)
            }
        }

        let oldLen = (oldValue as NSString).length
        var endRange = CFRange(location: oldLen, length: 0)
        guard let rangeValue = AXValueCreate(.cfRange, &endRange) else {
            throw fail("无法设置文本选区")
        }
        try requireBackground(front.pid)
        guard AXUIElementSetAttributeValue(el, attrSelectedTextRange as CFString, rangeValue) == .success else {
            restoreSelection()
            throw fail("无法定位追加位置")
        }
        guard let checkRange = axRange(el, attrSelectedTextRange),
              checkRange.location == oldLen, checkRange.length == 0 else {
            restoreSelection()
            throw fail("无法确认追加位置")
        }
        do {
            try ensureContext(expectedPid: front.pid, windowFp: windowFp)
            let fresh = try reverifyElement(el, expectedId: elementId, windowFp: windowFp, bundleId: front.bundleId, pid: front.pid, privacy: req.privacy)
            guard fresh.role == "AXTextArea", fresh.canSet else {
                throw fail("仅可编辑文本区域支持设置文本")
            }
        } catch {
            restoreSelection()
            throw error
        }
        guard axString(el, attrValue) == oldValue, let pending = axRange(el, attrSelectedTextRange),
              pending.location == oldLen, pending.length == 0 else { throw fail("文稿或选区已变化，已停止追加。") }
        try checkHost()
        try requireBackground(front.pid)
        let setErr = AXUIElementSetAttributeValue(el, attrSelectedText as CFString, text as CFString)
        if setErr != .success {
            restoreSelection()
            throw fail("文本写入失败")
        }
        guard let newValue = axString(el, attrValue), newValue == oldValue + text else {
            restoreSelection()
            throw fail("文本写入校验失败")
        }
        return ["ok":true,"saveStatus":"observed","windowVerified":true]
    }

    throw fail("仅支持可验证的文本区域。")
}

// Inspect only protection metadata. Do not read the AX value or the control tree.
private func guardPrivateFocus(_ pid: pid_t, _ privacy: DesktopPrivacy) throws {
    if IsSecureEventInputEnabled() { throw ProtectedDesktopStep.privateInput }
    let front = NSWorkspace.shared.frontmostApplication?.bundleIdentifier?.lowercased() ?? ""
    if ["com.apple.securityagent", "com.apple.authorizationhost", "com.apple.loginwindow",
        "com.apple.passwords", "com.apple.keychainaccess"].contains(front) {
        throw ProtectedDesktopStep.privateInput
    }
    let app = AXUIElementCreateApplication(pid)
    if let raw = axCopy(app, "AXFocusedUIElement"), CFGetTypeID(raw) == AXUIElementGetTypeID() {
        let field = axElement(raw)
        let role = axString(field, attrRole) ?? "", subrole = axString(field, attrSubrole) ?? ""
        if isSheetLike(role, subrole) || isSecureElement(field, role: role, subrole: subrole, privacy: privacy) {
            throw ProtectedDesktopStep.privateInput
        }
    }
}

private func foregroundTarget(_ req: Request) throws -> (TargetApp, WindowInfo) {
    guard ForegroundSafety.available else { throw ForegroundError.permission }
    if IsSecureEventInputEnabled() { throw ProtectedDesktopStep.privateInput }
    guard ForegroundSafety.unlocked else { throw ForegroundError.locked }
    guard let pid = req.pid, let token = req.window, let bundleId = req.input["bundleId"] as? String,
          let app = try? targetApp(expectedPid: pid), app.bundleId == bundleId
    else { throw ForegroundError.changed }
    try guardPrivateFocus(pid, req.privacy)
    do {
        let window = try matchingWindow(appPid: pid, windowFp: token)
        guard window.number != nil else { throw ForegroundError.changed }
        try req.privacy.checkTitle(window.title)
        return (app, window)
    } catch is ProtectedDesktopStep { throw ProtectedDesktopStep.privateInput }
      catch { throw ForegroundError.changed }
}

// The only live Freefall route. Both the host monitor and the in-process
// foreground guard must still own the same PID, window and focused control.
private func drive(_ req: Request, _ front: TargetApp, _ win: WindowInfo, _ frame: CGRect,
                   _ foreground: ForegroundInput, validate: @escaping () throws -> Void) throws -> Int {
    guard req.input["freefall"] as? String == FreefallDrive.revision, FreefallDrive.ready,
          let action = req.input["inputAction"] as? String else { throw ForegroundError.invalid }
    if action == "type", let text = req.text, DesktopPrivacy.containsSecret(text) {
        throw ProtectedDesktopStep.privateInput
    }
    let app = AXUIElementCreateApplication(front.pid)
    let keyboard = ["key", "shortcut", "type"].contains(action)
    func focus() throws -> AXUIElement {
        guard let value = axCopy(app, "AXFocusedUIElement"), CFGetTypeID(value) == AXUIElementGetTypeID() else {
            throw ForegroundError.changed
        }
        let field = axElement(value)
        try validateForegroundControl(field, win.element, req.privacy)
        if action == "type" {
            guard editableRoles.contains(axString(field, attrRole) ?? ""),
                  let range = axCopy(field, attrSelectedTextRange), CFGetTypeID(range) == AXValueGetTypeID()
            else { throw fail("输入位置无法核实，请本人确认文本框。") }
            var selected = CFRange()
            guard AXValueGetValue(range as! AXValue, .cfRange, &selected), selected.length == 0 else {
                throw fail("选区可能被覆盖，请本人核对后再继续。")
            }
        }
        return field
    }
    let expected = keyboard ? try focus() : nil
    if action == "type", let field = expected, let id = req.input["control"] as? String {
        let current = try reverifyElement(field, expectedId: id, windowFp: win.fingerprint,
                                          bundleId: front.bundleId, pid: front.pid, privacy: req.privacy)
        guard current.canPress, editableRoles.contains(current.role) else { throw ForegroundError.changed }
    }
    let poster = try CGEventPoster(pid: front.pid, marker: foreground.marker) { event, mouse in
        try validate()
        if mouse {
            guard !keyboard, frame.contains(event.location) else { throw ForegroundError.changed }
            if ["click", "rightClick", "doubleClick"].contains(action) {
                guard let control = req.input["control"] as? String else { throw ForegroundError.changed }
                // An element can be replaced without changing the window. Bind
                // the hit itself to the label, bounds and identity last inspected.
                var hit: AXUIElement?
                guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(event.location.x),
                    Float(event.location.y), &hit) == .success, var node = hit else { throw ForegroundError.changed }
                var matched = false
                for _ in 0...maxDepth {
                    if CFEqual(node, win.element) { break }
                    let role = axString(node, attrRole) ?? ""
                    if pressableRoles.contains(role) || (action == "click" && editableRoles.contains(role)) {
                        let record = makeRecord(node, role: role, subrole: axString(node, attrSubrole) ?? "",
                                                bundleId: front.bundleId, pid: front.pid, windowFp: win.fingerprint, privacy: req.privacy)
                        matched = record?.id == control && record?.canPress == true
                        break
                    }
                    guard let parent = axCopy(node, kAXParentAttribute as String), CFGetTypeID(parent) == AXUIElementGetTypeID()
                    else { throw ForegroundError.changed }
                    node = axElement(parent)
                }
                guard matched else { throw ForegroundError.changed }
            }
            try foreground.mouse(event, pid: front.pid, window: win.element, validate: validate)
            freefallPosted = true
        } else {
            guard let expected, CFEqual(try focus(), expected) else { throw ForegroundError.changed }
            try foreground.verify(front.pid, win.element)
            event.postToPid(front.pid)
            freefallPosted = true
        }
    }
    defer { poster.releaseHeldInput() }
    return try FreefallDrive.execute(req.input, pid: front.pid, frame: frame, poster: poster, check: validate)
}

// MARK: - Selected note identity and one verified append

struct NoteIdentity: Equatable {
    let account: String
    let folder: String
    let title: String
    let targetId: String

    static func hash(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    init(bundle: String, account: String, folder: String, title: String, document: String) throws {
        let labels = bundle == "com.apple.Notes" ? [account, folder, title] : [title]
        guard labels.allSatisfy({ !$0.isEmpty && $0.utf16.count <= 120 && !DesktopPrivacy.containsSecret($0) &&
            $0 == $0.trimmingCharacters(in: .whitespacesAndNewlines) && $0.rangeOfCharacter(from: .controlCharacters) == nil
        }), !document.isEmpty || bundle == "com.apple.Notes" else { throw ForegroundError.changed }
        self.account = account
        self.folder = folder
        self.title = title
        self.targetId = Self.hash(([bundle] + labels + [document]).joined(separator: "\u{0}"))
    }

    func matches(_ input: [String: Any]) -> Bool {
        input["title"] as? String == title && (input["account"] as? String ?? "") == account &&
            (input["folder"] as? String ?? "") == folder
    }

    var path: [String: Any] { ["account": account, "folder": folder, "title": title,
                              "targetId": targetId, "selected": true] }
}

struct NoteContent {
    let identity: NoteIdentity
    let element: String
    let original: String
    let originalHash: String

    init(identity: NoteIdentity, element: String, original: String) throws {
        guard original.utf8.count <= 4_194_304, !DesktopPrivacy.containsSecret(original)
        else { throw ProtectedDesktopStep.privateInput }
        self.identity = identity
        self.element = element
        self.original = original
        self.originalHash = NoteIdentity.hash(original)
    }

    func duplicate(_ suffix: String) -> Bool {
        let lines = suffix.trimmingCharacters(in: .newlines)
        let body = original.trimmingCharacters(in: .newlines)
        return lines.isEmpty || body == lines || body.hasSuffix("\n" + lines)
    }

    func metadata(text: String?) -> [String: Any] {
        var fields = identity.path
        fields["element"] = element
        fields["originalHash"] = originalHash
        fields["empty"] = original.isEmpty
        fields["endsInNewline"] = original.last?.isNewline ?? false
        if let text {
            fields["expectedHash"] = NoteIdentity.hash(original + text)
            fields["alreadyAppended"] = duplicate(text)
        }
        return fields
    }

    func accepts(_ input: [String: Any], suffix: String) -> Bool {
        identity.matches(input) && input["targetId"] as? String == identity.targetId &&
            input["element"] as? String == element && input["originalHash"] as? String == originalHash &&
            !duplicate(suffix) && (original.isEmpty || original.last?.isNewline == true || suffix.hasPrefix("\n"))
    }
}

// Only examine the selection already visible to the user. Do not navigate
// accounts, open other notes or use a guessed row index as a durable identity.
private func selectedNote(_ req: Request, app: TargetApp, win: WindowInfo) throws -> (NoteIdentity, AXUIElement?, [[String: Any]]) {
    var alternatives: [[String: Any]] = []
    let notes = app.bundleId == "com.apple.Notes"
    var lists: [AXUIElement] = [], editors: [AXUIElement] = []
    let deadline = ProcessInfo.processInfo.systemUptime + maxTraversalSeconds
    var visited = 0
    func check(_ item: AXUIElement) throws {
        try checkHost()
        visited += 1
        var pid = pid_t(0)
        guard visited <= maxNodes, ProcessInfo.processInfo.systemUptime < deadline,
              AXUIElementGetPid(item, &pid) == .success, pid == app.pid else { throw ForegroundError.changed }
    }
    func walk(_ item: AXUIElement, depth: Int) throws {
        try check(item)
        if axBool(item, attrHidden) == true { return }
        guard depth <= maxDepth, let role = axString(item, attrRole) else { throw ForegroundError.changed }
        let subrole = axString(item, attrSubrole) ?? ""
        guard !isSheetLike(role, subrole), !isSecureElement(item, role: role, subrole: subrole, privacy: req.privacy)
        else { throw ProtectedDesktopStep.privateInput }
        if ["AXTable", "AXOutline", "AXList"].contains(role) {
            if notes { lists.append(item) }
            return
        }
        if role == "AXTextArea" {
            if axBool(item, attrEnabled) != false, axSettable(item, attrSelectedTextRange), axSettable(item, attrSelectedText) {
                editors.append(item)
            }
            return
        }
        for child in axChildren(item) { try walk(child, depth: depth + 1) }
    }
    try walk(win.element, depth: 0)
    let identity: NoteIdentity
    if app.bundleId.lowercased() == "com.apple.stickies" {
        // Stickies stores individual notes in its own container. Never open
        // that store or substitute the latest note for the visible selection.
        try requireUniqueTarget(app, win)
        guard NSRunningApplication(processIdentifier: app.pid)?.bundleURL?.resolvingSymlinksInPath().path ==
            "/System/Applications/Stickies.app" else { throw ForegroundError.changed }
        let key = axString(win.element, attrIdentifier) ?? ""
        identity = try NoteIdentity(bundle: app.bundleId, account: "", folder: "", title: win.title,
                                    document: "stickies:" + key)
    } else if !notes {
        guard let url = documentURL(win.element), !url.pathComponents.contains(where: { $0.hasPrefix(".") }) else {
            throw ForegroundError.changed
        }
        identity = try NoteIdentity(bundle: app.bundleId, account: "", folder: "", title: win.title, document: url.path)
    } else {
        func label(_ row: AXUIElement) throws -> String {
            func firstLabel(_ item: AXUIElement, depth: Int) throws -> String? {
                try check(item)
                guard depth <= 6, axBool(item, attrHidden) != true else { return nil }
                let role = axString(item, attrRole) ?? ""
                if ["AXStaticText", "AXHeading", "AXTextField"].contains(role) {
                    guard !isSecureElement(item, role: role, subrole: axString(item, attrSubrole) ?? "", privacy: req.privacy)
                    else { throw ProtectedDesktopStep.privateInput }
                    let value = firstNonEmpty([axString(item, attrTitle) ?? "", axString(item, attrValue) ?? ""])
                    if !value.isEmpty { return value }
                }
                for child in axChildren(item) {
                    if let name = try firstLabel(child, depth: depth + 1) { return name }
                }
                return nil
            }
            let title = try firstLabel(row, depth: 0) ?? axString(row, attrTitle) ?? ""
            guard !title.isEmpty, title.utf16.count <= 120 else { throw ForegroundError.changed }
            return title
        }
        var folders: [[String]] = [], entries: [(String, AXUIElement, AXUIElement)] = []
        for list in lists {
            guard let selection = axCopy(list, "AXSelectedRows") as? [AXUIElement], !selection.isEmpty else { continue }
            guard selection.count == 1, let row = selection.first else { throw ForegroundError.changed }
            var chain = [try label(row)]
            var current = row
            while let parent = axCopy(current, "AXDisclosedByRow"), CFGetTypeID(parent) == AXUIElementGetTypeID() {
                guard chain.count < 12 else { throw ForegroundError.changed }
                current = axElement(parent)
                chain.insert(try label(current), at: 0)
            }
            if chain.count > 1 && axString(list, attrRole) == "AXOutline" {
                folders.append(chain)
            } else {
                entries.append((try label(row), list, row))
            }
        }
        guard folders.count == 1, let chain = folders.first, let account = chain.first,
              entries.count == 1, let (title, list, selectedRow) = entries.first,
              !chain.contains(where: { $0.contains("/") }),
              !(chain.last ?? "").lowercased().hasPrefix("all "), !(chain.last ?? "").hasPrefix("所有"),
              let rows = axCopy(list, "AXRows") as? [AXUIElement], !rows.isEmpty, rows.count <= 500 else {
            throw ForegroundError.changed
        }
        let folder = chain.dropFirst().joined(separator: "/")
        let query = req.input["title"] as? String
        guard rows.filter({ CFEqual($0, selectedRow) }).count == 1 else { throw ForegroundError.changed }
        for row in rows where !CFEqual(row, selectedRow) {
            let candidate = try label(row)
            if candidate == query || folder + candidate == query {
                alternatives.append(["account": account, "folder": folder, "title": candidate, "selected": false])
            }
        }
        identity = try NoteIdentity(bundle: app.bundleId, account: account, folder: folder,
                                    title: title, document: axString(win.element, "AXDocument") ?? "")
    }
    guard identity.matches(req.input), alternatives.isEmpty else { return (identity, nil, alternatives) }
    guard editors.count == 1, let editor = editors.first else { throw ForegroundError.changed }
    return (identity, editor, alternatives)
}

private func noteContent(_ identity: NoteIdentity, editor: AXUIElement, win: WindowInfo) throws -> NoteContent {
    guard let body = axString(editor, attrValue), let owner = axCopy(editor, "AXWindow"), CFEqual(owner, win.element) else {
        throw ForegroundError.changed
    }
    if !identity.account.isEmpty {
        let title = body.split(maxSplits: 1, omittingEmptySubsequences: false, whereSeparator: { $0.isNewline }).first
        guard title.map(String.init) == identity.title else { throw ForegroundError.changed }
    }
    let editorToken = NoteIdentity.hash([win.fingerprint, identity.targetId, axString(editor, attrIdentifier) ?? ""]
        .joined(separator: "\u{0}"))
    return try NoteContent(identity: identity, element: editorToken, original: body)
}

private func handleNote(_ req: Request) throws -> [String: Any] {
    let append = req.action == "noteAppend"
    if append {
        guard req.input["freefall"] as? String == FreefallDrive.revision, FreefallDrive.ready else {
            throw ForegroundError.invalid
        }
    }
    let monitor = append ? try ForegroundInput(req.input, checkHost: checkHost, validateControl: {
        try validateForegroundControl($0, $1, req.privacy)
    }) : nil
    if IsSecureEventInputEnabled() { throw ProtectedDesktopStep.privateInput }
    guard AXIsProcessTrusted(), let pid = req.pid, let token = req.window,
          let bundle = req.input["bundleId"] as? String else { throw ForegroundError.permission }
    let app = try targetApp(expectedPid: pid)
    let win = try focusedWindow(appPid: pid)
    func verifyWindow() throws {
        try checkHost()
        guard AXIsProcessTrusted(), ForegroundSafety.unlocked else { throw ForegroundError.permission }
        try guardPrivateFocus(pid, req.privacy)
        let current = try focusedWindow(appPid: pid)
        try req.privacy.checkTitle(current.title)
        guard app.bundleId == bundle, current.number != nil, current.fingerprint == token,
              win.fingerprint == token, CFEqual(current.element, win.element) else { throw ForegroundError.changed }
        try monitor?.verify(pid, win.element)
        try checkHost()
    }
    try verifyWindow()
    if let text = req.text {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf16.count <= 4001,
              !DesktopPrivacy.containsSecret(text),
              !text.unicodeScalars.contains(where: { $0.value != 10 && CharacterSet.controlCharacters.contains($0) })
        else { throw ForegroundError.invalid }
    }
    let (identity, editor, alternatives) = try selectedNote(req, app: app, win: win)
    let content = try editor.map { try noteContent(identity, editor: $0, win: win) }
    try verifyWindow()
    if !append {
        let query = req.input["title"] as? String
        let include = query == identity.title || query == identity.folder + identity.title
        let selected = include ? [content?.metadata(text: req.text) ?? identity.path] : []
        return ["pid": Int(pid), "bundleId": bundle, "window": token, "notes": selected + alternatives]
    }
    let refused: [String: Any] = ["rejected": true, "notPosted": true]
    guard let text = req.text, let editor, let content, content.accepts(req.input, suffix: text),
          let selected = axRange(editor, attrSelectedTextRange), selected.length == 0 else { return refused }
    var end = CFRange(location: content.original.utf16.count, length: 0)
    guard let range = AXValueCreate(.cfRange, &end) else { return refused }
    try verifyWindow()
    guard AXUIElementSetAttributeValue(editor, attrSelectedTextRange as CFString, range) == .success else { return refused }
    let (latest, currentEditor, _) = try selectedNote(req, app: app, win: win)
    guard latest == identity, let currentEditor, CFEqual(currentEditor, editor),
          try noteContent(latest, editor: editor, win: win).accepts(req.input, suffix: text),
          let pending = axRange(editor, attrSelectedTextRange), pending.location == end.location,
          pending.length == 0 else { return refused }
    try verifyWindow()
    // A timed-out AX call can have succeeded. Mark the attempt before the
    // only mutation so transport failure cannot authorize another append.
    freefallPosted = true
    guard AXUIElementSetAttributeValue(editor, attrSelectedText as CFString, text as CFString) == .success else {
        throw fail("追加结果尚未核实，请核对末尾，不要重复写入。")
    }
    try verifyWindow()
    let (after, afterEditor, _) = try selectedNote(req, app: app, win: win)
    guard after == identity, let afterEditor, CFEqual(afterEditor, editor),
          try noteContent(after, editor: editor, win: win).originalHash == NoteIdentity.hash(content.original + text)
    else { throw fail("尚未核实同一文稿的追加结果，请勿重复写入。") }
    try verifyWindow()
    return ["ok": true, "route": "foreground-ax-append", "freefall": FreefallDrive.revision,
            "dryRun": false, "events": 1, "windowVerified": true]
}

// MARK: - One authorized view of the selected target

// All host coordinates are in logical points relative to the target window.
// A request for a region can never be broadened to its whole window.
struct DesktopCaptureArea {
    enum Scope: String { case region, window, screen }
    let scope: Scope
    let rect: CGRect
    let region: [String: Int]?

    init(_ input: [String: Any], frame: CGRect) throws {
        guard let name = input["scope"] as? String, let scope = Scope(rawValue: name),
              frame.width > 0, frame.height > 0, frame.width <= 100_000, frame.height <= 100_000,
              frame.minX.isFinite, frame.minY.isFinite else { throw ComputerError.invalid }
        self.scope = scope
        if scope != .region {
            guard input["region"] == nil else { throw ComputerError.invalid }
            region = nil
            rect = frame
            return
        }
        guard let values = input["region"] as? [String: Any], values.count == 4 else { throw ComputerError.invalid }
        func point(_ key: String, positive: Bool = false) throws -> Int {
            guard let value = values[key], CFGetTypeID(value as AnyObject) != CFBooleanGetTypeID(),
                  let number = value as? Int, number >= (positive ? 1 : 0), number <= 100_000
            else { throw ComputerError.invalid }
            return number
        }
        let x = try point("x"), y = try point("y")
        let w = try point("width", positive: true), h = try point("height", positive: true)
        let area = CGRect(x: x, y: y, width: w, height: h).offsetBy(dx: frame.minX, dy: frame.minY)
        guard frame.contains(area) else { throw ComputerError.invalid }
        rect = area
        region = ["x": x, "y": y, "width": w, "height": h]
    }

    func source(in display: CGRect) throws -> CGRect {
        guard display.contains(CGPoint(x: rect.midX, y: rect.midY)) else { throw ComputerError.changed }
        if scope == .screen { return CGRect(origin: .zero, size: display.size) }
        guard scope == .region, display.contains(rect) else { throw ComputerError.changed }
        return rect.offsetBy(dx: -display.minX, dy: -display.minY)
    }
}

private final class CaptureReply<T>: @unchecked Sendable {
    private let ready = DispatchSemaphore(value: 0)
    private var result: T?
    func finish(_ value: T?) {
        result = value
        ready.signal()
    }
    func wait(until deadline: TimeInterval, check: () throws -> Void) throws -> T {
        while ProcessInfo.processInfo.systemUptime < deadline {
            try check()
            if ready.wait(timeout: .now() + 0.025) == .success {
                try check()
                guard let result else { throw ComputerError.capture }
                return result
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.005))
        }
        throw ComputerError.capture
    }
}

@available(macOS 14.0, *)
private func captureTarget(_ req: Request, app: TargetApp, win: WindowInfo, frame: CGRect,
                           validate: () throws -> Void) throws -> [String: Any] {
    let area = try DesktopCaptureArea(req.input, frame: frame)
    guard let number = win.number, req.input["bundleId"] as? String == app.bundleId else {
        throw ForegroundError.changed
    }
    _ = NSApplication.shared.setActivationPolicy(.prohibited)
    func check() throws {
        try checkHost()
        guard AXIsProcessTrusted(), CGPreflightScreenCaptureAccess() else { throw ForegroundError.permission }
        if IsSecureEventInputEnabled() { throw ProtectedDesktopStep.privateInput }
        guard ForegroundSafety.unlocked else { throw ForegroundError.locked }
    }
    func revalidate() throws {
        try check()
        try validate()
        let current = try focusedWindow(appPid: app.pid, metadataOnly: true)
        guard current.fingerprint == win.fingerprint, current.number == number,
              CFEqual(current.element, win.element) else { throw ForegroundError.changed }
        try check()
    }
    try revalidate()
    let deadline = ProcessInfo.processInfo.systemUptime + 7
    let reply = CaptureReply<SCShareableContent>()
    SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { value, _ in reply.finish(value) }
    let content = try reply.wait(until: deadline, check: check)
    guard let target = content.windows.first(where: {
        $0.windowID == number && $0.windowLayer == 0 && $0.isOnScreen &&
        $0.owningApplication?.processID == app.pid && $0.owningApplication?.bundleIdentifier == app.bundleId
    }), abs(target.frame.minX - frame.minX) < 2, abs(target.frame.minY - frame.minY) < 2,
        abs(target.frame.width - frame.width) < 2, abs(target.frame.height - frame.height) < 2 else {
        throw ForegroundError.changed
    }
    let filter: SCContentFilter
    let settings = SCStreamConfiguration()
    settings.showsCursor = false
    let size: CGSize
    if area.scope == .window {
        filter = SCContentFilter(desktopIndependentWindow: target)
        size = frame.size
        settings.ignoreShadowsSingleWindow = true
    } else {
        let displays = content.displays.filter { $0.frame.contains(CGPoint(x: area.rect.midX, y: area.rect.midY)) }
        guard displays.count == 1, let display = displays.first else { throw ComputerError.changed }
        let source = try area.source(in: display.frame)
        size = source.size
        settings.sourceRect = source
        // Include only known on-screen application windows. New overlays,
        // credentials managers, the assistant itself and system UI stay out.
        var windows = [target]
        if area.scope == .screen {
            for other in content.windows where other.windowID != number && other.isOnScreen &&
                other.windowLayer == 0 && display.frame.intersects(other.frame) {
                guard let owner = other.owningApplication, allowsComputerApp(owner.bundleIdentifier),
                      !isBlockedApp(bundleId: owner.bundleIdentifier, name: owner.applicationName, url: nil),
                      !req.privacy.blocks(other.title ?? "") else { continue }
                windows.append(other)
            }
        }
        filter = SCContentFilter(display: display, including: windows)
    }
    let scale = min(2, 2560 / max(size.width, size.height))
    settings.width = max(1, Int(size.width * scale))
    settings.height = max(1, Int(size.height * scale))
    try revalidate()
    let imageReply = CaptureReply<CGImage>()
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: settings) { value, _ in imageReply.finish(value) }
    let image = try imageReply.wait(until: deadline, check: check)
    try revalidate()
    // ScreenCaptureKit samples the authorized area before OCR or JPEG encoding.
    // Only return pixels after checking the captured text locally.
    let recognized: String
    switch recognizeAccurateText(image, maxLength: 24_000, timeout: 2.4) {
    case .recognized(let text):
        guard text.count < 24_000, !req.privacy.blocks(text) else { throw ProtectedDesktopStep.privateInput }
        recognized = String(text.prefix(3600))
    case .empty: recognized = ""
    case .timedOut, .unavailable: throw ComputerError.capture
    }
    try check()
    let bitmap = NSBitmapImageRep(cgImage: image)
    for quality in [0.86, 0.67, 0.48] {
        try check()
        guard let data = bitmap.representation(using: .jpeg, properties: [.compressionFactor: quality]),
              data.count < 1_500_000 else { continue }
        var result: [String: Any] = ["pid": Int(app.pid), "window": win.fingerprint, "bundleId": app.bundleId,
            "scope": area.scope.rawValue, "jpeg": data.base64EncodedString(), "recognized": recognized,
            "width": image.width, "height": image.height]
        if let region = area.region { result["region"] = region }
        try revalidate()
        return result
    }
    throw ComputerError.capture
}

private func interact(_ req:Request) throws -> [String:Any] {
    let usesForeground = req.action == "startForeground" || req.action == "foregroundInput"
    let front: TargetApp, win: WindowInfo
    guard usesForeground || AXIsProcessTrusted(),let pid=req.pid, let token=req.window else {throw fail("缺少辅助功能权限或窗口标识")}
    if usesForeground { (front, win) = try foregroundTarget(req) }
    else {
        front = try targetApp(expectedPid: pid)
        win = try resolveWindow(appPid: pid, windowFp: token)
    }
    guard let pos=axPoint(win.element,attrPosition),let size=axSize(win.element,attrSize) else {
        throw fail("窗口已变化，请重新观察")
    }
    let frame=CGRect(origin:pos,size:size)
    let foreground = usesForeground
        ? try ForegroundInput(req.input, checkHost: checkHost, validateControl: { try validateForegroundControl($0, $1, req.privacy) }) : nil
    func validate() throws {
        do { try ensureContext(expectedPid:pid,windowFp:token) }
        catch is ProtectedDesktopStep { throw ProtectedDesktopStep.privateInput }
        catch {
            if usesForeground { throw ForegroundError.changed }
            throw error
        }
        if req.action == "input" { try requireBackground(pid) }
        if req.action == "foregroundInput" { try foreground?.verify(pid, win.element) }
        try guardPrivateFocus(pid, req.privacy)
    }
    func checkWindow() throws {
        try validate()
        try req.privacy.checkTitle(win.title)
        let tree = collectElements(win: win.element, bundleId: front.bundleId, pid: pid, windowFp: token,
                                   privacy: req.privacy, metadataOnly: req.action == "screenshot")
        if tree.blocked { throw ProtectedDesktopStep.privateInput }
        if tree.timedOut { throw fail("不能操作或截取未核实的窗口") }
    }
    try checkWindow()
    if req.action=="screenshot" {
        if #available(macOS 14.0,*) {
            if req.input["scope"] != nil {
                return try captureTarget(req, app: front, win: win, frame: frame, validate: checkWindow)
            }
            guard req.input["region"] == nil else { throw ComputerError.invalid }
            let shot=try pictureOfWindow(pid:pid,frame:frame)
            try checkWindow()
            return shot
        }
        throw fail("窗口截图需要 macOS 14 或更新系统")
    }
    if req.action == "startForeground", let foreground {
        try foreground.prepare(pid, win.element, afterIdle: req.input["afterIdle"] as? Bool == true, validate: validate)
        try checkWindow()
        try foreground.verify(pid, win.element)
        return ["ok":true, "prepared":true]
    }
    if let foreground {
        let count = try drive(req, front, win, frame, foreground, validate: validate)
        try foreground.check()
        return ["ok":true, "route":"freefall", "freefall":FreefallDrive.revision, "events":count, "dryRun":false]
    }
    do {
        let route = try performComputerInput(req.input, pid:pid, window:win.element, frame:frame, validate:validate)
        return ["ok":true, "route":route]
    } catch ComputerError.unavailable {
        // Only the absent window-local event API proves no input was submitted.
        return ["ok":false, "requiresForeground":true]
    }
}

private func requireUniqueTarget(_ app: TargetApp, _ win: WindowInfo) throws {
    let ax = AXUIElementCreateApplication(app.pid)
    guard !win.title.isEmpty, win.title.utf16.count <= 120,
          let windows = axCopy(ax, attrWindows) as? [AXUIElement],
          windows.count == 1, CFEqual(windows[0], win.element),
          NSWorkspace.shared.frontmostApplication?.processIdentifier == app.pid else { throw ForegroundError.changed }
}

// Resolve the preview without reading control values, activating a window or
// requiring the permissions used to post/monitor user input.
private func perceptionTarget(_ req: Request) throws -> [String: Any] {
    guard AXIsProcessTrusted() else { throw ForegroundError.permission }
    if IsSecureEventInputEnabled() { throw ProtectedDesktopStep.privateInput }
    guard ForegroundSafety.unlocked else { throw ForegroundError.locked }
    let bundle = try optionalString(req.input, "bundleId")
    var pid = req.pid
    if let bundle, pid == nil {
        let matches = NSRunningApplication.runningApplications(withBundleIdentifier: bundle)
            .filter { !$0.isTerminated && $0.isFinishedLaunching && $0.activationPolicy == .regular }
        guard matches.count == 1 else { throw ForegroundError.changed }
        pid = matches[0].processIdentifier
    }
    let app = try targetApp(expectedPid: pid)
    let win = try focusedWindow(appPid: app.pid, requireNoSheet: false, metadataOnly: true)
    try req.privacy.checkTitle(win.title)
    if req.input["requireUnique"] as? Bool == true { try requireUniqueTarget(app, win) }
    let frontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier == app.pid
    guard win.number != nil, pid != nil || frontmost, bundle == nil || bundle == app.bundleId,
          req.window == nil || req.window == win.fingerprint,
          let pos = axPoint(win.element, attrPosition), let size = axSize(win.element, attrSize),
          size.width > 0, size.height > 0 else { throw ForegroundError.changed }
    try checkHost()
    guard AXIsProcessTrusted(), ForegroundSafety.unlocked else { throw ForegroundError.permission }
    return ["pid": Int(app.pid), "bundleId": app.bundleId, "app": app.name, "frontmost": frontmost,
            "title": clip(win.title, 120), "window": win.fingerprint,
            "bounds": ["x": logicalPoints(pos.x), "y": logicalPoints(pos.y),
                       "width": logicalPoints(size.width), "height": logicalPoints(size.height)]]
}

// MARK: - Signed ticket-window contract

private struct TicketCard {
    let key: String
    let title: String
    let session: String
    let button: AXUIElement?
    let detail: AXUIElement?

    var metadata: [String: Any] {
        ["key": key, "title": title, "session": session, "canOpen": button != nil]
    }
}

private func verifiedTicketProvider(_ request: Request) throws -> (TargetApp, String)? {
    guard let front = NSWorkspace.shared.frontmostApplication,
          let allowed = request.input["providers"] as? [[String: String]], allowed.count <= 8 else {
        throw ForegroundError.invalid
    }
    let host = bridge?.hostPid ?? getppid()
    let app: NSRunningApplication
    if front.processIdentifier == host {
        if let pid = request.pid {
            guard let bound = NSRunningApplication(processIdentifier: pid) else { throw ForegroundError.changed }
            app = bound
        } else {
            let running = allowed.compactMap { $0["bundleId"] }.flatMap { bundle in
                NSRunningApplication.runningApplications(withBundleIdentifier: bundle).filter {
                    !$0.isTerminated && $0.isFinishedLaunching && $0.activationPolicy == .regular
                }
            }
            guard running.count == 1, let unique = running.first else { return nil }
            app = unique
        }
    } else { app = front }
    guard let bundle = app.bundleIdentifier else { return nil }
    let matches = allowed.filter { $0["bundleId"] == bundle }
    guard matches.count == 1, let team = matches[0]["teamId"] else { return nil }
    let pid = app.processIdentifier
    guard bundle.range(of: #"^[A-Za-z0-9._-]{3,128}$"#, options: .regularExpression) != nil,
          team.range(of: #"^[A-Z0-9]{10}$"#, options: .regularExpression) != nil,
          request.pid == nil || request.pid == pid,
          request.input["bundleId"] == nil || request.input["bundleId"] as? String == bundle
    else { throw ForegroundError.changed }
    var code: SecCode?
    var requirement: SecRequirement?
    let selector = [kSecGuestAttributePid as String: pid] as CFDictionary
    let expression = "anchor apple generic and identifier \"" + bundle + "\" and certificate leaf[subject.OU] = \"" + team + "\""
    guard SecCodeCopyGuestWithAttributes(nil, selector, [], &code) == errSecSuccess, let code,
          SecRequirementCreateWithString(expression as CFString, [], &requirement) == errSecSuccess, let requirement,
          SecCodeCheckValidity(code, [], requirement) == errSecSuccess else { throw ForegroundError.changed }
    return (try targetApp(expectedPid: pid), team)
}

// Traverse metadata alone until the provider's dedicated surface is found.
// The surface and its cards have direct, typed children. Never enumerate the
// contents of a ticket-code node or fall back to a generic window inspection.
private func ticketSurface(_ window: AXUIElement) throws -> AXUIElement {
    var remaining = 160
    var found: AXUIElement?
    func visit(_ node: AXUIElement, _ depth: Int) throws {
        remaining -= 1
        guard remaining >= 0, depth <= 10 else { throw ForegroundError.changed }
        if axBool(node, attrHidden) == true { return }
        let role = axString(node, attrRole) ?? "", subrole = axString(node, attrSubrole) ?? ""
        guard !isSheetLike(role, subrole) else { throw ProtectedDesktopStep.privateInput }
        let id = axString(node, attrIdentifier)
        if id == "friend.ticket.readonly.v1" {
            guard found == nil, role == "AXGroup" else { throw ForegroundError.changed }
            found = node
        } else if !["AXWebArea", "AXImage", "AXSecureTextField"].contains(role) {
            for child in axChildren(node) { try visit(child, depth + 1) }
        }
    }
    try visit(window, 0)
    guard let found else { throw ForegroundError.changed }
    return found
}

private func ticketChild(_ children: [AXUIElement], id: String, role: String) throws -> AXUIElement? {
    let matches = children.filter { axString($0, attrIdentifier) == id && axBool($0, attrHidden) != true }
    guard matches.count <= 1 else { throw ForegroundError.changed }
    guard let match = matches.first else { return nil }
    guard axString(match, attrRole) == role else { throw ForegroundError.changed }
    return match
}

private func ticketText(_ children: [AXUIElement], id: String, privacy: DesktopPrivacy) throws -> String? {
    guard let node = try ticketChild(children, id: id, role: "AXStaticText"),
          let text = axString(node, attrValue), !text.isEmpty, text.utf16.count <= 80,
          text.trimmingCharacters(in: .whitespacesAndNewlines) == text,
          text.rangeOfCharacter(from: .controlCharacters) == nil,
          text.range(of: #"(?:票码|二维码|验证码|密码|口令|银行卡)|[0-9a-zA-Z_-]{12,}|\d{7,}"#, options: .regularExpression) == nil,
          !privacy.blocks(text) else { return nil }
    return text
}

private func ticketCards(_ surface: AXUIElement, app: TargetApp, privacy: DesktopPrivacy) throws -> [TicketCard] {
    let children = axChildren(surface)
    guard children.count <= 48 else { throw ForegroundError.changed }
    let prefix = "friend.ticket.reservation."
    var keys = Set<String>()
    var cards: [TicketCard] = []
    for child in children where axBool(child, attrHidden) != true {
        guard let identity = axString(child, attrIdentifier), identity.hasPrefix(prefix) else { continue }
        let id = String(identity.dropFirst(prefix.count))
        guard axString(child, attrRole) == "AXGroup",
              id.range(of: #"^[A-Za-z0-9_-]{12,80}$"#, options: .regularExpression) != nil else { throw ForegroundError.changed }
        let key = NoteIdentity.hash(app.bundleId + "\u{0}" + id)
        guard keys.insert(key).inserted else { throw ForegroundError.changed }
        let fields = axChildren(child)
        guard fields.count < 32,
              let title = try ticketText(fields, id: "friend.ticket.title", privacy: privacy),
              let session = try ticketText(fields, id: "friend.ticket.session", privacy: privacy)
        else { throw ForegroundError.changed }
        let button = try ticketChild(fields, id: "friend.ticket.open-details", role: "AXButton")
        let detail = try ticketChild(fields, id: "friend.ticket.details", role: "AXGroup")
        guard (button == nil) != (detail == nil) else { throw ForegroundError.changed }
        if let button {
            guard axBool(button, attrEnabled) == true, axString(button, attrTitle) == "查看详情",
                  axActions(button).contains(kAXPressAction as String) else { throw ForegroundError.changed }
        }
        cards.append(TicketCard(key: key, title: title, session: session, button: button, detail: detail))
    }
    guard cards.count <= 24 else { throw ForegroundError.changed }
    return cards
}

private func ticketLookup(_ request: Request) throws -> [String: Any] {
    guard request.input["allowSensitive"] == nil else { throw ForegroundError.invalid }
    guard let (app, team) = try verifiedTicketProvider(request) else {
        if request.pid == nil { return ["supported": false] }
        throw ForegroundError.changed
    }
    guard ForegroundSafety.available, AXIsProcessTrusted() else { throw ForegroundError.permission }
    let privacy = DesktopPrivacy.guarded
    let pinned = try focusedWindow(appPid: app.pid, metadataOnly: true)
    func checkWindow(allowHost: Bool) throws {
        try checkHost()
        guard ForegroundSafety.available, AXIsProcessTrusted() else { throw ForegroundError.permission }
        guard ForegroundSafety.unlocked else { throw ForegroundError.locked }
        try guardPrivateFocus(app.pid, privacy)
        let current = try focusedWindow(appPid: app.pid, metadataOnly: true)
        try privacy.checkTitle(current.title)
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let host = bridge?.hostPid ?? getppid()
        guard (front == app.pid || (allowHost && front == host)),
              current.number != nil, current.fingerprint == pinned.fingerprint,
              request.window == nil || request.window == current.fingerprint,
              CFEqual(current.element, pinned.element) else { throw ForegroundError.changed }
    }
    func cards(allowHost: Bool) throws -> [TicketCard] {
        try checkWindow(allowHost: allowHost)
        return try ticketCards(ticketSurface(pinned.element), app: app, privacy: privacy)
    }
    let all = try cards(allowHost: true)
    let key = request.input["ticketKey"] as? String
    if request.action == "ticketProbe" {
        var reply: [String: Any] = ["pid": Int(app.pid), "window": pinned.fingerprint, "title": pinned.title,
            "app": app.name, "bundleId": app.bundleId, "teamId": team, "tickets": all.map(\.metadata)]
        if let key, let detail = all.first(where: { $0.key == key })?.detail {
            let children = axChildren(detail)
            guard children.count <= 24 else { throw ForegroundError.changed }
            reply["entry"] = try ticketText(children, id: "friend.ticket.entrance", privacy: privacy)
        }
        try checkWindow(allowHost: true)
        return reply
    }

    guard request.input["freefall"] as? String == FreefallDrive.revision, FreefallDrive.ready,
          request.pid == app.pid, request.window == pinned.fingerprint,
          let key, let picked = all.first(where: { $0.key == key }), let button = picked.button,
          request.input["ticketTitle"] as? String == picked.title, request.input["ticketSession"] as? String == picked.session,
          let position = axPoint(button, attrPosition), let size = axSize(button, attrSize), size.width >= 2, size.height >= 2,
          let origin = axPoint(pinned.element, attrPosition), let windowSize = axSize(pinned.element, attrSize)
    else { throw ForegroundError.changed }
    let frame = CGRect(origin: origin, size: windowSize)
    let x = floor(position.x - origin.x + size.width / 2)
    let y = floor(position.y - origin.y + size.height / 2)
    guard x.isFinite, y.isFinite, frame.contains(CGPoint(x: origin.x + x, y: origin.y + y)) else {
        throw ForegroundError.changed
    }

    let monitor = try ForegroundInput(request.input, checkHost: checkHost, validateControl: { leaf, window in
        var node = leaf
        for _ in 0...maxDepth {
            if CFEqual(node, button) { return }
            let role = axString(node, attrRole) ?? "", subrole = axString(node, attrSubrole) ?? ""
            guard !CFEqual(node, window), !isSheetLike(role, subrole), !pressableRoles.contains(role),
                  let parent = axCopy(node, kAXParentAttribute as String), CFGetTypeID(parent) == AXUIElementGetTypeID()
            else { throw ForegroundError.changed }
            node = axElement(parent)
        }
        throw ForegroundError.changed
    })
    // A human click on Friend's approval card can give Friend focus. Only its
    // authenticated host can yield to the window already bound by the approval.
    if NSWorkspace.shared.frontmostApplication?.processIdentifier != app.pid {
        let deadline = ContinuousClock.now + .seconds(2)
        while try ForegroundSafety.idleSeconds() < 1 {
            try monitor.check()
            try checkWindow(allowHost: true)
            guard ContinuousClock.now < deadline else { throw ForegroundError.interrupted }
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
        try monitor.prepare(app.pid, pinned.element, afterIdle: false) { try checkWindow(allowHost: true) }
    }
    func validate() throws {
        let latest = try cards(allowHost: false).first { $0.key == key }
        guard latest?.title == picked.title, latest?.session == picked.session,
              let live = latest?.button, CFEqual(live, button),
              axPoint(live, attrPosition) == position, axSize(live, attrSize) == size else { throw ForegroundError.changed }
        try monitor.verify(app.pid, pinned.element)
    }
    let poster = try CGEventPoster(pid: app.pid, marker: monitor.marker) { event, mouse in
        guard mouse, frame.contains(event.location) else { throw ForegroundError.changed }
        try monitor.mouse(event, pid: app.pid, window: pinned.element, validate: validate)
        freefallPosted = true
    }
    defer { poster.releaseHeldInput() }
    let count = try FreefallDrive.execute(["inputAction": "click", "x": Int(x), "y": Int(y)], pid: app.pid,
                                          frame: frame, poster: poster, check: validate)
    try monitor.check()
    return ["ok": true, "route": "freefall", "freefall": FreefallDrive.revision, "events": count, "dryRun": false]
}

private func permissionStatus() -> [String: Any] {
    var status: [String: Any] = [
        "freefall": ["revision": FreefallDrive.revision, "ready": FreefallDrive.ready, "native": true],
        "inputMonitoring": CGPreflightListenEventAccess(), "inputPosting": CGPreflightPostEventAccess(),
        "virtualPointer": virtualPointerAvailable(), "accessibility": AXIsProcessTrusted(),
        "screenCapture": CGPreflightScreenCaptureAccess(),
    ]
    if bridge != nil, let helperId = Bundle.main.bundleIdentifier {
        // FriendBridge is initialized only after validating the enclosing signed peer.
        status["authenticatedBridge"] = ["helperId": helperId]
    }
    return status
}

private func handle(_ req: Request) throws -> [String: Any] {
    try checkHost()
    switch req.action {
    case "status":
        return permissionStatus()
    case "companionSenseApps", "companionSenseStatus", "companionSenseCapture", "companionSenseWindows":
        return try companionSense(req.action, request: req.input, checkHost: checkHost)
    case "chatWindows":
        guard let app=req.input["channel"] as? String, ["feishuWindow","wechat"].contains(app)
        else { throw fail("不支持的消息来源") }
        return try friendChatWindows(feishu: app == "feishuWindow")
    case "wechatRead", "feishuRead":
        guard let title = req.input["title"] as? String else { throw fail("缺少聊天窗口标题") }
        return try friendChatRead(title: title, feishu: req.action == "feishuRead")
    case "chatBadges":
        guard AXIsProcessTrusted() else { throw fail("缺少辅助功能权限") }
        return ["badges": friendChatBadges(req.input["sources"] as? [String] ?? [])]
    case "freefallTarget":
        if req.input["perceptionTarget"] as? Bool == true { return try perceptionTarget(req) }
        // The local consent UI needs an exact title and identity, no controls or frame.
        if IsSecureEventInputEnabled() { throw ProtectedDesktopStep.privateInput }
        guard ForegroundSafety.available, ForegroundSafety.unlocked,
              let pid = req.pid, let bundle = req.input["bundleId"] as? String else { throw ForegroundError.permission }
        let app = try targetApp(expectedPid: pid)
        let win = try focusedWindow(appPid: pid, metadataOnly: true)
        guard app.bundleId == bundle, win.number != nil else { throw ForegroundError.changed }
        try req.privacy.checkTitle(win.title)
        if req.input["requireUnique"] as? Bool == true { try requireUniqueTarget(app, win) }
        try checkHost()
        return ["pid":Int(pid), "bundleId":bundle, "title":clip(win.title, 120), "window":win.fingerprint,
                "frontmost": NSWorkspace.shared.frontmostApplication?.processIdentifier == pid]
    case "apps":
        return ["apps": try listComputerApps(query:req.input["query"] as? String ?? "")]
    case "focus":
        guard let bundle=req.input["bundleId"] as? String else {throw fail("请选择应用")}
        return try selectComputerApp(bundleId:bundle, runningOnly:req.input["runningOnly"] as? Bool == true)
    case "waitForIdle":
        let idle = try ForegroundSafety.waitForIdle(checkHost: checkHost)
        return ["idle":idle, "stillBusy": !idle]
    case "ticketProbe", "ticketOpen":
        return try ticketLookup(req)
    case "watchInput":
        let monitor = try ForegroundInput(req.input, checkHost: checkHost, validateControl: { try validateForegroundControl($0, $1, req.privacy) })
        let (app, window) = try foregroundTarget(req)
        try monitor.watch(app.pid, window.element, ready: { emit(["ready":true]) }) {
            try guardPrivateFocus(app.pid, req.privacy)
            guard let current = try? targetApp(expectedPid: app.pid), current.bundleId == app.bundleId else {
                throw ForegroundError.changed
            }
            do {
                let info = try validateWindow(window.element, appPid: app.pid)
                try req.privacy.checkTitle(info.title)
                guard info.fingerprint == window.fingerprint else { throw ForegroundError.changed }
            } catch is ProtectedDesktopStep { throw ProtectedDesktopStep.privateInput }
              catch { throw ForegroundError.changed }
        }
    case "inputAccess":
        _ = CGRequestListenEventAccess()
        return permissionStatus()
    case "input","screenshot","startForeground","foregroundInput":
        return try interact(req)
    case "screenAccess":
        _ = CGRequestScreenCaptureAccess()
        return permissionStatus()
    case "access":
        let options: CFDictionary = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(options)
        return permissionStatus()
    case "noteInspect", "noteAppend":
        return try handleNote(req)
    case "inspect":
        guard AXIsProcessTrusted() else { throw fail("缺少辅助功能权限") }
        return try handleInspect(req)
    case "press":
        guard AXIsProcessTrusted() else { throw fail("缺少辅助功能权限") }
        return try handlePress(req)
    case "setText":
        guard AXIsProcessTrusted() else { throw fail("缺少辅助功能权限") }
        return try handleSetText(req)
    default:
        throw fail("未知操作")
    }
}

// MARK: - 输出与入口

private func emit(_ object: [String: Any]) {
    var data: Data
    if let encoded = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) {
        data = encoded
    } else {
        data = Data(#"{"error":"输出编码失败"}"#.utf8)
    }
    data.append(0x0a)
    if let bridge=bridge {bridge.reply(data)}else{FileHandle.standardOutput.write(data)}
}

#if !FRIEND_NATIVE_PROBE
@main
#endif
struct AXBridge {
    static func main() {
        if Bundle.main.bundleURL.pathExtension=="app" {
            guard let connection=FriendBridge() else {return}
            bridge=connection
        }
        let response: [String: Any]
        do {
            let req = try parseRequest()
            response = try handle(req)
        } catch is ProtectedDesktopStep {
            response = ["freefallPrivacy":"protected", "notPosted":!freefallPosted]
        } catch ForegroundError.interrupted {
            response = ["interrupted":true]
        } catch let issue as ForegroundError {
            response = ["foregroundBlocked": issue.reason]
        } catch let f as Failure {
            response = ["error": f.message]
        } catch {
            response = ["error": error.localizedDescription]
        }
        emit(response)
    }
}
