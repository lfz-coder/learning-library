package com.lfzcoder.learninglibrary;

import java.io.*;
import java.security.MessageDigest;

final class LibraryFile {
    static File child(File root, String path) throws IOException {
        File file = new File(root, path).getCanonicalFile();
        if (!file.getPath().startsWith(root.getCanonicalPath() + File.separator))
            throw new IOException("非法资料路径");
        return file;
    }

    static String verify(File file, long size, String expected) throws Exception {
        if (!file.isFile() || file.length() != size) throw new IOException("文件长度不符");
        MessageDigest hash = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(file)) {
            byte[] buffer = new byte[65536];
            int n;
            while ((n = in.read(buffer)) > 0) hash.update(buffer, 0, n);
        }
        StringBuilder hex = new StringBuilder();
        for (byte b : hash.digest()) hex.append(String.format("%02x", b & 255));
        String actual = hex.toString();
        if (expected != null && !actual.equals(expected)) throw new IOException("文件校验失败");
        return actual;
    }
}
