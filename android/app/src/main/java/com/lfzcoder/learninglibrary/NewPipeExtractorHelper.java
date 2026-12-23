package com.lfzcoder.learninglibrary;

import org.schabi.newpipe.extractor.Image;
import org.schabi.newpipe.extractor.MediaFormat;
import org.schabi.newpipe.extractor.NewPipe;
import org.schabi.newpipe.extractor.ServiceList;
import org.schabi.newpipe.extractor.StreamingService;
import org.schabi.newpipe.extractor.exceptions.AgeRestrictedContentException;
import org.schabi.newpipe.extractor.exceptions.ContentNotAvailableException;
import org.schabi.newpipe.extractor.exceptions.ExtractionException;
import org.schabi.newpipe.extractor.exceptions.GeographicRestrictionException;
import org.schabi.newpipe.extractor.exceptions.PaidContentException;
import org.schabi.newpipe.extractor.exceptions.PrivateContentException;
import org.schabi.newpipe.extractor.exceptions.ReCaptchaException;
import org.schabi.newpipe.extractor.localization.Localization;
import org.schabi.newpipe.extractor.stream.AudioStream;
import org.schabi.newpipe.extractor.stream.DeliveryMethod;
import org.schabi.newpipe.extractor.stream.Description;
import org.schabi.newpipe.extractor.stream.StreamInfo;
import org.schabi.newpipe.extractor.stream.SubtitlesStream;
import org.schabi.newpipe.extractor.stream.VideoStream;

import java.net.URI;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Pure Java helper wrapping TeamNewPipe/NewPipeExtractor for public, non-DRM media platforms:
 * YouTube, SoundCloud, Bandcamp, PeerTube, and media.ccc.de.
 */
public final class NewPipeExtractorHelper {
    public static final String PLATFORM_YOUTUBE = "youtube";
    public static final String PLATFORM_SOUNDCLOUD = "soundcloud";
    public static final String PLATFORM_BANDCAMP = "bandcamp";
    public static final String PLATFORM_PEERTUBE = "peertube";
    public static final String PLATFORM_MEDIACCC = "mediaccc";

    private static final Pattern HEIGHT_PATTERN = Pattern.compile("(\\d{3,4})p", Pattern.CASE_INSENSITIVE);
    private static final AtomicBoolean INITIALIZED = new AtomicBoolean(false);

    private NewPipeExtractorHelper() {}

    public static void ensureInitialized() {
        if (INITIALIZED.compareAndSet(false, true)) {
            NewPipe.init(NewPipeDownloader.getInstance(), new Localization("zh", "CN"));
        }
    }

    /**
     * Normalized stream option ready to be serialized across the Capacitor bridge.
     */
    public static final class StreamOption {
        public final String url;
        public final String audioUrl;
        public final String mime;
        public final String ext;
        public final String format;
        public final String codec;
        public final String resolution;
        public final int width;
        public final int height;
        public final int fps;
        public final int bitrate;
        public final boolean videoOnly;
        public final boolean hasAudio;
        public final String label;
        public final String shortLabel;

        public StreamOption(
            String url,
            String audioUrl,
            String mime,
            String ext,
            String format,
            String codec,
            String resolution,
            int width,
            int height,
            int fps,
            int bitrate,
            boolean videoOnly,
            boolean hasAudio,
            String label,
            String shortLabel
        ) {
            this.url = url;
            this.audioUrl = audioUrl;
            this.mime = mime;
            this.ext = ext;
            this.format = format;
            this.codec = codec;
            this.resolution = resolution;
            this.width = width;
            this.height = height;
            this.fps = fps;
            this.bitrate = bitrate;
            this.videoOnly = videoOnly;
            this.hasAudio = hasAudio;
            this.label = label;
            this.shortLabel = shortLabel;
        }
    }

    public static final class AudioOption {
        public final String url;
        public final String mime;
        public final String ext;
        public final String format;
        public final String codec;
        public final int bitrate;
        public final String label;

        public final boolean hls;

