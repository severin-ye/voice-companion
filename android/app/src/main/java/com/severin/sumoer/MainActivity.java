package com.severin.sumoer;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.*;
import android.view.*;
import android.webkit.*;
import android.widget.*;
import androidx.webkit.*;
import org.json.*;
import java.util.*;

public final class MainActivity extends Activity implements CallService.Sink {
    private WebView webView;
    private LinearLayout root;
    private String origin;
    private JavaScriptReplyProxy reply;
    private ScriptHandler bootScript;
    private JSONObject pendingConfig;
    private String pendingRequest;
    private boolean resumed;
    private long lastTouch;
    private final Handler main = new Handler(Looper.getMainLooper());
    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().setStatusBarColor(Color.rgb(20, 21, 26));
        getWindow().setNavigationBarColor(Color.rgb(20, 21, 26));
        origin = getPreferences(MODE_PRIVATE).getString("origin", "");
        CallService.subscribe(this);
        if (origin.isEmpty()) showConnection(); else openPage(origin);
    }
    private void createRoot() {
        if (bootScript != null) { bootScript.remove(); bootScript = null; }
        if (webView != null) { webView.stopLoading(); webView.destroy(); webView = null; reply = null; }
        root = new LinearLayout(this); root.setOrientation(LinearLayout.VERTICAL); root.setBackgroundColor(Color.rgb(20, 21, 26));
        // Android 15+ enforces edge-to-edge. Keep both the native connection
        // form and the embedded page outside status/navigation bars and cutouts.
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets safe=insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            } else {
                view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(), insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return insets;
        });
        setContentView(root); root.requestApplyInsets();
    }
    private TextView text(String text, int size) {
        TextView label = new TextView(this); label.setText(text); label.setTextColor(Color.rgb(235, 231, 224)); label.setTextSize(size); label.setPadding(24, 20, 24, 20); return label;
    }
    private TextView pendingStatus;
    private void updatePendingStatus(String message) {
        if(pendingStatus==null) return;
        pendingStatus.setText(message); pendingStatus.setVisibility(message.isEmpty()?View.GONE:View.VISIBLE);
    }
    private void showConnection() {
        createRoot();
        root.addView(text("语音陪伴助手", 28));
        root.addView(text("输入完整 HTTPS 配对链接。配对凭据只用于本次连接；此设备仅记住服务地址。", 16));
        EditText input = new EditText(this); input.setSingleLine(true); input.setTextColor(Color.WHITE); input.setHintTextColor(Color.GRAY); input.setHint("https://服务地址/#access=…"); input.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI); input.setText(origin); root.addView(input);
        Button connect = new Button(this); connect.setText("连接语音陪伴助手"); root.addView(connect);
        TextView error = text("通话需要麦克风和通知权限。锁屏后可在通知中挂断。", 14); root.addView(error);
        connect.setOnClickListener(view -> {
            if (CallService.isActive()) { error.setText("请先挂断当前通话，再切换服务地址。"); return; }
            try {
                String link = input.getText().toString().trim(); String next = OriginPolicy.origin(link);
                if (!origin.equals(next)) CookieManager.getInstance().flush();
                origin = next; getPreferences(MODE_PRIVATE).edit().putString("origin", next).apply(); input.setText("");
                openPage(link);
            } catch (IllegalArgumentException invalid) { error.setText(invalid.getMessage()); }
        });
    }
    private void openPage(String url) {
        createRoot();
        pendingStatus=text("",14); root.addView(pendingStatus); updatePendingStatus(PendingSessionEnds.status(this));
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) || !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            root.addView(text("系统 WebView 版本不支持安全原生通话，请先在系统应用商店更新 Android System WebView。", 18));
            Button back = new Button(this); back.setText("返回连接设置"); back.setOnClickListener(v -> showConnection()); root.addView(back); return;
        }
        Button configure = new Button(this); configure.setText("语音陪伴助手 · 服务地址"); configure.setOnClickListener(v -> {
            if (CallService.isActive()) new AlertDialog.Builder(this).setMessage("请先挂断通话，再更换服务地址。").setPositiveButton("知道了", null).show();
            else showConnection();
        }); root.addView(configure);
        webView = new WebView(this); root.addView(webView, new LinearLayout.LayoutParams(-1, 0, 1));
        WebSettings settings = webView.getSettings(); settings.setJavaScriptEnabled(true); settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false); settings.setAllowContentAccess(false); settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(false); settings.setJavaScriptCanOpenWindowsAutomatically(false); settings.setSupportMultipleWindows(false);
        CookieManager.getInstance().setAcceptCookie(true); CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);
        webView.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(PermissionRequest request) { request.deny(); }
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) { callback.onReceiveValue(null); return true; }
        });
        webView.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (OriginPolicy.sameOrigin(origin, request.getUrl().toString())) return false;
                if (request.isForMainFrame() && ("https".equals(request.getUrl().getScheme()) || "http".equals(request.getUrl().getScheme()))) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl())); } catch (ActivityNotFoundException ignored) { }
                }
                return true;
            }
            @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
                new AlertDialog.Builder(MainActivity.this).setTitle("连接证书无效").setMessage("已阻止连接。请使用受系统信任的 HTTPS 证书，应用不会跳过证书检查。").setPositiveButton("返回设置", (d, w) -> showConnection()).show();
            }
        });
        WebViewCompat.addWebMessageListener(webView, "SumoerAndroidBridge", Collections.singleton(origin), (view, message, sourceOrigin, isMainFrame, proxy) -> {
            if (!isMainFrame || !OriginPolicy.sameOrigin(origin, sourceOrigin.toString())) return;
            reply = proxy;
            try {
                String data = message.getData();
                if (data == null || data.length() > 65536) throw new IllegalArgumentException();
                handleCommand(new JSONObject(data));
            }
            catch (Exception invalid) { sendError("", "原生通话请求无效"); }
        });
        refreshBootScript();
        webView.loadUrl(url);
    }
    private void refreshBootScript() {
        if (webView == null) return;
        if (bootScript != null) bootScript.remove();
        bootScript = WebViewCompat.addDocumentStartJavaScript(webView, "window.__SUMOER_ANDROID__=" + boot().toString() + ";", Collections.singleton(origin));
    }
    private JSONObject boot() {
        JSONObject boot = new JSONObject();
        try { boot.put("version", 1); boot.put("snapshot", CallService.snapshot()); } catch (JSONException ignored) { }
        return boot;
    }
    private void handleCommand(JSONObject command) throws JSONException {
        String id = command.optString("requestId");
        if (id.isEmpty() || id.length() > 128) { sendError("", "请求编号无效"); return; }
        switch (command.optString("command")) {
            case "attach": CallService.attach(this, id); break;
            case "settings": {
                JSONObject config = command.optJSONObject("config");
                if (config != null) CallService.settings(config);
                CallService.attach(this, id); break;
            }
            case "stop": {
                pendingConfig = null; pendingRequest = null;
                if (CallService.isActive()) startService(new Intent(this, CallService.class).setAction(CallService.STOP).putExtra("reason", command.optString("reason", "manual")));
                else CallService.attach(this, id);
                break;
            }
            case "start": {
                if(CallService.isEnding()) { sendError(id,"上次通话正在释放音频资源，请稍后重试"); return; }
                if (CallService.isActive()) { CallService.attach(this, id); return; }
                if (pendingConfig != null) { sendError(id, "正在等待通话权限"); return; }
                if (!resumed || !hasWindowFocus() || SystemClock.elapsedRealtime() - lastTouch > 15000) { sendError(id, "请在前台点击通话按钮开始"); return; }
                JSONObject config = command.optJSONObject("config");
                if (config == null || !OriginPolicy.voiceAllowed(origin, config.optString("url")) || config.optString("sessionId").isEmpty() || config.optString("sessionId").length() > 160) { sendError(id, "通话地址必须属于当前 HTTPS 服务"); return; }
                pendingConfig = new JSONObject(config.toString()); pendingRequest = id;
                ArrayList<String> missing = new ArrayList<>();
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) missing.add(Manifest.permission.RECORD_AUDIO);
                if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) missing.add(Manifest.permission.POST_NOTIFICATIONS);
                if (missing.isEmpty()) startPending(); else requestPermissions(missing.toArray(new String[0]), 7);
                break;
            }
            default: sendError(id, "不支持的原生通话命令");
        }
    }
    private void startPending() {
        if (pendingConfig == null) return;
        if (!resumed || checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED || (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)) {
            sendError(pendingRequest, "麦克风和通知权限未获得，通话未启动"); pendingConfig = null; return;
        }
        try {
            startForegroundService(new Intent(this, CallService.class).setAction(CallService.START).putExtra("origin", origin).putExtra("config", pendingConfig.toString()));
        } catch (Exception unavailable) { sendError(pendingRequest, "系统阻止了前台通话，请回到应用后重试"); }
        pendingConfig = null; pendingRequest = null;
    }
    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == 7) {
            boolean granted = results.length > 0;
            for (int result : results) granted &= result == PackageManager.PERMISSION_GRANTED;
            if (!granted) { if (pendingConfig != null) sendError(pendingRequest, "通话权限被拒绝或取消，麦克风未启动"); pendingConfig = null; pendingRequest = null; }
            else main.post(this::startPending);
        }
    }
    private void sendError(String id, String message) {
        JSONObject error = new JSONObject();
        try { error.put("event", "error"); error.put("message", message); error.put("requestId", id); } catch (JSONException ignored) { }
        onEvent(error.toString());
        if (!CallService.isActive()) CallService.attach(this, id);
    }
    @Override public void onEvent(String event) {
        main.post(() -> {
            try {
                JSONObject value=new JSONObject(event);
                if(webView!=null && "state".equals(value.optString("event"))) {
                    refreshBootScript(); webView.evaluateJavascript("window.__SUMOER_ANDROID__="+boot().toString()+";",null);
                }
                if("session_end_sync".equals(value.optString("event"))) {
                    String detail=value.optString("message"); updatePendingStatus(detail.isEmpty()?PendingSessionEnds.status(this):detail);
                }
            } catch (JSONException ignored) { }
            if (reply != null) { try { reply.postMessage(event); } catch (Exception ignored) { } }
        });
    }
    @Override public boolean dispatchTouchEvent(android.view.MotionEvent event) {
        if (event.getActionMasked() == android.view.MotionEvent.ACTION_UP) lastTouch = SystemClock.elapsedRealtime();
        return super.dispatchTouchEvent(event);
    }
    @Override protected void onResume() {
        super.onResume(); resumed=true; updatePendingStatus(PendingSessionEnds.status(this));
        try { PendingSessionEnds.schedule(this); } catch(RuntimeException invalid) { updatePendingStatus(invalid.getMessage()); }
    }
    @Override protected void onPause() { resumed = false; CookieManager.getInstance().flush(); super.onPause(); }
    @Override protected void onStop() {
        // A permission response arriving after the user leaves must never reopen a microphone.
        if (pendingConfig != null) { sendError(pendingRequest, "应用已离开前台，通话请求已取消"); pendingConfig = null; pendingRequest = null; }
        super.onStop();
    }
    @Override protected void onDestroy() {
        CallService.unsubscribe(this); if (bootScript != null) bootScript.remove(); if (webView != null) webView.destroy(); webView = null; reply = null; super.onDestroy();
    }
    @Override public void onBackPressed() {
        if (webView != null && webView.canGoBack()) webView.goBack(); else super.onBackPressed();
    }
}
