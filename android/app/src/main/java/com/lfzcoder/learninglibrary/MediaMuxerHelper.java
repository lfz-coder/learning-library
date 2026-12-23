package com.lfzcoder.learninglibrary;

import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMuxer;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Pure Android native MediaExtractor + MediaMuxer lossless remuxer for DASH streams.
 * - Zero external binaries (no ffmpeg).
 * - Streams samples directly from disk to disk with bounded ByteBuffer.
 * - Strictly releases MediaExtractor / MediaMuxer in finally and removes partial output on error/cancel.
 */
public final class MediaMuxerHelper {
    private static final int DEFAULT_BUFFER_SIZE = 1024 * 1024; // 1 MB
    private static final int MAX_BUFFER_SIZE = 4 * 1024 * 1024; // 4 MB

    private MediaMuxerHelper() {}

    public static final class CancelledException extends IOException {
        public CancelledException() {
            super("导入已取消");
        }
    }

    /**
     * Remux separate DASH video (.m4s) and audio (.m4s) files losslessly into a standard .mp4 file.
     * If audioFile is null or does not exist, falls back to single-track copy/move.
     */
    public static void muxAudioVideo(
        File videoFile,
        File audioFile,
        File outputFile,
        AtomicBoolean cancelled
    ) throws IOException {
        if (videoFile == null || !videoFile.isFile()) {
            throw new IOException("视频轨临时文件不存在");
        }
        checkCancelled(cancelled);

        if (audioFile == null || !audioFile.isFile() || audioFile.length() == 0) {
            copyOrMoveAtomically(videoFile, outputFile, cancelled);
            return;
        }

        File parent = outputFile.getParentFile();
        if (parent != null && !parent.exists()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        if (outputFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            outputFile.delete();
        }

        MediaExtractor videoExtractor = new MediaExtractor();
        MediaExtractor audioExtractor = new MediaExtractor();
        MediaMuxer muxer = null;
        boolean muxerStarted = false;
        boolean succeeded = false;

        try {
            videoExtractor.setDataSource(videoFile.getAbsolutePath());
            int srcVideoTrack = findTrackIndex(videoExtractor, "video/");
            if (srcVideoTrack < 0) {
                throw new IOException("未在视频流中检测到有效视频轨");
            }
            videoExtractor.selectTrack(srcVideoTrack);
            MediaFormat videoFormat = videoExtractor.getTrackFormat(srcVideoTrack);

            audioExtractor.setDataSource(audioFile.getAbsolutePath());
            int srcAudioTrack = findTrackIndex(audioExtractor, "audio/");
            MediaFormat audioFormat = null;
            if (srcAudioTrack >= 0) {
                audioExtractor.selectTrack(srcAudioTrack);
                audioFormat = audioExtractor.getTrackFormat(srcAudioTrack);
            }

            checkCancelled(cancelled);

            muxer = new MediaMuxer(outputFile.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
            int dstVideoTrack = muxer.addTrack(videoFormat);
            int dstAudioTrack = audioFormat != null ? muxer.addTrack(audioFormat) : -1;

            int bufSize = DEFAULT_BUFFER_SIZE;
            if (videoFormat.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) {
                bufSize = Math.max(bufSize, videoFormat.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE));
            }
            if (audioFormat != null && audioFormat.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) {
                bufSize = Math.max(bufSize, audioFormat.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE));
            }
            bufSize = Math.min(bufSize, MAX_BUFFER_SIZE);

            muxer.start();
            muxerStarted = true;

            ByteBuffer buffer = ByteBuffer.allocateDirect(bufSize);
            copyTrackSamples(videoExtractor, muxer, dstVideoTrack, buffer, cancelled);
            if (dstAudioTrack >= 0) {
                copyTrackSamples(audioExtractor, muxer, dstAudioTrack, buffer, cancelled);
            }

            muxer.stop();
            muxerStarted = false;
            succeeded = true;
        } catch (IOException e) {
            throw e;
        } catch (Exception e) {
            throw new IOException("原生 MediaMuxer 合流失败: " + (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName()), e);
        } finally {
            try {
                videoExtractor.release();
            } catch (Exception ignored) {
            }
            try {
                audioExtractor.release();
            } catch (Exception ignored) {
            }
            if (muxer != null) {
                if (muxerStarted) {
                    try {
                        muxer.stop();
                    } catch (Exception ignored) {
                    }
                }
                try {
                    muxer.release();
                } catch (Exception ignored) {
                }
            }
            if (!succeeded && outputFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                outputFile.delete();
            }
        }
    }

