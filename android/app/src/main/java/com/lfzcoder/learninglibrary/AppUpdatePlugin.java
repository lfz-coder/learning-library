package com.lfzcoder.learninglibrary;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;

import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Iterator;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Android in-app update checker, streaming APK downloader, and FileProvider system installer bridge.
 * - Cleans up stale cacheDir/updates/ APKs automatically on app launch and on error/cancel.
 * - Streams APK to cacheDir/updates/update.apk with 64 KB buffer (zero JS heap overhead).
 * - Validates APK ZIP magic header and optional SHA-256 before launching Android package installer.
 */
@CapacitorPlugin(name = "AppUpdate")
public class AppUpdatePlugin extends Plugin {
    private static final String UPDATES_DIR = "updates";
    private static final String UPDATE_APK_NAME = "update.apk";
    private static final int STREAM_BUF_BYTES = 64 * 1024;
    private static final int MAX_JSON_BYTES = 2 * 1024 * 1024;
    private static final long MAX_APK_BYTES = 256L * 1024 * 1024;

    private final ExecutorService ioPool = Executors.newFixedThreadPool(2);
    private final ConcurrentHashMap<String, AtomicBoolean> cancelFlags = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, HttpURLConnection> activeConnections = new ConcurrentHashMap<>();

    @Override
    public void load() {
        super.load();
        ioPool.execute(this::cleanupUpdatesDir);
    }

    private File getUpdatesDir() {
        File dir = new File(getContext().getCacheDir(), UPDATES_DIR);
        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        return dir;
    }

