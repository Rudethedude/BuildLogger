package com.buildlog.app;

import android.util.Base64;
import android.util.Base64InputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;

/**
 * File handling for PhotoSharePlugin, kept apart so it can be unit tested.
 *
 * Every share gets its own folder, cache/share/&lt;unix-seconds&gt;-&lt;uuid&gt;/, and
 * nothing is deleted when the share sheet closes or when a later share starts:
 * the receiving app (Gmail, Drive, Nearby Share…) may still be reading the files
 * long after that. Once per app start, folders whose name time is more than 7
 * days old, or more than 7 days in the future (clock change), are removed.
 * The age comes only from the folder name, never file dates, and entries with
 * any other name are left alone. Android may also clear the cache itself when
 * storage runs low. Same rules as PhotoSharePlugin.swift (RUD-12).
 */
final class ShareFiles {

    static final String ROOT = "share";
    static final long RETENTION_SECONDS = 7L * 24 * 60 * 60;

    private static final int CHUNK_CHARS = 64 * 1024; // multiple of 4
    private static final java.util.regex.Pattern OPERATION_DIR = java.util.regex.Pattern.compile(
        "([0-9]{1,12})-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}");

    private ShareFiles() {}

    /** A new, unique folder name for one share operation. */
    static String operationDirName(long nowSeconds) {
        return nowSeconds + "-" + UUID.randomUUID();
    }

    /** The creation time (unix seconds) in an operation folder's name, or -1 if it is not one. */
    static long createdAt(String name) {
        java.util.regex.Matcher m = OPERATION_DIR.matcher(name);
        if (!m.matches()) return -1;
        return Long.parseLong(m.group(1));
    }

    /**
     * Whether an entry under cache/share/ should be removed: only share operation
     * folders, aged by the time in their name, more than 7 days old or more than
     * 7 days ahead of now. Anything else is kept.
     */
    static boolean isExpired(String name, long nowSeconds) {
        long t = createdAt(name);
        if (t < 0) return false;
        return Math.abs(nowSeconds - t) > RETENTION_SECONDS;
    }

    /** Removes expired share folders. Returns how many were removed. */
    static int removeExpired(File root, long nowSeconds) {
        File[] entries = root.listFiles();
        if (entries == null) return 0;
        int removed = 0;
        for (File e : entries) {
            if (e.isDirectory() && isExpired(e.getName(), nowSeconds) && deleteTree(e)) removed++;
        }
        return removed;
    }

    static boolean deleteTree(File f) {
        File[] kids = f.isDirectory() ? f.listFiles() : null;
        if (kids != null) for (File k : kids) deleteTree(k);
        return f.delete() || !f.exists();
    }

    /**
     * Decodes base64 straight into a file, 64K at a time, so a large photo never
     * needs a second full-size copy in memory.
     */
    static void decodeTo(String b64, OutputStream out) throws IOException {
        byte[] buf = new byte[CHUNK_CHARS];
        try (Base64InputStream dec = new Base64InputStream(new AsciiStringStream(b64), Base64.DEFAULT)) {
            for (int n; (n = dec.read(buf)) != -1;) out.write(buf, 0, n);
        }
    }

    /** Reads a base64 string as bytes without copying it. */
    private static final class AsciiStringStream extends InputStream {
        private final String s;
        private int pos;

        AsciiStringStream(String s) {
            this.s = s;
        }

        @Override
        public int read() {
            return pos < s.length() ? s.charAt(pos++) & 0xff : -1;
        }

        @Override
        public int read(byte[] b, int off, int len) {
            if (len == 0) return 0;
            int n = Math.min(len, s.length() - pos);
            if (n <= 0) return -1;
            for (int i = 0; i < n; i++) b[off + i] = (byte) s.charAt(pos + i);
            pos += n;
            return n;
        }
    }

    // "site.jpg", "site (2).jpg", "site (3).jpg" … so no file overwrites another.
    static String uniqueName(String name, Set<String> used) {
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        String candidate = name;
        for (int n = 2; used.contains(candidate.toLowerCase(Locale.ROOT)); n++) {
            candidate = base + " (" + n + ")" + ext;
        }
        used.add(candidate.toLowerCase(Locale.ROOT));
        return candidate;
    }

    // A photo's name comes from the user; keep it to one plain file name.
    static String safeName(String name) {
        String s = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        // No hidden files and no "." / "..": strip leading dots.
        s = s.replaceFirst("^\\.+", "").trim();
        if (s.length() > 120) {
            int dot = s.lastIndexOf('.');
            String ext = dot > 0 && s.length() - dot <= 10 ? s.substring(dot) : "";
            s = s.substring(0, 120 - ext.length()) + ext;
        }
        return s.isEmpty() ? "photo.jpg" : s;
    }
}
