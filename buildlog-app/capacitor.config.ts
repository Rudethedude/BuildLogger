import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.buildlog.app',
  appName: 'Build Logger',
  webDir: 'www',
  // The app's dark "steel" colour behind the web view, so neither platform
  // flashes white while the page loads.
  backgroundColor: '#1a1f2e',
  android: {
    // The page uses optional chaining (?.), which Android System WebView
    // understands from version 80 (2020). An older, never-updated WebView
    // would load the app as a blank screen; below this version Capacitor
    // shows a "please update Android System WebView" message instead.
    minWebViewVersion: 80,
  },
  plugins: {
    SystemBars: {
      // Light status-bar icons over the dark app; the page switches to dark
      // icons itself when the user picks Light Mode (see applyTheme()).
      style: 'DARK',
      // index.html uses viewport-fit=cover and pads its header with
      // env(safe-area-inset-top), as on iOS. Saying so up front lets Android
      // draw edge-to-edge like the iPhone instead of padding a white strip in.
      initialViewportFitValueHint: 'cover',
    },
  },
};

export default config;
