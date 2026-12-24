//
//  Messenger.swift
//  Standalone addition for the signed Swift helper.
//
//  Read-only, bounded, background inspection of exactly one WeChat or Feishu standalone chat window.
//  No activation, no synthetic events, no screenshots, no AppleScript, no database access.
//  Only visible text lines inside a strictly identified message-list container are returned.
//

import AppKit
import ApplicationServices

enum WxWeChatReadError: Error, CustomStringConvertible {
    case wxNotTrusted
    case wxInvalidArgument
    case wxAppNotRunning
    case wxMultipleApps
    case wxAppHidden
    case wxWindowNotFound
    case wxWindowAmbiguous
    case wxUnsupportedWindow
    case wxDialogPresent
    case wxListNotFound
    case wxListAmbiguous
    case wxTimeout
    case wxLimitExceeded

    var description: String {
        switch self {
        case .wxNotTrusted: return "wx_error_not_trusted"
        case .wxInvalidArgument: return "wx_error_invalid_argument"
        case .wxAppNotRunning: return "wx_error_app_not_running"
        case .wxMultipleApps: return "wx_error_multiple_apps"
        case .wxAppHidden: return "wx_error_app_hidden"
        case .wxWindowNotFound: return "wx_error_window_not_found"
        case .wxWindowAmbiguous: return "wx_error_window_ambiguous"
        case .wxUnsupportedWindow: return "wx_error_unsupported_window"
        case .wxDialogPresent: return "wx_error_dialog_present"
        case .wxListNotFound: return "wx_error_list_not_found"
        case .wxListAmbiguous: return "wx_error_list_ambiguous"
        case .wxTimeout: return "wx_error_timeout"
        case .wxLimitExceeded: return "wx_error_limit_exceeded"
        }
    }
}

extension WxWeChatReadError: LocalizedError {
    var errorDescription: String? { description }
}

private enum WxLimit {
    static let wxTotalTimeout: TimeInterval = 2.0
    static let wxAXTimeout: Float = 0.2
    static let wxMaxNodes: Int = 800
    static let wxMaxWindows: Int = 24
    static let wxMaxDepth: Int = 20
    static let wxMaxSearchNodes: Int = 800
    static let wxMaxChildren: Int = 200
    static let wxMaxLines: Int = 40
    static let wxMaxCandidateLines: Int = 160
    static let wxMaxLineBytes: Int = 512
    static let wxMaxTotalBytes: Int = 8192
    static let wxMaxRawBytes: Int = 65536
    static let wxMaxLabelLength: Int = 256
    static let wxMaxTitleLength: Int = 256
    static let wxMinWindowSide: CGFloat = 120
}

private enum WxAttr {
    static let wxRole = "AXRole"
    static let wxSubrole = "AXSubrole"
    static let wxTitle = "AXTitle"
    static let wxDescription = "AXDescription"
    static let wxHelp = "AXHelp"
    static let wxIdentifier = "AXIdentifier"
    static let wxValue = "AXValue"
    static let wxChildren = "AXChildren"
    static let wxWindows = "AXWindows"
    static let wxSheets = "AXSheets"
    static let wxPosition = "AXPosition"
    static let wxSize = "AXSize"
    static let wxMinimized = "AXMinimized"
    static let wxHidden = "AXHidden"
    static let wxModal = "AXModal"
}

private enum WxRole {
    static let wxWindow = "AXWindow"
    static let wxStandardWindow = "AXStandardWindow"
    static let wxSheet = "AXSheet"
    static let wxDialog = "AXDialog"
    static let wxAlert = "AXAlert"
    static let wxSecureTextField = "AXSecureTextField"
    static let wxStaticText = "AXStaticText"
    static let wxGroup = "AXGroup"
    static let wxScrollArea = "AXScrollArea"
    static let wxList = "AXList"
    static let wxOutline = "AXOutline"
    static let wxTable = "AXTable"
    static let wxRow = "AXRow"
    static let wxCell = "AXCell"
    static let wxSplitGroup = "AXSplitGroup"
    static let wxLayoutArea = "AXLayoutArea"
    static let wxLayoutItem = "AXLayoutItem"
    static let wxGenericElement = "AXGenericElement"
    static let wxWebArea = "AXWebArea"
}

private let wxRejectRoles: Set<String> = [
    WxRole.wxSheet,
    WxRole.wxDialog,
    WxRole.wxAlert,
    WxRole.wxSecureTextField
]

