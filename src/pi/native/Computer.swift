import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ScreenCaptureKit

enum ComputerError: LocalizedError {
    case invalid, changed, capture, unavailable
    var errorDescription: String? {
        switch self {
        case .invalid: return "操作无效或系统拒绝了操作。请重新观察窗口。"
        case .changed: return "窗口、输入焦点或鼠标目标已改变，已停止操作。"
        case .capture: return "无法安全截取此窗口，请检查录屏权限，或改用窗口控件。"
        case .unavailable: return "当前系统不支持安全的窗口内输入接口，无法发送键盘或鼠标事件。请改用窗口控件。"
        }
    }
}

private let special: [String:Int] = [
    "return": kVK_Return, "escape": kVK_Escape, "tab": kVK_Tab,
    "left": kVK_LeftArrow, "right": kVK_RightArrow, "up": kVK_UpArrow,
    "down": kVK_DownArrow, "pageUp": kVK_PageUp, "pageDown": kVK_PageDown,
    "home": kVK_Home, "end": kVK_End, "space": kVK_Space, "backspace": kVK_Delete
]

private typealias WindowLocationSetter = @convention(c) (CGEvent, CGFloat, CGFloat) -> Void

private func windowLocationWriter() -> (setPoint: WindowLocationSetter, field: CGEventField)? {
    guard let address = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation"),
          let field = CGEventField(rawValue: 51) else { return nil }
    return (unsafeBitCast(address, to: WindowLocationSetter.self), field)
}

func virtualPointerAvailable() -> Bool {
    windowLocationWriter() != nil
}

@discardableResult
private func hit(_ point: CGPoint, window: AXUIElement, pid: pid_t) throws -> AXUIElement {
    var leaf: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid), Float(point.x), Float(point.y), &leaf) == .success,
          let item = leaf else { throw ComputerError.changed }
    var owner: pid_t = 0
    var parent: CFTypeRef?
    guard AXUIElementGetPid(item,&owner) == .success, owner == pid,
          CFEqual(item,window) || (AXUIElementCopyAttributeValue(item, "AXWindow" as CFString, &parent) == .success && CFEqual(parent,window))
    else { throw ComputerError.changed }
    return item
}

// Resolve a single on-screen window, even if it is covered by the user's active app.
// Ambiguous matches must never fall back to the desktop hit target.
func windowNumber(pid: pid_t, frame: CGRect) -> CGWindowID? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] else { return nil }
    let ids = list.compactMap { info -> CGWindowID? in
        guard info[kCGWindowOwnerPID as String] as? pid_t == pid,
              info[kCGWindowLayer as String] as? Int == 0,
              let bounds = info[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
              abs(rect.minX - frame.minX) < 2, abs(rect.minY - frame.minY) < 2,
              abs(rect.width - frame.width) < 2, abs(rect.height - frame.height) < 2 else { return nil }
        return info[kCGWindowNumber as String] as? CGWindowID
    }
    return ids.count == 1 ? ids[0] : nil
}

