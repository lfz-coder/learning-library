package com.lfzcoder.learninglibrary;

import android.system.Os;
import android.system.OsConstants;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Iterator;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Native streaming HTTP bridge for Desktop <-> Android LAN secure transfer.
 * - Runs over HttpURLConnection directly (avoids WebView https->http Mixed Content blocks).
 * - Streams ZIP downloads/uploads directly between disk and socket with 64 KB buffer.
 * - Cleans up cacheDir/lan_tmp/ automatically on startup, error, cancel, and destroy.
 */
@CapacitorPlugin(name = "LanTransfer")
public class LanTransferPlugin extends Plugin {
    private static final String LAN_TMP_DIR = "lan_tmp";
    private static final int STREAM_BUF_BYTES = 64 * 1024;
    private static final int MAX_JSON_BYTES = 32 * 1024 * 1024;

    private final ExecutorService ioPool = Executors.newFixedThreadPool(3);
    private final ConcurrentHashMap<String, AtomicBoolean> cancelFlags = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, HttpURLConnection> activeConnections = new ConcurrentHashMap<>();

    @Override
    public void load() {
        super.load();
        ioPool.execute(this::cleanupLanTmpDir);
    }

    private File getLanTmpDir() {
        File dir = new File(getContext().getCacheDir(), LAN_TMP_DIR);
        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        return dir;
    }

    private File resolveSafeLanTmpFile(String relPath) throws IOException {
        if (relPath == null || relPath.trim().isEmpty()) {
            throw new IOException("缓存路径不能为空");
        }
        String clean = relPath.replace('\\', '/').replaceAll("^/+", "");
        if (clean.startsWith(LAN_TMP_DIR + "/")) {
            clean = clean.substring((LAN_TMP_DIR + "/").length());
        }
        if (clean.isEmpty() || clean.contains("..") || clean.contains("/")) {
            throw new IOException("非法的临时缓存路径");
        }
        File root = getLanTmpDir().getCanonicalFile();
        File target = new File(root, clean).getCanonicalFile();
        if (!target.getPath().startsWith(root.getPath() + File.separator)) {
            throw new IOException("缓存路径越界");
        }
        return target;
    }

    private void cleanupLanTmpDir() {
        try {
            File dir = new File(getContext().getCacheDir(), LAN_TMP_DIR);
            if (!dir.isDirectory()) return;
            File[] files = dir.listFiles();
            if (files == null) return;
            for (File f : files) {
                if (f.isFile()) {
                    //noinspection ResultOfMethodCallIgnored
                    f.delete();
                }
            }
        } catch (Exception ignored) {
        }
    }

    private static void applyHeaders(HttpURLConnection conn, JSObject headersObj) {
        if (headersObj == null) return;
        Iterator<String> keys = headersObj.keys();
        while (keys.hasNext()) {
            String k = keys.next();
            String v = headersObj.getString(k);
            if (k != null && v != null) {
                conn.setRequestProperty(k, v);
            }
        }
    }

    private static String readStreamUtf8(InputStream in, int maxBytes) throws IOException {
        if (in == null) return "";
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[16 * 1024];
        int total = 0;
        int n;
        try (InputStream is = in) {
            while ((n = is.read(buf)) >= 0) {
                if (n > 0) {
                    total += n;
                    if (total > maxBytes) {
                        throw new IOException("响应体超过限制");
                    }
                    baos.write(buf, 0, n);
                }
            }
        }
        return new String(baos.toByteArray(), StandardCharsets.UTF_8);
    }

    private void emitProgress(String taskId, String phase, long loaded, long total, int percent) {
        JSObject ev = new JSObject();
        ev.put("taskId", taskId);
        ev.put("phase", phase);
        ev.put("loadedBytes", loaded);
        ev.put("totalBytes", total);
        ev.put("percent", percent);
        notifyListeners("lanTransferProgress", ev);
    }