private let wxRejectSubroles: Set<String> = [
    "AXDialog",
    "AXSystemDialog",
    "AXSheet",
    "AXAlert",
    "AXPopover"
]

private let wxSearchRoles: Set<String> = [
    WxRole.wxWindow,
    WxRole.wxGroup,
    WxRole.wxScrollArea,
    WxRole.wxList,
    WxRole.wxOutline,
    WxRole.wxTable,
    WxRole.wxSplitGroup,
    WxRole.wxLayoutArea,
    WxRole.wxLayoutItem,
    WxRole.wxGenericElement
]

private let wxLeafListRoles: Set<String> = [
    WxRole.wxList,
    WxRole.wxOutline,
    WxRole.wxTable
]

private let wxExtractRoles: Set<String> = [
    WxRole.wxGroup,
    WxRole.wxScrollArea,
    WxRole.wxList,
    WxRole.wxOutline,
    WxRole.wxTable,
    WxRole.wxSplitGroup,
    WxRole.wxLayoutArea,
    WxRole.wxLayoutItem,
    WxRole.wxGenericElement,
    WxRole.wxRow,
    WxRole.wxCell
]

private let wxMetaRoles: Set<String> = [
    WxRole.wxRow,
    WxRole.wxCell,
    WxRole.wxGroup
]

private let wxStrongListCJK: [String] = [
    "消息列表", "聊天记录", "聊天消息", "对话消息", "消息记录", "会话消息",
    "历史消息", "最近消息", "聊天内容", "消息内容", "对话记录", "聊天历史",
    "消息历史", "聊天区消息", "消息窗格"
]

private let wxStrongListEnglish: [String] = [
    "message list", "messages list", "message history", "chat history",
    "chat messages", "message log", "chat log", "conversation history",
    "conversation messages", "recent messages", "message pane", "messages pane",
    "chat pane", "message area", "messages area", "chat area", "conversation area"
]

private let wxWeakListCJK: [String] = [
    "消息", "聊天", "对话", "会话", "消息区", "聊天区", "对话区", "消息栏", "聊天栏"
]

private let wxWeakListEnglish: [String] = [
    "message", "messages", "chat", "chats", "conversation", "conversations", "history"
]

private let wxExcludedCJK: [String] = [
    "输入", "发送", "搜索", "联系", "通讯录", "好友", "群成员", "表情", "附件",
    "工具栏", "菜单", "标签", "会话列表", "聊天列表", "消息会话", "标题",
    "输入框", "聊天输入", "发送消息"
]

private let wxExcludedEnglish: [String] = [
    "input", "send", "search", "contact", "contacts", "friend", "friends",
    "emoji", "sticker", "stickers", "attachment", "attachments", "toolbar",
    "menu", "sidebar", "header", "tab", "chat list", "chats list",
    "conversation list", "conversations list", "session list", "sessions list",
    "message input", "search bar", "title bar", "compose", "composer",
    "text field", "toast", "banner"
]

private let wxVerificationCJK: [String] = [
    "密码", "验证码", "身份验证", "安全验证", "登录", "扫码登录", "二次验证"
]

private let wxVerificationEnglish: [String] = [
    "password", "passcode", "verification", "verify", "two-factor", "2fa",
    "sign in", "login"
]

private enum WxDirection: Equatable {
    case wxLeft
    case wxRight
}

private final class WxScanState {
    let wxDeadline: TimeInterval
    var wxVisited: Int = 0

    init(wxDeadline: TimeInterval) {
        self.wxDeadline = wxDeadline
    }

    func wxTick() throws {
        if ProcessInfo.processInfo.systemUptime > wxDeadline {
            throw WxWeChatReadError.wxTimeout
        }
        wxVisited += 1
        if wxVisited > WxLimit.wxMaxNodes {
            throw WxWeChatReadError.wxLimitExceeded
        }
    }
}

private struct WxSearchNode {
    let wxElement: AXUIElement
    let wxDepth: Int
    let wxParent: Int
}

private struct WxListCandidate {
    let wxNodeIndex: Int
    let wxScore: Int
}

private struct WxExtractContext {
    let wxListFrame: CGRect
    let wxWindowFrame: CGRect
    let wxState: WxScanState
    var wxRawLines: [String] = []
    var wxRawBytes: Int = 0
}

// MARK: - AX helpers

