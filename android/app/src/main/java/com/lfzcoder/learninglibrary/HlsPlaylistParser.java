package com.lfzcoder.learninglibrary;

import java.net.MalformedURLException;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Pure Java HLS (.m3u8) playlist parser and validator for public non-encrypted streams.
 * Strictly detects EXT-X-KEY encryption so encrypted/protected streams are rejected cleanly.
 */
public final class HlsPlaylistParser {
    private static final Pattern METHOD_PATTERN = Pattern.compile("METHOD=([^,\\s]+)", Pattern.CASE_INSENSITIVE);
    private static final Pattern URI_PATTERN = Pattern.compile("URI=\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
    private static final Pattern BANDWIDTH_PATTERN = Pattern.compile("BANDWIDTH=(\\d+)", Pattern.CASE_INSENSITIVE);

    private HlsPlaylistParser() {}

    public static final class ParsedPlaylist {
        public final boolean isMaster;
        public final boolean encrypted;
        public final String encryptionMethod;
        public final String bestVariantUrl;
        public final String initMapUrl;
        public final List<String> segmentUrls;

        public ParsedPlaylist(
            boolean isMaster,
            boolean encrypted,
            String encryptionMethod,
            String bestVariantUrl,
            String initMapUrl,
            List<String> segmentUrls
        ) {
            this.isMaster = isMaster;
            this.encrypted = encrypted;
            this.encryptionMethod = encryptionMethod;
            this.bestVariantUrl = bestVariantUrl;
            this.initMapUrl = initMapUrl;
            this.segmentUrls = segmentUrls;
        }
    }

    public static ParsedPlaylist parse(String playlistText, String baseUrl) {
        if (playlistText == null || playlistText.trim().isEmpty()) {
            return new ParsedPlaylist(false, false, "", "", "", new ArrayList<>());
        }
        URL base = null;
        try {
            if (baseUrl != null && !baseUrl.trim().isEmpty()) {
                base = new URL(baseUrl.trim());
            }
        } catch (MalformedURLException ignored) {
            base = null;
        }

        boolean isMaster = false;
        boolean encrypted = false;
        String encryptionMethod = "";
        String initMapUrl = "";
        String bestVariantUrl = "";
        long bestBandwidth = -1L;
        long pendingVariantBandwidth = -1L;
        boolean expectVariantUrl = false;
        List<String> segments = new ArrayList<>();

        String[] lines = playlistText.replace("\r\n", "\n").replace('\r', '\n').split("\n");
        for (String rawLine : lines) {
            String line = rawLine.trim();
            if (line.isEmpty()) continue;

            if (line.startsWith("#")) {
                String upper = line.toUpperCase(Locale.ROOT);
                if (upper.startsWith("#EXT-X-KEY:")) {
                    Matcher m = METHOD_PATTERN.matcher(line);
                    if (m.find()) {
                        String method = m.group(1).trim().toUpperCase(Locale.ROOT);
                        if (!"NONE".equals(method)) {
                            encrypted = true;
                            encryptionMethod = method;
                        }
                    } else {
                        encrypted = true;
                        encryptionMethod = "UNKNOWN";
                    }
                } else if (upper.startsWith("#EXT-X-STREAM-INF:")) {
                    isMaster = true;
                    expectVariantUrl = true;
                    Matcher bw = BANDWIDTH_PATTERN.matcher(line);
                    pendingVariantBandwidth = bw.find() ? parseLongSafe(bw.group(1)) : 0L;
                } else if (upper.startsWith("#EXT-X-MAP:")) {
                    Matcher uriM = URI_PATTERN.matcher(line);
                    if (uriM.find() && initMapUrl.isEmpty()) {
                        String resolved = resolveHttpUrl(base, uriM.group(1).trim());
                        if (!resolved.isEmpty()) {
                            initMapUrl = resolved;
                        }
                    }
                }
                continue;
            }

            String resolved = resolveHttpUrl(base, line);
            if (expectVariantUrl) {
                expectVariantUrl = false;
                if (!resolved.isEmpty() && (bestVariantUrl.isEmpty() || pendingVariantBandwidth > bestBandwidth)) {
                    bestBandwidth = pendingVariantBandwidth;
                    bestVariantUrl = resolved;
                }
                pendingVariantBandwidth = -1L;
            } else if (!resolved.isEmpty()) {
                segments.add(resolved);
            }
        }

        return new ParsedPlaylist(isMaster, encrypted, encryptionMethod, bestVariantUrl, initMapUrl, segments);
    }

    private static long parseLongSafe(String raw) {
        try {
            return Long.parseLong(raw);
        } catch (NumberFormatException e) {
            return 0L;
        }
    }

    private static String resolveHttpUrl(URL base, String ref) {
        if (ref == null || ref.isEmpty()) return "";
        try {
            URL resolved = base != null ? new URL(base, ref) : new URL(ref);
            String proto = resolved.getProtocol().toLowerCase(Locale.ROOT);
            if (!"http".equals(proto) && !"https".equals(proto)) {
                return "";
            }
            return resolved.toString();
        } catch (MalformedURLException e) {
            return "";
        }
    }
}