    @PluginMethod
    public void requestJson(PluginCall call) {
        String urlStr = call.getString("url", "").trim();
        String method = call.getString("method", "GET").toUpperCase();
        JSObject headersObj = call.getObject("headers");
        int timeoutMs = Math.max(3000, Math.min(60000, call.getInt("timeoutMs", 15000)));
        if (urlStr.isEmpty()) {
            call.reject("缺少请求地址");
            return;
        }
        ioPool.execute(() -> {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(urlStr);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod(method);
                conn.setConnectTimeout(timeoutMs);
                conn.setReadTimeout(timeoutMs);
                conn.setRequestProperty("Accept", "application/json");
                applyHeaders(conn, headersObj);
                int status = conn.getResponseCode();
                InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                String body = readStreamUtf8(in, MAX_JSON_BYTES);
                JSObject res = new JSObject();
                res.put("status", status);
                res.put("ok", status >= 200 && status < 300);
                res.put("body", body);
                call.resolve(res);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "局域网连接失败");
            } finally {
                if (conn != null) {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                    }
                }
            }
        });
    }

    @PluginMethod
    public void downloadToCache(PluginCall call) {
        String urlStr = call.getString("url", "").trim();
        JSObject headersObj = call.getObject("headers");
        String rawName = call.getString("filename", "lan-package.zip");
        String taskId = call.getString("taskId", "lan-dl-" + System.currentTimeMillis());
        int timeoutMs = Math.max(5000, Math.min(120000, call.getInt("timeoutMs", 30000)));
        if (urlStr.isEmpty()) {
            call.reject("缺少下载地址");
            return;
        }
        String cleanedName = rawName.replaceAll("[^a-zA-Z0-9._-]", "_");
        final String safeName = java.util.UUID.randomUUID() + "-" + ((cleanedName.isEmpty() || cleanedName.startsWith("."))
            ? "lan-package.zip"
            : cleanedName);

        AtomicBoolean cancelled = new AtomicBoolean(false);
        cancelFlags.put(taskId, cancelled);

        ioPool.execute(() -> {
            HttpURLConnection conn = null;
            File tmpPart = null;
            File finalFile = null;
            try {
                File dir = getLanTmpDir();
                finalFile = new File(dir, safeName);
                tmpPart = new File(dir, safeName + ".part");
                if (tmpPart.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    tmpPart.delete();
                }
                URL url = new URL(urlStr);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(timeoutMs);
                conn.setReadTimeout(timeoutMs);
                applyHeaders(conn, headersObj);
                activeConnections.put(taskId, conn);

                int status = conn.getResponseCode();
                if (status < 200 || status >= 300) {
                    String errBody = readStreamUtf8(conn.getErrorStream(), 64 * 1024);
                    throw new IOException("下载失败 (HTTP " + status + "): " + errBody);
                }

                long total = conn.getContentLengthLong();
                long loaded = 0;
                long lastEmit = 0;
                try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(tmpPart)) {
                    byte[] buf = new byte[STREAM_BUF_BYTES];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        if (cancelled.get()) {
                            throw new IOException("已取消传输");
                        }
                        if (n > 0) {
                            out.write(buf, 0, n);
                            loaded += n;
                            long now = System.currentTimeMillis();
                            if (now - lastEmit >= 250) {
                                lastEmit = now;
                                int pct = total > 0 ? (int) Math.min(99, (loaded * 100) / total) : 15;
                                emitProgress(taskId, "downloading", loaded, total, pct);
                            }
                        }
                    }
                    out.flush();
                    out.getFD().sync();
                }
                if ((total > 0 && loaded != total) || (total < 0 && loaded == 0) || tmpPart.length() != loaded)
                    throw new IOException("接收文件长度不符");
                if (!tmpPart.renameTo(finalFile)) {
                    throw new IOException("保存临时数据包失败");
                }
                tmpPart = null;
                emitProgress(taskId, "done", loaded, total > 0 ? total : loaded, 100);

                JSObject res = new JSObject();
                res.put("relPath", LAN_TMP_DIR + "/" + safeName);
                res.put("bytes", loaded);
                call.resolve(res);
            } catch (Exception e) {
                if (tmpPart != null && tmpPart.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    tmpPart.delete();
                }
                call.reject(e.getMessage() != null ? e.getMessage() : "局域网下载失败");
            } finally {
                activeConnections.remove(taskId);
                cancelFlags.remove(taskId, cancelled);
                if (conn != null) {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                    }
                }
            }
        });
    }

    @PluginMethod
    public void uploadCacheFile(PluginCall call) {
        String urlStr = call.getString("url", "").trim();
        String relPath = call.getString("relPath", "").trim();
        JSObject headersObj = call.getObject("headers");
        String taskId = call.getString("taskId", "lan-up-" + System.currentTimeMillis());
        int timeoutMs = Math.max(5000, Math.min(180000, call.getInt("timeoutMs", 60000)));
        if (urlStr.isEmpty() || relPath.isEmpty()) {
            call.reject("缺少上传地址或缓存文件");
            return;
        }

        AtomicBoolean cancelled = new AtomicBoolean(false);
        cancelFlags.put(taskId, cancelled);

        ioPool.execute(() -> {
            HttpURLConnection conn = null;
            try {
                File srcFile = resolveSafeLanTmpFile(relPath);
                if (!srcFile.isFile()) {
                    throw new IOException("待上传的临时包不存在");
                }
                long total = srcFile.length();
                URL url = new URL(urlStr);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setConnectTimeout(timeoutMs);
                conn.setReadTimeout(timeoutMs);
                conn.setFixedLengthStreamingMode(total);
                conn.setRequestProperty("Content-Type", "application/zip");
                applyHeaders(conn, headersObj);
                activeConnections.put(taskId, conn);

                long sent = 0;
                long lastEmit = 0;
                try (FileInputStream in = new FileInputStream(srcFile); OutputStream out = conn.getOutputStream()) {
                    byte[] buf = new byte[STREAM_BUF_BYTES];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        if (cancelled.get()) {
                            throw new IOException("已取消上传");
                        }
                        if (n > 0) {
                            out.write(buf, 0, n);
                            sent += n;
                            long now = System.currentTimeMillis();
                            if (now - lastEmit >= 250) {
                                lastEmit = now;
                                int pct = total > 0 ? (int) Math.min(99, (sent * 100) / total) : 50;
                                emitProgress(taskId, "uploading", sent, total, pct);
                            }
                        }
                    }
                    out.flush();
                }

                int status = conn.getResponseCode();
                InputStream respIn = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                String body = readStreamUtf8(respIn, MAX_JSON_BYTES);
                emitProgress(taskId, "done", total, total, 100);

                JSObject res = new JSObject();
                res.put("status", status);
                res.put("ok", status >= 200 && status < 300);
                res.put("body", body);
                call.resolve(res);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "局域网上传失败");
            } finally {
                activeConnections.remove(taskId);
                cancelFlags.remove(taskId, cancelled);
                if (conn != null) {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                    }
                }
            }
        });
    }

    private static void syncDir(File dir) throws Exception {
        FileDescriptor fd = Os.open(dir.getPath(), OsConstants.O_RDONLY, 0);
        try {
            Os.fsync(fd);
        } finally {
            Os.close(fd);
        }
    }

    private static void validateTargetMediaRelPath(String targetRelPath) throws IOException {
        if (targetRelPath == null || targetRelPath.isEmpty()) {
            throw new IOException("目标媒体路径不能为空");
        }
        if (targetRelPath.indexOf('\\') >= 0
                || targetRelPath.startsWith("/")
                || targetRelPath.endsWith("/")
                || targetRelPath.contains("//")) {
            throw new IOException("检测到非法目标媒体路径");
        }
        for (int i = 0; i < targetRelPath.length(); i++) {
            if (targetRelPath.charAt(i) < 32) {
                throw new IOException("目标媒体路径包含非法控制字符");
            }
        }
        String[] parts = targetRelPath.split("/");
        if (parts.length < 2) {
            throw new IOException("目标媒体路径层级不足");
        }
        for (String p : parts) {
            if (p.isEmpty() || ".".equals(p) || "..".equals(p)) {
                throw new IOException("检测到路径穿越或空路径段");
            }
        }
        String leaf = parts[parts.length - 1];
        String leafLower = leaf.toLowerCase();
        if (".ds_store".equals(leafLower)
                || "thumbs.db".equals(leafLower)
                || leafLower.endsWith(".tmp")
                || leafLower.endsWith(".part")) {
            throw new IOException("不允许写入系统或临时文件");
        }
        String top = parts[0];
        if (!"_media".equals(top)) {
            if (top.startsWith(".") || !top.matches("^[A-Za-z0-9._-]+$")) {
                throw new IOException("非法的目标资料源目录");
            }
            if ("versions".equalsIgnoreCase(parts[1])) {
                throw new IOException("不允许写入历史版本归档目录");
            }
            if ("source".equalsIgnoreCase(parts[1])) {
                if (parts.length != 3
                        || parts[2].startsWith(".")
                        || !(leafLower.endsWith(".html") || leafLower.endsWith(".htm"))) {
                    throw new IOException("不允许写入非合规 source 文件");
                }
            }
        }
    }

    /**
     * Stream-verify (size + optional SHA-256) a downloaded LAN cache file and atomically publish it
     * directly into `filesDir/content/<targetRelPath>` with zero WebView JS heap usage.
     */
    @PluginMethod
    public void commitCacheFileToLibrary(PluginCall call) {
        String cacheRelPath = call.getString("cacheRelPath", "").trim();
        String targetRelPath = call.getString("targetRelPath", "").trim();
        String expectedSha = call.getString("expectedSha256", "").trim().toLowerCase();
        long expectedSize = call.getData().has("expectedSize") ? call.getData().optLong("expectedSize", -1L) : -1L;
        if (cacheRelPath.isEmpty() || targetRelPath.isEmpty()) {
            call.reject("缺少缓存路径或目标媒体路径");
            return;
        }
        if (!expectedSha.isEmpty() && !expectedSha.matches("^[0-9a-f]{64}$")) {
            call.reject("无效的预期 SHA-256 校验值");
            return;
        }
        ioPool.execute(() -> {
            File stageTmp = null;
            try {
                validateTargetMediaRelPath(targetRelPath);
                File srcFile = resolveSafeLanTmpFile(cacheRelPath);
                if (!srcFile.isFile()) {
                    throw new IOException("待落盘的临时媒体文件不存在");
                }
                long srcLen = srcFile.length();
                if (expectedSize >= 0 && srcLen != expectedSize) {
                    throw new IOException("媒体文件大小不匹配（期望 " + expectedSize + "，实收 " + srcLen + "）");
                }

                File filesBase = getContext().getFilesDir().getCanonicalFile();
                File contentRoot = new File(filesBase, "content").getCanonicalFile();
                if (!contentRoot.exists() && !contentRoot.mkdirs()) {
                    throw new IOException("无法创建离线内容根目录");
                }
                File targetFile = LibraryFile.child(contentRoot, targetRelPath);
                if (targetFile.isDirectory()) {
                    throw new IOException("目标路径与现有目录冲突");
                }
                File parentDir = targetFile.getParentFile();
                if (parentDir == null) {
                    throw new IOException("无效的目标目录");
                }
                if (!parentDir.exists() && !parentDir.mkdirs()) {
                    throw new IOException("无法创建目标媒体目录");
                }
                if (!parentDir.isDirectory()) {
                    throw new IOException("目标上级路径不是目录");
                }

                stageTmp = new File(parentDir, ".lan-stage-" + UUID.randomUUID() + ".tmp");
                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                long copied = 0;
                try (InputStream in = new FileInputStream(srcFile); OutputStream out = new FileOutputStream(stageTmp)) {
                    byte[] buf = new byte[STREAM_BUF_BYTES];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        if (n > 0) {
                            out.write(buf, 0, n);
                            digest.update(buf, 0, n);
                            copied += n;
                        }
                    }
                    out.flush();
                    ((FileOutputStream) out).getFD().sync();
                }

                if (copied != srcLen || (expectedSize >= 0 && copied != expectedSize)) {
                    throw new IOException("媒体落盘字节数不符");
                }

                StringBuilder hex = new StringBuilder();
                for (byte b : digest.digest()) {
                    hex.append(String.format("%02x", b & 0xff));
                }
                String actualSha = hex.toString();
                if (!expectedSha.isEmpty() && !actualSha.equals(expectedSha)) {
                    throw new IOException("媒体文件 SHA-256 校验失败，可能传输损坏");
                }

                Os.rename(stageTmp.getPath(), targetFile.getPath());
                stageTmp = null;
                try {
                    syncDir(parentDir);
                } catch (Exception ignored) {
                }
                //noinspection ResultOfMethodCallIgnored
                srcFile.delete();

                JSObject res = new JSObject();
                res.put("bytes", copied);
                res.put("sha256", actualSha);
                call.resolve(res);
            } catch (Exception e) {
                if (stageTmp != null && stageTmp.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    stageTmp.delete();
                }
                call.reject(e.getMessage() != null ? e.getMessage() : "媒体文件写入失败");
            }
        });
    }

    @PluginMethod
    public void deleteCacheFile(PluginCall call) {
        String relPath = call.getString("relPath", "").trim();
        ioPool.execute(() -> {
            try {
                File f = resolveSafeLanTmpFile(relPath);
                boolean deleted = !f.exists() || f.delete();
                JSObject res = new JSObject();
                res.put("deleted", deleted);
                call.resolve(res);
            } catch (Exception e) {
                JSObject res = new JSObject();
                res.put("deleted", false);
                call.resolve(res);
            }
        });
    }

    @PluginMethod
    public void cleanupCache(PluginCall call) {
        ioPool.execute(() -> {
            cleanupLanTmpDir();
            JSObject res = new JSObject();
            res.put("cleaned", true);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void cancelTransfer(PluginCall call) {
        String taskId = call.getString("taskId", "");
        if (!taskId.isEmpty()) {
            AtomicBoolean flag = cancelFlags.get(taskId);
            if (flag != null) {
                flag.set(true);
            }
            HttpURLConnection conn = activeConnections.remove(taskId);
            if (conn != null) {
                ioPool.execute(() -> {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                    }
                });
            }
        }
        JSObject res = new JSObject();
        res.put("cancelled", true);
        call.resolve(res);
    }

    @Override
    protected void handleOnDestroy() {
        for (AtomicBoolean flag : cancelFlags.values()) {
            flag.set(true);
        }
        for (HttpURLConnection conn : activeConnections.values()) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
            }
        }
        cancelFlags.clear();
        activeConnections.clear();
        cleanupLanTmpDir();
        ioPool.shutdownNow();
        super.handleOnDestroy();
    }
}
