import Capacitor
import UIKit

/// Hands photos to the share sheet (Messages, Mail, AirDrop, Files…).
///
/// The page calls `window.Capacitor.Plugins.PhotoShare.share({ title, files: [{ name, type, data }] })`,
/// where `data` is base64 without a "data:" prefix. The Android app has the same plugin
/// (`PhotoSharePlugin.java`), so sharing works the same way in both apps.
@objc(PhotoSharePlugin)
public class PhotoSharePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PhotoSharePlugin"
    public let jsName = "PhotoShare"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "share", returnType: CAPPluginReturnPromise)
    ]

    @objc func share(_ call: CAPPluginCall) {
        guard let files = call.getArray("files", JSObject.self), !files.isEmpty else {
            call.reject("No files to share")
            return
        }

        // A fresh folder per share, so old copies never pile up.
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("share", isDirectory: true)
        try? FileManager.default.removeItem(at: dir)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        } catch {
            call.reject("Could not prepare the photos to share")
            return
        }

        var urls: [URL] = []
        var usedNames = Set<String>()
        for (index, file) in files.enumerated() {
            guard let base64 = file["data"] as? String,
                  let bytes = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else { continue }
            // Two photos can share a name; each still gets its own file.
            let name = Self.uniqueName(Self.safeName(file["name"] as? String, fallback: "photo-\(index + 1).jpg"),
                                       used: &usedNames)
            let url = dir.appendingPathComponent(name)
            if (try? bytes.write(to: url)) != nil { urls.append(url) }
        }
        guard !urls.isEmpty else {
            call.reject("Could not read the photos to share")
            return
        }

        DispatchQueue.main.async { [weak self] in
            guard let presenter = self?.bridge?.viewController else {
                call.reject("Nothing to show the share sheet from")
                return
            }
            let sheet = UIActivityViewController(activityItems: urls, applicationActivities: nil)
            // iPad shows the sheet as a popover, which needs somewhere to point.
            if let popover = sheet.popoverPresentationController {
                popover.sourceView = presenter.view
                popover.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 0, height: 0)
                popover.permittedArrowDirections = []
            }
            sheet.completionWithItemsHandler = { _, completed, _, _ in
                call.resolve(["shared": completed ? urls.count : 0])
            }
            presenter.present(sheet, animated: true)
        }
    }

    /// "site.jpg", "site (2).jpg", "site (3).jpg" … so no file overwrites another.
    private static func uniqueName(_ name: String, used: inout Set<String>) -> String {
        let base = (name as NSString).deletingPathExtension
        let ext = (name as NSString).pathExtension
        var candidate = name
        var n = 2
        while used.contains(candidate.lowercased()) {
            candidate = ext.isEmpty ? "\(base) (\(n))" : "\(base) (\(n)).\(ext)"
            n += 1
        }
        used.insert(candidate.lowercased())
        return candidate
    }

    /// A photo's name comes from the user; keep it to one plain file name.
    private static func safeName(_ name: String?, fallback: String) -> String {
        let bad = CharacterSet(charactersIn: "/\\:*?\"<>|").union(.controlCharacters)
        let cleaned = (name ?? "").components(separatedBy: bad).joined(separator: "_")
            .trimmingCharacters(in: .whitespaces)
        return cleaned.isEmpty ? fallback : cleaned
    }
}