private func wxCopyAttr(_ el: AXUIElement, _ attr: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
    guard err == .success else { return nil }
    return value
}

private func wxStringAttr(_ el: AXUIElement, _ attr: String) -> String? {
    guard let value = wxCopyAttr(el, attr) else { return nil }
    if let s = value as? String { return s }
    if let ns = value as? NSString { return ns as String }
    return nil
}

private func wxBoolAttr(_ el: AXUIElement, _ attr: String) -> Bool? {
    guard let value = wxCopyAttr(el, attr) else { return nil }
    if let n = value as? NSNumber { return n.boolValue }
    if let b = value as? Bool { return b }
    return nil
}

private func wxElementsAttr(_ el: AXUIElement, _ attr: String) -> [AXUIElement] {
    guard let value = wxCopyAttr(el, attr) else { return [] }
    if let arr = value as? [AXUIElement] { return arr }
    return []
}

private func wxChildren(_ el: AXUIElement) -> [AXUIElement] {
    wxElementsAttr(el, WxAttr.wxChildren)
}

private func wxCGPointValue(_ value: CFTypeRef?) -> CGPoint? {
    guard let value = value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    let ax = value as! AXValue
    var point = CGPoint.zero
    guard AXValueGetValue(ax, .cgPoint, &point) else { return nil }
    return point
}

private func wxCGSizeValue(_ value: CFTypeRef?) -> CGSize? {
    guard let value = value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    let ax = value as! AXValue
    var size = CGSize.zero
    guard AXValueGetValue(ax, .cgSize, &size) else { return nil }
    return size
}

private func wxFrame(_ el: AXUIElement) -> CGRect? {
    guard let pv = wxCopyAttr(el, WxAttr.wxPosition),
          let sv = wxCopyAttr(el, WxAttr.wxSize),
          let p = wxCGPointValue(pv),
          let s = wxCGSizeValue(sv),
          p.x.isFinite, p.y.isFinite, s.width.isFinite, s.height.isFinite,
          s.width >= 0, s.height >= 0 else {
        return nil
    }
    return CGRect(x: p.x, y: p.y, width: s.width, height: s.height)
}

// MARK: - Text/label matching

private func wxIsWordChar(_ ch: Character) -> Bool {
    ch.isLetter || ch.isNumber || ch == "_"
}

private func wxIsASCIIToken(_ chars: [Character]) -> Bool {
    guard !chars.isEmpty else { return false }
    return chars.allSatisfy { ch in
        ch.unicodeScalars.allSatisfy { scalar in
            scalar.isASCII && (ch.isLetter || ch.isNumber)
        }
    }
}

private func wxContainsWord(_ text: String, _ word: String) -> Bool {
    let chars = Array(text)
    let token = Array(word)
    guard !token.isEmpty, chars.count >= token.count else { return false }
    let ascii = wxIsASCIIToken(token)
    var i = 0
    while i <= chars.count - token.count {
        if Array(chars[i..<(i + token.count)]) == token {
            let beforeOK = !ascii || i == 0 || !wxIsWordChar(chars[i - 1])
            let afterIndex = i + token.count
            let afterOK = !ascii || afterIndex == chars.count || !wxIsWordChar(chars[afterIndex])
            if beforeOK && afterOK { return true }
        }
        i += 1
    }
    return false
}

private func wxNormalizedLabel(_ raw: String) -> String {
    let lowered = raw.lowercased()
    return lowered.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
}

private func wxListLabelScore(on el: AXUIElement) -> Int {
    let attrs = [WxAttr.wxTitle, WxAttr.wxDescription, WxAttr.wxHelp, WxAttr.wxIdentifier]
    var best = 0
    for attr in attrs {
        guard let raw = wxStringAttr(el, attr) else { continue }
        let label = wxNormalizedLabel(raw)
        guard !label.isEmpty, label.count <= WxLimit.wxMaxLabelLength else { continue }
        if wxExcludedCJK.contains(where: { label.contains($0) }) { continue }
        if wxExcludedEnglish.contains(where: { wxContainsWord(label, $0) }) { continue }

        if wxStrongListCJK.contains(where: { label.contains($0) }) {
            best = max(best, 2)
            continue
        }
        if wxStrongListEnglish.contains(where: { wxContainsWord(label, $0) }) {
            best = max(best, 2)
            continue
        }
        if wxWeakListCJK.contains(where: { label.contains($0) }) {
            best = max(best, 1)
            continue
        }
        if wxWeakListEnglish.contains(where: { wxContainsWord(label, $0) }) {
            best = max(best, 1)
        }
    }
    return best
}

