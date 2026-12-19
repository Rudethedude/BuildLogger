import Capacitor
import UIKit

/// Hands photos to the share sheet (Messages, Mail, AirDrop, Files…).
///
/// The page calls `window.Capacitor.Plugins.PhotoShare.share({ title, files: [{ name, type, data }] })`,
/// where `data` is base64 without a "data:" prefix. The Android app has the same plugin
/// (`PhotoSharePlugin.java`), so sharing works the same way in both apps.
///
/// Life cycle of the copies:
/// - Every share writes into its own folder (`tmp/share/<unix-seconds>-<UUID>/`), so a
///   later share never deletes or overwrites files an earlier one handed out.
/// - Nothing is deleted when the sheet closes: AirDrop, Files and other receivers can
///   still be reading the copies after the sheet reports completion.
/// - Folders older than `PhotoShareStore.retention` are removed once per app launch. The age
///   comes from the folder's name, not from file dates, so no file-timestamp API is used.
/// - A folder is removed straight away only when nothing in it was handed out
///   (unreadable data, write failure, or the sheet could not be shown).
/// - One share at a time: a second request while one is being prepared or shown is
///   answered `{ shared: 0, busy: true }` (resolved, not rejected, so the page does not fall
///   through to its Web Share fallback and open a second sheet).
@objc(PhotoSharePlugin)
public class PhotoSharePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PhotoSharePlugin"
    public let jsName = "PhotoShare"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "share", returnType: CAPPluginReturnPromise)
    ]

    private let gate = PhotoShareGate()
    private static let presentationGrace: TimeInterval = 10
    private static var cleanedThisLaunch = false
    private static let cleanupLock = NSLock()

    override public func load() {
        Self.cleanupLock.lock()
        let first = !Self.cleanedThisLaunch
        Self.cleanedThisLaunch = true
        Self.cleanupLock.unlock()
        guard first else { return }
        DispatchQueue.global(qos: .utility).async {
            PhotoShareStore(root: PhotoShareStore.defaultRoot).removeExpired(now: Date())
        }
    }

    @objc func share(_ call: CAPPluginCall) {
        guard gate.begin() else {
            call.resolve(["shared": 0, "busy": true])
            return
        }
        let store = PhotoShareStore(root: PhotoShareStore.defaultRoot)
        let prepared: PhotoShareStore.Prepared
        do {
            prepared = try Self.prepare(call, store: store)
        } catch let failure as PhotoShareStore.Failure {
            gate.end()
            call.reject(failure.message)
            return
        } catch {
            gate.end()
            call.reject("Could not prepare the photos to share")
            return
        }

        DispatchQueue.main.async { [weak self] in
            guard let self = self, let root = self.bridge?.viewController else {
                store.discard(prepared.folder)
                self?.gate.end()
                call.reject("Nothing to show the share sheet from")
                return
            }
            // Present from whatever is on top, so an alert or another sheet already on
            // screen does not make the presentation silently fail.
            var presenter = root
            while let next = presenter.presentedViewController, !next.isBeingDismissed { presenter = next }

            let urls = prepared.urls
            let sheet = UIActivityViewController(activityItems: urls, applicationActivities: nil)
            // iPad shows the sheet as a popover, which needs somewhere to point.
            if let popover = sheet.popoverPresentationController {
                popover.sourceView = presenter.view
                popover.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 0, height: 0)
                popover.permittedArrowDirections = []
            }
            var finished = false
            sheet.completionWithItemsHandler = { [weak self] _, completed, _, error in
                guard !finished else { return }
                finished = true
                self?.gate.end()
                // The copies stay: the receiver may still be reading them. They go with
                // the aged cleanup on a later launch (or iOS's own tmp purge).
                var result: [String: Any] = ["shared": completed ? urls.count : 0]
                if let error = error { result["error"] = error.localizedDescription }
                call.resolve(result)
            }
            var shown = false
            presenter.present(sheet, animated: true) { shown = true }
            // If UIKit refuses the presentation (e.g. the view is not in a window) neither the
            // present completion nor the sheet's handler ever runs, and the gate would stay
            // closed. UIKit can start the presentation a moment later, so this is only judged
            // after a grace period, and only if the sheet never reached a window.
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.presentationGrace) { [weak self] in
                guard !finished, !shown, sheet.viewIfLoaded?.window == nil else { return }
                finished = true
                store.discard(prepared.folder)
                self?.gate.end()
                call.reject("Could not show the share sheet")
            }
        }
    }

    /// Decodes and writes one file at a time, then drops the call's base64 payload so it is
    /// not kept alive for as long as the share sheet is open.
    private static func prepare(_ call: CAPPluginCall, store: PhotoShareStore) throws -> PhotoShareStore.Prepared {
        let prepared: PhotoShareStore.Prepared
        do {
            guard let files = call.getArray("files", JSObject.self), !files.isEmpty else {
                throw PhotoShareStore.Failure.noFiles
            }
            prepared = try store.write(count: files.count) { index in
                let file = files[index]
                return (file["name"] as? String, file["data"] as? String)
            }
        }
        call.options = [:]
        return prepared
    }
}

