package com.buildlog.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.file.Files;
import java.util.HashSet;
import java.util.Set;
import org.junit.Test;

public class ShareFilesTest {

    private static final long NOW = 1_800_000_000L; // unix seconds
    private static final long DAY = 24L * 60 * 60;
    private static final String U = "-0f8fad5b-d9cb-469f-a165-70867728950e";

    @Test
    public void operationFoldersAreUniqueAndCarryTheirTime() {
        String a = ShareFiles.operationDirName(NOW);
        String b = ShareFiles.operationDirName(NOW);
        assertNotEquals(a, b);
        assertEquals(NOW, ShareFiles.createdAt(a));
        assertEquals(-1, ShareFiles.createdAt("photo.jpg"));
        assertEquals(-1, ShareFiles.createdAt("-x"));
        assertEquals(-1, ShareFiles.createdAt(NOW + "-notauuid"));
        assertEquals(-1, ShareFiles.createdAt("123-site.jpg"));
    }

    @Test
    public void onlyFoldersMoreThanSevenDaysAwayExpire() {
        assertFalse(ShareFiles.isExpired((NOW - 6 * DAY) + U, NOW));
        assertFalse(ShareFiles.isExpired((NOW - 7 * DAY) + U, NOW));
        assertTrue(ShareFiles.isExpired((NOW - 7 * DAY - 1) + U, NOW));
        assertTrue(ShareFiles.isExpired((NOW - 8 * DAY) + U, NOW));
        // Name in the future (clock change): kept up to 7 days ahead, then removed.
        assertFalse(ShareFiles.isExpired((NOW + 6 * DAY) + U, NOW));
        assertTrue(ShareFiles.isExpired((NOW + 8 * DAY) + U, NOW));
        // Other names are never touched.
        assertFalse(ShareFiles.isExpired("site.jpg", NOW));
        assertFalse(ShareFiles.isExpired("odd", NOW));
        assertFalse(ShareFiles.isExpired("0-notauuid", NOW));
    }

    @Test
    public void cleanupKeepsRecentSharesAndOtherEntries() throws Exception {
        File root = Files.createTempDirectory("share").toFile();
        File fresh = new File(root, (NOW - DAY) + U);
        File old = new File(root, (NOW - 9 * DAY) + U);
        File future = new File(root, (NOW + 30 * DAY) + U);
        File other = new File(root, "legacy");
        File loose = new File(root, "site.jpg");
        assertTrue(fresh.mkdirs());
        assertTrue(new File(old, "nested").mkdirs());
        assertTrue(future.mkdirs());
        assertTrue(other.mkdirs());
        Files.write(new File(fresh, "a.jpg").toPath(), new byte[] { 1 });
        Files.write(new File(old, "a.jpg").toPath(), new byte[] { 1 });
        Files.write(new File(old, "nested/b.jpg").toPath(), new byte[] { 1 });
        Files.write(loose.toPath(), new byte[] { 1 });
        // File dates are ignored: an old date on a fresh folder does not expire it.
        assertTrue(fresh.setLastModified(1000L));

        assertEquals(2, ShareFiles.removeExpired(root, NOW));
        assertTrue(new File(fresh, "a.jpg").exists());
        assertFalse(old.exists());
        assertFalse(future.exists());
        assertTrue(other.exists());
        assertTrue(loose.exists());
        assertEquals(0, ShareFiles.removeExpired(new File(root, "missing"), NOW));
        ShareFiles.deleteTree(root);
    }

    @Test
    public void duplicateNamesGetNumbered() {
        Set<String> used = new HashSet<>();
        assertEquals("site.jpg", ShareFiles.uniqueName("site.jpg", used));
        assertEquals("Site (2).jpg", ShareFiles.uniqueName("Site.jpg", used));
        assertEquals("site (3).jpg", ShareFiles.uniqueName("site.jpg", used));
        assertEquals("notes", ShareFiles.uniqueName("notes", used));
        assertEquals("notes (2)", ShareFiles.uniqueName("notes", used));
    }

    @Test
    public void namesStayOnePlainFile() {
        assertEquals("a_b_c.jpg", ShareFiles.safeName("a/b\\c.jpg"));
        assertEquals("photo.jpg", ShareFiles.safeName("   "));
        assertEquals("photo.jpg", ShareFiles.safeName(".."));
        assertEquals("_x_evil.jpg", ShareFiles.safeName("../x/evil.jpg"));
        assertEquals("hidden", ShareFiles.safeName(".hidden"));
        assertEquals("_x", ShareFiles.safeName("\u0000x"));
        StringBuilder longName = new StringBuilder();
        for (int i = 0; i < 300; i++) longName.append('a');
        String s = ShareFiles.safeName(longName + ".jpeg");
        assertEquals(120, s.length());
        assertTrue(s.endsWith(".jpeg"));
    }
}