private func wxContainerMeta(_ el: AXUIElement) -> String {
    var parts: [String] = []
    let attrs = [WxAttr.wxDescription, WxAttr.wxTitle, WxAttr.wxHelp, WxAttr.wxIdentifier]
    for attr in attrs {
        guard let s = wxStringAttr(el, attr) else { continue }
        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { continue }
        parts.append(String(trimmed.prefix(WxLimit.wxMaxLabelLength)))
    }
    return parts.joined(separator: " ").lowercased()
}

private func wxHasSenderToken(_ meta: String, _ token: String) -> Bool {
    let chars = Array(meta)
    let tokenChars = Array(token)
    guard !tokenChars.isEmpty, chars.count >= tokenChars.count else { return false }
    let ascii = wxIsASCIIToken(tokenChars)
    var i = 0
    while i <= chars.count - tokenChars.count {
        if Array(chars[i..<(i + tokenChars.count)]) == tokenChars {
            let beforeOK = !ascii || i == 0 || !wxIsWordChar(chars[i - 1])
            var j = i + tokenChars.count
            while j < chars.count && chars[j] == " " { j += 1 }
            let afterOK = j < chars.count && (chars[j] == ":" || chars[j] == "：")
            if beforeOK && afterOK { return true }
        }
        i += 1
    }
    return false
}

/// 1 = self/outgoing, -1 = other/incoming, nil = no reliable hint.
private func wxSenderHint(_ rawMeta: String) -> Int? {
    guard !rawMeta.isEmpty else { return nil }
    let meta = rawMeta.lowercased()
    let selfTokens = ["我", "自己", "me", "you", "self", "sent"]
    let otherTokens = ["对方", "对方发送", "他人", "other", "them", "from"]
    var selfHit = false
    var otherHit = false
    for token in selfTokens where wxHasSenderToken(meta, token) { selfHit = true }
    for token in otherTokens where wxHasSenderToken(meta, token) { otherHit = true }
    if selfHit && !otherHit { return 1 }
    if otherHit && !selfHit { return -1 }
    return nil
}

private func wxIsVerificationLabel(_ raw: String) -> Bool {
    let label = wxNormalizedLabel(raw)
    guard !label.isEmpty, label.count <= WxLimit.wxMaxLabelLength else { return false }
    if wxVerificationCJK.contains(where: { label.contains($0) }) { return true }
    if wxVerificationEnglish.contains(where: { wxContainsWord(label, $0) }) { return true }
    return false
}

private func wxDirection(for frame: CGRect, in listFrame: CGRect) -> WxDirection? {
    guard listFrame.width > 0 else { return nil }
    let tolerance = max(12.0, listFrame.width * 0.08)
    let centerX = frame.midX
    let midX = listFrame.midX
    if centerX < midX - tolerance { return .wxLeft }
    if centerX > midX + tolerance { return .wxRight }
    return nil
}

// MARK: - Window / list discovery

