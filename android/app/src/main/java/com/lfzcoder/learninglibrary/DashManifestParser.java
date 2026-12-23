package com.lfzcoder.learninglibrary;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Pure Java DASH (.mpd) manifest validator and DRM / ContentProtection detector.
 * Strictly detects ContentProtection / CENC / Widevine / PlayReady / FairPlay markers
 * so protected/DRM streams are rejected cleanly without attempting decryption.
 */
public final class DashManifestParser {
    private static final Pattern MPD_ROOT_PATTERN = Pattern.compile("<(?:[a-zA-Z0-9_-]+:)?MPD\\b", Pattern.CASE_INSENSITIVE);
    private static final Pattern CONTENT_PROTECTION_PATTERN = Pattern.compile(
        "<(?:[a-zA-Z0-9_-]+:)?ContentProtection\\b|cenc:default_KID|urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95|urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2",
        Pattern.CASE_INSENSITIVE
    );
    private static final Pattern REPRESENTATION_PATTERN = Pattern.compile(
        "<(?:[a-zA-Z0-9_-]+:)?Representation\\b([^>]*)/?>",
        Pattern.CASE_INSENSITIVE
    );
    private static final Pattern ATTR_ID = Pattern.compile("\\bid\\s*=\\s*[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE);
    private static final Pattern ATTR_MIME = Pattern.compile("\\bmimeType\\s*=\\s*[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE);
    private static final Pattern ATTR_CODECS = Pattern.compile("\\bcodecs\\s*=\\s*[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE);
    private static final Pattern ATTR_BW = Pattern.compile("\\bbandwidth\\s*=\\s*[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);
    private static final Pattern ATTR_WIDTH = Pattern.compile("\\bwidth\\s*=\\s*[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);
    private static final Pattern ATTR_HEIGHT = Pattern.compile("\\bheight\\s*=\\s*[\"'](\\d+)[\"']", Pattern.CASE_INSENSITIVE);

    private DashManifestParser() {}

    public static final class Representation {
        public final String id;
        public final String mimeType;
        public final String codecs;
        public final long bandwidth;
        public final int width;
        public final int height;

        public Representation(String id, String mimeType, String codecs, long bandwidth, int width, int height) {
            this.id = id != null ? id : "";
            this.mimeType = mimeType != null ? mimeType : "";
            this.codecs = codecs != null ? codecs : "";
            this.bandwidth = bandwidth;
            this.width = width;
            this.height = height;
        }
    }

    public static final class ParsedDash {
        public final boolean valid;
        public final boolean encrypted;
        public final String encryptionReason;
        public final List<Representation> representations;

        public ParsedDash(boolean valid, boolean encrypted, String encryptionReason, List<Representation> representations) {
            this.valid = valid;
            this.encrypted = encrypted;
            this.encryptionReason = encryptionReason != null ? encryptionReason : "";
            this.representations = representations != null ? representations : Collections.emptyList();
        }
    }

    public static ParsedDash parse(String mpdXml) {
        if (mpdXml == null || mpdXml.trim().isEmpty()) {
            return new ParsedDash(false, false, "", Collections.emptyList());
        }
        boolean valid = MPD_ROOT_PATTERN.matcher(mpdXml).find();
        if (!valid) {
            return new ParsedDash(false, false, "", Collections.emptyList());
        }
        if (CONTENT_PROTECTION_PATTERN.matcher(mpdXml).find()) {
            return new ParsedDash(true, true, "ContentProtection/DRM", Collections.emptyList());
        }

        List<Representation> reps = new ArrayList<>();
        Matcher repM = REPRESENTATION_PATTERN.matcher(mpdXml);
        while (repM.find()) {
            String attrs = repM.group(1);
            String id = extractAttr(ATTR_ID, attrs);
            String mime = extractAttr(ATTR_MIME, attrs).toLowerCase(Locale.ROOT);
            String codecs = extractAttr(ATTR_CODECS, attrs);
            long bw = parseLongSafe(extractAttr(ATTR_BW, attrs));
            int width = (int) parseLongSafe(extractAttr(ATTR_WIDTH, attrs));
            int height = (int) parseLongSafe(extractAttr(ATTR_HEIGHT, attrs));
            reps.add(new Representation(id, mime, codecs, bw, width, height));
        }

        return new ParsedDash(true, false, "", reps);
    }

    private static String extractAttr(Pattern p, String attrs) {
        if (attrs == null) return "";
        Matcher m = p.matcher(attrs);
        return m.find() ? m.group(1).trim() : "";
    }

    private static long parseLongSafe(String raw) {
        if (raw == null || raw.isEmpty()) return 0L;
        try {
            return Long.parseLong(raw);
        } catch (NumberFormatException e) {
            return 0L;
        }
    }
}
