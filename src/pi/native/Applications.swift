import AppKit
import ApplicationServices
import Foundation

// MARK: - 内部模型与规则

private struct FriendAppsError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

private struct FriendAppCandidate {
    let name: String
    let bundleId: String
    let url: URL
}

private struct FriendAppEntry {
    let name: String
    let bundleId: String
    let running: Bool
    let frontmost: Bool
    let pid: Int
}

// 统一的关键词黑名单：登录/授权/权限界面、系统设置、凭据与密码应用、Friend 自身。
private let friendBlockedAppKeywords: [String] = [
    "loginwindow", "loginstatus", "securityagent", "authorizationhost", "authorizationui",
    "coreservicesuiagent", "usernotificationcenter", "universalaccessauth", "setupassistant",
    "screensaver", "lockscreen", "lockoutagent", "authentication",
    "systempreferences", "systemsettings", "systempreference", "softwareupdate",
    "keychain", "password", "passwords", "1password", "onepassword", "bitwarden",
    "lastpass", "dashlane", "keepass", "enpass", "nordpass", "roboform", "protonpass",
    "authenticator", "authy", "keeper", "credential",
    "friend", "forest",
]

private let friendBlockedExactIds: Set<String> = [
    "com.apple.dock",
    "com.apple.systemuiserver",
    "com.apple.windowmanager",
    "com.apple.controlcenter",
    "com.apple.notificationcenterui",
    "com.apple.spotlight",
    "com.apple.loginwindow",
    "com.apple.securityagent",
    "com.apple.authorizationhost",
    "com.apple.coreservicesuiagent",
    "com.apple.usernotificationcenter",
    "com.apple.systempreferences",
    "com.apple.systemsettings",
    "com.apple.passwords",
    "com.apple.keychainaccess",
]

private func friendIsValidBundleId(_ raw: String) -> Bool {
    guard !raw.isEmpty, raw.count <= 200, raw.contains(".") else { return false }
    guard !raw.hasPrefix("."), !raw.hasSuffix("."), !raw.contains("..") else { return false }
    for scalar in raw.unicodeScalars {
        let value = scalar.value
        let isAlpha = (value >= 65 && value <= 90) || (value >= 97 && value <= 122)
        let isDigit = value >= 48 && value <= 57
        if isAlpha || isDigit || scalar == "." || scalar == "-" { continue }
        return false
    }
    let parts = raw.split(separator: ".", omittingEmptySubsequences: false)
    return parts.count >= 2 && parts.allSatisfy { !$0.isEmpty }
}

/// 统一策略：仅放行格式合法的完整 bundle id，并排除敏感/系统界面应用。
func allowsComputerApp(_ bundleId: String) -> Bool {
    guard friendIsValidBundleId(bundleId) else { return false }
    let lower = bundleId.lowercased()
    if friendBlockedExactIds.contains(lower) { return false }
    for keyword in friendBlockedAppKeywords where lower.contains(keyword) {
        return false
    }
    return true
}

// MARK: - 列表

/// 列出运行中的普通 GUI 应用，以及已安装的应用（/Applications、系统应用、用户应用）。
/// 仅返回 name、bundleId、running、frontmost、pid，不暴露任何路径。
func listComputerApps(query: String) throws -> [[String: Any]] {
    let rawQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard rawQuery.count <= 256, !rawQuery.unicodeScalars.contains(where: { $0.value == 0 }) else {
        throw FriendAppsError(message: "查询条件无效。")
    }
    let needle = rawQuery.lowercased()
    let workspace = NSWorkspace.shared
    let frontmostPid = workspace.frontmostApplication?.processIdentifier

    var records: [String: FriendAppEntry] = [:]

    for candidate in friendInstalledApps() {
        guard allowsComputerApp(candidate.bundleId) else { continue }
        records[candidate.bundleId] = FriendAppEntry(
            name: candidate.name,
            bundleId: candidate.bundleId,
            running: false,
            frontmost: false,
            pid: 0
        )
    }

    for app in workspace.runningApplications {
        guard let bundleId = app.bundleIdentifier,
              allowsComputerApp(bundleId),
              app.activationPolicy == .regular,
              !app.isTerminated else { continue }
        let trimmedName = app.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let name = trimmedName.isEmpty ? bundleId : trimmedName
        let pid = app.processIdentifier
        let isFrontmost = app.isActive || (frontmostPid == pid && pid > 0)
        records[bundleId] = FriendAppEntry(
            name: name,
            bundleId: bundleId,
            running: true,
            frontmost: isFrontmost,
            pid: Int(pid)
        )
    }

    var entries = records.values.filter { entry in
        if needle.isEmpty { return true }
        return entry.name.lowercased().contains(needle)
            || entry.bundleId.lowercased().contains(needle)
    }

    entries.sort { lhs, rhs in
        if lhs.frontmost != rhs.frontmost { return lhs.frontmost }
        if lhs.running != rhs.running { return lhs.running }
        let order = lhs.name.localizedCaseInsensitiveCompare(rhs.name)
        if order != .orderedSame { return order == .orderedAscending }
        return lhs.bundleId < rhs.bundleId
    }

    return entries.prefix(100).map { entry in
        friendAppPayload(
            name: entry.name,
            bundleId: entry.bundleId,
            running: entry.running,
            frontmost: entry.frontmost,
            pid: entry.pid
        )
    }
}

