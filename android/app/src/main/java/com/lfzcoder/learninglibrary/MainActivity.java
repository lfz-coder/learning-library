package com.lfzcoder.learninglibrary;

import android.graphics.Bitmap;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

public class MainActivity extends BridgeActivity {
    private static final Bitmap TRANSPARENT_VIDEO_POSTER =
        Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(LibraryFilesPlugin.class);
        registerPlugin(OfflineDictionaryPlugin.class);
        registerPlugin(WebScraperPlugin.class);
        registerPlugin(LanTransferPlugin.class);
        registerPlugin(AppUpdatePlugin.class);
        registerPlugin(SystemUiPlugin.class);
        super.onCreate(savedInstanceState);

        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setWebChromeClient(new BridgeWebChromeClient(getBridge()) {
                @Override
                public Bitmap getDefaultVideoPoster() {
                    return TRANSPARENT_VIDEO_POSTER;
                }
            });
        }
    }
}