    private long cleanupUpdatesDir() {
        long freed = 0;
        try {
            File dir = new File(getContext().getCacheDir(), UPDATES_DIR);
            if (!dir.isDirectory()) return 0;
            File[] files = dir.listFiles();
            if (files == null) return 0;
            for (File f : files) {
                if (f.isFile()) {
                    long len = f.length();
                    if (f.delete()) {
                        freed += len;
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return freed;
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

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

    private HttpURLConnection openWithRedirects(
        String startUrl,
        JSObject headersObj,
        int timeoutMs,
        String taskId,
        AtomicBoolean cancelled
    ) throws IOException {
        String current = startUrl;
        for (int hop = 0; hop < 6; hop++) {
            if (cancelled != null && cancelled.get()) {
                throw new IOException("已取消下载");
            }
            URL url = new URL(current);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setRequestProperty("User-Agent", "LearningLibrary-Android");
            // Only forward auth/pair headers to the initial origin (never leak tokens to redirect CDNs).
            if (hop == 0) {
                applyHeaders(conn, headersObj);
            }
            if (taskId != null && !taskId.isEmpty()) {
                activeConnections.put(taskId, conn);
            }
            int status = conn.getResponseCode();
            if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) {
                    throw new IOException("重定向缺少 Location 头");
                }
                current = new URL(url, loc).toString();
                continue;
            }
            return conn;
        }
        throw new IOException("重定向次数过多");
    }

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        try {
            Context ctx = getContext();
            PackageManager pm = ctx.getPackageManager();
            String pkg = ctx.getPackageName();
            PackageInfo info = pm.getPackageInfo(pkg, 0);
            long versionCode = PackageInfoCompat.getLongVersionCode(info);
            String versionName = info.versionName != null ? info.versionName : "0.0.0";
            boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                || pm.canRequestPackageInstalls();

            JSObject res = new JSObject();
            res.put("applicationId", pkg);
            res.put("versionName", versionName);
            res.put("versionCode", versionCode);
            res.put("canRequestPackageInstalls", canInstall);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("读取应用版本信息失败: " + e.getMessage());
        }
    }

    @PluginMethod
    public void requestJson(PluginCall call) {
        String urlStr = call.getString("url", "").trim();
        JSObject headersObj = call.getObject("headers");
        int timeoutMs = Math.max(3000, Math.min(30000, call.getInt("timeoutMs", 12000)));
        if (urlStr.isEmpty()) {
            call.reject("缺少检查更新地址");
            return;
        }
        ioPool.execute(() -> {
            HttpURLConnection conn = null;
            try {
                conn = openWithRedirects(urlStr, headersObj, timeoutMs, null, null);
                int status = conn.getResponseCode();
                InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                if (in != null) {
                    try (InputStream is = in) {
                        byte[] buf = new byte[16 * 1024];
                        int total = 0;
                        int n;
                        while ((n = is.read(buf)) >= 0) {
                            if (n > 0) {
                                total += n;
                                if (total > MAX_JSON_BYTES) {
                                    throw new IOException("更新接口响应过大");
                                }
                                baos.write(buf, 0, n);
                            }
                        }
                    }
                }
                String body = new String(baos.toByteArray(), StandardCharsets.UTF_8);
                JSObject res = new JSObject();
                res.put("status", status);
                res.put("ok", status >= 200 && status < 300);
                res.put("body", body);
                call.resolve(res);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "检查更新请求失败");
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
    public void downloadAndInstallApk(PluginCall call) {
        String urlStr = call.getString("url", "").trim();
        JSObject headersObj = call.getObject("headers");
        String expectedSha256 = call.getString("expectedSha256", "").trim().toLowerCase();
        String taskId = call.getString("taskId", "apk-" + System.currentTimeMillis());
        boolean launchInstall = Boolean.TRUE.equals(call.getBoolean("install", true));

        if (urlStr.isEmpty()) {
            call.reject("缺少 APK 下载地址");
            return;
        }

        AtomicBoolean cancelled = new AtomicBoolean(false);
        cancelFlags.put(taskId, cancelled);

        ioPool.execute(() -> {
            HttpURLConnection conn = null;
            File partFile = null;
            File apkFile = null;
            boolean succeeded = false;
            try {
                cleanupUpdatesDir();
                File dir = getUpdatesDir();
                apkFile = new File(dir, UPDATE_APK_NAME);
                partFile = new File(dir, UPDATE_APK_NAME + ".part");

                conn = openWithRedirects(urlStr, headersObj, 30000, taskId, cancelled);
                int status = conn.getResponseCode();
                if (status < 200 || status >= 300) {
                    throw new IOException("下载安装包失败 (HTTP " + status + ")");
                }
                long total = conn.getContentLengthLong();
                if (total > MAX_APK_BYTES) {
                    throw new IOException("安装包体积超过安全上限");
                }

                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                long loaded = 0;
                long lastEmit = 0;
                byte[] magic = new byte[4];
                int magicRead = 0;

                try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(partFile)) {
                    byte[] buf = new byte[STREAM_BUF_BYTES];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        if (cancelled.get()) {
                            throw new IOException("已取消下载更新");
                        }
                        if (n > 0) {
                            if (magicRead < 4) {
                                int copy = Math.min(4 - magicRead, n);
                                System.arraycopy(buf, 0, magic, magicRead, copy);
                                magicRead += copy;
                            }
                            loaded += n;
                            if (loaded > MAX_APK_BYTES) {
                                throw new IOException("安装包体积超过安全上限");
                            }
                            out.write(buf, 0, n);
                            digest.update(buf, 0, n);
                            long now = System.currentTimeMillis();
                            if (now - lastEmit >= 250) {
                                lastEmit = now;
                                int pct = total > 0 ? (int) Math.min(99, (loaded * 100) / total) : 15;
                                emitProgress(taskId, loaded, total, pct);
                            }
                        }
                    }
                    out.flush();
                }

                if (loaded < 1024 || magicRead < 4
                    || magic[0] != 'P' || magic[1] != 'K' || magic[2] != 0x03 || magic[3] != 0x04) {
                    throw new IOException("下载的文件不是有效的 APK 安装包");
                }

                String actualSha256 = toHex(digest.digest());
                if (!expectedSha256.isEmpty() && !expectedSha256.equalsIgnoreCase(actualSha256)) {
                    throw new IOException("安装包 SHA-256 校验失败，已自动清理");
                }

                if (apkFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    apkFile.delete();
                }
                if (!partFile.renameTo(apkFile)) {
                    throw new IOException("保存安装包缓存失败");
                }
                partFile = null;
                emitProgress(taskId, loaded, total > 0 ? total : loaded, 100);

                boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                    || getContext().getPackageManager().canRequestPackageInstalls();
                boolean launched = false;
                if (launchInstall) {
                    Context ctx = getContext();
                    Uri uri = FileProvider.getUriForFile(
                        ctx,
                        ctx.getPackageName() + ".fileprovider",
                        apkFile
                    );
                    Intent installIntent = new Intent(Intent.ACTION_VIEW);
                    installIntent.setDataAndType(uri, "application/vnd.android.package-archive");
                    installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    ctx.startActivity(installIntent);
                    launched = true;
                }
                succeeded = true;

                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("sizeBytes", loaded);
                res.put("sha256", actualSha256);
                res.put("installedIntentLaunched", launched);
                res.put("canRequestPackageInstalls", canInstall);
                call.resolve(res);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "下载并安装更新失败");
            } finally {
                if (partFile != null && partFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                }
                if (!succeeded && apkFile != null && apkFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    apkFile.delete();
                }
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
    public void cancelDownload(PluginCall call) {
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

    @PluginMethod
    public void cleanupUpdateCache(PluginCall call) {
        ioPool.execute(() -> {
            long freed = cleanupUpdatesDir();
            JSObject res = new JSObject();
            res.put("freedBytes", freed);
            call.resolve(res);
        });
    }

    private void emitProgress(String taskId, long loaded, long total, int percent) {
        JSObject ev = new JSObject();
        ev.put("taskId", taskId);
        ev.put("loadedBytes", loaded);
        ev.put("totalBytes", total);
        ev.put("percent", percent);
        notifyListeners("updateDownloadProgress", ev);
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
        ioPool.shutdownNow();
        super.handleOnDestroy();
    }
}
