package com.lfzcoder.learninglibrary;

import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.StatFs;

import androidx.annotation.OptIn;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.transformer.Composition;
import androidx.media3.transformer.DefaultDecoderFactory;
import androidx.media3.transformer.ExoPlayerAssetLoader;
import androidx.media3.transformer.ExportException;
import androidx.media3.transformer.ExportResult;
import androidx.media3.transformer.ProgressHolder;
import androidx.media3.transformer.Transformer;

import java.io.File;
import java.io.IOException;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Jetpack Media3 Transformer exporter for public non-encrypted DASH (.mpd) and complex HLS (.m3u8) streams.
 * - Zero external native binaries (no ffmpeg).
 * - Supports custom Referer / User-Agent / Cookie headers via DefaultHttpDataSource.Factory.
 * - Enforces free-space preflight, private staging in cacheDir/import_tmp, and atomic commit via MediaMuxerHelper.
 */
public final class Media3ExportHelper {
    private static final long MIN_FREE_BYTES = 64L * 1024L * 1024L; // 64 MB safety threshold
    private static final long PROGRESS_POLL_MS = 400L;

    private Media3ExportHelper() {}

    public interface ExportProgressCallback {
        void onProgress(int percent);
    }

    /**
     * Check that both staging and destination filesystems have enough free space before exporting.
     */
    public static void ensureSufficientDiskSpace(File stagingDir, File destFile) throws IOException {
        checkDirFreeSpace(stagingDir, "缓存目录");
        File destParent = destFile != null ? destFile.getParentFile() : null;
        if (destParent != null) {
            if (!destParent.exists()) {
                //noinspection ResultOfMethodCallIgnored
                destParent.mkdirs();
            }
            checkDirFreeSpace(destParent, "本地存储目录");
        }
    }

    private static void checkDirFreeSpace(File dir, String label) throws IOException {
        if (dir == null) return;
        File target = dir.exists() ? dir : dir.getParentFile();
        if (target == null || !target.exists()) return;
        try {
            StatFs stat = new StatFs(target.getAbsolutePath());
            long avail = stat.getAvailableBytes();
            if (avail > 0 && avail < MIN_FREE_BYTES) {
                long mb = avail / (1024L * 1024L);
                throw new IOException(label + "可用空间不足（仅剩 " + mb + " MB），请清理空间后重试");
            }
        } catch (IOException e) {
            throw e;
        } catch (Exception ignored) {
            // StatFs unavailable in unit-test mocks; ignore
        }
    }