private func wxFindListCandidates(
    in window: AXUIElement,
    feishu: Bool,
    state: WxScanState
) throws -> ([WxSearchNode], [WxListCandidate]) {
    var nodes: [WxSearchNode] = [WxSearchNode(wxElement: window, wxDepth: 0, wxParent: -1)]
    var candidates: [WxListCandidate] = []
    var head = 0

    while head < nodes.count {
        try state.wxTick()
        let index = head
        head += 1
        let node = nodes[index]
        let el = node.wxElement
        let role = wxStringAttr(el, WxAttr.wxRole) ?? ""
        let subrole = wxStringAttr(el, WxAttr.wxSubrole) ?? ""

        if wxRejectRoles.contains(role) || wxRejectSubroles.contains(subrole) {
            throw WxWeChatReadError.wxDialogPresent
        }
        guard wxSearchRoles.contains(role) || (feishu && role == WxRole.wxWebArea) else { continue }

        var score = 0
        if role != WxRole.wxWindow {
            if role != WxRole.wxWebArea { score = wxListLabelScore(on: el) }
            if score > 0 {
                candidates.append(WxListCandidate(wxNodeIndex: index, wxScore: score))
            }
            if role == WxRole.wxWebArea && wxIsVerificationLabel(wxContainerMeta(el)) {
                throw WxWeChatReadError.wxDialogPresent
            }
        }

        if node.wxDepth >= WxLimit.wxMaxDepth { continue }
        // Never walk into unmatched list/outline/table containers (e.g. contact or session lists).
        if wxLeafListRoles.contains(role) { continue }

        let children = wxChildren(el)
        if children.count > WxLimit.wxMaxChildren {
            throw WxWeChatReadError.wxLimitExceeded
        }
        for child in children {
            let childRole = wxStringAttr(child, WxAttr.wxRole) ?? ""
            let childSubrole = wxStringAttr(child, WxAttr.wxSubrole) ?? ""
            if wxRejectRoles.contains(childRole) || wxRejectSubroles.contains(childSubrole) {
                throw WxWeChatReadError.wxDialogPresent
            }
            if childRole == WxRole.wxWebArea && wxIsVerificationLabel(wxContainerMeta(child)) {
                throw WxWeChatReadError.wxDialogPresent
            }
            guard wxSearchRoles.contains(childRole) || (feishu && childRole == WxRole.wxWebArea) else { continue }
            if wxLeafListRoles.contains(childRole) && wxListLabelScore(on: child) == 0 {
                continue
            }
            if nodes.count >= WxLimit.wxMaxSearchNodes {
                throw WxWeChatReadError.wxLimitExceeded
            }
            nodes.append(WxSearchNode(wxElement: child, wxDepth: node.wxDepth + 1, wxParent: index))
        }
    }

    return (nodes, candidates)
}

// MARK: - Visible text extraction

private func wxConsumeStaticText(
    _ el: AXUIElement,
    meta: String,
    ctx: inout WxExtractContext
) throws {
    guard let frame = wxFrame(el), frame.width > 0, frame.height > 0 else { return }
    guard frame.intersects(ctx.wxWindowFrame), frame.intersects(ctx.wxListFrame) else { return }
    guard let direction = wxDirection(for: frame, in: ctx.wxListFrame), direction == .wxLeft else { return }

    if let hint = wxSenderHint(meta) {
        if hint == 1 && direction != .wxRight { return }
        if hint == -1 && direction != .wxLeft { return }
    }

    guard let raw = wxStringAttr(el, WxAttr.wxValue) else { return }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    guard trimmed.utf8.count <= WxLimit.wxMaxLineBytes * 4 else { return }

    let parts = trimmed.split(whereSeparator: { $0.isNewline })
    for part in parts {
        let line = String(part).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !line.isEmpty else { continue }
        let bytes = line.utf8.count
        guard bytes > 0, bytes <= WxLimit.wxMaxLineBytes else { continue }
        if ctx.wxRawLines.count >= WxLimit.wxMaxCandidateLines {
            throw WxWeChatReadError.wxLimitExceeded
        }
        if ctx.wxRawBytes + bytes > WxLimit.wxMaxRawBytes {
            throw WxWeChatReadError.wxLimitExceeded
        }
        ctx.wxRawLines.append(line)
        ctx.wxRawBytes += bytes
    }
}

private func wxExtractTexts(
    from el: AXUIElement,
    depth: Int,
    meta: String,
    ctx: inout WxExtractContext
) throws {
    try ctx.wxState.wxTick()
    let role = wxStringAttr(el, WxAttr.wxRole) ?? ""
    let subrole = wxStringAttr(el, WxAttr.wxSubrole) ?? ""

    if wxRejectRoles.contains(role) || wxRejectSubroles.contains(subrole) {
        throw WxWeChatReadError.wxDialogPresent
    }

    if role == WxRole.wxStaticText {
        try wxConsumeStaticText(el, meta: meta, ctx: &ctx)
        return
    }

    guard wxExtractRoles.contains(role) else { return }
    if depth >= WxLimit.wxMaxDepth { return }

    // Skip subtrees that are completely outside the visible chat viewport.
    if let f = wxFrame(el), f.width > 0, f.height > 0 {
        if !f.intersects(ctx.wxWindowFrame) || !f.intersects(ctx.wxListFrame) { return }
    }

    var childMeta = meta
    if wxMetaRoles.contains(role) {
        let m = wxContainerMeta(el)
        if !m.isEmpty { childMeta = m }
    }

    let children = wxChildren(el)
    if children.count > WxLimit.wxMaxChildren {
        throw WxWeChatReadError.wxLimitExceeded
    }
    for child in children {
        try wxExtractTexts(from: child, depth: depth + 1, meta: childMeta, ctx: &ctx)
    }
}

