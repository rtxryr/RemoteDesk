package com.remotedesk.app;

import android.annotation.SuppressLint;
import android.app.ActionBar;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageInfo;
import android.graphics.Color;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.ActionMode;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import java.io.OutputStream;

public class MainActivity extends Activity {
    private NoSelectWebView webView;
    private FrameLayout rootLayout;
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private FrameLayout fullscreenContainer;
    private String themeMode = "dark";
    private BroadcastReceiver apkDownloadReceiver;
    private long pendingUpdateDownloadId = -1L;

    /**
     * 禁用长按划词/文本选择 ActionMode 的 WebView。
     * 通过拦截 startActionMode 返回 null，阻止系统启动复制/粘贴等 ActionMode 浮窗；
     * 不覆写 onTouchEvent / dispatchTouchEvent，保证远控画面的点击、拖动、多指手势事件完整下发。
     */
    public static class NoSelectWebView extends WebView {
        public NoSelectWebView(Context context) {
            super(context);
            setLongClickable(false);
            setHapticFeedbackEnabled(false);
        }

        @Override
        public ActionMode startActionMode(ActionMode.Callback callback) {
            return null;
        }

        @Override
        public ActionMode startActionMode(ActionMode.Callback callback, int type) {
            return null;
        }
    }

    public class AndroidBridge {
        @JavascriptInterface
        public String getPlatform() {
            return "android-apk";
        }

        @JavascriptInterface
        public String getAppVersion() {
            try {
                PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
                return pi.versionName == null ? "0.0.1" : pi.versionName;
            } catch (Exception e) {
                return "0.0.1";
            }
        }