// Selecting a target must never raise its windows or change the user's active app.
func selectComputerApp(bundleId: String, runningOnly: Bool = false) throws -> [String: Any] {
    let target = bundleId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard friendIsValidBundleId(target), allowsComputerApp(target) else {
        throw FriendAppsError(message: "该应用不允许选择。")
    }
    var running=friendPickRunningApp(bundleId:target)
    if running == nil {
        if runningOnly { throw FriendAppsError(message:"目标应用没有运行，请先核对应用状态。") }
        guard let installed=friendInstalledApps().first(where: {$0.bundleId==target}) else {
            throw FriendAppsError(message:"未找到已安装的应用。")
        }
        try friendLaunchApp(at:installed.url)
        running=friendWaitForRunningApp(bundleId:target,timeout:6)
    }
    guard let app = running, !app.isTerminated else {
        throw FriendAppsError(message: "应用启动失败。")
    }

    let instances = NSRunningApplication.runningApplications(withBundleIdentifier: target)
        .filter { !$0.isTerminated && $0.activationPolicy == .regular }
    guard instances.count == 1, instances.first?.processIdentifier == app.processIdentifier else {
        throw FriendAppsError(message: "未能唯一确定目标应用，请核对正在运行的实例。")
    }

    let runningName = app.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let name = runningName.isEmpty ? target : runningName
    return friendAppPayload(
        name: name,
        bundleId: target,
        running: true,
        frontmost: app.isActive,
        pid: Int(app.processIdentifier)
    )
}

// MARK: - 私有实现

private func friendAppPayload(
    name: String,
    bundleId: String,
    running: Bool,
    frontmost: Bool,
    pid: Int
) -> [String: Any] {
    [
        "name": name,
        "bundleId": bundleId,
        "running": running,
        "frontmost": frontmost,
        "pid": pid,
    ]
}

private func friendPlistBool(_ value: Any?) -> Bool {
    if let boolValue = value as? Bool { return boolValue }
    if let number = value as? NSNumber { return number.boolValue }
    if let text = value as? String {
        return ["1", "true", "yes", "y"]
            .contains(text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }
    return false
}

private func friendInstalledApps() -> [FriendAppCandidate] {
    let fm = FileManager.default
    let directories: [URL] = [
        URL(fileURLWithPath: "/Applications", isDirectory: true),
        URL(fileURLWithPath: "/System/Applications", isDirectory: true),
        fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications", isDirectory: true),
    ]

    var byId: [String: FriendAppCandidate] = [:]
    for directory in directories {
        guard let enumerator = fm.enumerator(
            at: directory,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) else { continue }

        while let url = enumerator.nextObject() as? URL {
            guard url.pathExtension.lowercased() == "app" else { continue }
            enumerator.skipDescendants()
            guard let candidate = friendMakeCandidate(at: url) else { continue }
            if byId[candidate.bundleId] == nil {
                byId[candidate.bundleId] = candidate
            }
        }
    }
    return Array(byId.values)
}

private func friendMakeCandidate(at url: URL) -> FriendAppCandidate? {
    guard let bundle = Bundle(url: url) else { return nil }
    let info = bundle.infoDictionary ?? [:]

    guard let rawId = info["CFBundleIdentifier"] as? String else { return nil }
    let bundleId = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard allowsComputerApp(bundleId) else { return nil }

    if let packageType = (info["CFBundlePackageType"] as? String)?.uppercased(),
       packageType != "APPL" {
        return nil
    }
    if friendPlistBool(info["LSUIElement"]) || friendPlistBool(info["LSBackgroundOnly"]) {
        return nil
    }
    guard let executable = info["CFBundleExecutable"] as? String, !executable.isEmpty else {
        return nil
    }
    let execURL = url.appendingPathComponent("Contents/MacOS").appendingPathComponent(executable)
    guard FileManager.default.isExecutableFile(atPath: execURL.path) else { return nil }

    let localized = bundle.localizedInfoDictionary
    let display = (localized?["CFBundleDisplayName"] as? String)
        ?? (info["CFBundleDisplayName"] as? String)
        ?? (localized?["CFBundleName"] as? String)
        ?? (info["CFBundleName"] as? String)
        ?? url.deletingPathExtension().lastPathComponent
    let name = display.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty else { return nil }

    return FriendAppCandidate(name: name, bundleId: bundleId, url: url)
}

private func friendPump(_ interval: TimeInterval) {
    if Thread.isMainThread {
        _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(interval))
    } else {
        Thread.sleep(forTimeInterval: interval)
    }
}