func performComputerInput(_ input:[String:Any], pid:pid_t, window:AXUIElement, frame:CGRect,
                          foreground: ForegroundInput? = nil, validate: () throws -> Void) throws -> String {
    guard let action=input["inputAction"] as? String, !IsSecureEventInputEnabled(),
          let source=CGEventSource(stateID:.privateState) else {throw ComputerError.invalid}
    if foreground != nil { source.localEventsSuppressionInterval = 0 }
    func point(_ x:String,_ y:String) throws -> CGPoint {
        guard let dx=input[x] as? Int,let dy=input[y] as? Int,
              dx>=0,dy>=0,CGFloat(dx)<frame.width,CGFloat(dy)<frame.height else {throw ComputerError.invalid}
        return CGPoint(x:frame.minX+CGFloat(dx),y:frame.minY+CGFloat(dy))
    }
    func sendKey(_ key:Int, _ units:[UniChar], _ flags: CGEventFlags = []) throws {
        guard let down=CGEvent(keyboardEventSource:source,virtualKey:CGKeyCode(key),keyDown:true),
              let up=CGEvent(keyboardEventSource:source,virtualKey:CGKeyCode(key),keyDown:false) else {throw ComputerError.invalid}
        if !units.isEmpty {
            units.withUnsafeBufferPointer { b in down.keyboardSetUnicodeString(stringLength:b.count,unicodeString:b.baseAddress) }
        }
        down.flags = flags
        up.flags = flags
        if let foreground {
            down.setIntegerValueField(.eventSourceUserData, value: foreground.marker)
            up.setIntegerValueField(.eventSourceUserData, value: foreground.marker)
            try foreground.verify(pid, window)
        }
        down.postToPid(pid)
        if units.isEmpty { usleep(16000) }
        up.postToPid(pid)
    }
    if action=="key" || action=="type" || action=="shortcut" {
        let app=AXUIElementCreateApplication(pid)
        func focusedTarget() throws -> AXUIElement {
            var value:CFTypeRef?
            guard !IsSecureEventInputEnabled(),
                  AXUIElementCopyAttributeValue(app,"AXFocusedUIElement" as CFString,&value) == .success,
                  let value=value, CFGetTypeID(value) == AXUIElementGetTypeID() else {throw ComputerError.changed}
            let element=value as! AXUIElement
            var owner:CFTypeRef?
            guard AXUIElementCopyAttributeValue(element,"AXWindow" as CFString,&owner) == .success,
                  let owner=owner, CFEqual(owner,window) else {throw ComputerError.changed}
            return element
        }
        func verifyFocus(_ expected:AXUIElement) throws {
            try validate()
            let current=try focusedTarget()
            guard CFEqual(current,expected) else {throw ComputerError.changed}
        }
        let active=try focusedTarget()
        try foreground?.validateControl(active, window)
        if action == "shortcut" {
            guard foreground != nil, let key = input["key"] as? String else { throw ComputerError.invalid }
            let (code, flags) = try ForegroundInput.shortcut(key)
            try verifyFocus(active)
            try sendKey(code, [], flags)
        } else if action=="key" {
            guard let key=input["key"] as? String,let code=special[key] else {throw ComputerError.invalid}
            try verifyFocus(active)
            try sendKey(code,[])
        } else {
            guard let text=input["text"] as? String,!text.isEmpty,text.utf16.count<=4000,
                  !text.unicodeScalars.contains(where: { scalar in
                      switch scalar.value {
                      case 0x00...0x1F, 0x7F...0x9F, 0x2028, 0x2029: return true
                      default: return false
                      }
                  }) else {throw ComputerError.invalid}
            var chunks=[[UniChar]](),pending=[UniChar]()
            // Keep grapheme clusters (emoji and combining sequences) intact in one event.
            for character in text {
                let words=Array(String(character).utf16)
                guard !words.isEmpty, words.count<=18 else {throw ComputerError.invalid}
                if pending.count+words.count>18 {chunks.append(pending);pending=[]}
                pending.append(contentsOf:words)
            }
            if !pending.isEmpty {chunks.append(pending)}
            for chunk in chunks {
                try verifyFocus(active)
                try sendKey(0,chunk)
                usleep(4000)
            }
        }
        return "keyboard"
    }
    guard ["move","click","doubleClick","rightClick","drag","scroll"].contains(action) else {throw ComputerError.invalid}
    let start=try point("x","y")
    let end=action=="drag" ? try point("toX","toY") : start
    // Preserve AX control presses even when the window-local event SPI is unavailable.
    if action == "click" && foreground == nil {
        try validate()
        let endpoint = try hit(start,window:window,pid:pid)
        if try pressAtPoint(endpoint, window: window, pid: pid, validate: {
            try validate()
            guard CFEqual(try hit(start, window: window, pid: pid), endpoint) else { throw ComputerError.changed }
        }) {
            return "virtual-control"
        }
    }
    // A PID alone does not identify a canvas in a covered window. The window-local
    // setter is an optional macOS SPI. Do not post if it is unavailable.
    let writer = foreground == nil ? windowLocationWriter() : nil
    let target = foreground == nil ? windowNumber(pid: pid, frame: frame) : nil
    func deliver(_ event: CGEvent) throws {
        if let foreground {
            return try foreground.mouse(event, pid: pid, window: window, validate: validate)
        }
        guard let writer else { throw ComputerError.unavailable }
        guard let target else { throw ComputerError.changed }
        let (setPoint, destination) = writer
        let location = event.location
        setPoint(event, location.x - frame.minX, location.y - frame.minY)
        event.setIntegerValueField(destination, value: Int64(target))
        event.timestamp = DispatchTime.now().uptimeNanoseconds
        event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(target))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(target))
        event.postToPid(pid)
    }
    if action != "click" || foreground != nil {
        try validate()
        _ = try hit(start,window:window,pid:pid)
    }
    if action=="drag" {try hit(end,window:window,pid:pid)}
    let button:CGMouseButton=action=="rightClick" ? .right : .left
    func mouse(_ event:CGEventType, _ p:CGPoint,_ count:Int64=1) throws {
        guard let e=CGEvent(mouseEventSource:source,mouseType:event,mouseCursorPosition:p,mouseButton:button) else {throw ComputerError.invalid}
        e.flags=[]
        e.setIntegerValueField(.mouseEventClickState,value:count)
        if foreground == nil { e.setIntegerValueField(.mouseEventSubtype, value: 3) }
        try deliver(e)
    }
    try mouse(.mouseMoved,start)
    usleep(30000)
    if action=="move" {return "virtual-event"}
    if action=="scroll" {
        guard let dy=input["dy"] as? Int,dy != 0,(-1200...1200).contains(dy),
              let e=CGEvent(scrollWheelEvent2Source:source,units:.pixel,wheelCount:1,wheel1:Int32(-dy),wheel2:0,wheel3:0) else {throw ComputerError.invalid}
        try validate()
        try hit(start,window:window,pid:pid)
        e.location=start;try deliver(e)
        return "virtual-event"
    }
    for i in 1...(action=="doubleClick" ? 2 : 1) {
        try validate()
        try hit(start,window:window,pid:pid)
        let up:CGEventType=button == .right ? .rightMouseUp : .leftMouseUp
        // Prepare the release before posting down. A cancellation or focus change
        // during a drag may only release to the original PID, never a new target.
        guard let release = CGEvent(mouseEventSource:source,mouseType:up,mouseCursorPosition:start,mouseButton:button)
        else { throw ComputerError.invalid }
        release.flags = []
        release.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        if let foreground { release.setIntegerValueField(.eventSourceUserData, value: foreground.marker) }
        try mouse(button == .right ? .rightMouseDown : .leftMouseDown,start,Int64(i))
        var position=start
        var released = false
        defer {
            if !released {
                if foreground != nil {
                    release.location = position
                    release.postToPid(pid)
                } else {
                    try? mouse(up, position, Int64(i))
                }
            }
        }
        usleep(28000)
        if action=="drag" {
            for step in 1...12 {
                try validate()
                let ratio=CGFloat(step)/12
                let next=CGPoint(x:start.x+(end.x-start.x)*ratio,y:start.y+(end.y-start.y)*ratio)
                try hit(next,window:window,pid:pid)
                try mouse(.leftMouseDragged,next)
                position = next
                usleep(13000)
            }
        }
        try mouse(up, position, Int64(i))
        released = true
        usleep(30000)
    }
    return "virtual-event"
}