        public AudioOption(String url, String mime, String ext, String format, String codec, int bitrate, String label) {
            this(url, mime, ext, format, codec, bitrate, label, false);
        }

        public AudioOption(
            String url,
            String mime,
            String ext,
            String format,
            String codec,
            int bitrate,
            String label,
            boolean hls
        ) {
            this.hls = hls;
            this.url = url;
            this.mime = mime;
            this.ext = ext;
            this.format = format;
            this.codec = codec;
            this.bitrate = bitrate;
            this.label = label;
        }
    }

    public static final class SubtitleOption {
        public final String url;
        public final String srclang;
        public final String label;
        public final String ext;
        public final boolean autoGenerated;

        public SubtitleOption(String url, String srclang, String label, String ext, boolean autoGenerated) {
            this.url = url;
            this.srclang = srclang;
            this.label = label;
            this.ext = ext;
            this.autoGenerated = autoGenerated;
        }
    }

    public static final class InspectPayload {
        public boolean supported;
        public boolean protectedMedia;
        public String platform = "";
        public String mediaType = "video"; // "video" | "audio"
        public String url = "";
        public String title = "";
        public String author = "";
        public String description = "";
        public long durationSeconds = 0L;
        public String poster = "";
        public String reason = "";
        public String error = "";
        public List<StreamOption> videoStreams = new ArrayList<>();
        public List<AudioOption> audioStreams = new ArrayList<>();
        public List<SubtitleOption> subtitles = new ArrayList<>();
    }

    /**
     * Identify whether a URL belongs to one of the 5 public platforms supported by NewPipeExtractor.
     * Returns platform key ("youtube", "soundcloud", "bandcamp", "peertube", "mediaccc") or null.
     */
    public static String detectPlatform(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            return null;
        }
        String trimmed = rawUrl.trim();
        try {
            URI uri = URI.create(trimmed);
            String scheme = uri.getScheme();
            if (scheme == null || (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme))) {
                return null;
            }
            String host = uri.getHost();
            if (host == null || host.isEmpty()) {
                return null;
            }
            String h = host.toLowerCase(Locale.ROOT);
            String path = uri.getPath() != null ? uri.getPath().toLowerCase(Locale.ROOT) : "";

