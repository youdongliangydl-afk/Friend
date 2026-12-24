import Foundation
import CoreGraphics

// The renderer never opens files by path. The PDF worker supplies the same
// bounded PDF bytes it already received for text extraction.
private enum PageOutcome {
    case none
    case recognized(String)
    case stopAccurate
}

@main
struct PDFRecognition {
    static func main() {
        let arguments = Array(CommandLine.arguments.dropFirst())
        let pages = arguments.compactMap { Int($0) }.filter { $0 > 0 }.prefix(8)
        // No flag keeps the historical fast English-only behavior for old callers.
        let accurate = arguments.contains("--accurate")
        let requestedBudget = arguments.first { $0.hasPrefix("--budget-ms=") }
            .flatMap { Int($0.dropFirst("--budget-ms=".count)) }
        let budgetMs = requestedBudget ?? (accurate ? 14000 : 0)
        let data = FileHandle.standardInput.readDataToEndOfFile()
        guard data.count <= 32 * 1024 * 1024, let provider = CGDataProvider(data: data as CFData),
              let doc = CGPDFDocument(provider), !doc.isEncrypted else { return }
        let deadline: Date? = budgetMs > 0 ? Date().addingTimeInterval(TimeInterval(budgetMs) / 1000) : nil
        var result: [String:String] = [:]
        var accurateUnavailable = false
        for number in pages where number > 0 && number <= doc.numberOfPages {
            if let deadline = deadline, deadline.timeIntervalSinceNow <= 0.2 { break }
            if accurate && accurateUnavailable { break }
            let outcome = autoreleasepool { () -> PageOutcome in
                guard let page = doc.page(at: number) else { return .none }
                let crop = page.getBoxRect(.cropBox)
                guard crop.width > 0, crop.height > 0, crop.width.isFinite, crop.height.isFinite else { return .none }
                let scale = min(3, 2200 / max(crop.width,crop.height))
                let rotated = page.rotationAngle % 180 != 0
                let w = max(1,Int((rotated ? crop.height : crop.width)*scale))
                let h = max(1,Int((rotated ? crop.width : crop.height)*scale))
                guard let ctx = CGContext(data:nil,width:w,height:h,bitsPerComponent:8,bytesPerRow:0,
                        space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.noneSkipLast.rawValue) else {return .none}
                let rect = CGRect(x:0,y:0,width:w,height:h)
                ctx.setFillColor(gray:1,alpha:1)
                ctx.fill(rect)
                ctx.concatenate(page.getDrawingTransform(.cropBox,rect:rect,rotate:0,preserveAspectRatio:true))
                ctx.drawPDFPage(page)
                guard let image = ctx.makeImage() else {return .none}
                if accurate {
                    let remaining = deadline?.timeIntervalSinceNow ?? 6
                    let timeout = min(max(remaining, 0.25), 21)
                    switch recognizeAccurateText(image, maxLength: 18000, timeout: timeout) {
                    case .recognized(let text):
                        return text.isEmpty ? .none : .recognized(text)
                    case .empty, .timedOut:
                        // A slow page is left for the worker's fast fallback; later pages can still be accurate.
                        return .none
                    case .unavailable:
                        return .stopAccurate
                    }
                }
                let text = recognizeText(image,maxLength:18000)
                return text.isEmpty ? .none : .recognized(text)
            }
            switch outcome {
            case .recognized(let text):
                result[String(number)] = text
            case .stopAccurate:
                accurateUnavailable = true
            case .none:
                break
            }
        }
        if let bytes = try? JSONEncoder().encode(result) { FileHandle.standardOutput.write(bytes) }
    }
}
