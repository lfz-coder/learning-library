package com.lfzcoder.learninglibrary;

import org.junit.Test;
import org.schabi.newpipe.extractor.exceptions.AgeRestrictedContentException;
import org.schabi.newpipe.extractor.exceptions.ContentNotAvailableException;
import org.schabi.newpipe.extractor.exceptions.GeographicRestrictionException;
import org.schabi.newpipe.extractor.exceptions.PaidContentException;
import org.schabi.newpipe.extractor.exceptions.ReCaptchaException;

import java.io.IOException;
import java.util.Arrays;
import java.util.List;

import static org.junit.Assert.*;

public class NewPipeExtractorHelperTest {

    @Test
    public void detectsSupportedPublicPlatformsAndIgnoresOthers() {
        assertEquals(NewPipeExtractorHelper.PLATFORM_YOUTUBE,
            NewPipeExtractorHelper.detectPlatform("https://www.youtube.com/watch?v=dQw4w9WgXcQ"));
        assertEquals(NewPipeExtractorHelper.PLATFORM_YOUTUBE,
            NewPipeExtractorHelper.detectPlatform("https://youtu.be/dQw4w9WgXcQ"));
        assertEquals(NewPipeExtractorHelper.PLATFORM_SOUNDCLOUD,
            NewPipeExtractorHelper.detectPlatform("https://soundcloud.com/artist/public-track"));
        assertEquals(NewPipeExtractorHelper.PLATFORM_BANDCAMP,
            NewPipeExtractorHelper.detectPlatform("https://artist.bandcamp.com/track/open-song"));
        assertEquals(NewPipeExtractorHelper.PLATFORM_PEERTUBE,
            NewPipeExtractorHelper.detectPlatform("https://framatube.org/w/abc123XYZ"));
        assertEquals(NewPipeExtractorHelper.PLATFORM_PEERTUBE,
            NewPipeExtractorHelper.detectPlatform("https://peertube.example.org/videos/watch/123456"));
        assertEquals(NewPipeExtractorHelper.PLATFORM_MEDIACCC,
            NewPipeExtractorHelper.detectPlatform("https://media.ccc.de/v/38c3-opening"));

        assertNull(NewPipeExtractorHelper.detectPlatform("https://www.bilibili.com/video/BV1Ha4y1v7Kp"));
        assertNull(NewPipeExtractorHelper.detectPlatform("https://example.com/article/hello"));
        assertNull(NewPipeExtractorHelper.detectPlatform("not-a-url"));
    }

    @Test
    public void hlsAudioIsNotAProgressiveMuxInput() {
        NewPipeExtractorHelper.AudioOption playlist = new NewPipeExtractorHelper.AudioOption(
            "https://cdn.example/playlist", "audio/mp4", ".m4a", "M4A", "aac", 128, "audio", true
        );
        assertNull(NewPipeExtractorHelper.pickBestMuxAudio(Arrays.asList(playlist)));
    }

