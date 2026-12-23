package com.lfzcoder.learninglibrary;

import java.io.*;
import java.nio.file.Files;
import org.junit.*;
import org.junit.rules.TemporaryFolder;
import static org.junit.Assert.*;

public class LibraryFileTest {
    @Rule public TemporaryFolder folder = new TemporaryFolder();

    @Test public void replayAndCorruption() throws Exception {
        File file = folder.newFile("page");
        Files.write(file.toPath(), new byte[]{1,2});
        String hash = LibraryFile.verify(file, 2, null);
        assertEquals(hash, LibraryFile.verify(file, 2, hash));
        for (byte[] bad : new byte[][]{{1}, {2,1}}) {
            Files.write(file.toPath(), bad);
            try { LibraryFile.verify(file, 2, hash); fail(); }
            catch (IOException expected) { assertTrue(file.exists()); }
        }
    }

    @Test(expected = IOException.class)
    public void rejectEscape() throws Exception {
        LibraryFile.child(folder.getRoot(), "../outside");
    }
}
