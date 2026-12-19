package com.buildlog.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.fail;

import android.util.Base64;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.Random;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Runs on a device or emulator: android.util.Base64 is not in the JVM unit tests. */
@RunWith(AndroidJUnit4.class)
public class ShareFilesDeviceTest {

    @Test
    public void streamingDecodeMatchesWholeDecode() throws IOException {
        Random r = new Random(7);
        // Sizes around the 64K-character chunk edge, plus a 5 MB photo.
        int[] sizes = { 0, 1, 2, 3, 49151, 49152, 49153, 5 * 1024 * 1024 + 7 };
        for (int size : sizes) {
            byte[] raw = new byte[size];
            r.nextBytes(raw);
            String b64 = Base64.encodeToString(raw, Base64.NO_WRAP);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            ShareFiles.decodeTo(b64, out);
            assertArrayEquals("size " + size, raw, out.toByteArray());
        }
    }

    @Test
    public void badBase64IsRefused() {
        try {
            ShareFiles.decodeTo("@@@@not base64", new ByteArrayOutputStream());
            fail("expected IOException");
        } catch (IOException expected) {
            // ok
        }
    }
}