// MARK: - Public entry point

private func standaloneTitle(_ title:String) -> Bool {
    let value=title.trimmingCharacters(in:.whitespacesAndNewlines)
    return !value.isEmpty && title==value && title.utf16.count<=128 &&
        !["微信","wechat","weixin","飞书","飞书online","lark","feishu","消息","messages"].contains(value.lowercased())
}

// Enumerate only titles, on request. Do not walk message lists until a watch is explicitly added.
func friendChatWindows(feishu:Bool) throws -> [String:Any] {
    guard AXIsProcessTrusted() else {throw WxWeChatReadError.wxNotTrusted}
    let apps=NSRunningApplication.runningApplications(withBundleIdentifier:
        feishu ? "com.electron.lark" : "com.tencent.xinWeChat").filter{!$0.isTerminated}
    guard apps.count==1,let app=apps.first,!app.isHidden else {throw WxWeChatReadError.wxAppNotRunning}
    let root=AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(root,WxLimit.wxAXTimeout)
    let windows=wxElementsAttr(root,WxAttr.wxWindows)
    guard windows.count<=WxLimit.wxMaxWindows else {throw WxWeChatReadError.wxLimitExceeded}
    let names=windows.compactMap{wxStringAttr($0,WxAttr.wxTitle)}
    var choices=[String]()
    for window in windows {
        guard let title=wxStringAttr(window,WxAttr.wxTitle), standaloneTitle(title),
              names.filter({$0==title}).count==1,
              wxStringAttr(window,WxAttr.wxRole)==WxRole.wxWindow,
              wxStringAttr(window,WxAttr.wxSubrole)==WxRole.wxStandardWindow,
              wxBoolAttr(window,WxAttr.wxHidden) != true,
              wxBoolAttr(window,WxAttr.wxMinimized) != true,
              wxBoolAttr(window,WxAttr.wxModal) != true,
              wxElementsAttr(window,WxAttr.wxSheets).isEmpty else {continue}
        choices.append(title)
    }
    return ["titles":choices]
}

