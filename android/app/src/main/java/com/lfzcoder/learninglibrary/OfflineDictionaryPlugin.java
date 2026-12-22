package com.lfzcoder.learninglibrary;

import android.app.Activity;
import android.content.Intent;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.net.Uri;
import android.util.Base64;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * On-demand offline ECDICT SQLite dictionary manager for Android.
 * - Streams user-picked ecdict.db via SAF into app private storage (zero JS heap overhead for 144 MB+).
 * - Validates SQLite stardict schema before committing atomically.
 * - Mounts read-only SQLiteDatabase for <1ms offline word lookups.
 * - Cleanly closes and deletes local copy on remove().
 */
@CapacitorPlugin(name = "OfflineDictionary")
public class OfflineDictionaryPlugin extends Plugin {
    private static final String DICT_DIR = "dictionary";
    private static final String DICT_FILE = "ecdict.db";
    private static final String DICT_TEMP = "ecdict.db.tmp";

    private final Object dbLock = new Object();
    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean downloadCancelled = new AtomicBoolean(false);
    private volatile HttpURLConnection activeDownloadConn = null;
    private SQLiteDatabase readOnlyDb = null;
    private long cachedEntries = -1;
    private Set<String> cachedColumns = null;

    private File getDictDir() {
        File dir = new File(getContext().getFilesDir(), DICT_DIR);
        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        return dir;
    }

    private File getDictFile() {
        return new File(getDictDir(), DICT_FILE);
    }

    private void closeDbLocked() {
        if (readOnlyDb != null) {
            try {
                readOnlyDb.close();
            } catch (Exception ignored) {
            }
            readOnlyDb = null;
        }
        cachedEntries = -1;
        cachedColumns = null;
    }

