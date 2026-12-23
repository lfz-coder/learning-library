package com.lfzcoder.learninglibrary;

import org.junit.Test;

import static org.junit.Assert.*;

public class DashManifestParserTest {
    @Test
    public void parsesPublicNonEncryptedDashManifest() {
        String mpd = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
            + "<MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\" type=\"static\" mediaPresentationDuration=\"PT2M\">\n"
            + "  <Period>\n"
            + "    <AdaptationSet mimeType=\"video/mp4\">\n"
            + "      <Representation id=\"v720\" mimeType=\"video/mp4\" codecs=\"avc1.64001f\" bandwidth=\"2400000\" width=\"1280\" height=\"720\" />\n"
            + "    </AdaptationSet>\n"
            + "    <AdaptationSet mimeType=\"audio/mp4\">\n"
            + "      <Representation id=\"a128\" mimeType=\"audio/mp4\" codecs=\"mp4a.40.2\" bandwidth=\"128000\" />\n"
            + "    </AdaptationSet>\n"
            + "  </Period>\n"
            + "</MPD>";
        DashManifestParser.ParsedDash parsed = DashManifestParser.parse(mpd);
        assertTrue(parsed.valid);
        assertFalse(parsed.encrypted);
        assertEquals(2, parsed.representations.size());
        assertEquals("v720", parsed.representations.get(0).id);
        assertEquals(1280, parsed.representations.get(0).width);
        assertEquals(720, parsed.representations.get(0).height);
        assertEquals(2400000L, parsed.representations.get(0).bandwidth);
        assertEquals("audio/mp4", parsed.representations.get(1).mimeType);
    }

    @Test
    public void rejectsContentProtectionAndWidevineDrmManifests() {
        String drmMpd = "<MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\">\n"
            + "  <Period>\n"
            + "    <AdaptationSet mimeType=\"video/mp4\">\n"
            + "      <ContentProtection schemeIdUri=\"urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed\" />\n"
            + "      <Representation id=\"v1\" bandwidth=\"1000000\" />\n"
            + "    </AdaptationSet>\n"
            + "  </Period>\n"
            + "</MPD>";
        DashManifestParser.ParsedDash parsed = DashManifestParser.parse(drmMpd);
        assertTrue(parsed.valid);
        assertTrue(parsed.encrypted);
        assertEquals("ContentProtection/DRM", parsed.encryptionReason);
    }

    @Test
    public void rejectsNonMpdHtmlPayload() {
        DashManifestParser.ParsedDash parsed = DashManifestParser.parse("<html><body>Access Denied</body></html>");
        assertFalse(parsed.valid);
        assertFalse(parsed.encrypted);
    }
}
