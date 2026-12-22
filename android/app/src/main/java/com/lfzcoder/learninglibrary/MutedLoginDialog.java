package com.lfzcoder.learninglibrary;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.Dialog;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.concurrent.atomic.AtomicBoolean;

/**
 * In-app strictly muted WebView login modal for authenticating with sites like Bilibili / CSDN.
 * - Top bar shows site hint + "我已登录，继续" + "取消".
 * - Enforces silent playback (mediaPlaybackRequiresUserGesture + JS mute injection).
 * - Flushes CookieManager on confirm and destroys WebView cleanly on confirm/cancel/back.
 */
public final class MutedLoginDialog {
    public interface Callback {
        void onResult(boolean confirmed, boolean cancelled, String cookieHeader);
    }

    /** Injected into both login WebView and hidden render WebView to guarantee zero sound. */
    public static final String MUTE_SCRIPT =
        "(function(){"
            + "try{"
            + "  var muteEl=function(el){try{el.muted=true;el.volume=0;el.autoplay=false;}catch(e){}};"
            + "  document.querySelectorAll('video,audio').forEach(muteEl);"
            + "  var proto=window.HTMLMediaElement&&window.HTMLMediaElement.prototype;"
            + "  if(proto&&!proto.__llMuted){"
            + "    proto.__llMuted=true;"
            + "    var origPlay=proto.play;"
            + "    proto.play=function(){try{this.muted=true;this.volume=0;}catch(e){}return origPlay?origPlay.apply(this,arguments):Promise.resolve();};"
            + "  }"
            + "  var AC=window.AudioContext||window.webkitAudioContext;"
            + "  if(AC&&!AC.__llMuted){"
            + "    var origResume=AC.prototype&&AC.prototype.resume;"
            + "    if(origResume){AC.prototype.resume=function(){return Promise.resolve();};}"
            + "    AC.__llMuted=true;"
            + "  }"
            + "}catch(e){}"
            + "})();";

    private final Activity activity;
    private final Dialog dialog;
    private WebView webView;
    private final AtomicBoolean settled = new AtomicBoolean(false);
    private final Callback callback;
    private final String cookieUrl;

