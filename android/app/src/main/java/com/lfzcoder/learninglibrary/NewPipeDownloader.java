package com.lfzcoder.learninglibrary;

import org.schabi.newpipe.extractor.downloader.Downloader;
import org.schabi.newpipe.extractor.downloader.Request;
import org.schabi.newpipe.extractor.downloader.Response;
import org.schabi.newpipe.extractor.exceptions.ReCaptchaException;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.zip.GZIPInputStream;
import java.util.zip.InflaterInputStream;

/**
 * Lightweight HttpURLConnection-backed Downloader for TeamNewPipe/NewPipeExtractor.
 * Strictly for public, non-DRM media inspection; never bypasses CAPTCHA or anti-bot gates.
 */
public final class NewPipeDownloader extends Downloader {
    public static final String USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; rv:128.0) Gecko/20100101 Firefox/128.0";
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 20_000;
    private static final int MAX_REDIRECTS = 5;
    private static final int MAX_BODY_BYTES = 8 * 1024 * 1024;

    private static volatile NewPipeDownloader instance;

    private NewPipeDownloader() {}

    public static NewPipeDownloader getInstance() {
        if (instance == null) {
            synchronized (NewPipeDownloader.class) {
                if (instance == null) {
                    instance = new NewPipeDownloader();
                }
            }
        }
        return instance;
    }

    @Override
    public Response execute(Request request) throws IOException, ReCaptchaException {
        final String httpMethod = request.httpMethod() != null ? request.httpMethod() : "GET";
        final byte[] dataToSend = request.dataToSend();
        final Map<String, List<String>> reqHeaders = request.headers();

        String currentUrl = request.url();
        HttpURLConnection conn = null;

        for (int redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
            URL parsedUrl = new URL(currentUrl);
            conn = (HttpURLConnection) parsedUrl.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod(httpMethod);
            conn.setRequestProperty("User-Agent", USER_AGENT);
            conn.setRequestProperty("Accept-Encoding", "gzip, deflate");

            if (reqHeaders != null) {
                for (Map.Entry<String, List<String>> pair : reqHeaders.entrySet()) {
                    String headerName = pair.getKey();
                    List<String> values = pair.getValue();
                    if (headerName == null || values == null || values.isEmpty()) continue;
                    if (values.size() == 1) {
                        conn.setRequestProperty(headerName, values.get(0));
                    } else {
                        StringBuilder joined = new StringBuilder();
                        for (int i = 0; i < values.size(); i++) {
                            if (i > 0) joined.append(", ");
                            joined.append(values.get(i));
                        }
                        conn.setRequestProperty(headerName, joined.toString());
                    }
                }
            }

            if (dataToSend != null && dataToSend.length > 0 && !"GET".equalsIgnoreCase(httpMethod) && !"HEAD".equalsIgnoreCase(httpMethod)) {
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(dataToSend.length);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(dataToSend);
                    os.flush();
                }
            }

            int statusCode = conn.getResponseCode();
            if (statusCode == 301 || statusCode == 302 || statusCode == 303 || statusCode == 307 || statusCode == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.trim().isEmpty()) {
                    throw new IOException("重定向缺少 Location 头");
                }
                currentUrl = new URL(parsedUrl, loc.trim()).toString();
                continue;
            }

            if (statusCode == 429) {
                String latestUrl = conn.getURL() != null ? conn.getURL().toString() : currentUrl;
                conn.disconnect();
                throw new ReCaptchaException("reCaptcha Challenge requested", latestUrl);
            }

            String responseMessage = conn.getResponseMessage() != null ? conn.getResponseMessage() : "";
            String latestUrl = conn.getURL() != null ? conn.getURL().toString() : currentUrl;

            Map<String, List<String>> cleanHeaders = new LinkedHashMap<>();
            Map<String, List<String>> rawHeaders = conn.getHeaderFields();
            if (rawHeaders != null) {
                for (Map.Entry<String, List<String>> entry : rawHeaders.entrySet()) {
                    if (entry.getKey() != null && entry.getValue() != null) {
                        cleanHeaders.put(entry.getKey(), entry.getValue());
                    }
                }
            }

            String responseBody = "";
            if (!"HEAD".equalsIgnoreCase(httpMethod)) {
                InputStream rawStream = statusCode >= 400 ? conn.getErrorStream() : conn.getInputStream();
                if (rawStream != null) {
                    responseBody = readStreamToString(rawStream, conn.getContentEncoding());
                }
            }
            conn.disconnect();
            return new Response(statusCode, responseMessage, cleanHeaders, responseBody, latestUrl);
        }

        if (conn != null) {
            conn.disconnect();
        }
        throw new IOException("重定向次数过多");
    }

    private static String readStreamToString(InputStream rawIn, String contentEncoding) throws IOException {
        InputStream in = rawIn;
        if (contentEncoding != null) {
            String enc = contentEncoding.trim().toLowerCase();
            if ("gzip".equals(enc)) {
                in = new GZIPInputStream(rawIn);
            } else if ("deflate".equals(enc)) {
                in = new InflaterInputStream(rawIn);
            }
        }
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        try (InputStream is = in) {
            byte[] buf = new byte[16 * 1024];
            int total = 0;
            int n;
            while ((n = is.read(buf)) >= 0) {
                if (n > 0) {
                    total += n;
                    if (total > MAX_BODY_BYTES) {
                        throw new IOException("响应体超过大小限制");
                    }
                    baos.write(buf, 0, n);
                }
            }
        }
        return new String(baos.toByteArray(), StandardCharsets.UTF_8);
    }
}