    /**
     * Export a public non-encrypted HLS (.m3u8) or DASH (.mpd) stream into a standard local .mp4 file.
     * Blocks the calling background thread until completion, error, or cancellation.
     */
    @OptIn(markerClass = UnstableApi.class)
    public static long exportToMp4(
        Context context,
        String streamUrl,
        String mimeType,
        Map<String, String> headers,
        String userAgent,
        File stagedOutputFile,
        File finalDestFile,
        AtomicBoolean cancelled,
        ExportProgressCallback progressCallback
    ) throws IOException {
        if (cancelled != null && cancelled.get()) {
            throw new MediaMuxerHelper.CancelledException();
        }
        File stagingDir = stagedOutputFile.getParentFile();
        if (stagingDir != null && !stagingDir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            stagingDir.mkdirs();
        }
        ensureSufficientDiskSpace(stagingDir, finalDestFile);
        if (stagedOutputFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            stagedOutputFile.delete();
        }

        Handler mainHandler = new Handler(Looper.getMainLooper());
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<Throwable> errorRef = new AtomicReference<>();
        AtomicReference<Transformer> transformerRef = new AtomicReference<>();
        AtomicBoolean completed = new AtomicBoolean(false);

        DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(20_000)
            .setReadTimeoutMs(30_000);
        if (userAgent != null && !userAgent.isEmpty()) {
            httpFactory.setUserAgent(userAgent);
        }
        if (headers != null && !headers.isEmpty()) {
            Map<String, String> cleanHeaders = new HashMap<>();
            for (Map.Entry<String, String> e : headers.entrySet()) {
                if (e.getKey() != null && e.getValue() != null && !e.getValue().isEmpty()) {
                    cleanHeaders.put(e.getKey(), e.getValue());
                }
            }
            if (!cleanHeaders.isEmpty()) {
                httpFactory.setDefaultRequestProperties(cleanHeaders);
            }
        }

        MediaItem.Builder itemBuilder = new MediaItem.Builder().setUri(Uri.parse(streamUrl));
        if (mimeType != null && !mimeType.isEmpty()) {
            itemBuilder.setMimeType(mimeType);
        } else if (streamUrl.toLowerCase().contains(".mpd")) {
            itemBuilder.setMimeType(MimeTypes.APPLICATION_MPD);
        } else if (streamUrl.toLowerCase().contains(".m3u8")) {
            itemBuilder.setMimeType(MimeTypes.APPLICATION_M3U8);
        }
        MediaItem mediaItem = itemBuilder.build();

        final Runnable[] pollHolder = new Runnable[1];

        mainHandler.post(() -> {
            if (cancelled != null && cancelled.get()) {
                errorRef.set(new MediaMuxerHelper.CancelledException());
                completed.set(true);
                latch.countDown();
                return;
            }
            try {
                DefaultMediaSourceFactory mediaSourceFactory = new DefaultMediaSourceFactory(context)
                    .setDataSourceFactory(httpFactory);
                DefaultDecoderFactory decoderFactory = new DefaultDecoderFactory.Builder(context).build();
                ExoPlayerAssetLoader.Factory assetLoaderFactory = new ExoPlayerAssetLoader.Factory(
                    context,
                    decoderFactory,
                    androidx.media3.common.util.Clock.DEFAULT,
                    mediaSourceFactory
                );
                Transformer transformer = new Transformer.Builder(context)
                    .setAssetLoaderFactory(assetLoaderFactory)
                    // Avoid native MPEG4Writer aborts on Annex B HLS samples (Android 14).
                    .setMuxerFactory(new androidx.media3.transformer.InAppMuxer.Factory.Builder().build())
                    .addListener(new Transformer.Listener() {
                        @Override
                        public void onCompleted(Composition composition, ExportResult exportResult) {
                            completed.set(true);
                            if (pollHolder[0] != null) {
                                mainHandler.removeCallbacks(pollHolder[0]);
                            }
                            latch.countDown();
                        }

                        @Override
                        public void onError(Composition composition, ExportResult exportResult, ExportException exportException) {
                            completed.set(true);
                            if (pollHolder[0] != null) {
                                mainHandler.removeCallbacks(pollHolder[0]);
                            }
                            errorRef.set(exportException);
                            latch.countDown();
                        }
                    })
                    .build();
                transformerRef.set(transformer);

                ProgressHolder progressHolder = new ProgressHolder();
                pollHolder[0] = new Runnable() {
                    @Override
                    public void run() {
                        if (completed.get()) return;
                        if (cancelled != null && cancelled.get()) {
                            try {
                                transformer.cancel();
                            } catch (Exception ignored) {
                            }
                            completed.set(true);
                            errorRef.set(new MediaMuxerHelper.CancelledException());
                            latch.countDown();
                            return;
                        }
                        try {
                            int state = transformer.getProgress(progressHolder);
                            if (state == Transformer.PROGRESS_STATE_AVAILABLE && progressCallback != null) {
                                int pct = Math.max(5, Math.min(95, progressHolder.progress));
                                progressCallback.onProgress(pct);
                            }
                        } catch (Exception ignored) {
                        }
                        mainHandler.postDelayed(this, PROGRESS_POLL_MS);
                    }
                };

                transformer.start(mediaItem, stagedOutputFile.getAbsolutePath());
                mainHandler.postDelayed(pollHolder[0], PROGRESS_POLL_MS);
            } catch (Throwable t) {
                completed.set(true);
                errorRef.set(t);
                latch.countDown();
            }
        });

        try {
            latch.await();
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            mainHandler.post(() -> {
                Transformer t = transformerRef.get();
                if (t != null) {
                    try { t.cancel(); } catch (Exception ignored) {}
                }
            });
            if (stagedOutputFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                stagedOutputFile.delete();
            }
            throw new MediaMuxerHelper.CancelledException();
        }

        if (cancelled != null && cancelled.get()) {
            if (stagedOutputFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                stagedOutputFile.delete();
            }
            throw new MediaMuxerHelper.CancelledException();
        }

        Throwable err = errorRef.get();
        if (err != null) {
            if (stagedOutputFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                stagedOutputFile.delete();
            }
            if (err instanceof MediaMuxerHelper.CancelledException) {
                throw (MediaMuxerHelper.CancelledException) err;
            }
            throw new IOException("Media3 离线封装失败: " + (err.getMessage() != null ? err.getMessage() : err.getClass().getSimpleName()), err);
        }

        if (!stagedOutputFile.isFile() || stagedOutputFile.length() == 0) {
            throw new IOException("Media3 导出文件为空");
        }

        MediaMuxerHelper.copyOrMoveAtomically(stagedOutputFile, finalDestFile, cancelled);
        return finalDestFile.length();
    }
}