    /**
     * Remux a single container file (e.g. concatenated MPEG-TS or fMP4 HLS segments)
     * into a clean standard .mp4 file using Android native MediaExtractor + MediaMuxer.
     */
    public static void remuxMediaFile(
        File inputFile,
        File outputFile,
        AtomicBoolean cancelled
    ) throws IOException {
        if (inputFile == null || !inputFile.isFile() || inputFile.length() == 0) {
            throw new IOException("HLS 临时媒体文件不存在或为空");
        }
        checkCancelled(cancelled);

        File parent = outputFile.getParentFile();
        if (parent != null && !parent.exists()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        if (outputFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            outputFile.delete();
        }

        MediaExtractor extractor = new MediaExtractor();
        MediaMuxer muxer = null;
        boolean muxerStarted = false;
        boolean succeeded = false;

        try {
            extractor.setDataSource(inputFile.getAbsolutePath());
            int srcVideoTrack = findTrackIndex(extractor, "video/");
            int srcAudioTrack = findTrackIndex(extractor, "audio/");
            if (srcVideoTrack < 0 && srcAudioTrack < 0) {
                throw new IOException("未在 HLS 流中检测到有效的音视频轨");
            }

            muxer = new MediaMuxer(outputFile.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
            int dstVideoTrack = -1;
            int dstAudioTrack = -1;
            int bufSize = DEFAULT_BUFFER_SIZE;

            if (srcVideoTrack >= 0) {
                MediaFormat vf = extractor.getTrackFormat(srcVideoTrack);
                dstVideoTrack = muxer.addTrack(vf);
                if (vf.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) {
                    bufSize = Math.max(bufSize, vf.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE));
                }
            }
            if (srcAudioTrack >= 0) {
                MediaFormat af = extractor.getTrackFormat(srcAudioTrack);
                dstAudioTrack = muxer.addTrack(af);
                if (af.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) {
                    bufSize = Math.max(bufSize, af.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE));
                }
            }
            bufSize = Math.min(bufSize, MAX_BUFFER_SIZE);

            checkCancelled(cancelled);
            muxer.start();
            muxerStarted = true;

            ByteBuffer buffer = ByteBuffer.allocateDirect(bufSize);
            if (srcVideoTrack >= 0 && dstVideoTrack >= 0) {
                extractor.selectTrack(srcVideoTrack);
                copyTrackSamples(extractor, muxer, dstVideoTrack, buffer, cancelled);
                extractor.unselectTrack(srcVideoTrack);
            }
            if (srcAudioTrack >= 0 && dstAudioTrack >= 0) {
                extractor.seekTo(0, MediaExtractor.SEEK_TO_CLOSEST_SYNC);
                extractor.selectTrack(srcAudioTrack);
                copyTrackSamples(extractor, muxer, dstAudioTrack, buffer, cancelled);
                extractor.unselectTrack(srcAudioTrack);
            }

            muxer.stop();
            muxerStarted = false;
            succeeded = true;
        } catch (IOException e) {
            throw e;
        } catch (Exception e) {
            throw new IOException("HLS 封装为 MP4 失败: " + (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName()), e);
        } finally {
            try {
                extractor.release();
            } catch (Exception ignored) {
            }
            if (muxer != null) {
                if (muxerStarted) {
                    try {
                        muxer.stop();
                    } catch (Exception ignored) {
                    }
                }
                try {
                    muxer.release();
                } catch (Exception ignored) {
                }
            }
            if (!succeeded && outputFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                outputFile.delete();
            }
        }
    }

