package com.lfzcoder.learninglibrary;

import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "SystemUi")
public class SystemUiPlugin extends Plugin {

    @PluginMethod
    public void setSystemBars(PluginCall call) {
        final String statusBg = call.getString("statusBarColor", "#faf8f3");
        final String navBg = call.getString("navigationBarColor", statusBg);
        final boolean isDark = Boolean.TRUE.equals(call.getBoolean("isDark", false));

        if (getActivity() == null) {
            call.resolve();
            return;
        }

        getActivity().runOnUiThread(() -> {
            try {
                Window window = getActivity().getWindow();
                if (window == null) return;
                int statusColor = Color.parseColor(statusBg);
                int navColor = Color.parseColor(navBg);
                window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
                window.setStatusBarColor(statusColor);
                window.setNavigationBarColor(navColor);
                window.setBackgroundDrawable(new ColorDrawable(statusColor));
                View decorView = window.getDecorView();
                decorView.setBackgroundColor(statusColor);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    window.setNavigationBarContrastEnforced(false);
                }
                WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
                if (controller != null) {
                    // Light status/nav bar icons = dark icons on light background
                    controller.setAppearanceLightStatusBars(!isDark);
                    controller.setAppearanceLightNavigationBars(!isDark);
                }
            } catch (Exception ignored) {
                // Keep UI resilient on exotic Android skins
            }
            call.resolve();
        });
    }
}