    @Test
    public void identifiesPureAudioPlatformsAndRanksAudioStreams() {
        assertTrue(NewPipeExtractorHelper.isAudioOnlyPlatform(NewPipeExtractorHelper.PLATFORM_SOUNDCLOUD));
        assertTrue(NewPipeExtractorHelper.isAudioOnlyPlatform(NewPipeExtractorHelper.PLATFORM_BANDCAMP));
        assertFalse(NewPipeExtractorHelper.isAudioOnlyPlatform(NewPipeExtractorHelper.PLATFORM_YOUTUBE));
        assertFalse(NewPipeExtractorHelper.isAudioOnlyPlatform(NewPipeExtractorHelper.PLATFORM_PEERTUBE));
        assertFalse(NewPipeExtractorHelper.isAudioOnlyPlatform(NewPipeExtractorHelper.PLATFORM_MEDIACCC));

        NewPipeExtractorHelper.AudioOption opus = new NewPipeExtractorHelper.AudioOption(
            "https://cdn.example/a.webm", "audio/webm", ".webm", "WEBMA", "opus", 160, "WEBMA 音频 (160 kbps)"
        );
        NewPipeExtractorHelper.AudioOption mp3 = new NewPipeExtractorHelper.AudioOption(
            "https://cdn.example/a.mp3", "audio/mpeg", ".mp3", "MP3", "mp3", 128, "MP3 音频 (128 kbps)"
        );
        NewPipeExtractorHelper.AudioOption m4aLow = new NewPipeExtractorHelper.AudioOption(
            "https://cdn.example/a64.m4a", "audio/mp4", ".m4a", "M4A", "mp4a.40.2", 64, "M4A 音频 (64 kbps)"
        );
        NewPipeExtractorHelper.AudioOption m4aHigh = new NewPipeExtractorHelper.AudioOption(
            "https://cdn.example/a128.m4a", "audio/mp4", ".m4a", "M4A", "mp4a.40.2", 128, "M4A 音频 (128 kbps)"
        );

        List<NewPipeExtractorHelper.AudioOption> ranked = NewPipeExtractorHelper.rankAudioOptions(
            Arrays.asList(opus, mp3, m4aLow, m4aHigh)
        );
        assertEquals("https://cdn.example/a128.m4a", ranked.get(0).url);
        assertEquals("https://cdn.example/a64.m4a", ranked.get(1).url);
        assertEquals("https://cdn.example/a.mp3", ranked.get(2).url);
        assertEquals("https://cdn.example/a.webm", ranked.get(3).url);
        assertEquals("https://cdn.example/a128.m4a", NewPipeExtractorHelper.pickBestMuxAudio(ranked).url);
    }

    @Test
    public void deduplicatesAndSortsProgressiveAndVideoOnlyStreamsByResolutionAndCodec() {
        NewPipeExtractorHelper.StreamOption p360 = new NewPipeExtractorHelper.StreamOption(
            "https://cdn.example/360.mp4", "", "video/mp4", ".mp4", "MPEG_4", "H.264",
            "360P", 640, 360, 30, 600_000, false, true, "360P (MP4)", "360P"
        );
        NewPipeExtractorHelper.StreamOption p1080Webm = new NewPipeExtractorHelper.StreamOption(
            "https://cdn.example/1080.webm", "https://cdn.example/a128.m4a", "video/webm", ".webm", "WEBM", "VP9",
            "1080P", 1920, 1080, 30, 3_500_000, true, true, "1080P (WEBM)", "1080P"
        );
        NewPipeExtractorHelper.StreamOption p1080Mp4 = new NewPipeExtractorHelper.StreamOption(
            "https://cdn.example/1080.mp4", "https://cdn.example/a128.m4a", "video/mp4", ".mp4", "MPEG_4", "H.264",
            "1080P", 1920, 1080, 30, 3_000_000, true, true, "1080P (MP4)", "1080P"
        );
        NewPipeExtractorHelper.StreamOption p720Prog = new NewPipeExtractorHelper.StreamOption(
            "https://cdn.example/720.mp4", "", "video/mp4", ".mp4", "MPEG_4", "H.264",
            "720P", 1280, 720, 30, 1_800_000, false, true, "720P (MP4)", "720P"
        );

        List<NewPipeExtractorHelper.StreamOption> sorted = NewPipeExtractorHelper.deduplicateAndSortVideoOptions(
            Arrays.asList(p360, p1080Webm, p1080Mp4, p720Prog)
        );

        assertEquals(3, sorted.size());
        // Highest resolution first, MP4/H.264 wins over WebM/VP9 at 1080P
        assertEquals(1080, sorted.get(0).height);
        assertEquals("https://cdn.example/1080.mp4", sorted.get(0).url);
        assertTrue(sorted.get(0).videoOnly);
        assertEquals("https://cdn.example/a128.m4a", sorted.get(0).audioUrl);

        assertEquals(720, sorted.get(1).height);
        assertFalse(sorted.get(1).videoOnly);

        assertEquals(360, sorted.get(2).height);
    }

