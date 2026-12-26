import AppKit
import WebKit
import Carbon.HIToolbox

final class LauncherPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

private func launcherHotKeyHandler(_ call: EventHandlerCallRef?, _ event: EventRef?, _ userData: UnsafeMutableRawPointer?) -> OSStatus {
    guard let event, let userData else { return OSStatus(eventNotHandledErr) }
    var identifier = EventHotKeyID()
    guard GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &identifier) == noErr else { return OSStatus(eventNotHandledErr) }
    let launcher = Unmanaged<Launcher>.fromOpaque(userData).takeUnretainedValue()
    DispatchQueue.main.async { launcher.toggle() }
    return noErr
}

final class Launcher: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    private let server: WorkbenchServer
    private let dataStore = WKWebsiteDataStore.nonPersistent()
    private var onTheme: ((String, NSAppearance?) -> Void)?
    private var panel: LauncherPanel?
    private var web: WKWebView?
    private var hotKeyRef: EventHotKeyRef?
    private var handlerRef: EventHandlerRef?
    private var lastToggle = Date.distantPast

    init(server: WorkbenchServer) { self.server = server; super.init() }

    func mainConfiguration(_ window: NSWindow, defaults: UserDefaults?) -> WKWebViewConfiguration {
        let config = WKWebViewConfiguration(); config.websiteDataStore = dataStore
        config.userContentController.add(self, name: "quick")
        let themeKey = "daylight-theme"
        if let theme = defaults?.string(forKey: themeKey), ["light", "dark"].contains(theme) {
            let script = "if (!localStorage.getItem('\(themeKey)')) localStorage.setItem('\(themeKey)', '\(theme)')"
            config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        onTheme = { [weak window] value, appearance in
            window?.appearance = appearance
            defaults?.set(value, forKey: themeKey)
        }
        return config
    }

    func install() {
        var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let installed = InstallEventHandler(GetApplicationEventTarget(), launcherHotKeyHandler, 1, &eventType, Unmanaged.passUnretained(self).toOpaque(), &handlerRef)
        guard installed == noErr else { return }
        let identifier = EventHotKeyID(signature: OSType(0x44514C54), id: 1)
        if RegisterEventHotKey(UInt32(kVK_Space), UInt32(controlKey), identifier, GetApplicationEventTarget(), 0, &hotKeyRef) != noErr {
            if let handlerRef { RemoveEventHandler(handlerRef) }
            handlerRef = nil
        }
    }

    func stop() {
        if let hotKeyRef { UnregisterEventHotKey(hotKeyRef); self.hotKeyRef = nil }
        if let handlerRef { RemoveEventHandler(handlerRef); self.handlerRef = nil }
        dismiss()
    }

    func toggle() {
        let now = Date()
        if now.timeIntervalSince(lastToggle) < 0.35 { return }
        lastToggle = now
        if panel?.isVisible == true { dismiss(); return }
        present()
    }

    private func present() {
        let panel = build()
        if let screen = NSScreen.screens.first(where: { NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) }) ?? NSScreen.main {
            let area = screen.visibleFrame, size = panel.frame.size
            panel.setFrameOrigin(NSPoint(x: (area.midX - size.width / 2).rounded(), y: (area.maxY - area.height * 0.28 - size.height).rounded()))
        }
        panel.makeKeyAndOrderFront(nil)
        panel.makeKey()
        web?.evaluateJavaScript("window.quickReset && window.quickReset()")
    }

    private func dismiss() {
        web?.evaluateJavaScript("window.quickDismiss && window.quickDismiss()")
        panel?.orderOut(nil)
    }

    private func resize(height: Double, width: Double = 600) {
        guard let panel, height.isFinite, width.isFinite else { return }
        let area = (panel.screen ?? NSScreen.main)?.visibleFrame ?? panel.frame
        let size = NSSize(width: min(max(400, min(1000, width)), area.width - 40), height: min(max(110, height), max(110, area.height * 0.72 - 20)))
        let top = panel.frame.maxY
        panel.setFrame(NSRect(x: area.midX - size.width / 2, y: max(area.minY + 20, top - size.height), width: size.width, height: size.height), display: true)
        if let background = panel.contentView?.subviews.first as? NSVisualEffectView { background.maskImage = mask(size: size) }
    }

    private func mask(size: NSSize) -> NSImage {
        NSImage(size: size, flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: 16, yRadius: 16).fill()
            return true
        }
    }

    private func build() -> LauncherPanel {
        if let panel { return panel }
        let bounds = NSRect(x: 0, y: 0, width: 600, height: 110)
        let surface = NSView(frame: bounds)
        surface.wantsLayer = true
        surface.layer?.backgroundColor = NSColor.clear.cgColor
        surface.layer?.cornerRadius = 16
        surface.layer?.cornerCurve = .continuous
        surface.layer?.masksToBounds = true

        let background = NSVisualEffectView(frame: bounds)
        background.material = .popover
        background.blendingMode = .behindWindow
        background.state = .active
        background.autoresizingMask = [.width, .height]
        background.maskImage = mask(size: bounds.size)
        surface.addSubview(background)

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = dataStore
        configuration.userContentController.add(self, name: "quick")
        let web = WKWebView(frame: .zero, configuration: configuration)
        web.navigationDelegate = self; web.uiDelegate = self
        web.setValue(false, forKey: "drawsBackground")
        web.underPageBackgroundColor = .clear
        web.translatesAutoresizingMaskIntoConstraints = false
        surface.addSubview(web)
        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: surface.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: surface.trailingAnchor),
            web.topAnchor.constraint(equalTo: surface.topAnchor),
            web.bottomAnchor.constraint(equalTo: surface.bottomAnchor),
        ])
        web.load(URLRequest(url: URL(string: server.endpoint + "/quick.html?embed=1")!))

        let panel = LauncherPanel(contentRect: bounds, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.contentView = surface
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.animationBehavior = .utilityWindow
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        NotificationCenter.default.addObserver(self, selector: #selector(panelDidResignKey(_:)), name: NSWindow.didResignKeyNotification, object: panel)
        self.panel = panel; self.web = web
        return panel
    }

    @objc private func panelDidResignKey(_ notification: Notification) { dismiss() }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "quick", let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        if type == "theme", let value = body["value"] as? String {
            let appearance: NSAppearance?
            switch value {
            case "light": appearance = NSAppearance(named: .aqua)
            case "dark": appearance = NSAppearance(named: .darkAqua)
            case "system": appearance = nil
            default: return
            }
            panel?.appearance = appearance
            if message.webView !== web { onTheme?(value, appearance) }
            return
        }
        guard message.webView === web else { return }
        if type == "close" { dismiss(); return }
        if type == "resize", let height = body["height"] as? Double { resize(height: height, width: body["width"] as? Double ?? 600); return }
        guard type == "open", let text = body["url"] as? String, let url = URL(string: text) else { return }
        dismiss()
        if let application = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") {
            NSWorkspace.shared.open([url], withApplicationAt: application, configuration: NSWorkspace.OpenConfiguration())
        } else {
            NSWorkspace.shared.open(url)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if navigationAction.navigationType == .linkActivated, let url = navigationAction.request.url { NSWorkspace.shared.open(url); decisionHandler(.cancel); return }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url { NSWorkspace.shared.open(url) }
        return nil
    }
}