func friendChatRead(title: String, feishu: Bool) throws -> [String: Any] {
    guard AXIsProcessTrusted() else {
        throw WxWeChatReadError.wxNotTrusted
    }

    guard standaloneTitle(title) else {
        throw WxWeChatReadError.wxInvalidArgument
    }

    let apps = NSRunningApplication
        .runningApplications(withBundleIdentifier: feishu ? "com.electron.lark" : "com.tencent.xinWeChat")
        .filter { !$0.isTerminated }
    guard apps.count == 1, let app = apps.first else {
        if apps.isEmpty { throw WxWeChatReadError.wxAppNotRunning }
        throw WxWeChatReadError.wxMultipleApps
    }
    if app.isHidden { throw WxWeChatReadError.wxAppHidden }

    let appElement = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(appElement, WxLimit.wxAXTimeout)
    if wxBoolAttr(appElement, WxAttr.wxHidden) == true {
        throw WxWeChatReadError.wxAppHidden
    }

    let windows = wxElementsAttr(appElement, WxAttr.wxWindows)
    if windows.count > WxLimit.wxMaxWindows {
        throw WxWeChatReadError.wxLimitExceeded
    }
    guard !windows.isEmpty else {
        throw WxWeChatReadError.wxWindowNotFound
    }

    var matches: [AXUIElement] = []
    var sawBadMatch = false
    var sawDialog = false
    for window in windows {
        let role = wxStringAttr(window, WxAttr.wxRole) ?? ""
        let subrole = wxStringAttr(window, WxAttr.wxSubrole) ?? ""
        let hidden = wxBoolAttr(window, WxAttr.wxHidden) == true

        if !hidden && (wxRejectRoles.contains(role) || wxRejectSubroles.contains(subrole)) {
            sawDialog = true
            continue
        }
        guard let windowTitle = wxStringAttr(window, WxAttr.wxTitle), windowTitle == title else {
            continue
        }
        if hidden {
            sawBadMatch = true
            continue
        }
        if role != WxRole.wxWindow || subrole != WxRole.wxStandardWindow {
            sawBadMatch = true
            continue
        }
        if wxBoolAttr(window, WxAttr.wxMinimized) == true {
            sawBadMatch = true
            continue
        }
        if wxBoolAttr(window, WxAttr.wxModal) == true {
            sawDialog = true
            continue
        }
        if !wxElementsAttr(window, WxAttr.wxSheets).isEmpty {
            sawDialog = true
            continue
        }
        guard let frame = wxFrame(window),
              frame.width >= WxLimit.wxMinWindowSide,
              frame.height >= WxLimit.wxMinWindowSide else {
            sawBadMatch = true
            continue
        }
        matches.append(window)
    }

    if sawDialog { throw WxWeChatReadError.wxDialogPresent }
    if matches.count > 1 { throw WxWeChatReadError.wxWindowAmbiguous }
    guard matches.count == 1, let window = matches.first else {
        if sawBadMatch { throw WxWeChatReadError.wxUnsupportedWindow }
        throw WxWeChatReadError.wxWindowNotFound
    }
    AXUIElementSetMessagingTimeout(window, WxLimit.wxAXTimeout)
    guard let windowFrame = wxFrame(window),
          windowFrame.width >= WxLimit.wxMinWindowSide,
          windowFrame.height >= WxLimit.wxMinWindowSide else {
        throw WxWeChatReadError.wxUnsupportedWindow
    }

    let start = ProcessInfo.processInfo.systemUptime
    let state = WxScanState(wxDeadline: start + WxLimit.wxTotalTimeout)

    let (nodes, candidates) = try wxFindListCandidates(in: window, feishu: feishu, state: state)
    guard !candidates.isEmpty else {
        throw WxWeChatReadError.wxListNotFound
    }

    func wxIsAncestor(_ ancestor: Int, of descendant: Int) -> Bool {
        var current = nodes[descendant].wxParent
        while current >= 0 {
            if current == ancestor { return true }
            current = nodes[current].wxParent
        }
        return false
    }

    // Prefer strongly labelled candidates; among them prefer the innermost container.
    // Weak labels are accepted only when unambiguous.
    let strongCandidates = candidates.filter { $0.wxScore >= 2 }
    let pool: [WxListCandidate]
    if feishu && strongCandidates.isEmpty { throw WxWeChatReadError.wxListNotFound }
    if !strongCandidates.isEmpty {
        pool = strongCandidates
    } else if candidates.count == 1 {
        pool = candidates
    } else {
        throw WxWeChatReadError.wxListAmbiguous
    }
    let deepest = pool.filter { candidate in
        !pool.contains { other in
            other.wxNodeIndex != candidate.wxNodeIndex
                && wxIsAncestor(candidate.wxNodeIndex, of: other.wxNodeIndex)
        }
    }
    if deepest.count > 1 {
        throw WxWeChatReadError.wxListAmbiguous
    }
    guard let chosen = deepest.first else {
        throw WxWeChatReadError.wxListNotFound
    }

    let listElement = nodes[chosen.wxNodeIndex].wxElement
    guard let listFrame = wxFrame(listElement), listFrame.width > 0, listFrame.height > 0 else {
        throw WxWeChatReadError.wxListNotFound
    }

    var ctx = WxExtractContext(
        wxListFrame: listFrame,
        wxWindowFrame: windowFrame,
        wxState: state
    )
    try wxExtractTexts(from: listElement, depth: 0, meta: "", ctx: &ctx)

    var lines = ctx.wxRawLines
    if lines.count > WxLimit.wxMaxLines {
        lines = Array(lines.suffix(WxLimit.wxMaxLines))
    }
    var totalBytes = 0
    for line in lines { totalBytes += line.utf8.count }
    while totalBytes > WxLimit.wxMaxTotalBytes, !lines.isEmpty {
        let removed = lines.removeFirst()
        totalBytes -= removed.utf8.count
    }

    // If the user switched chats while enumerating controls, discard the entire read.
    guard !app.isTerminated, !app.isHidden,
          wxStringAttr(window, WxAttr.wxTitle) == title,
          wxBoolAttr(window, WxAttr.wxMinimized) != true,
          wxElementsAttr(window, WxAttr.wxSheets).isEmpty,
          wxElementsAttr(appElement, WxAttr.wxWindows).filter({
              wxStringAttr($0, WxAttr.wxTitle) == title
          }).count == 1 else { throw WxWeChatReadError.wxWindowNotFound }
    return ["texts": lines]
}