@available(macOS 14.0,*)
func pictureOfWindow(pid:pid_t,frame:CGRect) throws -> [String:Any] {
    _ = NSApplication.shared.setActivationPolicy(.prohibited)
    guard CGPreflightScreenCaptureAccess() else {throw ComputerError.capture}
    let done=DispatchSemaphore(value:0)
    var output:[String:Any]?
    SCShareableContent.getExcludingDesktopWindows(true,onScreenWindowsOnly:true){ content,_ in
        guard let matches=content?.windows.filter({ entry in
            let b=entry.frame
            return entry.owningApplication?.processID==pid && entry.windowLayer==0 &&
              abs(frame.origin.x-b.origin.x)<2 && abs(frame.origin.y-b.origin.y)<2 &&
              abs(frame.width-b.width)<2 && abs(frame.height-b.height)<2
        }),matches.count==1,let selected=matches.first else {done.signal();return}
        let settings=SCStreamConfiguration()
        let scale=min(2,2560/max(frame.width,frame.height))
        settings.width=max(1,Int(frame.width*scale))
        settings.height=max(1,Int(frame.height*scale))
        settings.showsCursor=false
        settings.ignoreShadowsSingleWindow=true
        SCScreenshotManager.captureImage(contentFilter:SCContentFilter(desktopIndependentWindow:selected),configuration:settings) { image,_ in
            defer {done.signal()}
            guard let image=image else {return}
            let bitmap=NSBitmapImageRep(cgImage:image)
            for quality in [0.86,0.67,0.48] {
                if let data=bitmap.representation(using:.jpeg,properties:[.compressionFactor:quality]),data.count<1500000 {
                    output=["jpeg":data.base64EncodedString(),"width":image.width,"height":image.height,
                            "recognized":recognizeText(image,maxLength:3600)]
                    break
                }
            }
        }
    }
    let deadline=Date().addingTimeInterval(11)
    while done.wait(timeout:.now()) != .success {
        guard Date()<deadline else {throw ComputerError.capture}
        RunLoop.current.run(until:Date().addingTimeInterval(0.02))
    }
    guard let output=output else {throw ComputerError.capture}
    return output
}
