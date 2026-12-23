package com.lfzcoder.learninglibrary;

import org.junit.Test;

import static org.junit.Assert.*;

public class HlsPlaylistParserTest {
    @Test
    public void rejectsEncryptedSessionKey() {
        assertTrue(HlsPlaylistParser.parse("#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI=\"key\"", "https://example.org/master.m3u8").encrypted);
    }

    @Test
    public void parsesMasterPlaylistAndSelectsHighestBandwidth() {
        String master = "#EXTM3U\n"
            + "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n"
            + "360p/index.m3u8\n"
            + "#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720\n"
            + "720p/index.m3u8\n";
        HlsPlaylistParser.ParsedPlaylist parsed = HlsPlaylistParser.parse(master, "https://cdn.example.com/hls/master.m3u8");
        assertTrue(parsed.isMaster);
        assertFalse(parsed.encrypted);
        assertEquals("https://cdn.example.com/hls/720p/index.m3u8", parsed.bestVariantUrl);
    }

    @Test
    public void parsesMediaSegmentsAndInitMap() {
        String media = "#EXTM3U\n"
            + "#EXT-X-VERSION:7\n"
            + "#EXT-X-MAP:URI=\"init.mp4\"\n"
            + "#EXTINF:4.0,\n"
            + "seg0.m4s\n"
            + "#EXTINF:4.0,\n"
            + "seg1.m4s\n"
            + "#EXT-X-ENDLIST\n";
        HlsPlaylistParser.ParsedPlaylist parsed = HlsPlaylistParser.parse(media, "https://cdn.example.com/hls/720p/index.m3u8");
        assertFalse(parsed.isMaster);
        assertFalse(parsed.encrypted);
        assertEquals("https://cdn.example.com/hls/720p/init.mp4", parsed.initMapUrl);
        assertEquals(2, parsed.segmentUrls.size());
        assertEquals("https://cdn.example.com/hls/720p/seg0.m4s", parsed.segmentUrls.get(0));
        assertEquals("https://cdn.example.com/hls/720p/seg1.m4s", parsed.segmentUrls.get(1));
    }

    @Test
    public void detectsEncryptedPlaylistAndAllowsMethodNone() {
        String encrypted = "#EXTM3U\n"
            + "#EXT-X-KEY:METHOD=AES-128,URI=\"https://cdn.example.com/key\"\n"
            + "#EXTINF:6.0,\n"
            + "seg0.ts\n";
        HlsPlaylistParser.ParsedPlaylist encParsed = HlsPlaylistParser.parse(encrypted, "https://cdn.example.com/enc/index.m3u8");
        assertTrue(encParsed.encrypted);
        assertEquals("AES-128", encParsed.encryptionMethod);

        String clear = "#EXTM3U\n"
            + "#EXT-X-KEY:METHOD=NONE\n"
            + "#EXTINF:6.0,\n"
            + "seg0.ts\n";
        HlsPlaylistParser.ParsedPlaylist clearParsed = HlsPlaylistParser.parse(clear, "https://cdn.example.com/clear/index.m3u8");
        assertFalse(clearParsed.encrypted);
        assertEquals(1, clearParsed.segmentUrls.size());
    }

    @Test
    public void detectsSeparateAudioTrackAndAllVariantsInMasterPlaylist() {
        String master = "#EXTM3U\n"
            + "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"Chinese\",DEFAULT=YES,URI=\"audio/zh.m3u8\"\n"
            + "#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,CODECS=\"avc1.4d401f,mp4a.40.2\",AUDIO=\"audio\"\n"
            + "video/480p.m3u8\n"
            + "#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1920x1080,CODECS=\"avc1.640028,mp4a.40.2\",AUDIO=\"audio\"\n"
            + "video/1080p.m3u8\n";
        HlsPlaylistParser.ParsedPlaylist parsed = HlsPlaylistParser.parse(master, "https://cdn.example.com/stream/master.m3u8");
        assertTrue(parsed.isMaster);
        assertTrue(parsed.hasSeparateAudio);
        assertFalse(parsed.renditionUrls.isEmpty());
        assertFalse(parsed.encrypted);
        assertEquals(2, parsed.variants.size());
        assertEquals("1920x1080", parsed.variants.get(1).resolution);
        assertEquals("https://cdn.example.com/stream/video/1080p.m3u8", parsed.bestVariantUrl);
    }
}
