package com.buildlog.app;

import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.util.Base64;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import org.json.JSONObject;

/**
 * Hands photos to the phone's share sheet (Messages, Gmail, Drive, Nearby Share…).
 *
 * Android's WebView has no Web Share API for files, so the page sends the
 * pictures here instead: window.Capacitor.Plugins.PhotoShare.share({
 *   title, files: [{ name, type, data }] })   — data is base64, no "data:" prefix.
 * The iOS app has the same plugin (PhotoSharePlugin.swift) so both behave alike.
 *
 * Files are written to cache/share/ and offered through the app's FileProvider
 * (see res/xml/file_paths.xml, cache-path). The folder is emptied on each share.
 */
@CapacitorPlugin(name = "PhotoShare")
public class PhotoSharePlugin extends Plugin {

    @PluginMethod
    public void share(PluginCall call) {
        JSArray files = call.getArray("files");
        if (files == null || files.length() == 0) {
            call.reject("No files to share");
            return;
        }
        String title = call.getString("title", "Share photos");

        File dir = new File(getContext().getCacheDir(), "share");
        File[] old = dir.listFiles();
        if (old != null) for (File f : old) f.delete();
        dir.mkdirs();

        ArrayList<Uri> uris = new ArrayList<>();
        String authority = getContext().getPackageName() + ".fileprovider";
        java.util.Set<String> usedNames = new java.util.HashSet<>();
        try {
            for (int i = 0; i < files.length(); i++) {
                JSONObject item = files.getJSONObject(i);
                // Two photos can share a name; each still gets its own file.
                String name = uniqueName(safeName(item.optString("name", "photo-" + (i + 1) + ".jpg")), usedNames);
                byte[] bytes = Base64.decode(item.optString("data", ""), Base64.DEFAULT);
                File out = new File(dir, name);
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    fos.write(bytes);
                }
                uris.add(FileProvider.getUriForFile(getContext(), authority, out));
            }
        } catch (Exception e) {
            call.reject("Could not prepare the photos to share", e);
            return;
        }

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
        getActivity().startActivity(chooser);

        JSObject ret = new JSObject();
        ret.put("shared", uris.size());
        call.resolve(ret);
    }

    // "site.jpg", "site (2).jpg", "site (3).jpg" … so no file overwrites another.
    private static String uniqueName(String name, java.util.Set<String> used) {
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        String candidate = name;
        for (int n = 2; used.contains(candidate.toLowerCase(java.util.Locale.ROOT)); n++) {
            candidate = base + " (" + n + ")" + ext;
        }
        used.add(candidate.toLowerCase(java.util.Locale.ROOT));
        return candidate;
    }

    // A photo's name comes from the user; keep it to one plain file name.
    private static String safeName(String name) {
        String s = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        return s.isEmpty() ? "photo.jpg" : s;
    }
}
