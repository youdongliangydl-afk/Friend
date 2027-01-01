import Foundation
import AVFoundation
import CoreAudio
import Darwin

private let targetSampleRate: Double = 16000
private let maxRecordingSeconds: TimeInterval = 300
private let maxSamplesPerChannel = Int(targetSampleRate) * 300

private func writeStderr(_ message: String) {
    FileHandle.standardError.write(Data((message + "\n").utf8))
}

private func fail(_ message: String) -> Never {
    writeStderr(message)
    exit(1)
}

private func micAuthorizationStatus() -> String {
    let map: [AVAuthorizationStatus: String] = [.authorized: "authorized", .denied: "denied",
                                                .restricted: "restricted", .notDetermined: "notDetermined"]
    return map[AVCaptureDevice.authorizationStatus(for: .audio)] ?? "unknown"
}

private func printStatus() {
    let auth = AVCaptureDevice.authorizationStatus(for: .audio)
    let microphone = micAuthorizationStatus()
    let hasInput = AVCaptureDevice.default(for: .audio) != nil
    let available = hasInput && auth != .denied && auth != .restricted
    print("{\"microphone\":\"\(microphone)\",\"available\":\(available ? "true" : "false")}")
    fflush(stdout)
}

private func writeStdout(_ data: Data) {
    guard !data.isEmpty else { return }
    var ok = true
    data.withUnsafeBytes { raw in
        guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return }
        var offset = 0
        while offset < raw.count {
            let written = Darwin.write(STDOUT_FILENO, base + offset, raw.count - offset)
            if written < 0 {
                if errno == EINTR { continue }
                ok = false
                return
            }
            if written == 0 {
                ok = false
                return
            }
            offset += written
        }
    }
    if !ok { fail("写入输出失败") }
}

private let audioSystem = AudioObjectID(kAudioObjectSystemObject)

private func audioProperty(_ selector: AudioObjectPropertySelector,
                           scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal,
                           channel: AudioObjectPropertyElement = kAudioObjectPropertyElementMain) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: channel)
}

private func readAudioProperty<T>(_ object: AudioObjectID, _ property: AudioObjectPropertyAddress, _ value: T) -> T? {
    var address = property
    var result = value
    var size = UInt32(MemoryLayout<T>.size)
    let status = withUnsafeMutableBytes(of: &result) { data in
        AudioObjectGetPropertyData(object, &address, 0, nil, &size, data.baseAddress!)
    }
    return status == noErr && size == MemoryLayout<T>.size ? result : nil
}

private func audibleSystemOutput() -> Bool {
    guard let device = readAudioProperty(audioSystem, audioProperty(kAudioHardwarePropertyDefaultOutputDevice), AudioObjectID()),
          device != kAudioObjectUnknown else { return false }
    let scope = kAudioDevicePropertyScopeOutput
    let mute = readAudioProperty(device, audioProperty(kAudioDevicePropertyMute, scope: scope), UInt32())
    if mute == 1 { return false }
    let volume = readAudioProperty(device, audioProperty(kAudioDevicePropertyVolumeScalar, scope: scope), Float32())
    if let volume, volume <= 0.001 { return false }
    guard let (left,right) = readAudioProperty(device, audioProperty(kAudioDevicePropertyPreferredChannelsForStereo, scope: scope),
                                                (AudioObjectPropertyElement(), AudioObjectPropertyElement()))
    else { return mute == 0 && (volume ?? 0) > 0.001 }
    return [left,right].contains { channel in
        let channelMute = readAudioProperty(device, audioProperty(kAudioDevicePropertyMute, scope: scope, channel: channel), UInt32()) ?? mute
        let level = readAudioProperty(device, audioProperty(kAudioDevicePropertyVolumeScalar, scope: scope, channel: channel), Float32()) ?? volume
        return channelMute == 0 && (level ?? 0) > 0.001
    }
}