private func friendPickRunningApp(bundleId: String) -> NSRunningApplication? {
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
        .filter { !$0.isTerminated }
    if let active = apps.first(where: { $0.isActive }) { return active }
    if let regular = apps.first(where: { $0.activationPolicy == .regular }) { return regular }
    return apps.first
}

private func friendWaitForRunningApp(bundleId: String, timeout: TimeInterval) -> NSRunningApplication? {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if let app = friendPickRunningApp(bundleId: bundleId) { return app }
        friendPump(0.05)
    }
    return friendPickRunningApp(bundleId: bundleId)
}

private func friendLaunchApp(at url: URL) throws {
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = false
    configuration.createsNewApplicationInstance = false
    configuration.addsToRecentItems = false

    var finished = false
    var failed = false
    NSWorkspace.shared.openApplication(at: url, configuration: configuration) { app, _ in
        if app == nil { failed = true }
        finished = true
    }

    let deadline = Date().addingTimeInterval(10)
    while !finished && Date() < deadline {
        friendPump(0.05)
    }
    if failed {
        throw FriendAppsError(message: "无法打开应用。")
    }
}


// A narrow reader for numeric Dock badges only. Never expose Dock elements or AX strings to a model.
func friendChatBadges(_ requested: [String]) -> [String: Int] {
    guard AXIsProcessTrusted(),
          let dock = NSRunningApplication.runningApplications(withBundleIdentifier:"com.apple.dock").first
    else { return [:] }
    func value(_ element: AXUIElement, _ name: String) -> AnyObject? {
        var result: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success else {return nil}
        return result
    }
    let labels = ["com.electron.lark":"feishu", "com.tencent.xinWeChat":"wechat"]
    var allowed: [URL:String] = [:]
    for (bundle,source) in labels where requested.contains(source) {
        let apps = NSRunningApplication.runningApplications(withBundleIdentifier:bundle)
        if apps.count == 1, let url = apps[0].bundleURL {allowed[url.standardizedFileURL] = source}
    }
    if allowed.isEmpty { return [:] }
    let root = AXUIElementCreateApplication(dock.processIdentifier)
    AXUIElementSetMessagingTimeout(root, 0.25)
    guard let lists = value(root, "AXChildren") as? [AXUIElement] else {return [:]}
    var counts: [String:Int] = [:]
    for list in lists.prefix(4) where value(list, "AXRole") as? String == "AXList" {
        guard let items = value(list, "AXChildren") as? [AXUIElement] else {continue}
        for item in items.prefix(256) {
            guard value(item, "AXSubrole") as? String == "AXApplicationDockItem",
                  let url = value(item, "AXURL") as? URL,
                  let source = allowed[url.standardizedFileURL] else { continue }
            var raw: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(item, "AXStatusLabel" as CFString, &raw)
            if status == .noValue {counts[source] = 0;continue}
            guard status == .success, let label = raw as? String else {continue}
            if label.isEmpty {counts[source] = 0;continue}
            guard label.utf8.count <= 6, label.utf8.allSatisfy({$0 >= 48 && $0 <= 57}),
                  let number = Int(label) else {continue}
            counts[source] = number
        }
    }
    return counts
}
