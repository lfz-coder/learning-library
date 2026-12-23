package com.lfzcoder.learninglibrary;

import android.system.Os;
import android.system.OsConstants;
import com.getcapacitor.*;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.*;

@CapacitorPlugin(name = "LibraryFiles")
public class LibraryFilesPlugin extends Plugin {
    private static void syncDir(File dir) throws Exception {
        FileDescriptor fd = Os.open(dir.getPath(), OsConstants.O_RDONLY, 0);
        try { Os.fsync(fd); } finally { Os.close(fd); }
    }

    @PluginMethod
    public void applyFile(PluginCall call) {
        getBridge().execute(() -> {
            try {
                File base = getContext().getFilesDir().getCanonicalFile();
                File stage = LibraryFile.child(new File(base, "incoming"), call.getString("id"));
                File target = LibraryFile.child(new File(base, "content"), call.getString("path"));
                long size = call.getData().getLong("size");
                String expected = call.getString("checksum");
                JSObject result = new JSObject();
                if (expected == null) {
                    try (RandomAccessFile f = new RandomAccessFile(stage, "rw")) { f.getFD().sync(); }
                    syncDir(stage.getParentFile());
                    syncDir(base);
                    result.put("checksum", LibraryFile.verify(stage, size, null));
                    if (base.getUsableSpace() < 256 * 1024L)
                        throw new IOException("空间不足，请释放其他文件占用的空间，保留应用数据后重试");
                    if (target.isDirectory()) throw new IOException("文件与目录冲突");
                    File ancestor = target.getParentFile();
                    while (!ancestor.exists()) ancestor = ancestor.getParentFile();
                    if (!ancestor.isDirectory()) throw new IOException("目录与文件冲突");
                } else {
                    File parent = target.getParentFile();
                    if (!parent.isDirectory() && base.getUsableSpace() < 65536L)
                        throw new IOException("恢复空间不足，请保留应用数据，释放其他空间后重启");
                    if (!parent.isDirectory() && !parent.mkdirs()) throw new IOException("无法创建资料目录");
                    if (stage.exists()) {
                        LibraryFile.verify(stage, size, expected);
                        Os.rename(stage.getPath(), target.getPath());
                    } else {
                        LibraryFile.verify(target, size, expected);
                    }
                    for (File dir = parent; !dir.equals(base); dir = dir.getParentFile()) syncDir(dir);
                    syncDir(base);
                    syncDir(stage.getParentFile());
                }
                call.resolve(result);
            } catch (Exception error) { call.reject("资料文件写入或校验失败 " + error.getClass().getSimpleName() + " " + error.getMessage(), error); }
        });
    }
}