    @Test
    public void prioritizesChineseThenEnglishSubtitlesAndManualOverAuto() {
        NewPipeExtractorHelper.SubtitleOption frManual = new NewPipeExtractorHelper.SubtitleOption(
            "https://cdn.example/fr.vtt", "fr", "Français", ".vtt", false
        );
        NewPipeExtractorHelper.SubtitleOption enManual = new NewPipeExtractorHelper.SubtitleOption(
            "https://cdn.example/en.vtt", "en", "英文字幕", ".vtt", false
        );
        NewPipeExtractorHelper.SubtitleOption zhAuto = new NewPipeExtractorHelper.SubtitleOption(
            "https://cdn.example/zh-auto.vtt", "zh-Hans", "中文字幕 (自动)", ".vtt", true
        );
        NewPipeExtractorHelper.SubtitleOption zhManualSrt = new NewPipeExtractorHelper.SubtitleOption(
            "https://cdn.example/zh.srt", "zh-Hans", "中文字幕", ".srt", false
        );
        NewPipeExtractorHelper.SubtitleOption zhManualVtt = new NewPipeExtractorHelper.SubtitleOption(
            "https://cdn.example/zh.vtt", "zh-Hans", "中文字幕", ".vtt", false
        );

        List<NewPipeExtractorHelper.SubtitleOption> ranked = NewPipeExtractorHelper.rankSubtitles(
            Arrays.asList(frManual, enManual, zhAuto, zhManualSrt, zhManualVtt)
        );

        assertEquals("https://cdn.example/zh.vtt", ranked.get(0).url);
        assertFalse(ranked.get(0).autoGenerated);
        assertEquals("https://cdn.example/zh-auto.vtt", ranked.get(1).url);
        assertEquals("https://cdn.example/en.vtt", ranked.get(2).url);
        assertEquals("https://cdn.example/fr.vtt", ranked.get(3).url);
    }

    @Test
    public void gracefullyDegradesProtectedAndNetworkErrors() {
        NewPipeExtractorHelper.InspectPayload age = NewPipeExtractorHelper.buildErrorPayload(
            NewPipeExtractorHelper.PLATFORM_YOUTUBE,
            "https://www.youtube.com/watch?v=age123",
            new AgeRestrictedContentException("Age restricted")
        );
        assertFalse(age.supported);
        assertTrue(age.protectedMedia);
        assertTrue(age.reason.contains("年龄限制"));

        NewPipeExtractorHelper.InspectPayload paid = NewPipeExtractorHelper.buildErrorPayload(
            NewPipeExtractorHelper.PLATFORM_YOUTUBE,
            "https://www.youtube.com/watch?v=paid123",
            new PaidContentException("Members only")
        );
        assertFalse(paid.supported);
        assertTrue(paid.protectedMedia);
        assertTrue(paid.reason.contains("会员"));

        NewPipeExtractorHelper.InspectPayload geo = NewPipeExtractorHelper.buildErrorPayload(
            NewPipeExtractorHelper.PLATFORM_YOUTUBE,
            "https://www.youtube.com/watch?v=geo123",
            new GeographicRestrictionException("Geo blocked")
        );
        assertFalse(geo.supported);
        assertTrue(geo.protectedMedia);
        assertTrue(geo.reason.contains("地区"));

        NewPipeExtractorHelper.InspectPayload captcha = NewPipeExtractorHelper.buildErrorPayload(
            NewPipeExtractorHelper.PLATFORM_YOUTUBE,
            "https://www.youtube.com/watch?v=cap123",
            new ReCaptchaException("rate limited", "https://www.youtube.com/watch?v=cap123")
        );
        assertFalse(captcha.supported);
        assertTrue(captcha.protectedMedia);
        assertTrue(captcha.reason.contains("验证"));

        NewPipeExtractorHelper.InspectPayload unavail = NewPipeExtractorHelper.buildErrorPayload(
            NewPipeExtractorHelper.PLATFORM_YOUTUBE,
            "https://www.youtube.com/watch?v=gone123",
            new ContentNotAvailableException("Video unavailable")
        );
        assertFalse(unavail.supported);
        assertTrue(unavail.protectedMedia);

        NewPipeExtractorHelper.InspectPayload netErr = NewPipeExtractorHelper.buildErrorPayload(
            NewPipeExtractorHelper.PLATFORM_PEERTUBE,
            "https://framatube.org/w/net123",
            new IOException("Connection timed out")
        );
        assertFalse(netErr.supported);
        assertFalse(netErr.protectedMedia);
        assertTrue(netErr.reason.contains("Connection timed out"));
    }
}
