package com.lfzcoder.learninglibrary;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Bitmap;
import android.media.MediaMetadataRetriever;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.GZIPInputStream;
import java.util.zip.InflaterInputStream;

/**
 * Native Android web scraper, muted login WebView, streaming DASH downloader + MediaMuxer,
 * and Foreground Service bridge for on-device M3 imports.
 */
@CapacitorPlugin(name = "WebScraper")
public class WebScraperPlugin extends Plugin {
    private static final String DEFAULT_UA =
        "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
    private static final String DESKTOP_UA =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
    private static final int DEFAULT_MAX_TEXT_BYTES = 8 * 1024 * 1024;
    private static final int DEFAULT_MAX_FILE_BYTES = 24 * 1024 * 1024;
    private static final int MAX_DOWNLOAD_RETRIES = 3;

    private final ExecutorService ioPool = Executors.newFixedThreadPool(4);
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ConcurrentHashMap<String, AtomicBoolean> taskCancelFlags = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, HttpURLConnection> activeConnections = new ConcurrentHashMap<>();
    private volatile MutedLoginDialog activeLoginDialog = null;

    @Override
    public void load() {
        super.load();
        ioPool.execute(() -> {
            cleanupImportTempDir();
            try {
                NewPipeExtractorHelper.ensureInitialized();
            } catch (Exception ignored) {
            }
        });
    }

    private void cleanupImportTempDir() {
        try {
            File dir = new File(getContext().getCacheDir(), "import_tmp");
            if (!dir.isDirectory()) return;
            File[] files = dir.listFiles();
            if (files == null) return;
            for (File f : files) {
                if (f.isFile()) {
                    //noinspection ResultOfMethodCallIgnored
                    f.delete();
                }
            }
        } catch (Exception ignored) {
        }
    }

    private AtomicBoolean registerTaskFlag(String taskId) {
        if (taskId == null || taskId.isEmpty()) {
            return new AtomicBoolean(false);
        }
        AtomicBoolean flag = new AtomicBoolean(false);
        taskCancelFlags.put(taskId, flag);
        return flag;
    }

    private void unregisterTaskFlag(String taskId, AtomicBoolean flag) {
        if (taskId != null && !taskId.isEmpty()) {
            taskCancelFlags.remove(taskId, flag);
            activeConnections.remove(taskId);
        }
    }

    private File resolveContentDestFile(String destRelPath) throws IOException {
        if (destRelPath == null || destRelPath.trim().isEmpty()) {
            throw new IOException("目标路径不能为空");
        }
        String clean = destRelPath.replace('\\', '/').replaceAll("^/+", "");
        if (clean.contains("..")) {
            throw new IOException("非法目标路径: " + destRelPath);
        }
        File contentRoot = new File(getContext().getFilesDir(), "content").getCanonicalFile();
        File target = new File(contentRoot, clean).getCanonicalFile();
        String rootPath = contentRoot.getPath();
        String targetPath = target.getPath();
        if (!targetPath.equals(rootPath) && !targetPath.startsWith(rootPath + File.separator)) {
            throw new IOException("目标路径超出 App 内容目录范围");
        }
        return target;
    }

    private File getImportTempDir() {
        File dir = new File(getContext().getCacheDir(), "import_tmp");
        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        return dir;
    }

    private static JSObject parseCookieMap(String cookieHeader) {
        JSObject map = new JSObject();
        if (cookieHeader == null || cookieHeader.trim().isEmpty()) {
            return map;
        }
        for (String part : cookieHeader.split(";")) {
            String trimmed = part.trim();
            int eq = trimmed.indexOf('=');
            if (eq > 0) {
                String k = trimmed.substring(0, eq).trim();
                String v = trimmed.substring(eq + 1).trim();
                if (!k.isEmpty()) {
                    map.put(k, v);
                }
            }
        }
        return map;
    }

    // ==================== 1. Login Dialog & CookieManager ====================

    @PluginMethod
    public void openLoginDialog(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || url.trim().isEmpty()) {
            call.reject("缺少登录页 URL");
            return;
        }
        String title = call.getString("title", "站点登录验证（已静音）");
        String hint = call.getString("hint", "完成登录后点击「我已登录，继续」");
        String cookieUrl = call.getString("cookieUrl", url);
        String userAgent = call.getString("userAgent", DEFAULT_UA);