// MARK: - PhotoShareGate + PhotoShareStore (Foundation only; compiled on its own by buildlog-app/ios/tests/photosharecheck.sh)
// BEGIN PhotoShareStore
import Foundation

/// One share at a time, across the plugin's background queue and the main thread.
final class PhotoShareGate {
    private let lock = NSLock()
    private var active = false

    func begin() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if active { return false }
        active = true
        return true
    }

    func end() {
        lock.lock(); active = false; lock.unlock()
    }
}

struct PhotoShareStore {
    /// How long a share's copies are kept for slow receivers before a later launch removes them.
    static let retention: TimeInterval = 7 * 24 * 60 * 60

    static var defaultRoot: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("share", isDirectory: true)
    }

    enum Failure: Error, Equatable {
        case noFiles, cannotPrepare, unreadable
        var message: String {
            switch self {
            case .noFiles: return "No files to share"
            case .cannotPrepare: return "Could not prepare the photos to share"
            case .unreadable: return "Could not read the photos to share"
            }
        }
    }

    struct Prepared {
        let folder: URL
        let urls: [URL]
    }

    let root: URL
    var fileManager: FileManager = .default

    /// `<unix-seconds>-<UUID>`: unique per share, and its age is readable from the name.
    static func folderName(at date: Date, id: UUID = UUID()) -> String {
        "\(Int64(date.timeIntervalSince1970.rounded(.down)))-\(id.uuidString)"
    }

    /// The creation time encoded in a share folder's name, or nil for anything else.
    static func createdAt(folderName name: String) -> Date? {
        guard let dash = name.firstIndex(of: "-"),
              let seconds = Int64(name[name.startIndex..<dash]), seconds >= 0,
              UUID(uuidString: String(name[name.index(after: dash)...])) != nil else { return nil }
        return Date(timeIntervalSince1970: TimeInterval(seconds))
    }

    /// Creates this share's own folder and writes each file into it. `file(i)` returns the
    /// i-th file's (name, base64). Each file is decoded, written and released before the next,
    /// so at most one decoded photo is held in memory at a time.
    func write(count: Int, now: Date = Date(), file: (Int) -> (String?, String?)) throws -> Prepared {
        guard count > 0 else { throw Failure.noFiles }
        let folder = root.appendingPathComponent(Self.folderName(at: now), isDirectory: true)
        do {
            try fileManager.createDirectory(at: folder, withIntermediateDirectories: true)
        } catch {
            throw Failure.cannotPrepare
        }
        var urls: [URL] = []
        var usedNames = Set<String>()
        for index in 0..<count {
            autoreleasepool {
                let (rawName, base64) = file(index)
                guard let base64 = base64,
                      let bytes = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else { return }
                // Two photos can share a name; each still gets its own file.
                let name = Self.uniqueName(Self.safeName(rawName, fallback: "photo-\(index + 1).jpg"), used: &usedNames)
                let url = folder.appendingPathComponent(name)
                if (try? bytes.write(to: url, options: .withoutOverwriting)) != nil { urls.append(url) }
            }
        }
        guard !urls.isEmpty else {
            discard(folder)
            throw Failure.unreadable
        }
        return Prepared(folder: folder, urls: urls)
    }

    /// Removes a folder whose files were never handed to the share sheet.
    func discard(_ folder: URL) {
        try? fileManager.removeItem(at: folder)
    }

    /// Removes share folders older than `retention` (or dated implausibly far in the future,
    /// e.g. after a clock change). Anything not named like a share folder is left alone.
    /// Returns the names removed.
    @discardableResult
    func removeExpired(now: Date, retention: TimeInterval = PhotoShareStore.retention) -> [String] {
        guard let names = try? fileManager.contentsOfDirectory(atPath: root.path) else { return [] }
        var removed: [String] = []
        for name in names {
            guard let created = Self.createdAt(folderName: name) else { continue }
            let age = now.timeIntervalSince(created)
            if age > retention || age < -retention {
                if (try? fileManager.removeItem(at: root.appendingPathComponent(name, isDirectory: true))) != nil {
                    removed.append(name)
                }
            }
        }
        return removed
    }

    /// "site.jpg", "site (2).jpg", "site (3).jpg" … so no file overwrites another.
    static func uniqueName(_ name: String, used: inout Set<String>) -> String {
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
    static func safeName(_ name: String?, fallback: String) -> String {
        let bad = CharacterSet(charactersIn: "/\\:*?\"<>|").union(.controlCharacters)
        let cleaned = (name ?? "").components(separatedBy: bad).joined(separator: "_")
            .trimmingCharacters(in: .whitespaces)
        // "." and ".." are not file names; neither is a name made only of dots.
        if cleaned.isEmpty || cleaned.allSatisfy({ $0 == "." }) { return fallback }
        return cleaned
    }
}
// END PhotoShareStore
