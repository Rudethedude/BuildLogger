// Regression checks for PhotoShareStore / PhotoShareGate (the Foundation-only part of
// ios/App/App/PhotoSharePlugin.swift). Run: ios/tests/photosharecheck.sh
import Foundation

var passed = 0, failed = 0
func check(_ ok: Bool, _ what: String) {
    if ok { passed += 1; print("ok   \(what)") } else { failed += 1; print("FAIL \(what)") }
}
let fm = FileManager.default
let root = fm.temporaryDirectory.appendingPathComponent("photosharecheck-\(UUID().uuidString)", isDirectory: true)
defer { try? fm.removeItem(at: root) }
let store = PhotoShareStore(root: root)
func b64(_ s: String) -> String { Data(s.utf8).base64EncodedString() }
func contents(_ u: URL) -> String? { (try? Data(contentsOf: u)).flatMap { String(data: $0, encoding: .utf8) } }

// 1. Duplicate names stay apart, case-insensitively; bad names are cleaned.
let files: [(String?, String?)] = [("site.jpg", b64("A")), ("site.jpg", b64("B")), ("SITE.jpg", b64("C")),
                                   ("../../etc/passwd", b64("D")), ("..", b64("E")), (nil, b64("F"))]
let first = try! store.write(count: files.count) { files[$0] }
let names = first.urls.map { $0.lastPathComponent }
check(names == ["site.jpg", "site (2).jpg", "SITE (3).jpg", ".._.._etc_passwd", "photo-5.jpg", "photo-6.jpg"],
      "duplicate and unsafe names → \(names)")
check(first.urls.map { contents($0) ?? "" } == ["A", "B", "C", "D", "E", "F"], "each file keeps its own bytes")
check(first.urls.allSatisfy { $0.deletingLastPathComponent().standardizedFileURL == first.folder.standardizedFileURL },
      "every file is inside this share's own folder")

// 2. A subsequent share gets a new folder and leaves the first share's files untouched
//    (a slow receiver can still read them).
let second = try! store.write(count: 1) { _ in ("site.jpg", b64("Z")) }
check(second.folder != first.folder, "second share uses a different folder")
check(first.urls.allSatisfy { fm.fileExists(atPath: $0.path) }, "first share's files survive the second share")
check(contents(second.urls[0]) == "Z" && contents(first.urls[0]) == "A", "no file overwritten across shares")

// 3. Same-second shares still get distinct folders.
let now = Date()
check(PhotoShareStore.folderName(at: now) != PhotoShareStore.folderName(at: now), "same-second folder names differ")

// 4. Unreadable batch: rejected, nothing left behind. Partially readable: good files kept.
let before = Set((try? fm.contentsOfDirectory(atPath: root.path)) ?? [])
do { _ = try store.write(count: 2) { _ in ("x.jpg", "%%%not base64%%%") }; check(false, "unreadable batch throws") }
catch { check((error as? PhotoShareStore.Failure) == .unreadable, "unreadable batch throws .unreadable") }
check(Set((try? fm.contentsOfDirectory(atPath: root.path)) ?? []) == before, "unreadable batch leaves no folder")
let partial = try! store.write(count: 2) { $0 == 0 ? ("ok.jpg", b64("ok")) : ("bad.jpg", nil) }
check(partial.urls.map { $0.lastPathComponent } == ["ok.jpg"], "partially readable batch keeps the readable file")
do { _ = try store.write(count: 0) { _ in (nil, nil) }; check(false, "empty batch throws") }
catch { check((error as? PhotoShareStore.Failure) == .noFiles, "empty batch throws .noFiles") }

// 5. Discard (sheet could not be shown) removes only that share's folder.
store.discard(partial.folder)
check(!fm.fileExists(atPath: partial.folder.path) && fm.fileExists(atPath: first.folder.path), "discard removes only its own folder")

// 6. Aged cleanup: only share folders past retention (or far-future) go; fresh shares,
//    a share just inside retention, and unrelated entries stay.
let day: TimeInterval = 86_400
func makeFolder(_ date: Date) -> String {
    let n = PhotoShareStore.folderName(at: date)
    try! fm.createDirectory(at: root.appendingPathComponent(n), withIntermediateDirectories: true)
    try! Data("x".utf8).write(to: root.appendingPathComponent(n).appendingPathComponent("p.jpg"))
    return n
}
let old = makeFolder(now.addingTimeInterval(-8 * day))
let edge = makeFolder(now.addingTimeInterval(-6.9 * day))
let future = makeFolder(now.addingTimeInterval(30 * day))
try! Data("legacy".utf8).write(to: root.appendingPathComponent("legacy-photo.jpg"))
try! fm.createDirectory(at: root.appendingPathComponent("12-not-a-uuid"), withIntermediateDirectories: true)
let removed = Set(store.removeExpired(now: now))
check(removed == [old, future], "cleanup removes only expired and far-future share folders")
for n in [edge, first.folder.lastPathComponent, second.folder.lastPathComponent, "legacy-photo.jpg", "12-not-a-uuid"] {
    check(fm.fileExists(atPath: root.appendingPathComponent(n).path), "cleanup keeps \(n)")
}
check(PhotoShareStore.retention == 7 * day, "retention is 7 days")
check(PhotoShareStore(root: root.appendingPathComponent("missing")).removeExpired(now: now).isEmpty, "cleanup tolerates a missing root")

// 7. Gate: one share at a time; overlapping requests are turned away until the first ends.
let gate = PhotoShareGate()
check(gate.begin(), "first share enters")
check(!gate.begin(), "overlapping share is turned away")
gate.end()
check(gate.begin(), "next share enters after the first ends (complete, cancel or error)")
gate.end()
let wins = NSLock(); var entered = 0
DispatchQueue.concurrentPerform(iterations: 64) { _ in if gate.begin() { wins.lock(); entered += 1; wins.unlock() } }
check(entered == 1, "64 concurrent requests → exactly one enters (\(entered))")

print("\(passed) passed, \(failed) failed")
exit(failed == 0 ? 0 : 1)