    private void cleanupStrayJournalFiles(File dir) {
        for (String extra : new String[]{DICT_FILE + "-journal", DICT_FILE + "-wal", DICT_FILE + "-shm"}) {
            File f = new File(dir, extra);
            if (f.exists()) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    private Set<String> readStardictColumns(SQLiteDatabase db) {
        Set<String> cols = new HashSet<>();
        try (Cursor c = db.rawQuery("PRAGMA table_info(stardict)", null)) {
            int nameIdx = c.getColumnIndex("name");
            while (c.moveToNext()) {
                if (nameIdx >= 0) {
                    cols.add(c.getString(nameIdx).toLowerCase());
                }
            }
        }
        return cols;
    }

    private SQLiteDatabase ensureOpenLocked() {
        if (readOnlyDb != null && readOnlyDb.isOpen()) {
            return readOnlyDb;
        }
        File file = getDictFile();
        if (!file.isFile() || file.length() < 4096) {
            return null;
        }
        try {
            readOnlyDb = SQLiteDatabase.openDatabase(
                file.getAbsolutePath(),
                null,
                SQLiteDatabase.OPEN_READONLY | SQLiteDatabase.NO_LOCALIZED_COLLATORS
            );
            return readOnlyDb;
        } catch (Exception e) {
            readOnlyDb = null;
            return null;
        }
    }

    private long validateStardictFile(File file) throws Exception {
        if (!file.isFile() || file.length() < 1024) {
            throw new IllegalArgumentException("所选文件不是有效的 SQLite 词典数据库");
        }
        // Check SQLite magic header ("SQLite format 3\0")
        byte[] header = new byte[16];
        try (FileInputStream fis = new FileInputStream(file)) {
            if (fis.read(header) < 16) {
                throw new IllegalArgumentException("文件过小，不是有效的 SQLite 数据库");
            }
        }
        String magic = new String(header, 0, 15, java.nio.charset.StandardCharsets.US_ASCII);
        if (!"SQLite format 3".equals(magic)) {
            throw new IllegalArgumentException("文件头无效，请选择标准的 ecdict.db SQLite 词典文件");
        }

        SQLiteDatabase testDb = null;
        try {
            testDb = SQLiteDatabase.openDatabase(
                file.getAbsolutePath(),
                null,
                SQLiteDatabase.OPEN_READONLY | SQLiteDatabase.NO_LOCALIZED_COLLATORS
            );
            Set<String> cols = readStardictColumns(testDb);
            if (!cols.contains("word") || !cols.contains("translation")) {
                throw new IllegalArgumentException("词典表结构不兼容：缺少 stardict 表或 word / translation 字段");
            }
            long count = 0;
            try (Cursor c = testDb.rawQuery("SELECT COUNT(*) FROM stardict", null)) {
                if (c.moveToFirst()) {
                    count = c.getLong(0);
                }
            }
            if (count <= 0) {
                throw new IllegalArgumentException("词典数据库为空，未包含任何词条");
            }
            // Probe one actual row to catch truncated/corrupted SQLite B-tree pages early.
            try (Cursor c = testDb.rawQuery("SELECT word, translation FROM stardict LIMIT 1", null)) {
                if (!c.moveToFirst()) {
                    throw new IllegalArgumentException("词典数据页无法读取，文件可能已损坏");
                }
            }
            return count;
        } finally {
            if (testDb != null) {
                try {
                    testDb.close();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private JSObject buildStatusLocked() {
        JSObject res = new JSObject();
        File file = getDictFile();
        SQLiteDatabase db = ensureOpenLocked();
        if (db == null || !file.isFile()) {
            res.put("available", false);
            res.put("entries", 0);
            res.put("sizeBytes", 0);
            res.put("fileName", "");
            return res;
        }
        if (cachedEntries < 0) {
            try (Cursor c = db.rawQuery("SELECT COUNT(*) FROM stardict", null)) {
                cachedEntries = c.moveToFirst() ? c.getLong(0) : 0;
            } catch (Exception e) {
                cachedEntries = 0;
            }
        }
        res.put("available", true);
        res.put("entries", cachedEntries);
        res.put("sizeBytes", file.length());
        res.put("fileName", file.getName());
        return res;
    }

    private JSObject commitTempFile(File tempFile) throws Exception {
        long count = validateStardictFile(tempFile);
        synchronized (dbLock) {
            closeDbLocked();
            File dir = getDictDir();
            cleanupStrayJournalFiles(dir);
            File target = getDictFile();
            File backup = new File(dir, DICT_FILE + ".bak");
            if (backup.exists()) {
                //noinspection ResultOfMethodCallIgnored
                backup.delete();
            }
            boolean backedUp = false;
            if (target.exists()) {
                if (!target.renameTo(backup)) {
                    throw new IllegalStateException("无法替换旧的词典文件");
                }
                backedUp = true;
            }
            if (!tempFile.renameTo(target)) {
                if (backedUp) {
                    //noinspection ResultOfMethodCallIgnored
                    backup.renameTo(target);
                }
                throw new IllegalStateException("保存离线词典文件失败");
            }
            if (backedUp && backup.exists()) {
                //noinspection ResultOfMethodCallIgnored
                backup.delete();
            }
            cachedEntries = count;
            ensureOpenLocked();
            return buildStatusLocked();
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
        ioExecutor.execute(() -> {
            synchronized (dbLock) {
                call.resolve(buildStatusLocked());
            }
        });
    }

    @PluginMethod
    public void queryWord(PluginCall call) {
        String word = call.getString("word", "").trim();
        if (word.isEmpty()) {
            JSObject empty = new JSObject();
            empty.put("rows", new JSArray());
            call.resolve(empty);
            return;
        }
        ioExecutor.execute(() -> {
            synchronized (dbLock) {
                JSObject result = new JSObject();
                JSArray rows = new JSArray();
                SQLiteDatabase db = ensureOpenLocked();
                if (db != null) {
                    if (cachedColumns == null) {
                        cachedColumns = readStardictColumns(db);
                    }
                    String sql = "SELECT word, "
                        + (cachedColumns.contains("phonetic") ? "phonetic" : "''") + ", "
                        + (cachedColumns.contains("definition") ? "definition" : "''") + ", "
                        + "translation, "
                        + (cachedColumns.contains("pos") ? "pos" : "''") + ", "
                        + (cachedColumns.contains("collins") ? "collins" : "0") + ", "
                        + (cachedColumns.contains("oxford") ? "oxford" : "0") + ", "
                        + (cachedColumns.contains("tag") ? "tag" : "''") + ", "
                        + (cachedColumns.contains("bnc") ? "bnc" : "0") + ", "
                        + (cachedColumns.contains("frq") ? "frq" : "0") + ", "
                        + (cachedColumns.contains("exchange") ? "exchange" : "''")
                        + " FROM stardict WHERE word = ? COLLATE NOCASE LIMIT 4";
                    try (Cursor c = db.rawQuery(sql, new String[]{word})) {
                        while (c.moveToNext()) {
                            JSObject row = new JSObject();
                            row.put("word", c.getString(0));
                            row.put("phonetic", c.isNull(1) ? "" : c.getString(1));
                            row.put("definition", c.isNull(2) ? "" : c.getString(2));
                            row.put("translation", c.isNull(3) ? "" : c.getString(3));
                            row.put("pos", c.isNull(4) ? "" : c.getString(4));
                            row.put("collins", c.isNull(5) ? 0 : c.getInt(5));
                            row.put("oxford", c.isNull(6) ? 0 : c.getInt(6));
                            row.put("tag", c.isNull(7) ? "" : c.getString(7));
                            row.put("bnc", c.isNull(8) ? 0 : c.getInt(8));
                            row.put("frq", c.isNull(9) ? 0 : c.getInt(9));
                            row.put("exchange", c.isNull(10) ? "" : c.getString(10));
                            rows.put(row);
                        }
                    } catch (Exception ignored) {
                    }
                }
                result.put("rows", rows);
                call.resolve(result);
            }
        });
    }

    @PluginMethod
    public void pickAndInstall(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        startActivityForResult(call, intent, "handlePickResult");
    }

    @ActivityCallback
    private void handlePickResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("已取消选择词典文件", "CANCELLED");
            return;
        }
        Uri uri = result.getData().getData();
        if (uri == null) {
            call.reject("未获取到所选文件");
            return;
        }
        ioExecutor.execute(() -> {
            File temp = new File(getDictDir(), DICT_TEMP);
            try {
                try (InputStream in = getContext().getContentResolver().openInputStream(uri);
                     FileOutputStream out = new FileOutputStream(temp)) {
                    if (in == null) {
                        throw new IllegalStateException("无法读取所选词典文件");
                    }
                    byte[] buf = new byte[64 * 1024];
                    int len;
                    while ((len = in.read(buf)) != -1) {
                        out.write(buf, 0, len);
                    }
                    out.flush();
                }
                JSObject status = commitTempFile(temp);
                call.resolve(status);
            } catch (Exception e) {
                if (temp.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    temp.delete();
                }
                call.reject(e.getMessage() != null ? e.getMessage() : "导入离线词典失败");
            }
        });
    }

    @PluginMethod
    public void installFromBase64(PluginCall call) {
        String b64 = call.getString("base64", "");
        if (b64.isEmpty()) {
            call.reject("词典文件内容为空");
            return;
        }
        ioExecutor.execute(() -> {
            File temp = new File(getDictDir(), DICT_TEMP);
            try {
                byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
                try (FileOutputStream out = new FileOutputStream(temp)) {
                    out.write(bytes);
                    out.flush();
                }
                JSObject status = commitTempFile(temp);
                call.resolve(status);
            } catch (Exception e) {
                if (temp.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    temp.delete();
                }
                call.reject(e.getMessage() != null ? e.getMessage() : "导入离线词典失败");
            }
        });
    }

    @PluginMethod
    public void installFromPath(PluginCall call) {
        String rawPath = call.getString("path", "").trim();
        if (rawPath.isEmpty()) {
            call.reject("请提供有效的词典文件路径");
            return;
        }
        ioExecutor.execute(() -> {
            File src = new File(rawPath);
            if (!src.isFile()) {
                call.reject("词典文件不存在：" + rawPath);
                return;
            }
            File temp = new File(getDictDir(), DICT_TEMP);
            try {
                try (InputStream in = new FileInputStream(src);
                     FileOutputStream out = new FileOutputStream(temp)) {
                    byte[] buf = new byte[64 * 1024];
                    int len;
                    while ((len = in.read(buf)) != -1) {
                        out.write(buf, 0, len);
                    }
                    out.flush();
                }
                JSObject status = commitTempFile(temp);
                call.resolve(status);
            } catch (Exception e) {
                if (temp.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    temp.delete();
                }
                call.reject(e.getMessage() != null ? e.getMessage() : "导入离线词典失败");
            }
        });
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String urlStr = call.getString("url", "").trim();
        JSObject headersObj = call.getObject("headers");
        String taskId = call.getString("taskId", "dict-" + System.currentTimeMillis());
        if (urlStr.isEmpty()) {
            call.reject("缺少词典下载地址");
            return;
        }
        downloadCancelled.set(false);
        ioExecutor.execute(() -> {
            File temp = new File(getDictDir(), DICT_TEMP);
            HttpURLConnection conn = null;
            try {
                if (temp.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    temp.delete();
                }
                URL url = new URL(urlStr);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(60000);
                if (headersObj != null) {
                    Iterator<String> keys = headersObj.keys();
                    while (keys.hasNext()) {
                        String k = keys.next();
                        String v = headersObj.getString(k);
                        if (k != null && v != null) {
                            conn.setRequestProperty(k, v);
                        }
                    }
                }
                activeDownloadConn = conn;
                int status = conn.getResponseCode();
                if (status < 200 || status >= 300) {
                    throw new IOException("下载离线词典失败 (HTTP " + status + ")");
                }
                long total = conn.getContentLengthLong();
                long loaded = 0;
                long lastEmit = 0;
                try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(temp)) {
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        if (downloadCancelled.get()) {
                            throw new IOException("已取消同步离线词典");
                        }
                        if (n > 0) {
                            out.write(buf, 0, n);
                            loaded += n;
                            long now = System.currentTimeMillis();
                            if (now - lastEmit >= 300) {
                                lastEmit = now;
                                int pct = total > 0 ? (int) Math.min(99, (loaded * 100) / total) : 15;
                                JSObject ev = new JSObject();
                                ev.put("taskId", taskId);
                                ev.put("loadedBytes", loaded);
                                ev.put("totalBytes", total);
                                ev.put("percent", pct);
                                notifyListeners("dictionaryDownloadProgress", ev);
                            }
                        }
                    }
                    out.flush();
                }
                JSObject st = commitTempFile(temp);
                JSObject doneEv = new JSObject();
                doneEv.put("taskId", taskId);
                doneEv.put("loadedBytes", loaded);
                doneEv.put("totalBytes", total > 0 ? total : loaded);
                doneEv.put("percent", 100);
                notifyListeners("dictionaryDownloadProgress", doneEv);
                call.resolve(st);
            } catch (Exception e) {
                if (temp.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    temp.delete();
                }
                call.reject(e.getMessage() != null ? e.getMessage() : "同步离线词典失败");
            } finally {
                activeDownloadConn = null;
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
        downloadCancelled.set(true);
        HttpURLConnection conn = activeDownloadConn;
        if (conn != null) {
            new Thread(() -> {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {
                }
            }, "dict-cancel").start();
        }
        JSObject res = new JSObject();
        res.put("cancelled", true);
        call.resolve(res);
    }

    @PluginMethod
    public void remove(PluginCall call) {
        ioExecutor.execute(() -> {
            synchronized (dbLock) {
                closeDbLocked();
                File file = getDictFile();
                long size = file.isFile() ? file.length() : 0;
                boolean removed = !file.exists() || file.delete();
                // Clean any stray journal/wal/tmp/bak files
                for (String extra : new String[]{DICT_TEMP, DICT_FILE + ".bak", DICT_FILE + "-journal", DICT_FILE + "-wal", DICT_FILE + "-shm"}) {
                    File f = new File(getDictDir(), extra);
                    if (f.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                    }
                }
                JSObject res = new JSObject();
                res.put("removed", removed);
                res.put("freedBytes", removed ? size : 0);
                call.resolve(res);
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        downloadCancelled.set(true);
        HttpURLConnection conn = activeDownloadConn;
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
            }
        }
        synchronized (dbLock) {
            closeDbLocked();
        }
        ioExecutor.shutdownNow();
        super.handleOnDestroy();
    }
}
