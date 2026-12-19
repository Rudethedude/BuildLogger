package com.buildlog.app;

import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

/**
 * Hands photos to the phone's share sheet (Messages, Gmail, Drive, Nearby Share…).
 *
 * Android's WebView has no Web Share API for files, so the page sends the
 * pictures here instead: window.Capacitor.Plugins.PhotoShare.share({
 *   title, files: [{ name, type, data }] })   — data is base64, no "data:" prefix.
 * The iOS app has the same plugin (PhotoSharePlugin.swift) so both behave alike.
 *
 * Each share is written to its own folder under cache/share/ and offered through
 * the app's FileProvider (res/xml/file_paths.xml, cache-path). Files are never
 * deleted when the sheet closes or when the next share starts, because the
 * receiving app may still be reading them; folders older than 7 days are removed
 * once per app start (see ShareFiles). The call resolves with { shared: n }
 * when the share sheet, or the app picked from it, returns to Build Logger.
 *
 * If a share is already being prepared or shown, a new call resolves with
 * { shared: 0, busy: true }. It is not rejected, because a rejection makes the
 * page try its fallback routes and open a second sheet or download the photos.
 * Rejections carry a code: EMPTY (nothing usable) or FAILED. A share whose files
 * could not be written, or whose sheet could not open, has its folder removed.
 *
 * Memory: files are decoded one at a time, 64K at a time, straight to disk. The
 * peak comes earlier, when the page sends every photo as base64 in one bridge
 * message; no limit in here can lower that (see android/RELEASE.md, "Share memory").
 */
@CapacitorPlugin(name = "PhotoShare")
public class PhotoSharePlugin extends Plugin {

    private final AtomicBoolean busy = new AtomicBoolean(false);
    // Set while the share sheet is open: the call to resolve and how many files it carries.
    private PluginCall presentedCall;
    private int presentedCount;

    @Override
    public void load() {
        File root = new File(getContext().getCacheDir(), ShareFiles.ROOT);
        Thread t = new Thread(() -> {
            try {
                ShareFiles.removeExpired(root, System.currentTimeMillis() / 1000);
            } catch (Exception e) {
                Logger.error("PhotoShare", "Old share cleanup failed", e);
            }
        }, "PhotoShareCleanup");
        t.setPriority(Thread.MIN_PRIORITY);
        t.start();
    }

    @PluginMethod
    public void share(PluginCall call) {
        if (!busy.compareAndSet(false, true)) {
            JSObject ret = new JSObject();
            ret.put("shared", 0);
            ret.put("busy", true);
            call.resolve(ret);
            return;
        }
        boolean presenting = false;
        try {
            presenting = prepareAndPresent(call);
        } finally {
            if (!presenting) busy.set(false);
        }
    }

    /** Returns true once the share sheet has been asked to open (busy stays set). */
    private boolean prepareAndPresent(PluginCall call) {
        JSArray files = call.getArray("files");
        if (files == null || files.length() == 0) {
            call.reject("No files to share", "EMPTY");
            return false;
        }
        String title = call.getString("title", "Share photos");

        File root = new File(getContext().getCacheDir(), ShareFiles.ROOT);
        File dir = new File(root, ShareFiles.operationDirName(System.currentTimeMillis() / 1000));
        ArrayList<Uri> uris = new ArrayList<>();
        String authority = getContext().getPackageName() + ".fileprovider";
        Set<String> usedNames = new HashSet<>();
        try {
            if (!dir.mkdirs()) throw new java.io.IOException("Could not create " + dir);
            for (int i = 0; i < files.length(); i++) {
                JSONObject item = files.optJSONObject(i);
                String data = item == null ? "" : item.optString("data", "");
                if (data.isEmpty()) continue; // the page could not read this one
                // Two photos can share a name; each still gets its own file.
                String name = ShareFiles.uniqueName(ShareFiles.safeName(item.optString("name", "photo-" + (i + 1) + ".jpg")), usedNames);
                File out = new File(dir, name);
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    ShareFiles.decodeTo(data, fos);
                }
                uris.add(FileProvider.getUriForFile(getContext(), authority, out));
            }
        } catch (Exception e) {
            ShareFiles.deleteTree(dir); // nothing was handed out yet
            call.reject("Could not prepare the photos to share", "FAILED", e);
            return false;
        }
        if (uris.isEmpty()) {
            ShareFiles.deleteTree(dir);
            call.reject("No files to share", "EMPTY");
            return false;
        }
        // The photos are on disk now; drop the base64 so the open share sheet does
        // not keep it in memory, and so it never goes into saved activity state.
        call.getData().remove("files");

        Intent send;
        if (uris.size() == 1) {
            send = new Intent(Intent.ACTION_SEND);
            send.putExtra(Intent.EXTRA_STREAM, uris.get(0));
        } else {
            send = new Intent(Intent.ACTION_SEND_MULTIPLE);
            send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
        }
        send.setType("image/*");
        // Receiving apps need read access to every file, which ClipData carries.
        ClipData clip = ClipData.newRawUri(title, uris.get(0));
        for (int i = 1; i < uris.size(); i++) clip.addItem(new ClipData.Item(uris.get(i)));
        send.setClipData(clip);
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

        Intent chooser = Intent.createChooser(send, title);
        chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

        int count = uris.size();
        getBridge().executeOnMainThread(() -> {
            synchronized (this) {
                presentedCall = call;
                presentedCount = count;
            }
            try {
                startActivityForResult(call, chooser, "shareClosed");
            } catch (Exception e) {
                synchronized (this) {
                    presentedCall = null;
                }
                ShareFiles.deleteTree(dir); // no app was given the files
                busy.set(false);
                call.reject("Could not open the share sheet", "FAILED", e);
            }
        });
        return true;
    }

    @ActivityCallback
    private void shareClosed(PluginCall call, ActivityResult result) {
        finishPresentation();
    }

    // Results arrive before onResume. If one never comes (it can be lost), this
    // still frees the plugin so the next share works.
    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        getBridge().executeOnMainThread(this::finishPresentation);
    }

    private void finishPresentation() {
        PluginCall call;
        int shared;
        synchronized (this) {
            call = presentedCall;
            shared = presentedCount;
            presentedCall = null;
        }
        if (call == null) return;
        busy.set(false);
        JSObject ret = new JSObject();
        ret.put("shared", shared);
        call.resolve(ret);
        getBridge().releaseCall(call);
    }

    // Capacitor would otherwise copy this call's options into the saved activity
    // state while the share sheet is open. A share cannot be resumed after the
    // app is killed anyway: the page that asked for it is gone.
    @Override
    protected Bundle saveInstanceState() {
        return null;
    }
}
