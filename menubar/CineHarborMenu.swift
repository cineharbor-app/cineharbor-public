// The icon of CineHarbor in the Mac's menu bar. Kept small on purpose: Core decides what to say
// (GET /api/menubar, core/src/system/menubar.ts) and in which language; this only shows it. Started at login by
// its own launchd file, which Core writes; the first argument is Core's port. Nothing here can affect Core.
import AppKit

struct Answer: Decodable {
    let level: String        // "ok" or "look"
    let lang: String         // "he" or "en": the language of CineHarbor's settings
    let line: String
    let report: String       // "off", "ready" or "sending"
    let reportLine: String?
}

@MainActor
final class Icon: NSObject, NSApplicationDelegate, NSMenuDelegate {
    let port = CommandLine.arguments.count > 1 ? (Int(CommandLine.arguments[1]) ?? 8480) : 8480
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let menu = NSMenu()
    var answer: Answer?
    var heard = false        // Core answered at least once (an older Core has no /api/menubar)
    var misses = 0           // looks in a row with no answer at all
    var asking = false
    var lang = UserDefaults.standard.string(forKey: "lang")
        ?? (Locale.preferredLanguages.first?.hasPrefix("he") == true ? "he" : "en")

    func applicationDidFinishLaunching(_ note: Notification) {
        // Opened by hand while launchd's copy runs: one icon is enough. Right after an update the old copy may still be
        // closing (launchd stops it and starts this one at once): only a copy still there two seconds later counts.
        if others() > 0 {
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                guard let self = self else { return }
                if self.others() > 0 { NSApp.terminate(nil) } else { self.begin() }
            }
            return
        }
        begin()
    }

    /** The other copies of this icon that are running and not closing. */
    func others() -> Int {
        let me = ProcessInfo.processInfo.processIdentifier
        return NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "")
            .filter { !$0.isTerminated && $0.processIdentifier != me }.count
    }

    /// Left when the owner quits the icon, removed when it starts: Core starts again an icon that closed by itself
    /// (an update's race, a crash) only when this mark is not there (core/src/system/menubar.ts, menuQuitMark).
    let quitMark = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/CineHarbor Menu/quit")

    func begin() {
        try? FileManager.default.removeItem(at: quitMark)
        menu.delegate = self
        item.menu = menu
        draw()
        look()
        Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.look() }
        }
    }

    func menuWillOpen(_ menu: NSMenu) { look() }

    func say(_ he: String, _ en: String) -> String { lang == "he" ? he : en }

    func look() {
        if asking { return }
        asking = true
        Task {
            var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/api/menubar")!)
            req.timeoutInterval = 20
            do {
                let (data, res) = try await URLSession.shared.data(for: req)
                let code = (res as? HTTPURLResponse)?.statusCode ?? 0
                heard = true
                misses = 0
                var said: Answer? = nil
                if code == 200 { said = try? JSONDecoder().decode(Answer.self, from: data) }
                answer = said
                if let a = answer {
                    lang = a.lang
                    UserDefaults.standard.set(a.lang, forKey: "lang")
                }
            } catch {
                misses += 1
            }
            asking = false
            draw()
        }
    }

    func draw() {
        // One missed look is an update's restart (seconds): "not answering" only after two in a row.
        let down = misses >= 2
        let level = down ? "down" : (answer?.level ?? "ok")
        let line: String
        if down { line = say("\u{200F}CineHarbor לא עונה", "CineHarbor is not answering") }
        else if let a = answer { line = a.line }
        else if heard { line = say("פועל", "Running") }
        else { line = say("בודק…", "Checking…") }

        let symbol = level == "down" ? "xmark.octagon" : level == "look" ? "exclamationmark.triangle" : "film"
        let image = NSImage(systemSymbolName: symbol, accessibilityDescription: line)
        image?.isTemplate = true
        item.button?.image = image
        item.button?.toolTip = line

        menu.removeAllItems()
        menu.userInterfaceLayoutDirection = lang == "he" ? .rightToLeft : .leftToRight
        menu.addItem(note(line))
        if !down, let r = answer?.reportLine { menu.addItem(note(r)) }
        menu.addItem(.separator())
        menu.addItem(action(say("פתיחת CineHarbor", "Open CineHarbor"), #selector(open)))
        if !down, let a = answer, a.report != "off" {
            menu.addItem(a.report == "sending" ? note(say("שולח את הדוח…", "Sending the report…")) : action(say("שליחת דוח מערכת", "Send a system report"), #selector(send)))
        }
        menu.addItem(.separator())
        menu.addItem(action(say("סגירת הסמל", "Quit the icon"), #selector(quit)))
    }

    func note(_ title: String) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        i.isEnabled = false
        return i
    }

    func action(_ title: String, _ sel: Selector) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: sel, keyEquivalent: "")
        i.target = self
        return i
    }

    @objc func open() {
        NSWorkspace.shared.open(URL(string: "http://localhost:\(port)")!)
    }

    @objc func send() {
        Task {
            var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/api/diagnostics/send")!)
            req.httpMethod = "POST"
            req.timeoutInterval = 20
            _ = try? await URLSession.shared.data(for: req)
            look()
        }
    }

    // Quits the icon only. Core is another program under launchd, and nothing here stops it.
    @objc func quit() {
        try? FileManager.default.createDirectory(at: quitMark.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? Data().write(to: quitMark)
        NSApp.terminate(nil)
    }
}

@main
enum Main {
    @MainActor static func main() {
        let app = NSApplication.shared
        let icon = Icon()
        app.delegate = icon
        app.setActivationPolicy(.accessory)
        app.run()
        _ = icon
    }
}