/// Screen or system-audio capture would require a separate authorization.
/// HAL process state suffices to veto overlapping local output without
/// collecting other apps' audio, process labels, or performing another prompt.
@available(macOS 14.2, *)
private final class OutputActivity {
    private let queue = DispatchQueue(label: "friend.voice.output-state")
    private let processList = audioProperty(kAudioHardwarePropertyProcessObjectList)
    private let processOutput = audioProperty(kAudioProcessPropertyIsRunningOutput)
    private var watchingList = false
    private var watching: Set<AudioObjectID> = []
    private var lastActivity = DispatchTime.now().uptimeNanoseconds
    private lazy var changed: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
        self?.lastActivity = DispatchTime.now().uptimeNanoseconds
    }

    func isQuiet(since start: UInt64) -> Bool {
        queue.sync {
            // Loopback, aggregate and unverified external inputs keep the
            // ordinary speech path but cannot acknowledge a critical action.
            guard let input = readAudioProperty(audioSystem, audioProperty(kAudioHardwarePropertyDefaultInputDevice), AudioObjectID()),
                  readAudioProperty(input, audioProperty(kAudioDevicePropertyTransportType), UInt32()) == kAudioDeviceTransportTypeBuiltIn
            else { return false }
            var listAddress = processList
            if !watchingList {
                guard AudioObjectAddPropertyListenerBlock(audioSystem, &listAddress, queue, changed) == noErr else { return false }
                watchingList = true
            }
            var size: UInt32 = 0
            let width = MemoryLayout<AudioObjectID>.size
            guard AudioObjectGetPropertyDataSize(audioSystem, &listAddress, 0, nil, &size) == noErr,
                  size > 0, size % UInt32(width) == 0, size <= 16384 else { return false }
            var objects = [AudioObjectID](repeating: 0, count: Int(size) / width)
            guard objects.withUnsafeMutableBytes({
                AudioObjectGetPropertyData(audioSystem, &listAddress, 0, nil, &size, $0.baseAddress!)
            }) == noErr, size == objects.count * width else { return false }
            var others: Set<AudioObjectID> = []
            var ourInput = false
            for object in objects {
                guard let pid = readAudioProperty(object, audioProperty(kAudioProcessPropertyPID), pid_t()), pid > 0 else { return false }
                if pid == getpid() {
                    ourInput = readAudioProperty(object, audioProperty(kAudioProcessPropertyIsRunningInput), UInt32()) == 1
                } else {
                    others.insert(object)
                }
            }
            for object in watching.subtracting(others) {
                var address = processOutput
                AudioObjectRemovePropertyListenerBlock(object, &address, queue, changed)
                watching.remove(object)
                lastActivity = DispatchTime.now().uptimeNanoseconds
            }
            for object in others {
                if !watching.contains(object) {
                    var address = processOutput
                    guard AudioObjectAddPropertyListenerBlock(object, &address, queue, changed) == noErr else { return false }
                    watching.insert(object)
                    lastActivity = DispatchTime.now().uptimeNanoseconds
                }
                guard readAudioProperty(object, processOutput, UInt32()) == 0 else {
                    lastActivity = DispatchTime.now().uptimeNanoseconds
                    return false
                }
            }
            return ourInput && start > lastActivity && start - lastActivity >= 300_000_000
        }
    }
}

private enum Rendering {
    case buffer(AVAudioPCMBuffer)
    case finished
    case failed
}

/// Reads stdin off the main queue; lines and EOF are delivered in order on the main queue.
private final class LineReader {
    private var buffer = Data()
    private let onLine: (String) -> Void
    private let onEOF: () -> Void
    private let queue = DispatchQueue(label: "friend.voice.stdin", qos: .userInitiated)

    init(onLine: @escaping (String) -> Void, onEOF: @escaping () -> Void) {
        self.onLine = onLine
        self.onEOF = onEOF
        FileHandle.standardInput.readabilityHandler = { [weak self] h in
            let data = h.availableData
            if data.isEmpty {
                h.readabilityHandler = nil
                self?.queue.async { [weak self] in DispatchQueue.main.async { self?.onEOF() } }
            } else {
                self?.queue.async { [weak self] in self?.ingest(data) }
            }
        }
    }

    private func ingest(_ data: Data) {
        buffer.append(data)
        while let idx = buffer.firstIndex(of: 0x0A) {
            let raw = buffer.prefix(upTo: idx)
            buffer.removeSubrange(buffer.startIndex...idx)
            let line = String(decoding: raw, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            DispatchQueue.main.async { self.onLine(line) }
        }
    }
}

/// Synthesize only into PCM. The call routes these buffers through the same
/// VoiceProcessingIO graph as the microphone, providing its echo reference.
/// There is no independent speaker or temporary speech file to orphan.
private final class CallSpeech {
    private var synthesizer: AVSpeechSynthesizer?
    private var token = UUID()