        @JavascriptInterface
        public void downloadAndInstallApk(final String url) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    startApkDownload(url);
                }
            });
        }

        @JavascriptInterface
        public void setTheme(final String mode) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    themeMode = (mode == null) ? "dark" : mode;
                    applySystemBars(themeMode);
                }
            });
        }

        @JavascriptInterface
        public void copyText(String text) {
            final String safe = text == null ? "" : text;
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null) {
                        cm.setPrimaryClip(ClipData.newPlainText("RemoteDesk", safe));
                    }
                    Toast.makeText(MainActivity.this, "已复制到剪贴板", Toast.LENGTH_SHORT).show();
                }
            });
        }

        @JavascriptInterface
        public void saveImage(final String dataUrl, final String name) {
            // base64 解码与写盘放后台线程，避免阻塞 JS/WebView 主线程
            Thread t = new Thread(new Runnable() {
                @Override
                public void run() {
                    String msg;
                    try {
                        String b64 = dataUrl == null ? "" : dataUrl;
                        int comma = b64.indexOf(',');
                        if (comma >= 0) {
                            b64 = b64.substring(comma + 1);
                        }
                        byte[] bytes = Base64.decode(b64, Base64.DEFAULT);

                        String safeName = (name == null || name.trim().length() == 0)
                                ? ("remotedesk_" + System.currentTimeMillis() + ".png")
                                : name.replaceAll("[\\\\/:*?\"<>|]", "_");
                        if (!safeName.toLowerCase().endsWith(".png") && !safeName.toLowerCase().endsWith(".jpg")) {
                            safeName = safeName + ".png";
                        }

                        ContentValues values = new ContentValues();
                        values.put(MediaStore.Images.Media.DISPLAY_NAME, safeName);
                        String mime = (dataUrl != null && dataUrl.contains("image/jpeg")) ? "image/jpeg" : "image/png";
                        values.put(MediaStore.Images.Media.MIME_TYPE, mime);
                        // minSdk 为 29（Android 10），可直接使用 MediaStore RELATIVE_PATH + IS_PENDING，无需存储权限
                        values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/RemoteDesk");
                        values.put(MediaStore.Images.Media.IS_PENDING, 1);

                        Uri uri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                        if (uri == null) {
                            throw new Exception("MediaStore insert returned null");
                        }
                        OutputStream out = getContentResolver().openOutputStream(uri);
                        if (out == null) {
                            throw new Exception("openOutputStream returned null");
                        }
                        try {
                            out.write(bytes);
                            out.flush();
                        } finally {
                            out.close();
                        }
                        values.clear();
                        values.put(MediaStore.Images.Media.IS_PENDING, 0);
                        getContentResolver().update(uri, values, null, null);
                        msg = "已保存到相册 Pictures/RemoteDesk";
                    } catch (Exception e) {
                        msg = "保存图片失败: " + e.getMessage();
                    }
                    final String toastMsg = msg;
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            Toast.makeText(MainActivity.this, toastMsg, Toast.LENGTH_LONG).show();
                        }
                    });
                }
            });
            t.start();
        }
    }

    private void startApkDownload(String url) {
        try {
            if (url == null || !url.startsWith("https://")) {
                Toast.makeText(this, "更新地址无效", Toast.LENGTH_SHORT).show();
                return;
            }
            final DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) {
                fallbackOpenBrowser(url);
                return;
            }
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
            req.setTitle("RemoteDesk 更新包");
            req.setMimeType("application/vnd.android.package-archive");
            req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            req.setAllowedOverMetered(true);
            req.setAllowedOverRoaming(true);
            req.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, "RemoteDesk-update.apk");
            final long downloadId = dm.enqueue(req);
            pendingUpdateDownloadId = downloadId;

            if (apkDownloadReceiver != null) {
                try { unregisterReceiver(apkDownloadReceiver); } catch (Exception ignored) {}
                apkDownloadReceiver = null;
            }
            apkDownloadReceiver = new BroadcastReceiver() {
                @Override
                public void onReceive(Context context, Intent intent) {
                    if (intent == null) return;
                    long id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L);
                    if (id != pendingUpdateDownloadId) return;
                    Uri apkUri = dm.getUriForDownloadedFile(id);
                    if (apkUri != null) {
                        openDownloadedApk(apkUri, url);
                    } else {
                        Toast.makeText(MainActivity.this, "更新包下载未完成，可在下载管理中重试", Toast.LENGTH_LONG).show();
                    }
                    try { unregisterReceiver(this); } catch (Exception ignored) {}
                    apkDownloadReceiver = null;
                }
            };
            IntentFilter filter = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
            // 系统发送的广播不受 NOT_EXPORTED 限制；4 为 Context.RECEIVER_NOT_EXPORTED 常量值
            if (Build.VERSION.SDK_INT >= 33) {
                registerReceiver(apkDownloadReceiver, filter, 4);
            } else {
                registerReceiver(apkDownloadReceiver, filter);
            }
            Toast.makeText(this, "已开始下载更新包，可在通知栏查看进度", Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            Toast.makeText(this, "启动更新下载失败，正在改用浏览器下载", Toast.LENGTH_LONG).show();
            fallbackOpenBrowser(url);
        }
    }

    private void openDownloadedApk(Uri uri, String fallbackUrl) {
        try {
            if (uri == null || "file".equals(uri.getScheme())) {
                throw new Exception("no content uri");
            }
            Intent install = new Intent(Intent.ACTION_VIEW);
            install.setDataAndType(uri, "application/vnd.android.package-archive");
            install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(install);
            Toast.makeText(this, "下载完成，请按系统提示完成安装", Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            try {
                Intent viewDl = new Intent(DownloadManager.ACTION_VIEW_DOWNLOADS);
                viewDl.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(viewDl);
                Toast.makeText(this, "请点击刚下载的安装包完成安装", Toast.LENGTH_LONG).show();
            } catch (Exception e2) {
                fallbackOpenBrowser(fallbackUrl);
            }
        }
    }

    private void fallbackOpenBrowser(String url) {
        try {
            Intent browser = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            browser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(browser);
        } catch (Exception ignored) {}
    }

    private void applySystemBars(String mode) {
        boolean light = "light".equalsIgnoreCase(mode);
        getWindow().setStatusBarColor(Color.parseColor(light ? "#ffffff" : "#1b1b1b"));
        getWindow().setNavigationBarColor(Color.parseColor("#0b0d12"));
        int flags = getWindow().getDecorView().getSystemUiVisibility();
        if (light) {
            flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        } else {
            flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        }
        getWindow().getDecorView().setSystemUiVisibility(flags);
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED);
        applySystemBars("dark");

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(Color.parseColor("#0b0d12"));

        webView = new NoSelectWebView(this);
        webView.setBackgroundColor(Color.parseColor("#0b0d12"));
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setAllowFileAccess(true);
        ws.setAllowContentAccess(true);
        // 关键：允许内嵌 file:// 页面 fetch 云端 https 信令/配对接口
        ws.setAllowUniversalAccessFromFileURLs(true);
        ws.setAllowFileAccessFromFileURLs(true);
        ws.setBuiltInZoomControls(false);
        ws.setDisplayZoomControls(false);
        ws.setSupportZoom(false);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(android.webkit.WebView view, android.webkit.WebResourceRequest request) {
                return handleExternalUri(request.getUrl());
            }
            @Override
            public boolean shouldOverrideUrlLoading(android.webkit.WebView view, String url) {
                return handleExternalUri(Uri.parse(url));
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                customView = view;
                customViewCallback = callback;
                if (fullscreenContainer == null) {
                    fullscreenContainer = new FrameLayout(MainActivity.this);
                    fullscreenContainer.setBackgroundColor(Color.BLACK);
                }
                fullscreenContainer.removeAllViews();
                fullscreenContainer.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                rootLayout.addView(fullscreenContainer, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                webView.setVisibility(View.GONE);
            }

            @Override
            public void onHideCustomView() {
                hideFullscreenVideo();
            }
        });

        webView.addJavascriptInterface(new AndroidBridge(), "Android");
        webView.loadUrl("file:///android_asset/index.html");

        rootLayout.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(rootLayout);
    }

    // 拦截一切外部网页跳转：绝不让 APK 内部加载官网或其他网页变成“套壳浏览器”
    private boolean handleExternalUri(Uri uri) {
        if (uri == null) return true;
        String u = uri.toString();
        if (u.startsWith("file:///android_asset/")) return false;
        try {
            Intent it = new Intent(Intent.ACTION_VIEW, uri);
            it.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(it);
        } catch (Exception ignored) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (Exception ignored2) { }
        }
        return true;
    }

    private void hideFullscreenVideo() {
        if (customView != null) {
            if (fullscreenContainer != null) {
                fullscreenContainer.removeView(customView);
            }
            customView = null;
        }
        if (customViewCallback != null) {
            customViewCallback.onCustomViewHidden();
            customViewCallback = null;
        }
        if (fullscreenContainer != null && rootLayout != null) {
            rootLayout.removeView(fullscreenContainer);
        }
        if (webView != null) {
            webView.setVisibility(View.VISIBLE);
        }
    }

    @Override
    public void onBackPressed() {
        // 简洁可靠的返回策略：优先退出视频全屏；否则把返回事件交给页面 window.__rdBack() 判断。
        // 若 __rdBack() 返回 true 表示页面已消费（如关闭弹窗/返回连接页），否则直接退出 Activity。
        // 注：只调用一次 evaluateJavascript 并在回调中决定是否 super.onBackPressed，避免 javascript: URL 重复触发。
        if (customView != null) {
            hideFullscreenVideo();
            return;
        }
        if (webView != null) {
            webView.evaluateJavascript(
                    "(function(){try{if(typeof window.__rdBack==='function'){return window.__rdBack()===true;}return false;}catch(e){return false;}})()",
                    new ValueCallback<String>() {
                        @Override
                        public void onReceiveValue(String value) {
                            if (!"true".equals(value)) {
                                MainActivity.super.onBackPressed();
                            }
                        }
                    });
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (apkDownloadReceiver != null) {
            try { unregisterReceiver(apkDownloadReceiver); } catch (Exception ignored) {}
            apkDownloadReceiver = null;
        }
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
