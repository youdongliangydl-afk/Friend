import CoreGraphics
import Foundation
import Vision

// Only caller-selected pixels. Do not run language correction over codes or figures.
func recognizeText(_ image: CGImage, maxLength: Int) -> String {
    let request = VNRecognizeTextRequest()
    // Fast recognition avoids an unbounded first-use model compile during desktop gestures.
    // Desktop window screenshot callers keep this exact fast English path.
    request.recognitionLevel = .fast
    request.recognitionLanguages = ["en-US"]
    request.usesLanguageCorrection = false
    do {
        try VNImageRequestHandler(cgImage: image).perform([request])
    } catch { return "" }
    return recognizedText(request.results ?? [], maxLength: maxLength)
}

enum AccurateRecognition {
    case recognized(String)
    case empty
    // The OS does not support accurate Chinese/English recognition, or Vision failed.
    case unavailable
    // A single slow page (often first-use model loading) exceeded its time slice.
    case timedOut
}

// Accurate Chinese/English recognition for scanned PDF pages. Each call is
// bounded so a slow page or first-use model compile cannot block the whole job.
func recognizeAccurateText(_ image: CGImage, maxLength: Int, timeout: TimeInterval) -> AccurateRecognition {
    guard timeout > 0 else { return .timedOut }
    let request = VNRecognizeTextRequest()
    // Revision 2 supports Chinese and Latin text without a lengthy first-run model load.
    request.revision = VNRecognizeTextRequestRevision2
    request.recognitionLevel = .accurate
    let supported = (try? request.supportedRecognitionLanguages()) ?? []
    let preferred = ["zh-Hans", "en-US"]
    let languages = preferred.filter { supported.contains($0) }
    guard languages.contains("zh-Hans") && languages.contains("en-US") else { return .unavailable }
    request.recognitionLanguages = languages
    request.usesLanguageCorrection = false
    let job = VisionJob(image: image, request: request)
    switch job.wait(timeout: timeout) {
    case .success(let observations):
        let text = recognizedText(observations, maxLength: maxLength, minConfidence: 0.25)
        return text.isEmpty ? .empty : .recognized(text)
    case .failed:
        return .unavailable
    case .timedOut:
        return .timedOut
    }
}

private func recognizedText(_ observations: [VNRecognizedTextObservation], maxLength: Int, minConfidence: Float = 0.35) -> String {
    var lines: [String] = []
    var budget = maxLength
    for result in observations {
        guard let text = result.topCandidates(1).first, text.confidence >= minConfidence else { continue }
        lines.append(String(text.string.prefix(budget)))
        budget -= text.string.count + 1
        if budget <= 0 { break }
    }
    return lines.joined(separator: "\n")
}

enum VisionWaitResult {
    case success([VNRecognizedTextObservation])
    case failed
    case timedOut
}

// Runs one Vision request off the calling thread so the caller can cap its
// latency and abandon it (attempting cancellation) without losing other pages.
private final class VisionJob: @unchecked Sendable {
    private let request: VNRecognizeTextRequest
    private let handler: VNImageRequestHandler
    private let lock = NSLock()
    private var result: VisionWaitResult?

    init(image: CGImage, request: VNRecognizeTextRequest) {
        self.request = request
        self.handler = VNImageRequestHandler(cgImage: image)
    }

    private func run() {
        let next: VisionWaitResult
        do {
            try handler.perform([request])
            next = .success(request.results ?? [])
        } catch {
            next = .failed
        }
        lock.lock()
        result = next
        lock.unlock()
    }

    func wait(timeout: TimeInterval) -> VisionWaitResult {
        let semaphore = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            run()
            semaphore.signal()
        }
        if semaphore.wait(timeout: .now() + timeout) == .timedOut {
            request.cancel()
            return .timedOut
        }
        lock.lock()
        defer { lock.unlock() }
        return result ?? .failed
    }
}
