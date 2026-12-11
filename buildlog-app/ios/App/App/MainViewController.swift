import Capacitor
import UIKit

/// The app's web view controller. It is Capacitor's own, plus the app's local
/// plugins, which have to be registered with the bridge once it has loaded.
/// Main.storyboard uses this class for the root view controller.
class MainViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(PhotoSharePlugin())
    }
}
