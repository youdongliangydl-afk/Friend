import Foundation
import AVFoundation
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

private final class VoiceRunner {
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
        guard command == "record" else { fail("未知命令") }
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
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            self?.enqueue(buffer)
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
        let timer = DispatchWorkItem { [weak self] in
            guard let self = self, self.state == .listening else { return }
            self.finishWithAudio()
        }
        durationTimer = timer
        DispatchQueue.main.asyncAfter(deadline: .now() + maxRecordingSeconds, execute: timer)
    }

    // Called on the audio render thread: only copy and hand off asynchronously, never block.
    private func enqueue(_ buffer: AVAudioPCMBuffer) {
        guard buffer.frameLength > 0 else { return }
        guard let copy = Self.copyBuffer(buffer) else {
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.state == .listening else { return }
                self.finish(error: "音频处理失败")
            }
            return
        }
        audioQueue.async { [weak self] in self?.process(copy) }
    }

    private static func copyBuffer(_ src: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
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

    private func process(_ buffer: AVAudioPCMBuffer) {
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
        appendOutput(output)
    }

    private func appendOutput(_ buffer: AVAudioPCMBuffer) {
        let frames = Int(buffer.frameLength)
        guard frames > 0, let samples = buffer.int16ChannelData?.pointee else { return }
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

    // MARK: - Lifecycle

    private func onLine(_ line: String) {
        switch line {
        case "stop": requestStop()
        case "cancel": abort()
        default: break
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