    func cancel() {
        token = UUID()
        synthesizer?.stopSpeaking(at: .immediate)
        synthesizer = nil
    }

    func render(_ text: String, output: @escaping (Rendering) -> Void) {
        cancel()
        let generation = token
        let synth = AVSpeechSynthesizer()
        synthesizer = synth
        let utterance = AVSpeechUtterance(string: text)
        let language = text.range(of: "\\p{Han}", options: .regularExpression) == nil ? "en-US" : "zh-CN"
        utterance.voice = AVSpeechSynthesisVoice(language: language)
        let format = AVAudioFormat(standardFormatWithSampleRate: targetSampleRate, channels: 1)!
        var converter: AVAudioConverter?
        synth.write(utterance) { [weak self] raw in
            // AVFoundation owns raw only for this call. Copy before leaving it.
            let pcm = raw as? AVAudioPCMBuffer
            let ended = pcm?.frameLength == 0
            let copy = pcm.flatMap(VoiceRunner.copyBuffer)
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.token == generation else { return }
                if ended {
                    self.token = UUID()
                    self.synthesizer = nil
                    if let converter {
                        for _ in 0..<8 {
                            guard let tail = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 2048) else {
                                output(.failed)
                                return
                            }
                            var error: NSError?
                            let status = converter.convert(to: tail, error: &error) { _, result in
                                result.pointee = .endOfStream
                                return nil
                            }
                            guard status != .error, error == nil else { output(.failed); return }
                            if tail.frameLength > 0 { output(.buffer(tail)) }
                            if status == .endOfStream { output(.finished); return }
                        }
                        output(.failed)
                        return
                    }
                    output(.finished)
                    return
                }
                guard let input = copy else {
                    self.cancel()
                    output(.failed)
                    return
                }
                if converter == nil { converter = AVAudioConverter(from: input.format, to: format) }
                let count = ceil(Double(input.frameLength) * targetSampleRate / input.format.sampleRate)
                guard let converter = converter, count.isFinite, count > 0, count < 16_000_000,
                      let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count) + 1024) else {
                    self.cancel()
                    output(.failed)
                    return
                }
                var supplied = false
                var error: NSError?
                let status = converter.convert(to: pcm, error: &error) { _, result in
                    if supplied {
                        result.pointee = .noDataNow
                        return nil
                    }
                    supplied = true
                    result.pointee = .haveData
                    return input
                }
                if status == .error || error != nil {
                    self.cancel()
                    output(.failed)
                } else if pcm.frameLength > 0 {
                    output(.buffer(pcm))
                }
            }
        }
    }
}

private final class VoiceRunner {
    private let continuous = CommandLine.arguments.dropFirst().first == "continuous"
    private let availableBuffers = DispatchSemaphore(value: 24)
    private let speech = CallSpeech()
    private var player: AVAudioPlayerNode?
    private var announcement: Int?
    private var pendingBuffers = 0
    private var rendered = false
    private var audibleSamples = false
    private var approvalAnnouncement = false
    private var configurationObserver: NSObjectProtocol?
    private let approvalLock = NSLock()
    // These three values are shared with audioQueue. Audio activity inspection
    // itself lives on audioQueue, never on the real-time render thread.
    private var readoutInProgress: Int?
    private var readoutSilenced = false
    private var completedReadout: (id:UInt32, freshAfter:UInt64)?
    private var outputActivity: Any?

    private enum State { case idle, waitingPermission, listening, finishing, done }

    private var state: State = .idle
    private var engine: AVAudioEngine?
    private var converter: AVAudioConverter?
    private var outputFormat: AVAudioFormat?
    private var permissionTimer: DispatchWorkItem?
    private var durationTimer: DispatchWorkItem?
    private var reader: LineReader?

    // Audio state below is touched only on audioQueue (except setup on main before the tap is installed).
    private let audioQueue = DispatchQueue(label: "friend.voice.audio", qos: .userInitiated)
    private var pcm = Data()
    private var finalized = false
    func run() {
        signal(SIGPIPE, SIG_IGN)
        let args = CommandLine.arguments
        let command = args.count > 1 ? args[1] : "status"
        if command == "status" {
            printStatus()
            exit(0)
        }
        guard continuous || command == "record" else { fail("未知命令") }
        reader = LineReader(onLine: { [weak self] in self?.onLine($0) }, onEOF: { [weak self] in self?.onEOF() })
        requestPermission()
        dispatchMain()
    }