            if (h.equals("youtu.be")
                || h.equals("youtube.com")
                || h.endsWith(".youtube.com")
                || h.equals("youtube-nocookie.com")
                || h.endsWith(".youtube-nocookie.com")) {
                return PLATFORM_YOUTUBE;
            }
            if (h.equals("soundcloud.com") || h.endsWith(".soundcloud.com")) {
                return PLATFORM_SOUNDCLOUD;
            }
            if (h.equals("bandcamp.com") || h.endsWith(".bandcamp.com")) {
                return PLATFORM_BANDCAMP;
            }
            if (h.equals("media.ccc.de")) {
                return PLATFORM_MEDIACCC;
            }
            if (path.startsWith("/videos/watch/") || path.startsWith("/w/")) {
                return PLATFORM_PEERTUBE;
            }
        } catch (Exception ignored) {
            return null;
        }

        try {
            StreamingService svc = NewPipe.getServiceByUrl(trimmed);
            if (svc != null) {
                return mapServiceToPlatform(svc);
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    public static boolean isAudioOnlyPlatform(String platform) {
        return PLATFORM_SOUNDCLOUD.equals(platform) || PLATFORM_BANDCAMP.equals(platform);
    }

    public static String platformDisplayName(String platform) {
        if (PLATFORM_YOUTUBE.equals(platform)) return "YouTube";
        if (PLATFORM_SOUNDCLOUD.equals(platform)) return "SoundCloud";
        if (PLATFORM_BANDCAMP.equals(platform)) return "Bandcamp";
        if (PLATFORM_PEERTUBE.equals(platform)) return "PeerTube";
        if (PLATFORM_MEDIACCC.equals(platform)) return "media.ccc.de";
        return "公开媒体平台";
    }

    private static String mapServiceToPlatform(StreamingService svc) {
        if (svc == null) return null;
        int id = svc.getServiceId();
        if (id == ServiceList.YouTube.getServiceId()) return PLATFORM_YOUTUBE;
        if (id == ServiceList.SoundCloud.getServiceId()) return PLATFORM_SOUNDCLOUD;
        if (id == ServiceList.Bandcamp.getServiceId()) return PLATFORM_BANDCAMP;
        if (id == ServiceList.PeerTube.getServiceId()) return PLATFORM_PEERTUBE;
        if (id == ServiceList.MediaCCC.getServiceId()) return PLATFORM_MEDIACCC;
        return null;
    }

    private static StreamingService resolveService(String platform, String url) throws ExtractionException {
        if (PLATFORM_YOUTUBE.equals(platform)) return ServiceList.YouTube;
        if (PLATFORM_SOUNDCLOUD.equals(platform)) return ServiceList.SoundCloud;
        if (PLATFORM_BANDCAMP.equals(platform)) return ServiceList.Bandcamp;
        if (PLATFORM_MEDIACCC.equals(platform)) return ServiceList.MediaCCC;
        if (PLATFORM_PEERTUBE.equals(platform)) return ServiceList.PeerTube;
        return NewPipe.getServiceByUrl(url);
    }

    /**
     * Inspect a public platform URL via NewPipeExtractor.
     * Never throws; returns structured InspectPayload with graceful degradation on errors/restrictions.
     */
    public static InspectPayload inspect(String rawUrl) {
        InspectPayload out = new InspectPayload();
        out.url = rawUrl != null ? rawUrl.trim() : "";
        String platform = detectPlatform(out.url);
        if (platform == null) {
            out.supported = false;
            out.reason = "非 NewPipeExtractor 原生支持的公开平台";
            return out;
        }
        out.platform = platform;

        try {
            ensureInitialized();
            StreamingService service = resolveService(platform, out.url);
            StreamInfo info = StreamInfo.getInfo(service, out.url);
            return buildPayloadFromStreamInfo(platform, out.url, info);
        } catch (Throwable err) {
            return buildErrorPayload(platform, out.url, err);
        }
    }

    public static InspectPayload buildErrorPayload(String platform, String url, Throwable err) {
        InspectPayload out = new InspectPayload();
        out.platform = platform != null ? platform : "";
        out.url = url != null ? url : "";
        out.supported = false;

        if (err instanceof AgeRestrictedContentException) {
            out.protectedMedia = true;
            out.reason = "该内容受年龄限制，暂无法离线保存；将保留原链接外链卡片";
            out.error = out.reason;
            return out;
        }
        if (err instanceof PaidContentException || err instanceof PrivateContentException) {
            out.protectedMedia = true;
            out.reason = "该内容需登录或仅限会员访问，暂无法离线保存；将保留原链接外链卡片";
            out.error = out.reason;
            return out;
        }
        if (err instanceof GeographicRestrictionException) {
            out.protectedMedia = true;
            out.reason = "该内容存在地区访问限制，暂无法离线保存；将保留原链接外链卡片";
            out.error = out.reason;
            return out;
        }
        if (err instanceof ReCaptchaException) {
            out.protectedMedia = true;
            out.reason = "该平台触发访问验证或频控，暂无法自动解析；将保留原链接外链卡片";
            out.error = out.reason;
            return out;
        }
        if (err instanceof ContentNotAvailableException) {
            out.protectedMedia = true;
            out.reason = "该公开媒体暂不可用或已被移除；将保留原链接外链卡片";
            out.error = out.reason;
            return out;
        }

        String msg = err != null && err.getMessage() != null ? err.getMessage().trim() : "";
        out.protectedMedia = false;
        out.reason = msg.isEmpty() ? "公开平台解析暂不可用，已回退至通用探测" : msg;
        out.error = out.reason;
        return out;
    }

    static InspectPayload buildPayloadFromStreamInfo(String platform, String requestedUrl, StreamInfo info) {
        InspectPayload out = new InspectPayload();
        out.platform = platform;
        out.url = (info.getUrl() != null && !info.getUrl().isEmpty()) ? info.getUrl() : requestedUrl;
        out.title = safeStr(info.getName(), requestedUrl);
        out.author = safeStr(info.getUploaderName(), "");
        Description desc = info.getDescription();
        String rawDesc = desc != null && desc.content() != null ? desc.content() : "";
        out.description = stripHtml(rawDesc, 300);
        out.durationSeconds = Math.max(0L, info.getDuration());
        out.poster = pickBestThumbnail(info.getThumbnails());

        List<AudioOption> audioOptions = normalizeAudioStreams(info.getAudioStreams());
        AudioOption bestMuxAudio = pickBestMuxAudio(audioOptions);
        List<StreamOption> videoOptions = normalizeVideoStreams(
            info.getVideoStreams(),
            info.getVideoOnlyStreams(),
            bestMuxAudio
        );
        List<SubtitleOption> subtitleOptions = normalizeSubtitles(info.getSubtitles());

        out.audioStreams = audioOptions;
        out.videoStreams = videoOptions;
        out.subtitles = subtitleOptions;

        boolean pureAudio = isAudioOnlyPlatform(platform) || (videoOptions.isEmpty() && !audioOptions.isEmpty());
        out.mediaType = pureAudio ? "audio" : "video";
        out.supported = pureAudio ? !audioOptions.isEmpty() : !videoOptions.isEmpty();

        if (out.supported) {
            String platLabel = platformDisplayName(platform);
            if (pureAudio) {
                out.reason = "已通过 " + platLabel + " 识别到 " + audioOptions.size() + " 条公开音频流";
            } else {
                out.reason = "已通过 " + platLabel + " 识别到 " + videoOptions.size() + " 个可用清晰度";
            }
        } else {
            out.reason = "未在该公开页面找到可下载的音视频流";
        }
        return out;
    }

    // ==================== Stream & Subtitle Normalization (Unit-Testable) ====================

    public static int parseHeightFromResolution(String resolution, int fallbackHeight) {
        if (fallbackHeight > 0) return fallbackHeight;
        if (resolution == null) return 0;
        Matcher m = HEIGHT_PATTERN.matcher(resolution);
        if (m.find()) {
            try {
                return Integer.parseInt(m.group(1));
            } catch (NumberFormatException ignored) {
            }
        }
        return 0;
    }

    public static List<AudioOption> normalizeAudioStreams(List<AudioStream> rawStreams) {
        if (rawStreams == null || rawStreams.isEmpty()) {
            return new ArrayList<>();
        }
        List<AudioOption> out = new ArrayList<>();
        for (AudioStream s : rawStreams) {
            if (s == null || !s.isUrl()) continue;
            boolean hls = s.getDeliveryMethod() == DeliveryMethod.HLS;
            if (!hls && s.getDeliveryMethod() != DeliveryMethod.PROGRESSIVE_HTTP) continue;
            String url = safeStr(s.getContent(), "");
            if (url.isEmpty()) continue;
            MediaFormat mf = s.getFormat();
            String fmtName = mf != null ? mf.getName() : "M4A";
            String suffix = mf != null && mf.getSuffix() != null ? "." + mf.getSuffix().toLowerCase(Locale.ROOT) : ".m4a";
            String mime = mf != null && mf.getMimeType() != null ? mf.getMimeType() : "audio/mp4";
            int bitrate = s.getAverageBitrate() > 0 ? s.getAverageBitrate() : Math.max(0, s.getBitrate() / 1000);
            String codec = safeStr(s.getCodec(), fmtName);
            String label = bitrate > 0
                ? fmtName.toUpperCase(Locale.ROOT) + " 音频 (" + bitrate + " kbps)"
                : fmtName.toUpperCase(Locale.ROOT) + " 音频";
            out.add(new AudioOption(url, mime, suffix, fmtName.toUpperCase(Locale.ROOT), codec, bitrate, label, hls));
        }
        return rankAudioOptions(out);
    }

    public static List<AudioOption> rankAudioOptions(List<AudioOption> options) {
        List<AudioOption> list = new ArrayList<>(options);
        list.sort((a, b) -> {
            int prefA = audioContainerScore(a.ext, a.mime);
            int prefB = audioContainerScore(b.ext, b.mime);
            if (prefA != prefB) return Integer.compare(prefB, prefA);
            return Integer.compare(b.bitrate, a.bitrate);
        });
        return list;
    }

    public static AudioOption pickBestMuxAudio(List<AudioOption> audioOptions) {
        if (audioOptions == null || audioOptions.isEmpty()) return null;
        List<AudioOption> ranked = rankAudioOptions(audioOptions);
        // A playlist cannot be passed to the separate progressive track muxer.
        for (AudioOption audio : ranked) if (!audio.hls) return audio;
        return null;
    }

    private static int audioContainerScore(String ext, String mime) {
        String e = ext != null ? ext.toLowerCase(Locale.ROOT) : "";
        String m = mime != null ? mime.toLowerCase(Locale.ROOT) : "";
        // Prefer M4A/MP4/AAC for maximum Android MediaMuxer + HTML5 <audio> compatibility
        if (".m4a".equals(e) || m.contains("mp4") || m.contains("aac")) return 3;
        if (".mp3".equals(e) || m.contains("mpeg")) return 2;
        if (".ogg".equals(e) || ".opus".equals(e) || ".webm".equals(e) || ".webma".equals(e)) return 1;
        return 0;
    }

    public static List<StreamOption> normalizeVideoStreams(
        List<VideoStream> progressiveStreams,
        List<VideoStream> videoOnlyStreams,
        AudioOption bestAudio
    ) {
        List<StreamOption> raw = new ArrayList<>();
        if (progressiveStreams != null) {
            for (VideoStream s : progressiveStreams) {
                StreamOption opt = toStreamOption(s, false, null);
                if (opt != null) raw.add(opt);
            }
        }
        if (videoOnlyStreams != null) {
            for (VideoStream s : videoOnlyStreams) {
                StreamOption opt = toStreamOption(s, true, bestAudio);
                if (opt != null) raw.add(opt);
            }
        }
        return deduplicateAndSortVideoOptions(raw);
    }

    private static StreamOption toStreamOption(VideoStream s, boolean videoOnly, AudioOption pairedAudio) {
        if (s == null || !s.isUrl()) return null;
        if (s.getDeliveryMethod() != DeliveryMethod.PROGRESSIVE_HTTP) return null;
        String url = safeStr(s.getContent(), "");
        if (url.isEmpty()) return null;
        MediaFormat mf = s.getFormat();
        String fmtName = mf != null ? mf.getName() : "MPEG_4";
        String suffix = mf != null && mf.getSuffix() != null ? "." + mf.getSuffix().toLowerCase(Locale.ROOT) : ".mp4";
        String mime = mf != null && mf.getMimeType() != null ? mf.getMimeType() : "video/mp4";
        int height = parseHeightFromResolution(s.getResolution(), s.getHeight());
        int width = Math.max(0, s.getWidth());
        int fps = Math.max(0, s.getFps());
        int bitrate = Math.max(0, s.getBitrate());
        String codec = simplifyCodec(s.getCodec(), suffix);
        String resText = height > 0 ? (height + "P") : safeStr(s.getResolution(), "标清");
        String fpsSuffix = fps >= 50 ? String.valueOf(fps) : "";
        String shortLabel = height > 0 ? (height + "P" + fpsSuffix) : resText;
        String extTag = suffix.replace(".", "").toUpperCase(Locale.ROOT);
        String label = height > 0
            ? (height + "P" + fpsSuffix + " (" + extTag + ")")
            : ("默认画质 (" + extTag + ")");

        String audioUrl = (videoOnly && pairedAudio != null) ? pairedAudio.url : "";
        boolean hasAudio = !videoOnly || !audioUrl.isEmpty();

        return new StreamOption(
            url,
            audioUrl,
            mime,
            suffix,
            fmtName,
            codec,
            resText,
            width,
            height,
            fps,
            bitrate,
            videoOnly,
            hasAudio,
            label,
            shortLabel
        );
    }

    /**
     * Deduplicate video options by height (keeping best MP4/H.264/progressive-or-muxable stream per tier)
     * and sort descending by height, then fps, then container compatibility.
     */
    public static List<StreamOption> deduplicateAndSortVideoOptions(List<StreamOption> raw) {
        if (raw == null || raw.isEmpty()) return new ArrayList<>();
        Map<Integer, StreamOption> byHeight = new LinkedHashMap<>();
        for (StreamOption opt : raw) {
            if (opt == null || opt.url == null || opt.url.isEmpty()) continue;
            int key = opt.height > 0 ? opt.height : 0;
            StreamOption prev = byHeight.get(key);
            if (prev == null || scoreVideoOption(opt) > scoreVideoOption(prev)) {
                byHeight.put(key, opt);
            }
        }
        List<StreamOption> sorted = new ArrayList<>(byHeight.values());
        sorted.sort((a, b) -> {
            if (a.height != b.height) return Integer.compare(b.height, a.height);
            if (a.fps != b.fps) return Integer.compare(b.fps, a.fps);
            return Integer.compare(scoreVideoOption(b), scoreVideoOption(a));
        });
        return sorted;
    }

    private static int scoreVideoOption(StreamOption opt) {
        int score = 0;
        // Prefer MP4 container for Android MediaMuxer compatibility
        if (".mp4".equalsIgnoreCase(opt.ext) || (opt.mime != null && opt.mime.toLowerCase(Locale.ROOT).contains("mp4"))) {
            score += 400;
        }
        // Prefer H.264 (AVC) over HEVC/VP9/AV1 for universal playback & fast muxing
        String c = opt.codec != null ? opt.codec.toUpperCase(Locale.ROOT) : "";
        if ("H.264".equals(c) || c.startsWith("AVC")) score += 200;
        else if ("HEVC".equals(c) || c.startsWith("HVC")) score += 100;
        // Prefer progressive (native audio) when same resolution & container
        if (!opt.videoOnly) score += 80;
        else if (opt.hasAudio) score += 40;
        if (opt.fps >= 50) score += 20;
        if (opt.bitrate > 0) score += Math.min(19, opt.bitrate / 500_000);
        return score;
    }

    public static List<SubtitleOption> normalizeSubtitles(List<SubtitlesStream> rawSubs) {
        if (rawSubs == null || rawSubs.isEmpty()) return new ArrayList<>();
        List<SubtitleOption> raw = new ArrayList<>();
        for (SubtitlesStream sub : rawSubs) {
            if (sub == null || !sub.isUrl()) continue;
            String url = safeStr(sub.getContent(), "");
            if (url.isEmpty()) continue;
            String langTag = safeStr(sub.getLanguageTag(), "");
            if (langTag.isEmpty() && sub.getLocale() != null) {
                langTag = sub.getLocale().toLanguageTag();
            }
            if (langTag.isEmpty()) langTag = "und";
            MediaFormat mf = sub.getFormat();
            String ext = mf != null && mf.getSuffix() != null
                ? "." + mf.getSuffix().toLowerCase(Locale.ROOT)
                : (sub.getExtension() != null ? "." + sub.getExtension().toLowerCase(Locale.ROOT) : ".vtt");
            String label = buildSubtitleLabel(langTag, sub.getDisplayLanguageName(), sub.isAutoGenerated());
            raw.add(new SubtitleOption(url, langTag, label, ext, sub.isAutoGenerated()));
        }
        return rankSubtitles(raw);
    }

    /**
     * Rank public subtitles: Chinese (zh-Hans/zh-CN/zh/zh-Hant) > English (en*) > others.
     * Within same language priority: manual > auto-generated, .vtt > .srt > .ttml.
     */
    public static List<SubtitleOption> rankSubtitles(List<SubtitleOption> options) {
        if (options == null || options.isEmpty()) return new ArrayList<>();
        List<SubtitleOption> list = new ArrayList<>(options);
        list.sort(Comparator
            .comparingInt((SubtitleOption o) -> subtitleLanguageRank(o.srclang))
            .thenComparingInt(o -> o.autoGenerated ? 1 : 0)
            .thenComparingInt(o -> subtitleFormatRank(o.ext))
        );
        // Keep one best format per language tag
        Map<String, SubtitleOption> deduped = new LinkedHashMap<>();
        for (SubtitleOption opt : list) {
            String key = (opt.srclang != null ? opt.srclang.toLowerCase(Locale.ROOT) : "und")
                + ":" + (opt.autoGenerated ? "auto" : "manual");
            if (!deduped.containsKey(key)) {
                deduped.put(key, opt);
            }
        }
        return new ArrayList<>(deduped.values());
    }

    public static int subtitleLanguageRank(String langTag) {
        if (langTag == null) return 99;
        String l = langTag.trim().toLowerCase(Locale.ROOT).replace('_', '-');
        if (l.equals("zh-hans") || l.equals("zh-cn")) return 0;
        if (l.equals("zh")) return 1;
        if (l.equals("zh-hant") || l.equals("zh-tw") || l.equals("zh-hk") || l.startsWith("zh-")) return 2;
        if (l.equals("en") || l.equals("en-us") || l.equals("en-gb") || l.startsWith("en-")) return 3;
        return 10;
    }

    private static int subtitleFormatRank(String ext) {
        if (ext == null) return 5;
        String e = ext.toLowerCase(Locale.ROOT);
        if (e.endsWith("vtt")) return 0;
        if (e.endsWith("srt")) return 1;
        if (e.endsWith("ttml")) return 2;
        return 4;
    }

    private static String buildSubtitleLabel(String langTag, String displayName, boolean autoGen) {
        String l = langTag != null ? langTag.toLowerCase(Locale.ROOT) : "";
        String base;
        if (l.startsWith("zh")) {
            base = "中文字幕";
        } else if (l.startsWith("en")) {
            base = "英文字幕";
        } else if (displayName != null && !displayName.trim().isEmpty()) {
            base = displayName.trim();
        } else {
            base = "字幕 (" + langTag + ")";
        }
        return autoGen ? base + " (自动)" : base;
    }

    private static String pickBestThumbnail(List<Image> thumbnails) {
        if (thumbnails == null || thumbnails.isEmpty()) return "";
        Image best = null;
        for (Image img : thumbnails) {
            if (img == null || img.getUrl() == null || img.getUrl().isEmpty()) continue;
            if (best == null || img.getWidth() > best.getWidth()) {
                best = img;
            }
        }
        return best != null ? best.getUrl() : "";
    }

    private static String simplifyCodec(String rawCodec, String suffix) {
        String c = rawCodec != null ? rawCodec.trim().toLowerCase(Locale.ROOT) : "";
        if (c.startsWith("avc")) return "H.264";
        if (c.startsWith("hev") || c.startsWith("hvc")) return "HEVC";
        if (c.startsWith("vp9") || c.startsWith("vp09")) return "VP9";
        if (c.startsWith("av01")) return "AV1";
        if (!c.isEmpty()) {
            int dot = c.indexOf('.');
            return (dot > 0 ? c.substring(0, dot) : c).toUpperCase(Locale.ROOT);
        }
        return suffix != null ? suffix.replace(".", "").toUpperCase(Locale.ROOT) : "MP4";
    }

    private static String stripHtml(String raw, int maxLen) {
        if (raw == null || raw.isEmpty()) return "";
        String clean = raw.replaceAll("<[^>]+>", " ").replaceAll("\\s+", " ").trim();
        if (clean.length() > maxLen) {
            return clean.substring(0, maxLen).trim();
        }
        return clean;
    }

    private static String safeStr(String value, String fallback) {
        return (value != null && !value.trim().isEmpty()) ? value.trim() : fallback;
    }
}
