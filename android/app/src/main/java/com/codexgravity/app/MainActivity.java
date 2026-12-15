package com.codexgravity.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;

import java.util.Locale;

public class MainActivity extends Activity {
    private static final String PREFS = "codexgravity_prefs";
    private static final String KEY_URL = "gateway_pair_url";
    private static final String ALERT_CHANNEL_ID = "codexgravity_alerts";
    private static final String APP_VERSION = "0.2.1";

    private WebView webView;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private boolean isInForeground = true;
    private int alertNotifSeq = 2000;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        createAlertChannel();
        applySystemBars(true, "#0E1116");

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0E1116"));

        webView = new WebView(this);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setCacheMode(WebSettings.LOAD_DEFAULT);
        ws.setSupportZoom(false);
        ws.setBuiltInZoomControls(false);
        ws.setDisplayZoomControls(false);

        webView.setBackgroundColor(Color.parseColor("#0E1116"));
        webView.addJavascriptInterface(new NativeBridge(), "CodexGravityNative");
        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    String desc = error != null && error.getDescription() != null
                        ? error.getDescription().toString()
                        : "无法连接到电脑端网关";
                    showOfflineFallback(desc);
                }
            }
        });

        root.addView(webView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));
        setContentView(root);

        startKeepAliveService();
        registerNetworkSwitchListener();

        String savedUrl = getPrefs().getString(KEY_URL, "");
        if (savedUrl == null || savedUrl.trim().isEmpty()) {
            showOfflineFallback("尚未配置电脑端网关地址");
            showUrlDialog(true);
        } else {
            webView.loadUrl(savedUrl);
        }
    }

    private void showOfflineFallback(String reason) {
        String safeReason = reason == null ? "" : reason.replace("<", "&lt;").replace(">", "&gt;");
        String saved = getPrefs().getString(KEY_URL, "");
        String safeHost = saved.replaceAll("token=[^&]+", "token=***").replace("<", "&lt;").replace(">", "&gt;");
        String html = "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'/>"
            + "<meta name='viewport' content='width=device-width,initial-scale=1,viewport-fit=cover'/>"
            + "<style>body{margin:0;background:#0E1116;color:#ECEFF4;font-family:system-ui,sans-serif;"
            + "display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;box-sizing:border-box;}"
            + ".card{width:100%;max-width:360px;background:#151A22;border:1px solid rgba(255,255,255,.08);"
            + "border-radius:18px;padding:22px;display:flex;flex-direction:column;gap:12px;}"
            + "h2{margin:0;font-size:18px;}p{margin:0;font-size:13px;color:#A1ACB9;line-height:1.5;word-break:break-all;}"
            + "button{min-height:44px;border-radius:12px;border:1px solid rgba(255,255,255,.12);background:#1C232E;"
            + "color:#ECEFF4;font-size:14px;font-weight:600;}button.p{background:#4E8EF7;border:none;color:#fff;}"
            + "</style></head><body><div class='card'>"
            + "<h2>暂时无法连接到电脑端</h2>"
            + "<p>原因：" + safeReason + "</p>"
            + (safeHost.isEmpty() ? "" : "<p>当前地址：" + safeHost + "</p>")
            + "<button class='p' onclick='CodexGravityNative.reloadSavedUrl()'>重新连接</button>"
            + "<button onclick='CodexGravityNative.openUrlConfig()'>切换网关地址</button>"
            + "<button onclick='CodexGravityNative.openKeepAliveGuide()'>后台保活设置</button>"
            + "</div></body></html>";
        webView.loadDataWithBaseURL("https://codexgravity.local/", html, "text/html", "utf-8", null);
    }

    private SharedPreferences getPrefs() {
        return getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private void applySystemBars(boolean isDark, String bgHex) {
        try {
            Window window = getWindow();
            int color = Color.parseColor(bgHex);
            window.setStatusBarColor(color);
            window.setNavigationBarColor(color);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                WindowInsetsController c = window.getInsetsController();
                if (c != null) {
                    int flags = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                    c.setSystemBarsAppearance(isDark ? 0 : flags, flags);
                }
            } else {
                View decor = window.getDecorView();
                int vis = decor.getSystemUiVisibility();
                if (isDark) {
                    vis &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                } else {
                    vis |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                }
                decor.setSystemUiVisibility(vis);
            }
        } catch (Exception ignored) {}
    }

    private void showUrlDialog(boolean isFirstRun) {
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setHint("https://xxxx.ngrok-free.dev/?token=... 或 http://192.168.x.x:39001/?token=...");
        input.setText(getPrefs().getString(KEY_URL, ""));

        AlertDialog.Builder builder = new AlertDialog.Builder(this)
            .setTitle("配置电脑端网关地址")
            .setMessage("请粘贴电脑端 CodexGravity 启动后显示的公网隧道、Tailscale 或局域网配对地址：")
            .setView(input)
            .setPositiveButton("连接", (d, w) -> {
                String url = input.getText().toString().trim();
                if (!url.isEmpty()) {
                    if (!url.startsWith("http://") && !url.startsWith("https://")) {
                        url = "http://" + url;
                    }
                    getPrefs().edit().putString(KEY_URL, url).apply();
                    webView.loadUrl(url);
                }
            });
        if (!isFirstRun) {
            builder.setNegativeButton("取消", null);
        }
        builder.show();
    }

    private void showKeepAliveGuideDialog() {
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        boolean ignoring = pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
        String status = ignoring ? "已放行电池优化" : "尚未放行电池优化（建议开启）";
        String msg = "遵守 Android 省电机制的同时减少切后台断联，建议完成以下 3 项：\n\n"
            + "1. 电池优化：" + status + "\n"
            + "2. 允许本应用后台运行 / 自启动\n"
            + "3. 在多任务视图中锁定 CodexGravity 卡片";

        new AlertDialog.Builder(this)
            .setTitle("后台保活与系统设置")
            .setMessage(msg)
            .setPositiveButton("1. 放行电池优化", (d, w) -> requestIgnoreBatteryOptimization())
            .setNeutralButton("2. 厂商后台设置", (d, w) -> openRomAutoStartSettings())
            .setNegativeButton("关闭", null)
            .show();
    }

    private void requestIgnoreBatteryOptimization() {
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(Uri.parse("package:" + getPackageName()));
            startActivity(intent);
        } catch (Exception e) {
            openAppDetailsSettings();
        }
    }

    private void openRomAutoStartSettings() {
        String brand = (Build.MANUFACTURER == null ? "" : Build.MANUFACTURER).toLowerCase(Locale.ROOT);
        Intent[] candidates;
        if (brand.contains("xiaomi") || brand.contains("redmi") || brand.contains("poco")) {
            candidates = new Intent[]{
                new Intent().setComponent(new ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"))
            };
        } else if (brand.contains("oppo") || brand.contains("oneplus") || brand.contains("realme")) {
            candidates = new Intent[]{
                new Intent().setComponent(new ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity")),
                new Intent().setComponent(new ComponentName("com.oplus.battery", "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity"))
            };
        } else if (brand.contains("vivo") || brand.contains("iqoo")) {
            candidates = new Intent[]{
                new Intent().setComponent(new ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager")),
                new Intent().setComponent(new ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"))
            };
        } else if (brand.contains("huawei") || brand.contains("honor")) {
            candidates = new Intent[]{
                new Intent().setComponent(new ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"))
            };
        } else {
            candidates = new Intent[0];
        }

        for (Intent it : candidates) {
            try {
                it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(it);
                return;
            } catch (Exception ignored) {}
        }
        openAppDetailsSettings();
    }

    private void openAppDetailsSettings() {
        try {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            intent.setData(Uri.parse("package:" + getPackageName()));
            startActivity(intent);
        } catch (Exception ignored) {}
    }

    private void createAlertChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                ALERT_CHANNEL_ID,
                "CodexGravity 审批与任务提醒",
                NotificationManager.IMPORTANCE_HIGH
            );
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private void postLocalAlert(String title, String body) {
        if (isInForeground) return;
        try {
            Intent openIntent = new Intent(this, MainActivity.class);
            openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent pi = PendingIntent.getActivity(
                this, 1, openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
            Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, ALERT_CHANNEL_ID)
                : new Notification.Builder(this);
            Notification n = b.setContentTitle(title)
                .setContentText(body)
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentIntent(pi)
                .setAutoCancel(true)
                .build();
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(++alertNotifSeq, n);
        } catch (Exception ignored) {}
    }

    private void startKeepAliveService() {
        try {
            Intent svc = new Intent(this, KeepAliveService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(svc);
            } else {
                startService(svc);
            }
        } catch (Exception ignored) {}
    }

    private void registerNetworkSwitchListener() {
        try {
            connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivityManager == null) return;
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    runOnUiThread(() -> {
                        if (webView != null) {
                            webView.evaluateJavascript("window.dispatchEvent(new Event('online'));", null);
                        }
                    });
                }

                @Override
                public void onLost(Network network) {
                    runOnUiThread(() -> {
                        if (webView != null) {
                            webView.evaluateJavascript("window.dispatchEvent(new Event('offline'));", null);
                        }
                    });
                }
            };
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception ignored) {}
    }

    @Override
    protected void onResume() {
        super.onResume();
        isInForeground = true;
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onPause() {
        isInForeground = false;
        super.onPause();
    }

    @Override
    public void onBackPressed() {
        if (webView != null) {
            webView.evaluateJavascript("Boolean(window.__cgHandleBack && window.__cgHandleBack())", value -> {
                if ("true".equals(value)) return;
                if (webView.canGoBack()) {
                    webView.goBack();
                } else {
                    moveTaskToBack(true);
                }
            });
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (connectivityManager != null && networkCallback != null) {
            try { connectivityManager.unregisterNetworkCallback(networkCallback); } catch (Exception ignored) {}
        }
        super.onDestroy();
    }

    private class NativeBridge {
        @JavascriptInterface
        public void openKeepAliveGuide() {
            runOnUiThread(() -> showKeepAliveGuideDialog());
        }

        @JavascriptInterface
        public void openUrlConfig() {
            runOnUiThread(() -> showUrlDialog(false));
        }

        @JavascriptInterface
        public void reloadSavedUrl() {
            runOnUiThread(() -> {
                String savedUrl = getPrefs().getString(KEY_URL, "");
                if (savedUrl != null && !savedUrl.trim().isEmpty()) {
                    webView.loadUrl(savedUrl);
                } else {
                    showUrlDialog(false);
                }
            });
        }

        @JavascriptInterface
        public void setSystemBarStyle(boolean isDark, String bgHex) {
            runOnUiThread(() -> applySystemBars(isDark, bgHex));
        }

        @JavascriptInterface
        public void hapticFeedback(String kind) {
            runOnUiThread(() -> {
                if (webView == null) return;
                int code = "medium".equals(kind)
                    ? HapticFeedbackConstants.LONG_PRESS
                    : HapticFeedbackConstants.KEYBOARD_TAP;
                webView.performHapticFeedback(code);
            });
        }

        @JavascriptInterface
        public void sendLocalNotification(String title, String body) {
            postLocalAlert(title, body);
        }

        @JavascriptInterface
        public String getNativeInfo() {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            boolean ignoring = pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
            String brand = Build.MANUFACTURER == null ? "Android" : Build.MANUFACTURER.replace("\"", "");
            return "{\"versionName\":\"" + APP_VERSION + "\","
                + "\"manufacturer\":\"" + brand + "\","
                + "\"sdkInt\":" + Build.VERSION.SDK_INT + ","
                + "\"ignoringBatteryOpt\":" + ignoring + "}";
        }
    }
}