    private static int findTrackIndex(MediaExtractor extractor, String mimePrefix) {
        int count = extractor.getTrackCount();
        for (int i = 0; i < count; i++) {
            MediaFormat format = extractor.getTrackFormat(i);
            String mime = format.getString(MediaFormat.KEY_MIME);
            if (mime != null && mime.startsWith(mimePrefix)) {
                return i;
            }
        }
        return -1;
    }

    private static void copyTrackSamples(
        MediaExtractor extractor,
        MediaMuxer muxer,
        int dstTrackIndex,
        ByteBuffer buffer,
        AtomicBoolean cancelled
    ) throws IOException {
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        long lastPts = -1L;
        int sampleCount = 0;
        while (true) {
            if ((sampleCount & 0x3F) == 0) {
                checkCancelled(cancelled);
            }
            buffer.clear();
            int size = extractor.readSampleData(buffer, 0);
            if (size < 0) {
                break;
            }
            long pts = extractor.getSampleTime();
            if (pts < 0) {
                pts = lastPts >= 0 ? lastPts + 1 : 0;
            } else if (lastPts >= 0 && pts < lastPts) {
                // Guard against non-monotonic timestamps in malformed streams.
                pts = lastPts;
            }
            lastPts = pts;

            int sampleFlags = extractor.getSampleFlags();
            int codecFlags = 0;
            if ((sampleFlags & MediaExtractor.SAMPLE_FLAG_SYNC) != 0) {
                codecFlags |= MediaCodec.BUFFER_FLAG_KEY_FRAME;
            }
            if ((sampleFlags & MediaExtractor.SAMPLE_FLAG_PARTIAL_FRAME) != 0) {
                codecFlags |= MediaCodec.BUFFER_FLAG_PARTIAL_FRAME;
            }

            info.offset = 0;
            info.size = size;
            info.presentationTimeUs = pts;
            info.flags = codecFlags;

            muxer.writeSampleData(dstTrackIndex, buffer, info);
            extractor.advance();
            sampleCount++;
        }
    }

    private static void syncParent(File parent) throws IOException {
        try {
            java.io.FileDescriptor fd = android.system.Os.open(parent.getPath(), android.system.OsConstants.O_RDONLY, 0);
            try { android.system.Os.fsync(fd); } finally { android.system.Os.close(fd); }
        } catch (android.system.ErrnoException e) {
            throw new IOException("无法同步媒体目录", e);
        }
    }

    public static void copyOrMoveAtomically(File src, File dst, AtomicBoolean cancelled) throws IOException {
        checkCancelled(cancelled);
        File parent = dst.getParentFile();
        if (parent != null && !parent.exists()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        try (java.io.RandomAccessFile file = new java.io.RandomAccessFile(src, "rw")) {
            if (file.length() == 0) throw new IOException("下载文件为空");
            file.getFD().sync();
        }
        checkCancelled(cancelled);
        if (src.renameTo(dst)) {
            syncParent(parent);
            return;
        }
        // Fallback streaming copy across filesystems (e.g. cacheDir -> filesDir on some devices)
        File tmp = File.createTempFile(".media-", ".part", parent);
        boolean ok = false;
        try (FileInputStream in = new FileInputStream(src); FileOutputStream out = new FileOutputStream(tmp)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) >= 0) {
                checkCancelled(cancelled);
                if (n > 0) {
                    out.write(buf, 0, n);
                }
            }
            out.flush();
            out.getFD().sync();
            if (tmp.length() != src.length()) throw new IOException("媒体文件复制不完整");
            checkCancelled(cancelled);
            if (!tmp.renameTo(dst)) {
                throw new IOException("无法原子落盘目标视频文件");
            }
            syncParent(parent);
            ok = true;
        } finally {
            if (!ok && tmp.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        }
    }

    private static void checkCancelled(AtomicBoolean cancelled) throws CancelledException {
        if (cancelled != null && cancelled.get()) {
            throw new CancelledException();
        }
    }
}