        Activity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("无法打开登录弹窗：Activity 不可用");
            return;
        }

        mainHandler.post(() -> {
            if (activeLoginDialog != null) {
                activeLoginDialog.dismissCancel();
                activeLoginDialog = null;
            }
            MutedLoginDialog dialog = new MutedLoginDialog(
                activity,
                url.trim(),
                title,
                hint,
                cookieUrl,
                userAgent,
                (confirmed, cancelled, cookieHeader) -> {
                    activeLoginDialog = null;
                    JSObject res = new JSObject();
                    res.put("confirmed", confirmed);
                    res.put("cancelled", cancelled);
                    res.put("cookieHeader", cookieHeader != null ? cookieHeader : "");
                    res.put("cookies", parseCookieMap(cookieHeader));
                    call.resolve(res);
                }
            );
            activeLoginDialog = dialog;
            dialog.show();
        });
    }

    @PluginMethod
    public void getCookies(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || url.trim().isEmpty()) {
            call.reject("缺少 URL");
            return;
        }
        try {
            CookieManager cm = CookieManager.getInstance();
            cm.flush();
            String cookieHeader = cm.getCookie(url.trim());
            if (cookieHeader == null) cookieHeader = "";
            JSObject res = new JSObject();
            res.put("cookieHeader", cookieHeader);
            res.put("cookies", parseCookieMap(cookieHeader));
            call.resolve(res);
        } catch (Exception e) {
            call.reject("读取 Cookie 失败: " + e.getMessage());
        }
    }

    @PluginMethod
    public void clearCookies(PluginCall call) {
        mainHandler.post(() -> {
            try {
                CookieManager cm = CookieManager.getInstance();
                cm.removeAllCookies(value -> {
                    cm.flush();
                    JSObject res = new JSObject();
                    res.put("cleared", Boolean.TRUE.equals(value));
                    call.resolve(res);
                });
            } catch (Exception e) {
                call.reject("清理 Cookie 失败: " + e.getMessage());
            }
        });
    }

    // ==================== 2. Native HTTP GET (Text or Streaming File) ====================

    @PluginMethod
    public void httpGet(PluginCall call) {
        String urlStr = call.getString("url", "");
        if (urlStr == null || urlStr.trim().isEmpty()) {
            call.reject("缺少请求 URL");
            return;
        }
        JSObject headersObj = call.getObject("headers");
        String referer = call.getString("referer", "");
        String method = call.getString("method", "GET");
        String resolvedMethod = "HEAD".equalsIgnoreCase(method) ? "HEAD" : "GET";
        int timeoutMs = Math.max(3000, Math.min(120000, call.getInt("timeoutMs", 20000)));
        String responseType = call.getString("responseType", "text");
        String destRelPath = call.getString("destRelPath", "");
        String taskId = call.getString("taskId", "");
        int defaultMax = "file".equals(responseType) ? DEFAULT_MAX_FILE_BYTES : DEFAULT_MAX_TEXT_BYTES;
        int maxBytes = Math.max(64 * 1024, call.getInt("maxBytes", defaultMax));

        AtomicBoolean cancelled = registerTaskFlag(taskId);
        ioPool.execute(() -> {
            HttpURLConnection conn = null;
            File tmpFile = null;
            try {
                if (cancelled.get()) {
                    throw new MediaMuxerHelper.CancelledException();
                }
                conn = openConnectionWithRedirects(urlStr.trim(), headersObj, referer, timeoutMs, -1L, taskId, cancelled, resolvedMethod);
                int status = conn.getResponseCode();
                String finalUrl = conn.getURL().toString();
                String contentType = conn.getContentType() != null ? conn.getContentType() : "";
                if ("HEAD".equals(resolvedMethod)) {
                    JSObject res = new JSObject();
                    res.put("status", status);
                    res.put("finalUrl", finalUrl);
                    res.put("contentType", contentType);
                    res.put("body", "");
                    res.put("bytes", 0);
                    call.resolve(res);
                    return;
                }
                long contentLen = conn.getContentLengthLong();
                if (contentLen > maxBytes) {
                    throw new IOException("响应体超过大小限制");
                }

                InputStream rawIn = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                if (rawIn == null) {
                    JSObject res = new JSObject();
                    res.put("status", status);
                    res.put("finalUrl", finalUrl);
                    res.put("contentType", contentType);
                    res.put("body", "");
                    res.put("bytes", 0);
                    call.resolve(res);
                    return;
                }

                String encoding = conn.getContentEncoding();
                InputStream in;
                try {
                    in = wrapContentEncoding(rawIn, encoding);
                } catch (IOException wrapErr) {
                    try {
                        rawIn.close();
                    } catch (Exception ignored) {
                    }
                    throw wrapErr;
                }

                if ("file".equals(responseType)) {
                    if (status >= 400) {
                        throw new IOException("HTTP " + status);
                    }
                    File destFile = resolveContentDestFile(destRelPath);
                    File parent = destFile.getParentFile();
                    if (parent != null && !parent.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        parent.mkdirs();
                    }
                    tmpFile = File.createTempFile(".download-", ".tmp", parent);
                    long written = 0;
                    try (InputStream is = in; FileOutputStream fos = new FileOutputStream(tmpFile)) {
                        byte[] buf = new byte[32 * 1024];
                        int n;
                        while ((n = is.read(buf)) >= 0) {
                            if (cancelled.get()) {
                                throw new MediaMuxerHelper.CancelledException();
                            }
                            if (n > 0) {
                                written += n;
                                if (written > maxBytes) {
                                    throw new IOException("文件超过大小限制");
                                }
                                fos.write(buf, 0, n);
                            }
                        }
                        fos.flush();
                    }
                    long expected = conn.getContentLengthLong();
                    if (written == 0 || (encoding == null && expected > 0 && written != expected)) {
                        throw new IOException("下载文件为空或不完整");
                    }
                    MediaMuxerHelper.copyOrMoveAtomically(tmpFile, destFile, cancelled);
                    deleteQuietly(tmpFile);
                    tmpFile = null;

                    JSObject res = new JSObject();
                    res.put("status", status);
                    res.put("finalUrl", finalUrl);
                    res.put("contentType", contentType);
                    res.put("bytes", written);
                    res.put("relPath", destRelPath);
                    call.resolve(res);
                } else {
                    ByteArrayOutputStream baos = new ByteArrayOutputStream();
                    long readTotal = 0;
                    try (InputStream is = in) {
                        byte[] buf = new byte[32 * 1024];
                        int n;
                        while ((n = is.read(buf)) >= 0) {
                            if (cancelled.get()) {
                                throw new MediaMuxerHelper.CancelledException();
                            }
                            if (n > 0) {
                                readTotal += n;
                                if (readTotal > maxBytes) {
                                    throw new IOException("响应体超过大小限制");
                                }
                                baos.write(buf, 0, n);
                            }
                        }
                    }
                    String body = new String(baos.toByteArray(), StandardCharsets.UTF_8);
                    JSObject res = new JSObject();
                    res.put("status", status);
                    res.put("finalUrl", finalUrl);
                    res.put("contentType", contentType);
                    res.put("body", body);
                    res.put("bytes", readTotal);
                    call.resolve(res);
                }
            } catch (Exception e) {
                if (tmpFile != null && tmpFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    tmpFile.delete();
                }
                call.reject(e.getMessage() != null ? e.getMessage() : "网络请求失败");
            } finally {
                if (conn != null) {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                    }
                }
                unregisterTaskFlag(taskId, cancelled);
            }
        });
    }

    // ==================== 3. Hidden Muted WebView Page Render ====================

    @SuppressLint("SetJavaScriptEnabled")
    @PluginMethod
    public void renderPage(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || url.trim().isEmpty()) {
            call.reject("缺少页面 URL");
            return;
        }
        int timeoutMs = Math.max(4000, Math.min(45000, call.getInt("timeoutMs", 15000)));
        boolean sniffMode = Boolean.TRUE.equals(call.getBoolean("sniffMode", false));
        int waitMs = Math.max(200, Math.min(6000, call.getInt("waitMs", sniffMode ? 2200 : 1200)));
        String userAgent = call.getString("userAgent", DESKTOP_UA);
        String taskId = call.getString("taskId", "");

        Activity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("Activity 不可用");
            return;
        }

        AtomicBoolean cancelled = registerTaskFlag(taskId);
        AtomicBoolean finished = new AtomicBoolean(false);
        final Map<String, JSObject> sniffedMediaMap = Collections.synchronizedMap(new LinkedHashMap<>());

        mainHandler.post(() -> {
            if (cancelled.get()) {
                unregisterTaskFlag(taskId, cancelled);
                call.reject("导入已取消");
                return;
            }
            final WebView hiddenWv = new WebView(activity);
            final ViewGroup decor = (ViewGroup) activity.getWindow().getDecorView();
            final FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(1, 1);
            hiddenWv.setVisibility(View.INVISIBLE);
            hiddenWv.setAlpha(0f);

            final Runnable[] timeoutGuardHolder = new Runnable[1];
            final Runnable[] extractHolder = new Runnable[1];

            Runnable cleanup = () -> {
                if (timeoutGuardHolder[0] != null) {
                    mainHandler.removeCallbacks(timeoutGuardHolder[0]);
                }
                if (extractHolder[0] != null) {
                    mainHandler.removeCallbacks(extractHolder[0]);
                }
                unregisterTaskFlag(taskId, cancelled);
                try {
                    hiddenWv.stopLoading();
                    hiddenWv.loadUrl("about:blank");
                    hiddenWv.clearHistory();
                    hiddenWv.removeAllViews();
                    if (hiddenWv.getParent() instanceof ViewGroup) {
                        ((ViewGroup) hiddenWv.getParent()).removeView(hiddenWv);
                    }
                    hiddenWv.destroy();
                } catch (Exception ignored) {
                }
            };

            Runnable extractAndResolve = () -> {
                if (!finished.compareAndSet(false, true)) return;
                if (cancelled.get()) {
                    cleanup.run();
                    call.reject("导入已取消");
                    return;
                }
                String extractJs = "(function(){try{return JSON.stringify({"
                    + "title:document.title||'',"
                    + "finalUrl:location.href||'',"
                    + "html:document.documentElement?document.documentElement.outerHTML:''"
                    + "});}catch(e){return JSON.stringify({title:'',finalUrl:'',html:''});}})();";
                hiddenWv.evaluateJavascript(extractJs, raw -> {
                    try {
                        String jsonStr = decodeEvaluateJsString(raw);
                        JSONObject parsed = new JSONObject(jsonStr);
                        JSObject res = new JSObject();
                        res.put("title", parsed.optString("title", ""));
                        res.put("finalUrl", parsed.optString("finalUrl", url));
                        res.put("html", parsed.optString("html", ""));
                        JSArray mediaArr = new JSArray();
                        synchronized (sniffedMediaMap) {
                            for (JSObject item : sniffedMediaMap.values()) {
                                mediaArr.put(item);
                            }
                        }
                        res.put("sniffedMedia", mediaArr);
                        cleanup.run();
                        call.resolve(res);
                    } catch (Exception e) {
                        cleanup.run();
                        call.reject("提取渲染页面失败: " + e.getMessage());
                    }
                });
            };
            extractHolder[0] = extractAndResolve;

            Runnable timeoutGuard = () -> {
                if (!finished.get()) {
                    extractAndResolve.run();
                }
            };
            timeoutGuardHolder[0] = timeoutGuard;

            WebSettings settings = hiddenWv.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setDomStorageEnabled(true);
            // In sniffMode keep MUTE_SCRIPT active while allowing muted autoplay to trigger lazy streams.
            settings.setMediaPlaybackRequiresUserGesture(!sniffMode);
            settings.setBlockNetworkImage(true);
            settings.setLoadsImagesAutomatically(false);
            if (userAgent != null && !userAgent.isEmpty()) {
                settings.setUserAgentString(userAgent);
            }

            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                cm.setAcceptThirdPartyCookies(hiddenWv, true);
            }

            hiddenWv.setWebChromeClient(new WebChromeClient());
            hiddenWv.setWebViewClient(new WebViewClient() {
                @Override
                public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                    try {
                        if (request != null && request.getUrl() != null) {
                            String reqUrl = request.getUrl().toString();
                            String lower = reqUrl.toLowerCase();
                            String pathOnly = lower.split("[?#]", 2)[0];
                            Map<String, String> reqHeaders = request.getRequestHeaders();
                            String acceptHdr = getHeaderIgnoreCase(reqHeaders, "Accept").toLowerCase();
                            String fetchDest = getHeaderIgnoreCase(reqHeaders, "Sec-Fetch-Dest").toLowerCase();
                            String rangeHdr = getHeaderIgnoreCase(reqHeaders, "Range");
                            String detectedKind = null;
                            String streamType = "direct";
                            if (pathOnly.endsWith(".m3u8") || acceptHdr.contains("mpegurl")) {
                                detectedKind = "video";
                                streamType = "hls";
                            } else if (pathOnly.endsWith(".mpd") || acceptHdr.contains("dash+xml")) {
                                detectedKind = "video";
                                streamType = "dash";
                            } else if (pathOnly.endsWith(".mp4") || pathOnly.endsWith(".webm") || pathOnly.endsWith(".mov") || pathOnly.endsWith(".m4v")) {
                                detectedKind = "video";
                            } else if (pathOnly.endsWith(".mp3") || pathOnly.endsWith(".m4a") || pathOnly.endsWith(".wav") || pathOnly.endsWith(".ogg") || pathOnly.endsWith(".aac")) {
                                detectedKind = "audio";
                            } else if ("video".equals(fetchDest) || acceptHdr.contains("video/")) {
                                detectedKind = "video";
                            } else if ("audio".equals(fetchDest) || acceptHdr.contains("audio/")) {
                                detectedKind = "audio";
                            } else if (!rangeHdr.isEmpty() && !pathOnly.endsWith(".js") && !pathOnly.endsWith(".css")
                                && !pathOnly.endsWith(".png") && !pathOnly.endsWith(".jpg") && !pathOnly.endsWith(".jpeg")
                                && !pathOnly.endsWith(".webp") && !pathOnly.endsWith(".woff2") && !pathOnly.endsWith(".svg")) {
                                detectedKind = "video";
                            }
                            if (detectedKind != null && !reqUrl.startsWith("blob:") && !reqUrl.startsWith("data:")) {
                                synchronized (sniffedMediaMap) {
                                    if (!sniffedMediaMap.containsKey(reqUrl) && sniffedMediaMap.size() < 20) {
                                        JSObject item = new JSObject();
                                        item.put("url", reqUrl);
                                        item.put("kind", detectedKind);
                                        item.put("streamType", streamType);
                                        String ref = getHeaderIgnoreCase(reqHeaders, "Referer");
                                        item.put("referer", !ref.isEmpty() ? ref : url);
                                        String reqUa = getHeaderIgnoreCase(reqHeaders, "User-Agent");
                                        if (!reqUa.isEmpty()) {
                                            item.put("userAgent", reqUa);
                                        }
                                        sniffedMediaMap.put(reqUrl, item);
                                    }
                                }
                            }
                        }
                    } catch (Exception ignored) {
                    }
                    return super.shouldInterceptRequest(view, request);
                }

                @Override
                public void onPageStarted(WebView view, String pageUrl, android.graphics.Bitmap favicon) {
                    super.onPageStarted(view, pageUrl, favicon);
                    view.evaluateJavascript(MutedLoginDialog.MUTE_SCRIPT, null);
                }

                @Override
                public void onPageFinished(WebView view, String pageUrl) {
                    super.onPageFinished(view, pageUrl);
                    view.evaluateJavascript(MutedLoginDialog.MUTE_SCRIPT, null);
                    if (sniffMode) {
                        String mutedPlayJs = "(function(){try{"
                            + "document.querySelectorAll('video,audio').forEach(function(v){try{v.muted=true;v.volume=0;if(v.play)v.play().catch(function(){});}catch(e){}});"
                            + "var sels=['.vjs-big-play-button','.dplayer-play-icon','.art-icon-play','.plyr__control--overlaid'];"
                            + "for(var i=0;i<sels.length;i++){var b=document.querySelector(sels[i]);if(b&&b.click){try{b.click();break;}catch(e){}}}"
                            + "}catch(e){}})();";
                        view.evaluateJavascript(mutedPlayJs, null);
                    }
                    if (!finished.get()) {
                        mainHandler.postDelayed(extractAndResolve, waitMs);
                    }
                }
            });

            try {
                decor.addView(hiddenWv, lp);
                mainHandler.postDelayed(timeoutGuard, timeoutMs);
                hiddenWv.loadUrl(url.trim());
            } catch (Exception e) {
                if (finished.compareAndSet(false, true)) {
                    cleanup.run();
                    call.reject("隐藏 WebView 加载失败: " + e.getMessage());
                }
            }
        });
    }

    // ==================== 3b. Native Public Platform Inspection (NewPipeExtractor) ====================

    @PluginMethod
    public void inspectPublicPlatformMedia(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || url.trim().isEmpty()) {
            call.reject("缺少媒体 URL");
            return;
        }
        String trimmedUrl = url.trim();
        ioPool.execute(() -> {
            try {
                NewPipeExtractorHelper.InspectPayload payload = NewPipeExtractorHelper.inspect(trimmedUrl);
                JSObject res = new JSObject();
                res.put("supported", payload.supported);
                res.put("protectedMedia", payload.protectedMedia);
                res.put("platform", payload.platform);
                res.put("mediaType", payload.mediaType);
                res.put("url", payload.url);
                res.put("title", payload.title);
                res.put("author", payload.author);
                res.put("description", payload.description);
                res.put("duration", payload.durationSeconds);
                res.put("poster", payload.poster);
                res.put("reason", payload.reason);
                res.put("error", payload.error);

                JSArray vArr = new JSArray();
                for (NewPipeExtractorHelper.StreamOption opt : payload.videoStreams) {
                    JSObject item = new JSObject();
                    item.put("url", opt.url);
                    item.put("audioUrl", opt.audioUrl);
                    item.put("mime", opt.mime);
                    item.put("ext", opt.ext);
                    item.put("format", opt.format);
                    item.put("codec", opt.codec);
                    item.put("resolution", opt.resolution);
                    item.put("width", opt.width);
                    item.put("height", opt.height);
                    item.put("fps", opt.fps);
                    item.put("bitrate", opt.bitrate);
                    item.put("videoOnly", opt.videoOnly);
                    item.put("hasAudio", opt.hasAudio);
                    item.put("label", opt.label);
                    item.put("shortLabel", opt.shortLabel);
                    vArr.put(item);
                }
                res.put("videoStreams", vArr);

                JSArray aArr = new JSArray();
                for (NewPipeExtractorHelper.AudioOption opt : payload.audioStreams) {
                    JSObject item = new JSObject();
                    item.put("url", opt.url);
                    item.put("mime", opt.mime);
                    item.put("ext", opt.ext);
                    item.put("format", opt.format);
                    item.put("codec", opt.codec);
                    item.put("bitrate", opt.bitrate);
                    item.put("label", opt.label);
                    item.put("hls", opt.hls);
                    aArr.put(item);
                }
                res.put("audioStreams", aArr);

                JSArray sArr = new JSArray();
                for (NewPipeExtractorHelper.SubtitleOption opt : payload.subtitles) {
                    JSObject item = new JSObject();
                    item.put("url", opt.url);
                    item.put("srclang", opt.srclang);
                    item.put("label", opt.label);
                    item.put("ext", opt.ext);
                    item.put("autoGenerated", opt.autoGenerated);
                    sArr.put(item);
                }
                res.put("subtitles", sArr);

                call.resolve(res);
            } catch (Throwable err) {
                JSObject fail = new JSObject();
                fail.put("supported", false);
                fail.put("protectedMedia", false);
                fail.put("platform", "");
                fail.put("mediaType", "video");
                fail.put("url", trimmedUrl);
                fail.put("reason", err.getMessage() != null ? err.getMessage() : "公开平台解析失败");
                fail.put("error", err.getMessage() != null ? err.getMessage() : err.getClass().getSimpleName());
                fail.put("videoStreams", new JSArray());
                fail.put("audioStreams", new JSArray());
                fail.put("subtitles", new JSArray());
                call.resolve(fail);
            }
        });
    }

    // ==================== 4. Streaming Download + Native MediaMuxer ====================

    @PluginMethod
    public void downloadAndMuxMedia(PluginCall call) {
        String taskId = call.getString("taskId", "dl-" + System.currentTimeMillis());
        String videoUrl = call.getString("videoUrl", "");
        String audioUrl = call.getString("audioUrl", "");
        String destRelPath = call.getString("destRelPath", "");
        JSObject headersObj = call.getObject("headers");
        String referer = call.getString("referer", "https://www.bilibili.com/");
        String title = call.getString("title", "正在下载视频");

        if (videoUrl == null || videoUrl.trim().isEmpty()) {
            call.reject("缺少视频流 URL");
            return;
        }
        if (destRelPath == null || destRelPath.trim().isEmpty()) {
            call.reject("缺少目标路径");
            return;
        }

        AtomicBoolean cancelled = registerTaskFlag(taskId);

        ioPool.execute(() -> {
            File tmpDir = getImportTempDir();
            String safePrefix = taskId.replaceAll("[^a-zA-Z0-9_-]", "_");
            File videoTmp = new File(tmpDir, safePrefix + "_video.m4s");
            File audioTmp = (audioUrl != null && !audioUrl.trim().isEmpty())
                ? new File(tmpDir, safePrefix + "_audio.m4s")
                : null;
            File muxedTmp = new File(tmpDir, safePrefix + "_muxed.mp4");
            File destFile = null;

            try {
                destFile = resolveContentDestFile(destRelPath);
                Media3ExportHelper.ensureSufficientDiskSpace(tmpDir, destFile);
                ImportForegroundService.startOrUpdate(getContext(), title, "正在下载视频流…", 5);

                // 1. Download video stream (0% -> 75% if audio present, else 0% -> 95%)
                int videoWeight = audioTmp != null ? 75 : 95;
                streamDownloadWithResume(
                    videoUrl.trim(),
                    videoTmp,
                    headersObj,
                    referer,
                    taskId,
                    cancelled,
                    (downloaded, total) -> {
                        int pct = total > 0 ? (int) Math.min(videoWeight, (downloaded * videoWeight) / total) : 10;
                        emitProgress(taskId, "downloading_video", downloaded, total, pct);
                        ImportForegroundService.startOrUpdate(getContext(), title, "正在下载视频轨 " + pct + "%", pct);
                    }
                );

                // 2. Download audio stream (75% -> 90%)
                if (audioTmp != null) {
                    streamDownloadWithResume(
                        audioUrl.trim(),
                        audioTmp,
                        headersObj,
                        referer,
                        taskId,
                        cancelled,
                        (downloaded, total) -> {
                            int pct = 75 + (total > 0 ? (int) Math.min(15, (downloaded * 15) / total) : 5);
                            emitProgress(taskId, "downloading_audio", downloaded, total, pct);
                            ImportForegroundService.startOrUpdate(getContext(), title, "正在下载音频轨 " + pct + "%", pct);
                        }
                    );
                }

                // 3. Mux or single-track atomic move (90% -> 100%)
                if (cancelled.get()) {
                    throw new MediaMuxerHelper.CancelledException();
                }
                emitProgress(taskId, "muxing", 0, 0, 92);
                ImportForegroundService.startOrUpdate(getContext(), title, "正在无损封装音视频…", 92);

                if (audioTmp != null) {
                    MediaMuxerHelper.muxAudioVideo(videoTmp, audioTmp, muxedTmp, cancelled);
                    MediaMuxerHelper.copyOrMoveAtomically(muxedTmp, destFile, cancelled);
                } else {
                    MediaMuxerHelper.copyOrMoveAtomically(videoTmp, destFile, cancelled);
                }

                long finalBytes = destFile.length();
                emitProgress(taskId, "done", finalBytes, finalBytes, 100);

                JSObject res = new JSObject();
                res.put("relPath", destRelPath);
                res.put("bytes", finalBytes);
                res.put("muxed", audioTmp != null);
                call.resolve(res);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "视频下载合流失败");
            } finally {
                deleteQuietly(videoTmp);
                deleteQuietly(audioTmp);
                deleteQuietly(muxedTmp);
                unregisterTaskFlag(taskId, cancelled);
                if (taskCancelFlags.isEmpty()) {
                    ImportForegroundService.stop(getContext());
                }
            }
        });
    }

    // ==================== 4a. Public Non-Encrypted HLS (.m3u8) -> Local .mp4 ====================

    @PluginMethod
    public void downloadHlsToMp4(PluginCall call) {
        String taskId = call.getString("taskId", "hls-" + System.currentTimeMillis());
        String playlistUrl = call.getString("playlistUrl", "");
        String destRelPath = call.getString("destRelPath", "");
        JSObject headersObj = call.getObject("headers");
        String referer = call.getString("referer", "");
        String title = call.getString("title", "正在下载 HLS 视频");

        if (playlistUrl == null || playlistUrl.trim().isEmpty()) {
            call.reject("缺少 HLS 播放列表 URL");
            return;
        }
        if (destRelPath == null || destRelPath.trim().isEmpty()) {
            call.reject("缺少目标路径");
            return;
        }

        AtomicBoolean cancelled = registerTaskFlag(taskId);
        ioPool.execute(() -> {
            File tmpDir = getImportTempDir();
            String safePrefix = taskId.replaceAll("[^a-zA-Z0-9_-]", "_");
            File media3Tmp = new File(tmpDir, safePrefix + "_hls_media3.mp4");
            File concatTmp = new File(tmpDir, safePrefix + "_hls_concat.ts");
            File muxedTmp = new File(tmpDir, safePrefix + "_hls_muxed.mp4");
            try {
                File destFile = resolveContentDestFile(destRelPath);
                Media3ExportHelper.ensureSufficientDiskSpace(tmpDir, destFile);
                ImportForegroundService.startOrUpdate(getContext(), title, "正在解析 HLS 播放列表…", 5);

                String rawPlaylistUrl = playlistUrl.trim();
                String currentUrl = rawPlaylistUrl;
                HlsPlaylistParser.ParsedPlaylist topParsed = null;
                HlsPlaylistParser.ParsedPlaylist mediaParsed = null;
                for (int hop = 0; hop < 3; hop++) {
                    if (cancelled.get()) throw new MediaMuxerHelper.CancelledException();
                    String text = fetchTextSync(currentUrl, headersObj, referer, 20000, taskId, cancelled);
                    HlsPlaylistParser.ParsedPlaylist parsed = HlsPlaylistParser.parse(text, currentUrl);
                    if (hop == 0) {
                        topParsed = parsed;
                    }
                    mediaParsed = parsed;
                    if (parsed.encrypted) {
                        throw new IOException("该视频流已加密（受站点保护），暂无法离线保存");
                    }
                    if (parsed.isMaster && !parsed.bestVariantUrl.isEmpty()) {
                        currentUrl = parsed.bestVariantUrl;
                        continue;
                    }
                    break;
                }

                // Media3 may select any rendition when given a master with separate audio.
                if (topParsed != null && topParsed.hasSeparateAudio) {
                    java.util.Set<String> playlists = new java.util.LinkedHashSet<>(topParsed.renditionUrls);
                    for (HlsPlaylistParser.Variant variant : topParsed.variants) playlists.add(variant.url);
                    playlists.remove(currentUrl);
                    if (playlists.size() > 32) throw new IOException("HLS 子清单数量过多");
                    for (String child : playlists) {
                        if (child.isEmpty()) throw new IOException("无效的 HLS 子清单地址");
                        String body = fetchTextSync(child, headersObj, referer, 20000, taskId, cancelled);
                        HlsPlaylistParser.ParsedPlaylist rendition = HlsPlaylistParser.parse(body, child);
                        if (rendition.encrypted || rendition.isMaster || !body.trim().startsWith("#EXTM3U")) {
                            throw new IOException("子清单加密或格式不受支持，无法离线保存");
                        }
                    }
                }

                // Prefer Media3 Transformer for multi-bitrate / separate-audio / fMP4 HLS streams.
                // When master playlist has separate audio tracks (#EXT-X-MEDIA:TYPE=AUDIO), pass the master URL so Media3 muxes A+V.
                // Otherwise pass the resolved variant URL (preserving user-selected quality URL when provided directly).
                String media3SourceUrl = (topParsed != null && topParsed.isMaster && topParsed.hasSeparateAudio)
                    ? rawPlaylistUrl
                    : currentUrl;
                Map<String, String> media3Headers = buildMedia3Headers(media3SourceUrl, headersObj, referer);
                String media3Ua = resolveUserAgent(headersObj);

                boolean media3Succeeded = false;
                long finalBytes = 0L;
                try {
                    emitProgress(taskId, "downloading_video", 0, 0, 12);
                    ImportForegroundService.startOrUpdate(getContext(), title, "正在通过 Media3 导出 HLS 视频…", 12);
                    finalBytes = Media3ExportHelper.exportToMp4(
                        getContext(),
                        media3SourceUrl,
                        androidx.media3.common.MimeTypes.APPLICATION_M3U8,
                        media3Headers,
                        media3Ua,
                        media3Tmp,
                        destFile,
                        cancelled,
                        pct -> {
                            emitProgress(taskId, pct >= 90 ? "muxing" : "downloading_video", 0, 0, pct);
                            ImportForegroundService.startOrUpdate(getContext(), title, "正在导出 HLS 视频 " + pct + "%", pct);
                        }
                    );
                    media3Succeeded = true;
                } catch (MediaMuxerHelper.CancelledException ce) {
                    throw ce;
                } catch (Exception media3Err) {
                    // Fallback to legacy single-track public HLS segment downloader + MediaMuxer
                    deleteQuietly(media3Tmp);
                    // Concatenating the video variant alone would silently discard separate audio.
                    if ((topParsed != null && topParsed.hasSeparateAudio) || mediaParsed == null || mediaParsed.segmentUrls.isEmpty()) {
                        throw media3Err;
                    }
                }

                if (!media3Succeeded) {
                    if (mediaParsed == null || mediaParsed.segmentUrls.isEmpty()) {
                        throw new IOException("未在 HLS 播放列表中找到可下载的媒体分片");
                    }
                    if (mediaParsed.segmentUrls.size() > 2000) {
                        throw new IOException("HLS 分片数量过多，暂不支持单次离线封装");
                    }

                    long totalBytesWritten = 0L;
                    final long maxTotalBytes = 512L * 1024L * 1024L;
                    int totalSegs = mediaParsed.segmentUrls.size();
                    try (FileOutputStream fos = new FileOutputStream(concatTmp)) {
                        if (!mediaParsed.initMapUrl.isEmpty()) {
                            totalBytesWritten += appendUrlBytes(mediaParsed.initMapUrl, fos, headersObj, referer, taskId, cancelled, maxTotalBytes - totalBytesWritten);
                        }
                        for (int i = 0; i < totalSegs; i++) {
                            if (cancelled.get()) throw new MediaMuxerHelper.CancelledException();
                            totalBytesWritten += appendUrlBytes(mediaParsed.segmentUrls.get(i), fos, headersObj, referer, taskId, cancelled, maxTotalBytes - totalBytesWritten);
                            int pct = Math.min(88, 10 + ((i + 1) * 78) / totalSegs);
                            if (i == totalSegs - 1 || i % 3 == 0) {
                                emitProgress(taskId, "downloading_video", totalBytesWritten, 0, pct);
                                ImportForegroundService.startOrUpdate(getContext(), title, "正在下载分片 " + (i + 1) + "/" + totalSegs, pct);
                            }
                        }
                        fos.flush();
                    }

                    if (cancelled.get()) throw new MediaMuxerHelper.CancelledException();
                    emitProgress(taskId, "muxing", totalBytesWritten, totalBytesWritten, 92);
                    ImportForegroundService.startOrUpdate(getContext(), title, "正在封装 HLS 视频为 MP4…", 92);
                    MediaMuxerHelper.remuxMediaFile(concatTmp, muxedTmp, cancelled);
                    MediaMuxerHelper.copyOrMoveAtomically(muxedTmp, destFile, cancelled);
                    finalBytes = destFile.length();
                }

                emitProgress(taskId, "done", finalBytes, finalBytes, 100);
                JSObject res = new JSObject();
                res.put("relPath", destRelPath);
                res.put("bytes", finalBytes);
                res.put("muxed", true);
                res.put("engine", media3Succeeded ? "media3" : "legacy");
                call.resolve(res);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "HLS 视频下载封装失败");
            } finally {
                deleteQuietly(media3Tmp);
                deleteQuietly(concatTmp);
                deleteQuietly(muxedTmp);
                unregisterTaskFlag(taskId, cancelled);
                if (taskCancelFlags.isEmpty()) {
                    ImportForegroundService.stop(getContext());
                }
            }
        });
    }

    // ==================== 4a-2. Public Non-Encrypted DASH (.mpd) -> Local .mp4 ====================

    @PluginMethod
    public void downloadDashToMp4(PluginCall call) {
        String taskId = call.getString("taskId", "dash-" + System.currentTimeMillis());
        String manifestUrl = call.getString("manifestUrl", "");
        String destRelPath = call.getString("destRelPath", "");
        JSObject headersObj = call.getObject("headers");
        String referer = call.getString("referer", "");
        String title = call.getString("title", "正在下载 DASH 视频");

        if (manifestUrl == null || manifestUrl.trim().isEmpty()) {
            call.reject("缺少 DASH 清单 URL");
            return;
        }
        if (destRelPath == null || destRelPath.trim().isEmpty()) {
            call.reject("缺少目标路径");
            return;
        }

        AtomicBoolean cancelled = registerTaskFlag(taskId);
        ioPool.execute(() -> {
            File tmpDir = getImportTempDir();
            String safePrefix = taskId.replaceAll("[^a-zA-Z0-9_-]", "_");
            File media3Tmp = new File(tmpDir, safePrefix + "_dash_media3.mp4");
            try {
                File destFile = resolveContentDestFile(destRelPath);
                Media3ExportHelper.ensureSufficientDiskSpace(tmpDir, destFile);
                ImportForegroundService.startOrUpdate(getContext(), title, "正在解析 DASH 清单…", 5);

                String rawManifestUrl = manifestUrl.trim();
                String mpdText = fetchTextSync(rawManifestUrl, headersObj, referer, 20000, taskId, cancelled);
                DashManifestParser.ParsedDash parsed = DashManifestParser.parse(mpdText);
                if (!parsed.valid) {
                    throw new IOException("无效的 DASH (.mpd) 媒体清单");
                }
                if (parsed.encrypted) {
                    throw new IOException("该视频流已加密（受站点保护），暂无法离线保存");
                }

                Map<String, String> media3Headers = buildMedia3Headers(rawManifestUrl, headersObj, referer);
                String media3Ua = resolveUserAgent(headersObj);

                emitProgress(taskId, "downloading_video", 0, 0, 12);
                ImportForegroundService.startOrUpdate(getContext(), title, "正在通过 Media3 导出 DASH 视频…", 12);
                long finalBytes = Media3ExportHelper.exportToMp4(
                    getContext(),
                    rawManifestUrl,
                    androidx.media3.common.MimeTypes.APPLICATION_MPD,
                    media3Headers,
                    media3Ua,
                    media3Tmp,
                    destFile,
                    cancelled,
                    pct -> {
                        emitProgress(taskId, pct >= 90 ? "muxing" : "downloading_video", 0, 0, pct);
                        ImportForegroundService.startOrUpdate(getContext(), title, "正在导出 DASH 视频 " + pct + "%", pct);
                    }
                );

                emitProgress(taskId, "done", finalBytes, finalBytes, 100);
                JSObject res = new JSObject();
                res.put("relPath", destRelPath);
                res.put("bytes", finalBytes);
                res.put("muxed", true);
                res.put("engine", "media3");
                call.resolve(res);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "DASH 视频下载封装失败");
            } finally {
                deleteQuietly(media3Tmp);
                unregisterTaskFlag(taskId, cancelled);
                if (taskCancelFlags.isEmpty()) {
                    ImportForegroundService.stop(getContext());
                }
            }
        });
    }

    // ==================== 4b. Native Video Poster Frame Extraction ====================

    @PluginMethod
    public void extractVideoPoster(PluginCall call) {
        String videoRelPath = call.getString("videoRelPath", "");
        String posterRelPath = call.getString("posterRelPath", "");
        long timeUs = call.getLong("timeUs", 1_000_000L);
        int maxWidth = Math.max(64, Math.min(1920, call.getInt("maxWidth", 960)));

        if (videoRelPath == null || videoRelPath.trim().isEmpty()
            || posterRelPath == null || posterRelPath.trim().isEmpty()) {
            JSObject empty = new JSObject();
            empty.put("ok", false);
            empty.put("relPath", "");
            empty.put("bytes", 0);
            call.resolve(empty);
            return;
        }

        ioPool.execute(() -> {
            MediaMetadataRetriever retriever = new MediaMetadataRetriever();
            Bitmap frame = null;
            Bitmap output = null;
            File tmpFile = null;
            try {
                File videoFile = resolveContentDestFile(videoRelPath.trim());
                File posterFile = resolveContentDestFile(posterRelPath.trim());
                if (!videoFile.isFile() || videoFile.length() == 0) {
                    JSObject empty = new JSObject();
                    empty.put("ok", false);
                    empty.put("relPath", "");
                    empty.put("bytes", 0);
                    call.resolve(empty);
                    return;
                }

                retriever.setDataSource(videoFile.getAbsolutePath());
                if (timeUs > 0) {
                    frame = retriever.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
                }
                if (frame == null) {
                    frame = retriever.getFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
                }
                if (frame == null) {
                    frame = retriever.getFrameAtTime(-1);
                }
                if (frame == null) {
                    JSObject empty = new JSObject();
                    empty.put("ok", false);
                    empty.put("relPath", "");
                    empty.put("bytes", 0);
                    call.resolve(empty);
                    return;
                }

                int srcW = frame.getWidth();
                int srcH = frame.getHeight();
                if (srcW > maxWidth && srcW > 0 && srcH > 0) {
                    int dstH = Math.max(1, Math.round((float) srcH * maxWidth / srcW));
                    output = Bitmap.createScaledBitmap(frame, maxWidth, dstH, true);
                } else {
                    output = frame;
                }

                File parent = posterFile.getParentFile();
                if (parent != null && !parent.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    parent.mkdirs();
                }
                tmpFile = new File(parent != null ? parent : getImportTempDir(),
                    ".poster_" + System.nanoTime() + ".tmp");
                try (FileOutputStream fos = new FileOutputStream(tmpFile)) {
                    boolean ok = output.compress(Bitmap.CompressFormat.JPEG, 82, fos);
                    fos.flush();
                    if (!ok || tmpFile.length() == 0) {
                        throw new IOException("JPEG 编码失败");
                    }
                }
                MediaMuxerHelper.copyOrMoveAtomically(tmpFile, posterFile, null);
                deleteQuietly(tmpFile);
                tmpFile = null;

                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("relPath", posterRelPath.trim());
                res.put("bytes", posterFile.length());
                res.put("width", output.getWidth());
                res.put("height", output.getHeight());
                call.resolve(res);
            } catch (Exception e) {
                JSObject fail = new JSObject();
                fail.put("ok", false);
                fail.put("relPath", "");
                fail.put("bytes", 0);
                fail.put("error", e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName());
                call.resolve(fail);
            } finally {
                deleteQuietly(tmpFile);
                if (output != null && output != frame && !output.isRecycled()) {
                    output.recycle();
                }
                if (frame != null && !frame.isRecycled()) {
                    frame.recycle();
                }
                try {
                    retriever.release();
                } catch (Exception ignored) {
                }
            }
        });
    }

    // ==================== 5. Cancel & Foreground Service Controls ====================

    @PluginMethod
    public void cancelTask(PluginCall call) {
        String taskId = call.getString("taskId", "");
        if (taskId != null && !taskId.isEmpty()) {
            AtomicBoolean flag = taskCancelFlags.get(taskId);
            if (flag != null) {
                flag.set(true);
            }
            HttpURLConnection conn = activeConnections.remove(taskId);
            if (conn != null) {
                ioPool.execute(() -> {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                    }
                });
            }
        }
        mainHandler.post(() -> {
            if (activeLoginDialog != null) {
                activeLoginDialog.dismissCancel();
                activeLoginDialog = null;
            }
        });
        JSObject res = new JSObject();
        res.put("cancelled", true);
        call.resolve(res);
    }

    @PluginMethod
    public void startForeground(PluginCall call) {
        String title = call.getString("title", "正在导入学习资料");
        String message = call.getString("message", "后台处理中…");
        int progress = call.getInt("progress", 0);
        ImportForegroundService.startOrUpdate(getContext(), title, message, progress);
        call.resolve();
    }

    @PluginMethod
    public void updateForeground(PluginCall call) {
        String title = call.getString("title", "正在导入学习资料");
        String message = call.getString("message", "后台处理中…");
        int progress = call.getInt("progress", 0);
        ImportForegroundService.startOrUpdate(getContext(), title, message, progress);
        call.resolve();
    }

    @PluginMethod
    public void stopForeground(PluginCall call) {
        ImportForegroundService.stop(getContext());
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        for (AtomicBoolean flag : taskCancelFlags.values()) {
            flag.set(true);
        }
        for (HttpURLConnection conn : activeConnections.values()) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
            }
        }
        taskCancelFlags.clear();
        activeConnections.clear();
        MutedLoginDialog dlg = activeLoginDialog;
        activeLoginDialog = null;
        if (dlg != null) {
            mainHandler.post(dlg::dismissCancel);
        }
        ImportForegroundService.stop(getContext());
        cleanupImportTempDir();
        ioPool.shutdownNow();
        super.handleOnDestroy();
    }

    // ==================== Internal Streaming Helpers ====================

    private interface ProgressListener {
        void onProgress(long downloaded, long total);
    }

    private void streamDownloadWithResume(
        String urlStr,
        File targetFile,
        JSObject headersObj,
        String referer,
        String taskId,
        AtomicBoolean cancelled,
        ProgressListener listener
    ) throws IOException {
        if (targetFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            targetFile.delete();
        }
        long downloaded = 0;
        long totalBytes = -1;
        IOException lastError = null;

        for (int attempt = 0; attempt < MAX_DOWNLOAD_RETRIES; attempt++) {
            if (cancelled.get()) {
                throw new MediaMuxerHelper.CancelledException();
            }
            HttpURLConnection conn = null;
            try {
                conn = openConnectionWithRedirects(urlStr, headersObj, referer, 30000, downloaded > 0 ? downloaded : -1L, taskId, cancelled, "GET");
                int status = conn.getResponseCode();
                if (status != 200 && status != 206) {
                    throw new IOException("下载流失败 (HTTP " + status + ")");
                }
                if (status == 206) {
                    String range = conn.getHeaderField("Content-Range");
                    if (range == null || !range.startsWith("bytes " + downloaded + "-")) {
                        throw new IOException("断点续传偏移不匹配");
                    }
                    try {
                        long reportedTotal = Long.parseLong(range.substring(range.lastIndexOf('/') + 1));
                        if (reportedTotal <= 0 || (totalBytes > 0 && reportedTotal != totalBytes)) {
                            throw new IOException("分段下载总长度不匹配");
                        }
                        totalBytes = reportedTotal;
                    } catch (NumberFormatException invalid) {
                        throw new IOException("无法确认分段下载总长度", invalid);
                    }
                }
                boolean append = (status == 206 && downloaded > 0);
                if (!append) {
                    downloaded = 0;
                }
                long contentLen = conn.getContentLengthLong();
                if (status == 200) totalBytes = contentLen;

                long lastEmitMs = 0L;
                try (InputStream in = conn.getInputStream(); FileOutputStream fos = new FileOutputStream(targetFile, append)) {
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        if (cancelled.get()) {
                            throw new MediaMuxerHelper.CancelledException();
                        }
                        if (n > 0) {
                            fos.write(buf, 0, n);
                            downloaded += n;
                            long now = System.currentTimeMillis();
                            if (now - lastEmitMs >= 300) {
                                lastEmitMs = now;
                                listener.onProgress(downloaded, totalBytes);
                            }
                        }
                    }
                    fos.flush();
                }
                if (totalBytes > 0 && downloaded != totalBytes) {
                    throw new IOException("下载流长度不完整");
                }
                listener.onProgress(downloaded, totalBytes > 0 ? totalBytes : downloaded);
                if (downloaded <= 0) {
                    throw new IOException("下载流为空");
                }
                return;
            } catch (MediaMuxerHelper.CancelledException e) {
                throw e;
            } catch (IOException e) {
                lastError = e;
                if (attempt + 1 >= MAX_DOWNLOAD_RETRIES) {
                    break;
                }
                try {
                    Thread.sleep(600L * (attempt + 1));
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw new MediaMuxerHelper.CancelledException();
                }
            } finally {
                if (conn != null) {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                    }
                }
            }
        }
        throw lastError != null ? lastError : new IOException("下载流失败");
    }

    private HttpURLConnection openConnectionWithRedirects(
        String startUrl,
        JSObject headersObj,
        String referer,
        int timeoutMs,
        long rangeStart,
        String taskId,
        AtomicBoolean cancelled,
        String method
    ) throws IOException {
        String currentUrl = startUrl;
        String resolvedMethod = (method != null && !method.isEmpty()) ? method : "GET";
        for (int redirect = 0; redirect < 6; redirect++) {
            if (cancelled.get()) {
                throw new MediaMuxerHelper.CancelledException();
            }
            URL url = new URL(currentUrl);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setRequestMethod(resolvedMethod);
            conn.setRequestProperty("User-Agent", DESKTOP_UA);
            conn.setRequestProperty("Accept", "*/*");
            boolean hasRangeHeader = rangeStart >= 0;
            if (!hasRangeHeader && headersObj != null) {
                Iterator<String> rk = headersObj.keys();
                while (rk.hasNext()) {
                    if ("range".equalsIgnoreCase(rk.next())) {
                        hasRangeHeader = true;
                        break;
                    }
                }
            }
            conn.setRequestProperty("Accept-Encoding", hasRangeHeader ? "identity" : "gzip, deflate");

            if (referer != null && !referer.isEmpty()) {
                conn.setRequestProperty("Referer", referer);
            }
            if (rangeStart >= 0) {
                conn.setRequestProperty("Range", "bytes=" + rangeStart + "-");
            }

            boolean hasCustomCookie = false;
            if (headersObj != null) {
                Iterator<String> keys = headersObj.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    String v = headersObj.getString(k);
                    if (k != null && v != null) {
                        if ("cookie".equalsIgnoreCase(k)) {
                            hasCustomCookie = true;
                        }
                        conn.setRequestProperty(k, v);
                    }
                }
            }

            if (!hasCustomCookie) {
                try {
                    String cookie = CookieManager.getInstance().getCookie(currentUrl);
                    if (cookie != null && !cookie.isEmpty()) {
                        conn.setRequestProperty("Cookie", cookie);
                    }
                } catch (Exception ignored) {
                }
            }

            if (taskId != null && !taskId.isEmpty()) {
                activeConnections.put(taskId, conn);
            }

            int status = conn.getResponseCode();
            if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) {
                    throw new IOException("重定向缺少 Location 头");
                }
                currentUrl = new URL(url, loc).toString();
                continue;
            }
            return conn;
        }
        throw new IOException("重定向次数过多");
    }

    private static InputStream wrapContentEncoding(InputStream in, String encoding) throws IOException {
        if (encoding == null) return in;
        String low = encoding.toLowerCase();
        if (low.contains("gzip")) return new GZIPInputStream(in);
        if (low.contains("deflate")) return new InflaterInputStream(in);
        return in;
    }

    private void emitProgress(String taskId, String phase, long downloaded, long total, int percent) {
        JSObject payload = new JSObject();
        payload.put("taskId", taskId);
        payload.put("phase", phase);
        payload.put("downloadedBytes", downloaded);
        payload.put("totalBytes", total);
        payload.put("percent", percent);
        notifyListeners("downloadProgress", payload);
    }

    private static String decodeEvaluateJsString(String raw) {
        if (raw == null || "null".equals(raw)) return "{}";
        try {
            // evaluateJavascript returns a JSON-encoded string literal like "\"{\\\"title\\\":...}\""
            return new JSONObject("{\"v\":" + raw + "}").getString("v");
        } catch (JSONException e) {
            return raw;
        }
    }

    private String fetchTextSync(
        String urlStr,
        JSObject headersObj,
        String referer,
        int timeoutMs,
        String taskId,
        AtomicBoolean cancelled
    ) throws IOException {
        HttpURLConnection conn = null;
        try {
            conn = openConnectionWithRedirects(urlStr, headersObj, referer, timeoutMs, -1L, taskId, cancelled, "GET");
            int status = conn.getResponseCode();
            if (status >= 400) {
                throw new IOException("获取播放列表失败 (HTTP " + status + ")");
            }
            InputStream rawIn = conn.getInputStream();
            if (rawIn == null) return "";
            try (InputStream in = wrapContentEncoding(rawIn, conn.getContentEncoding())) {
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                byte[] buf = new byte[16 * 1024];
                int n;
                long total = 0;
                while ((n = in.read(buf)) >= 0) {
                    if (cancelled.get()) throw new MediaMuxerHelper.CancelledException();
                    if (n > 0) {
                        total += n;
                        if (total > 2 * 1024 * 1024) throw new IOException("HLS 播放列表过大");
                        baos.write(buf, 0, n);
                    }
                }
                return new String(baos.toByteArray(), StandardCharsets.UTF_8);
            }
        } finally {
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private long appendUrlBytes(
        String urlStr,
        FileOutputStream fos,
        JSObject headersObj,
        String referer,
        String taskId,
        AtomicBoolean cancelled,
        long remainingBudget
    ) throws IOException {
        if (remainingBudget <= 0) {
            throw new IOException("HLS 视频总大小超过 512MB 限制");
        }
        HttpURLConnection conn = null;
        try {
            conn = openConnectionWithRedirects(urlStr, headersObj, referer, 25000, -1L, taskId, cancelled, "GET");
            int status = conn.getResponseCode();
            if (status >= 400) {
                throw new IOException("下载 HLS 分片失败 (HTTP " + status + ")");
            }
            long written = 0;
            try (InputStream in = conn.getInputStream()) {
                byte[] buf = new byte[32 * 1024];
                int n;
                while ((n = in.read(buf)) >= 0) {
                    if (cancelled.get()) throw new MediaMuxerHelper.CancelledException();
                    if (n > 0) {
                        written += n;
                        if (written > remainingBudget) {
                            throw new IOException("HLS 视频总大小超过 512MB 限制");
                        }
                        fos.write(buf, 0, n);
                    }
                }
            }
            return written;
        } finally {
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private Map<String, String> buildMedia3Headers(String urlStr, JSObject headersObj, String referer) {
        Map<String, String> out = new LinkedHashMap<>();
        if (referer != null && !referer.trim().isEmpty()) {
            out.put("Referer", referer.trim());
        }
        boolean hasCookie = false;
        if (headersObj != null) {
            Iterator<String> keys = headersObj.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                String v = headersObj.getString(k);
                if (k != null && v != null && !v.isEmpty()) {
                    if ("user-agent".equalsIgnoreCase(k)) {
                        continue; // Passed separately via DefaultHttpDataSource.Factory.setUserAgent
                    }
                    if ("cookie".equalsIgnoreCase(k)) {
                        hasCookie = true;
                    }
                    out.put(k, v);
                }
            }
        }
        if (!hasCookie && urlStr != null && !urlStr.isEmpty()) {
            try {
                String cookie = CookieManager.getInstance().getCookie(urlStr);
                if (cookie != null && !cookie.isEmpty()) {
                    out.put("Cookie", cookie);
                }
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    private String resolveUserAgent(JSObject headersObj) {
        if (headersObj != null) {
            Iterator<String> keys = headersObj.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                if ("user-agent".equalsIgnoreCase(k)) {
                    String v = headersObj.getString(k);
                    if (v != null && !v.trim().isEmpty()) {
                        return v.trim();
                    }
                }
            }
        }
        return DESKTOP_UA;
    }

    private static String getHeaderIgnoreCase(Map<String, String> headers, String key) {
        if (headers == null || key == null) return "";
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            if (entry.getKey() != null && entry.getKey().equalsIgnoreCase(key) && entry.getValue() != null) {
                return entry.getValue();
            }
        }
        return "";
    }

    private static void deleteQuietly(File file) {
        if (file != null && file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }
}
