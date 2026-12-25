// An offscreen WKWebView for math-webkit.mjs: opens the page it is given, runs the script (an async function body), and
// writes what the page then shows to a PNG. No window is ever put on screen and the app never becomes active.
//
//   swift math-webkit.swift <url> <light|dark> <width> <height> <script file> <out.png>
import AppKit
import WebKit

let args = CommandLine.arguments
let width = Double(args[3])!, height = Double(args[4])!
let script = try! String(contentsOfFile: args[5], encoding: .utf8)

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let configuration = WKWebViewConfiguration()
// Nothing of it is kept on this Mac.
configuration.websiteDataStore = .nonPersistent()
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: height), configuration: configuration)
view.appearance = NSAppearance(named: args[2] == "dark" ? .darkAqua : .aqua)
// A window far off every screen and never ordered in: the view has somewhere to lay out and draw.
let window = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: width, height: height), styleMask: .borderless, backing: .buffered, defer: false)
window.contentView = view

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

final class Loaded: NSObject, WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .failure(let error): fail("script: \(error)")
            case .success(let value): print(value as? String ?? "")
            }
            let snapshot = WKSnapshotConfiguration()
            snapshot.afterScreenUpdates = false
            snapshot.snapshotWidth = NSNumber(value: width)
            webView.takeSnapshot(with: snapshot) { image, error in
                guard let tiff = image?.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
                      let png = bitmap.representation(using: .png, properties: [:]) else { fail("snapshot: \(String(describing: error))") }
                try! png.write(to: URL(fileURLWithPath: args[6]))
                print("snapshot \(bitmap.pixelsWide)x\(bitmap.pixelsHigh)")
                exit(0)
            }
        }
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail("load: \(error)") }
}
let delegate = Loaded()
view.navigationDelegate = delegate
view.load(URLRequest(url: URL(string: args[1])!))
DispatchQueue.main.asyncAfter(deadline: .now() + 90) { fail("timed out") }
app.run()
