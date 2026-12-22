package com.lfzcoder.learninglibrary;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

/**
 * Android 14+ dataSync Foreground Service that keeps active web/video imports alive
 * while the user switches apps or locks the screen.
 * - Strictly silent notification channel (no sound, no vibration).
 * - Gracefully tolerates missing POST_NOTIFICATIONS permission on Android 13+.
 * - Stops foreground and calls stopSelf() immediately when import finishes, fails, or cancels.
 */
public class ImportForegroundService extends Service {
    public static final String CHANNEL_ID = "learning_library_import_channel";
    public static final int NOTIFICATION_ID = 3042;

    public static final String ACTION_START = "com.lfzcoder.learninglibrary.action.IMPORT_START";
    public static final String ACTION_UPDATE = "com.lfzcoder.learninglibrary.action.IMPORT_UPDATE";
    public static final String ACTION_STOP = "com.lfzcoder.learninglibrary.action.IMPORT_STOP";

    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_MESSAGE = "message";
    public static final String EXTRA_PROGRESS = "progress";

    private static volatile boolean running = false;

    public static boolean isRunning() {
        return running;
    }

    public static void startOrUpdate(Context context, String title, String message, int progress) {
        if (context == null) return;
        Context app = context.getApplicationContext();
        Intent intent = new Intent(app, ImportForegroundService.class);
        intent.setAction(running ? ACTION_UPDATE : ACTION_START);
        intent.putExtra(EXTRA_TITLE, title != null ? title : "正在导入学习资料");
        intent.putExtra(EXTRA_MESSAGE, message != null ? message : "后台抓取中…");
        intent.putExtra(EXTRA_PROGRESS, Math.max(0, Math.min(100, progress)));
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !running) {
                app.startForegroundService(intent);
            } else {
                app.startService(intent);
            }
        } catch (Exception ignored) {
            // Best-effort: never crash if background start restriction or permission blocks foreground start.
        }
    }

    public static void stop(Context context) {
        if (context == null) return;
        running = false;
        Context app = context.getApplicationContext();
        try {
            Intent intent = new Intent(app, ImportForegroundService.class);
            intent.setAction(ACTION_STOP);
            app.stopService(intent);
        } catch (Exception ignored) {
        }
        try {
            NotificationManager nm = (NotificationManager) app.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.cancel(NOTIFICATION_ID);
            }
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        ensureChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action)) {
            stopAndClear();
            return START_NOT_STICKY;
        }

        String title = intent != null ? intent.getStringExtra(EXTRA_TITLE) : null;
        String message = intent != null ? intent.getStringExtra(EXTRA_MESSAGE) : null;
        int progress = intent != null ? intent.getIntExtra(EXTRA_PROGRESS, 0) : 0;

        Notification notification = buildNotification(
            title != null && !title.isEmpty() ? title : "正在导入学习资料",
            message != null && !message.isEmpty() ? message : "后台抓取中…",
            Math.max(0, Math.min(100, progress))
        );

        try {
            if (!running) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
                } else {
                    startForeground(NOTIFICATION_ID, notification);
                }
                running = true;
            } else {
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) {
                    nm.notify(NOTIFICATION_ID, notification);
                }
            }
        } catch (SecurityException | IllegalStateException ignored) {
            // Android 13+ without POST_NOTIFICATIONS or Android 14+ restricted start: degrade silently without crashing.
            running = false;
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    private void stopAndClear() {
        running = false;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                //noinspection deprecation
                stopForeground(true);
            }
        } catch (Exception ignored) {
        }
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.cancel(NOTIFICATION_ID);
            }
        } catch (Exception ignored) {
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        running = false;
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            NotificationChannel existing = nm.getNotificationChannel(CHANNEL_ID);
            if (existing != null) return;
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "资料抓取与下载",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("显示离线网页与视频导入进度");
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setShowBadge(false);
            nm.createNotificationChannel(channel);
        }
    }

    private Notification buildNotification(String title, String message, int progress) {
        Intent launchIntent = new Intent(this, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = PendingIntent.getActivity(this, 0, launchIntent, piFlags);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(message)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setProgress(100, progress, progress <= 0)
            .setContentIntent(contentIntent)
            .build();
    }
}