    // MARK: - Permission

    private func requestPermission() {
        state = .waitingPermission
        let timer = DispatchWorkItem { [weak self] in
            guard let self = self, self.state == .waitingPermission else { return }
            self.finish(error: "等待权限超时")
        }
        permissionTimer = timer
        DispatchQueue.main.asyncAfter(deadline: .now() + 60, execute: timer)
        AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
            DispatchQueue.main.async { self?.onPermission(granted) }
        }
    }

    private func onPermission(_ granted: Bool) {
        guard state == .waitingPermission else { return }
        permissionTimer?.cancel()
        permissionTimer = nil
        guard granted else { finish(error: "未获得麦克风权限"); return }
        startRecording()
    }

    // MARK: - Capture

    private func startRecording() {
        guard state == .waitingPermission else { return }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        if continuous {
            // With no echo reference, retain captions but never play into an
            // untreated microphone. Dictation does not touch the output graph.
            do {
                try input.setVoiceProcessingEnabled(true)
                if input.isVoiceProcessingEnabled,
                   let format = AVAudioFormat(standardFormatWithSampleRate: targetSampleRate, channels: 1) {
                    let node = AVAudioPlayerNode()
                    engine.attach(node)
                    engine.connect(node, to: engine.mainMixerNode, format: format)
                    player = node
                }
            } catch {
                player = nil
            }
        }
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            finish(error: "未检测到可用的麦克风")
            return
        }
        guard let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: targetSampleRate,
                                            channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: format, to: outFormat) else {
            finish(error: "音频格式不支持")
            return
        }
        if format.channelCount > 1 {
            converter.channelMap = [0]
        }
        self.engine = engine
        self.converter = converter
        self.outputFormat = outFormat
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, when in
            self?.enqueue(buffer, hostTime: when.isHostTimeValid ? when.hostTime : nil)
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            stopAudio()
            finish(error: "无法启动录音")
            return
        }
        state = .listening
        if continuous {
            configurationObserver = NotificationCenter.default.addObserver(
                forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
            ) { [weak self] _ in
                guard let self = self, self.state == .listening else { return }
                self.finish(error: "音频设备已变更，请重新开始。")
            }
            writeStderr(player == nil ? "friend:ready:captions" : "friend:ready")
            return
        }
        let timer = DispatchWorkItem { [weak self] in
            guard let self = self, self.state == .listening else { return }
            self.finishWithAudio()
        }
        durationTimer = timer
        DispatchQueue.main.asyncAfter(deadline: .now() + maxRecordingSeconds, execute: timer)
    }

    // Called on the audio render thread: only copy and hand off asynchronously, never block.
    private func enqueue(_ buffer: AVAudioPCMBuffer, hostTime: UInt64?) {
        guard buffer.frameLength > 0 else { return }
        guard let copy = Self.copyBuffer(buffer) else {
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.state == .listening else { return }
                self.finish(error: "音频处理失败")
            }
            return
        }
        if continuous && availableBuffers.wait(timeout: .now()) != .success {
            reportAudioError("语音处理暂时跟不上，请重新开始。")
            return
        }
        audioQueue.async { [weak self] in
            guard let self = self else { return }
            defer { if self.continuous { self.availableBuffers.signal() } }
            self.process(copy, hostTime: hostTime)
        }
    }

    fileprivate static func copyBuffer(_ src: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard src.frameLength > 0,
              let copy = AVAudioPCMBuffer(pcmFormat: src.format, frameCapacity: src.frameLength) else {
            return nil
        }
        copy.frameLength = src.frameLength
        let source = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: src.audioBufferList))
        let destination = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        guard source.count == destination.count else { return nil }
        for i in 0..<source.count {
            let bytes = Int(min(source[i].mDataByteSize, destination[i].mDataByteSize))
            guard bytes > 0, let sp = source[i].mData, let dp = destination[i].mData else { continue }
            memcpy(dp, sp, bytes)
        }
        return copy
    }

    // MARK: - Audio queue

    private func process(_ buffer: AVAudioPCMBuffer, hostTime: UInt64?) {
        guard !finalized, buffer.frameLength > 0,
              buffer.format.sampleRate > 0,
              let converter = converter, let outFormat = outputFormat else { return }
        let ratio = outFormat.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 1024
        guard let output = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else {
            reportAudioError("音频处理失败")
            return
        }
        var supplied = false
        var conversionError: NSError?
        let status = converter.convert(to: output, error: &conversionError) { _, outStatus in
            if supplied {
                outStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            outStatus.pointee = .haveData
            return buffer
        }
        if status == .error || conversionError != nil {
            reportAudioError("音频重采样失败")
            return
        }
        if continuous {
            let (id, endMs) = captureStatus(hostTime: hostTime, duration: Double(buffer.frameLength) / buffer.format.sampleRate)
            appendOutput(output, playbackID: id, capturedAt: endMs)
        } else {
            appendOutput(output)
        }
    }

    private func captureStatus(hostTime: UInt64?, duration: Double) -> (UInt32, Double) {
        let wall = Date().timeIntervalSince1970 * 1000
        let (current, completed) = approvalLock.withLock { (readoutInProgress, completedReadout) }
        if let current, !audibleSystemOutput() {
            approvalLock.withLock { if readoutInProgress == current { readoutSilenced = true } }
        }
        guard let completed, let hostTime, #available(macOS 14.2, *) else { return (0, wall) }
        let now = DispatchTime.now().uptimeNanoseconds
        let startedAt = UInt64(AVAudioTime.seconds(forHostTime: hostTime) * 1_000_000_000)
        let endedAt = startedAt + UInt64(duration * 1_000_000_000)
        let age = (Double(now) - Double(endedAt)) / 1_000_000
        let capturedAt = wall - age
        guard startedAt < completed.freshAfter + 120_000_000_000 else { return (0, capturedAt) }
        let output = outputActivity as? OutputActivity ?? OutputActivity()
        outputActivity = output
        let quiet = output.isQuiet(since: startedAt)
        guard quiet, startedAt >= completed.freshAfter, age >= -50, age <= 250 else { return (0, capturedAt) }
        return (approvalLock.withLock { completedReadout?.id == completed.id ? completed.id : 0 }, capturedAt)
    }

    private func appendOutput(_ buffer: AVAudioPCMBuffer, playbackID: UInt32 = 0, capturedAt: Double = 0) {
        let frames = Int(buffer.frameLength)
        guard frames > 0, let samples = buffer.int16ChannelData?.pointee else { return }
        if continuous {
            for start in stride(from: 0, to: frames, by: 8192) {
                let bytes = min(frames - start, 8192) * MemoryLayout<Int16>.size
                // Frame header: PCM byte count, completed readout ID, capture
                // end in Unix milliseconds. All fields and samples are LE.
                let header = [UInt32(bytes).littleEndian, playbackID.littleEndian]
                var time = capturedAt.bitPattern.littleEndian
                var packet = header.withUnsafeBytes { Data($0) }
                withUnsafeBytes(of: &time) { packet.append(contentsOf: $0) }
                packet.append(Data(bytes: samples.advanced(by: start), count: bytes))
                writeStdout(packet)
            }
            return
        }
        let existing = pcm.count / MemoryLayout<Int16>.size
        let remaining = maxSamplesPerChannel - existing
        guard remaining > 0 else { return }
        let count = min(frames, remaining)
        let bytes = count * MemoryLayout<Int16>.size
        samples.withMemoryRebound(to: UInt8.self, capacity: bytes) { ptr in
            pcm.append(ptr, count: bytes)
        }
    }

    // Flush the resampler tail so the stream ends cleanly.
    private func flushConverter() {
        guard let converter = converter, let outFormat = outputFormat else { return }
        for _ in 0..<16 {
            guard let output = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: 4096) else { return }
            var conversionError: NSError?
            let status = converter.convert(to: output, error: &conversionError) { _, outStatus in
                outStatus.pointee = .endOfStream
                return nil
            }
            if conversionError != nil || status == .error { return }
            if output.frameLength == 0 { return }
            appendOutput(output)
            if status == .endOfStream { return }
        }
    }

    private func reportAudioError(_ message: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.state == .listening else { return }
            self.finish(error: message)
        }
    }

    private func stopSpeaking() {
        guard continuous else { return }
        announcement = nil
        pendingBuffers = 0
        rendered = false
        audibleSamples = false
        approvalAnnouncement = false
        approvalLock.withLock {
            readoutInProgress = nil
            completedReadout = nil
            readoutSilenced = false
        }
        player?.stop()
        speech.cancel()
    }

    private func checkPlayback(_ id: Int) {
        guard announcement == id, rendered, pendingBuffers == 0 else { return }
        let completed = audibleSamples && engine?.isRunning == true && player?.isPlaying == true &&
            audibleSystemOutput() && approvalLock.withLock { !readoutSilenced }
        finishPlayback(id, completed: completed)
    }

    private func finishPlayback(_ id: Int, completed: Bool) {
        let arm = approvalAnnouncement
        stopSpeaking()
        if completed {
            if arm {
                approvalLock.withLock {
                    completedReadout = (UInt32(id), DispatchTime.now().uptimeNanoseconds + 650_000_000)
                }
            }
            writeStderr("friend:spoken:\(id)")
        } else {
            writeStderr("friend:playback-failed:\(id)")
        }
    }

    private func speak(_ line: String) {
        let parts = line.split(separator: " ", maxSplits: 3)
        guard continuous, state == .listening, parts.count == 3 || (parts.count == 4 && parts[3] == "approval"), parts[0] == "speak",
              let id = Int(parts[1]), id > 0, id <= UInt32.max, parts[2].count <= 12_000,
              let data = Data(base64Encoded: String(parts[2])),
              let text = String(data: data, encoding: .utf8), !text.isEmpty else { return }
        stopSpeaking()
        guard let player = player, engine?.isRunning == true else {
            writeStderr("friend:playback-failed:\(id)")
            return
        }
        announcement = id
        approvalAnnouncement = parts.count == 4
        speech.render(text) { [weak self, weak player] result in
            guard let self = self, let player = player,
                  self.state == .listening, self.announcement == id else { return }
            switch result {
            case .finished:
                self.rendered = true
                self.checkPlayback(id)
            case .failed:
                self.finishPlayback(id, completed: false)
            case .buffer(let buffer):
                if let channel = buffer.floatChannelData?[0], !self.audibleSamples {
                    self.audibleSamples = (0..<Int(buffer.frameLength)).contains { abs(channel[$0]) > 0.0005 }
                }
                self.pendingBuffers += 1
                player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                    DispatchQueue.main.async {
                        guard let self = self, self.announcement == id else { return }
                        self.pendingBuffers -= 1
                        self.checkPlayback(id)
                    }
                }
                if !player.isPlaying {
                    self.approvalLock.withLock {
                        self.readoutInProgress = id
                        self.readoutSilenced = !audibleSystemOutput()
                    }
                    player.play()
                    writeStderr("friend:speaking:\(id)")
                }
            }
        }
    }

    // MARK: - Lifecycle

    private func onLine(_ line: String) {
        switch line {
        case "stop": requestStop()
        case "cancel": abort()
        case "silence" where continuous: stopSpeaking()
        default: if continuous { speak(line) }
        }
    }

    private func onEOF() {
        if state == .finishing || state == .done { return }
        abort()
    }

    private func requestStop() {
        switch state {
        case .waitingPermission, .idle: finish(error: "未开始录音")
        case .listening: finishWithAudio()
        case .finishing, .done: break
        }
    }

    private func finishWithAudio() {
        guard state == .listening else { return }
        state = .finishing
        durationTimer?.cancel()
        durationTimer = nil
        stopAudio()
        let data: Data = audioQueue.sync {
            finalized = true
            flushConverter()
            return pcm
        }
        state = .done
        writeStdout(data)
        exit(0)
    }

    private func stopAudio() {
        if let observer = configurationObserver {
            NotificationCenter.default.removeObserver(observer)
            configurationObserver = nil
        }
        stopSpeaking()
        durationTimer?.cancel()
        durationTimer = nil
        guard let engine = engine else { return }
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        self.engine = nil
    }

    private func shutdown() {
        permissionTimer?.cancel()
        permissionTimer = nil
        stopAudio()
    }

    private func finish(error message: String) {
        guard state != .done else { return }
        state = .done
        shutdown()
        fail(message)
    }

    // Cancel or stdin EOF: leave silently without emitting audio.
    private func abort() {
        guard state != .done else { return }
        state = .done
        shutdown()
        exit(0)
    }
}

@main
struct VoiceMain {
    static func main() {
        withExtendedLifetime(VoiceRunner()) { runner in runner.run() }
    }
}
