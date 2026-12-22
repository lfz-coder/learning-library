package com.lfzcoder.learninglibrary;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(OfflineDictionaryPlugin.class);
        registerPlugin(WebScraperPlugin.class);
        registerPlugin(LanTransferPlugin.class);
        registerPlugin(AppUpdatePlugin.class);
        registerPlugin(SystemUiPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