    @SuppressLint("SetJavaScriptEnabled")
    public MutedLoginDialog(
        Activity activity,
        String url,
        String title,
        String hint,
        String cookieUrl,
        String userAgent,
        Callback callback
    ) {
        this.activity = activity;
        this.cookieUrl = (cookieUrl != null && !cookieUrl.isEmpty()) ? cookieUrl : url;
        this.callback = callback;

        dialog = new Dialog(activity, android.R.style.Theme_DeviceDefault_Light_NoActionBar);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        dialog.setCancelable(true);
        dialog.setCanceledOnTouchOutside(false);

        LinearLayout root = new LinearLayout(activity);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#FAF8F5"));
        root.setLayoutParams(new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

        // Top bar
        LinearLayout topBar = new LinearLayout(activity);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setBackgroundColor(Color.parseColor("#FFFFFF"));
        int padH = dp(14);
        int padV = dp(10);
        topBar.setPadding(padH, padV, padH, padV);
        topBar.setElevation(dp(2));

        LinearLayout titleWrap = new LinearLayout(activity);
        titleWrap.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams titleParams = new LinearLayout.LayoutParams(
            0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
        );
        titleWrap.setLayoutParams(titleParams);

        TextView titleView = new TextView(activity);
        titleView.setText(title != null && !title.isEmpty() ? title : "站点登录验证（已静音）");
        titleView.setTextColor(Color.parseColor("#1F2328"));
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setSingleLine(true);

        TextView hintView = new TextView(activity);
        hintView.setText(hint != null && !hint.isEmpty() ? hint : "登录后点击右侧「我已登录，继续」");
        hintView.setTextColor(Color.parseColor("#656D76"));
        hintView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        hintView.setSingleLine(true);

        titleWrap.addView(titleView);
        titleWrap.addView(hintView);

        Button cancelBtn = makeBarButton("取消", false);
        cancelBtn.setOnClickListener(v -> finish(false, true));

        Button confirmBtn = makeBarButton("我已登录，继续", true);
        LinearLayout.LayoutParams confirmLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        confirmLp.setMarginStart(dp(8));
        confirmBtn.setLayoutParams(confirmLp);
        confirmBtn.setOnClickListener(v -> finish(true, false));

        topBar.addView(titleWrap);
        topBar.addView(cancelBtn);
        topBar.addView(confirmBtn);
        root.addView(topBar, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        // WebView
        webView = new WebView(activity);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setSupportMultipleWindows(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        }
        if (userAgent != null && !userAgent.trim().isEmpty()) {
            settings.setUserAgentString(userAgent.trim());
        }

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            cm.setAcceptThirdPartyCookies(webView, true);
        }

        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String scheme = request.getUrl() != null ? request.getUrl().getScheme() : null;
                if (scheme == null) return true;
                String low = scheme.toLowerCase();
                // Block deep links (bilibili://, csdn://) so login stays inside the app WebView.
                return !("http".equals(low) || "https".equals(low));
            }

            @Override
            public void onPageStarted(WebView view, String pageUrl, android.graphics.Bitmap favicon) {
                super.onPageStarted(view, pageUrl, favicon);
                view.evaluateJavascript(MUTE_SCRIPT, null);
            }

            @Override
            public void onPageFinished(WebView view, String pageUrl) {
                super.onPageFinished(view, pageUrl);
                view.evaluateJavascript(MUTE_SCRIPT, null);
                CookieManager.getInstance().flush();
            }
        });

        root.addView(webView, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            0,
            1f
        ));

        dialog.setContentView(root);
        dialog.setOnCancelListener(d -> finish(false, true));
        dialog.setOnDismissListener(d -> {
            if (!settled.get()) {
                finish(false, true);
            }
        });

        Window window = dialog.getWindow();
        if (window != null) {
            window.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
        }

        webView.loadUrl(url);
    }

    public void show() {
        if (!activity.isFinishing() && !activity.isDestroyed()) {
            dialog.show();
        } else {
            finish(false, true);
        }
    }

    public void dismissCancel() {
        finish(false, true);
    }

    private void finish(boolean confirmed, boolean cancelled) {
        if (!settled.compareAndSet(false, true)) {
            return;
        }
        String cookieHeader = "";
        try {
            CookieManager cm = CookieManager.getInstance();
            cm.flush();
            String raw = cm.getCookie(cookieUrl);
            if (raw != null) {
                cookieHeader = raw;
            }
        } catch (Exception ignored) {
        }

        destroyWebView();
        try {
            if (dialog.isShowing()) {
                dialog.dismiss();
            }
        } catch (Exception ignored) {
        }
        if (callback != null) {
            callback.onResult(confirmed, cancelled, cookieHeader);
        }
    }

    private void destroyWebView() {
        WebView wv = this.webView;
        this.webView = null;
        if (wv != null) {
            try {
                wv.stopLoading();
                wv.loadUrl("about:blank");
                wv.clearHistory();
                wv.removeAllViews();
                if (wv.getParent() instanceof ViewGroup) {
                    ((ViewGroup) wv.getParent()).removeView(wv);
                }
                wv.destroy();
            } catch (Exception ignored) {
            }
        }
    }

    private Button makeBarButton(String text, boolean primary) {
        Button btn = new Button(activity);
        btn.setText(text);
        btn.setAllCaps(false);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        btn.setPadding(dp(12), dp(6), dp(12), dp(6));
        btn.setMinHeight(0);
        btn.setMinimumHeight(0);
        btn.setMinWidth(0);
        btn.setMinimumWidth(0);
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(8));
        if (primary) {
            bg.setColor(Color.parseColor("#2B6CB0"));
            btn.setTextColor(Color.WHITE);
        } else {
            bg.setColor(Color.parseColor("#EEF1F4"));
            btn.setTextColor(Color.parseColor("#24292F"));
        }
        btn.setBackground(bg);
        return btn;
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value,
            activity.getResources().getDisplayMetrics()
        ));
    }
}
