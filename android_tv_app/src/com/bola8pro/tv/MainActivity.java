package com.bola8pro.tv;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends Activity {

    private static final String PREFS = "bola8_tv_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final int UDP_PORT = 8130;
    private static final int HTTP_TV_PORT = 8129;

    private WebView webView;
    private LinearLayout splashOverlay;
    private TextView statusText;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean connected = new AtomicBoolean(false);
    private volatile boolean scanning = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#070A0F"));

        // Pantalla de conexión / búsqueda Wi-Fi
        splashOverlay = new LinearLayout(this);
        splashOverlay.setOrientation(LinearLayout.VERTICAL);
        splashOverlay.setGravity(Gravity.CENTER);
        splashOverlay.setPadding(48, 48, 48, 48);
        splashOverlay.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.MATCH_PARENT
        ));

        TextView title = new TextView(this);
        title.setText("🎱 BOLA 8 PRO — VISOR TV");
        title.setTextColor(Color.parseColor("#10B981"));
        title.setTextSize(28f);
        title.setGravity(Gravity.CENTER);
        splashOverlay.addView(title);

        ProgressBar pb = new ProgressBar(this);
        LinearLayout.LayoutParams pbLp = new LinearLayout.LayoutParams(96, 96);
        pbLp.topMargin = 32;
        pbLp.bottomMargin = 24;
        pb.setLayoutParams(pbLp);
        splashOverlay.addView(pb);

        statusText = new TextView(this);
        statusText.setText("Buscando servidor BOLA 8 PRO en tu red Wi-Fi...");
        statusText.setTextColor(Color.parseColor("#E2E8F0"));
        statusText.setTextSize(17f);
        statusText.setGravity(Gravity.CENTER);
        splashOverlay.addView(statusText);

        LinearLayout btnRow = new LinearLayout(this);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        btnRow.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
        );
        rowLp.topMargin = 36;
        btnRow.setLayoutParams(rowLp);

        Button btnRetry = new Button(this);
        btnRetry.setText("🔄 Buscar de nuevo");
        btnRetry.setFocusable(true);
        btnRetry.setOnClickListener(v -> startAutoDiscovery());
        btnRow.addView(btnRetry);

        Button btnManual = new Button(this);
        btnManual.setText("⚙️ Ingresar IP Manual");
        btnManual.setFocusable(true);
        LinearLayout.LayoutParams mLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
        );
        mLp.leftMargin = 24;
        btnManual.setLayoutParams(mLp);
        btnManual.setOnClickListener(v -> showManualIpDialog());
        btnRow.addView(btnManual);

        splashOverlay.addView(btnRow);

        // WebView Visor TV
        webView = new WebView(this);
        webView.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.MATCH_PARENT
        ));
        webView.setVisibility(View.GONE);
        webView.setBackgroundColor(Color.parseColor("#070A0F"));
        configureWebView();

        root.addView(splashOverlay);
        root.addView(webView);
        setContentView(root);

        startAutoDiscovery();
    }

    private void configureWebView() {
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }
        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                splashOverlay.setVisibility(View.GONE);
                webView.setVisibility(View.VISIBLE);
            }

            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                super.onReceivedError(view, errorCode, description, failingUrl);
                if (failingUrl != null && failingUrl.contains("tv_v3.html")) {
                    connected.set(false);
                    mainHandler.post(() -> {
                        webView.setVisibility(View.GONE);
                        splashOverlay.setVisibility(View.VISIBLE);
                        statusText.setText("Se perdió conexión con el servidor (" + description + "). Reintentando...");
                        mainHandler.postDelayed(() -> startAutoDiscovery(), 3000);
                    });
                }
            }
        });
    }

    private void startAutoDiscovery() {
        if (scanning) return;
        scanning = true;
        connected.set(false);
        updateStatus("Buscando servidor BOLA 8 PRO en tu red Wi-Fi...");

        new Thread(() -> {
            try {
                // 1. Probar última IP guardada
                SharedPreferences prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
                String saved = prefs.getString(KEY_SERVER_URL, "");
                if (!saved.isEmpty() && probeHealth(saved)) {
                    connectToServer(saved);
                    return;
                }

                // 2. Escuchar Beacon UDP (puerto 8130) durante 3.5 segundos
                updateStatus("Escuchando señal Wi-Fi del servidor (UDP 8130)...");
                String udpUrl = listenUdpBeacon(3500);
                if (udpUrl != null && probeHealth(udpUrl)) {
                    connectToServer(udpUrl);
                    return;
                }

                // 3. Escaneo rápido de subred Wi-Fi (/24 en puerto 8129)
                updateStatus("Escaneando red Wi-Fi local (puerto 8129)...");
                String subnetUrl = scanWifiSubnet();
                if (subnetUrl != null) {
                    connectToServer(subnetUrl);
                    return;
                }

                updateStatus("No se detectó servidor BOLA 8 PRO automáticamente.\nAsegúrate de que INICIAR_BOLA8_V3.bat esté abierto en la PC.");
            } finally {
                scanning = false;
            }
        }).start();
    }

    private String listenUdpBeacon(int timeoutMs) {
        WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        WifiManager.MulticastLock lock = null;
        DatagramSocket socket = null;
        try {
            if (wifi != null) {
                lock = wifi.createMulticastLock("bola8_udp");
                lock.setReferenceCounted(true);
                lock.acquire();
            }
            socket = new DatagramSocket(UDP_PORT, InetAddress.getByName("0.0.0.0"));
            socket.setBroadcast(true);
            socket.setSoTimeout(timeoutMs);
            byte[] buf = new byte[1024];
            DatagramPacket packet = new DatagramPacket(buf, buf.length);
            socket.receive(packet);
            String msg = new String(packet.getData(), 0, packet.getLength(), "UTF-8");
            JSONObject obj = new JSONObject(msg);
            if ("BOLA8_PRO_V3".equals(obj.optString("app"))) {
                String ip = obj.optString("ip");
                int port = obj.optInt("port", HTTP_TV_PORT);
                if (!ip.isEmpty()) {
                    return "http://" + ip + ":" + port;
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (socket != null) try { socket.close(); } catch (Exception ignored) {}
            if (lock != null && lock.isHeld()) try { lock.release(); } catch (Exception ignored) {}
        }
        return null;
    }

    private String scanWifiSubnet() {
        WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        if (wifi == null) return null;
        WifiInfo info = wifi.getConnectionInfo();
        int ipInt = info != null ? info.getIpAddress() : 0;
        if (ipInt == 0) return null;

        String prefix = (ipInt & 0xff) + "." + ((ipInt >> 8) & 0xff) + "." + ((ipInt >> 16) & 0xff) + ".";
        ExecutorService pool = Executors.newFixedThreadPool(24);
        final String[] found = {null};

        for (int i = 1; i <= 254; i++) {
            final String candidate = "http://" + prefix + i + ":" + HTTP_TV_PORT;
            pool.submit(() -> {
                if (found[0] == null && probeHealth(candidate)) {
                    found[0] = candidate;
                }
            });
        }
        pool.shutdown();
        long deadline = System.currentTimeMillis() + 5000;
        while (!pool.isTerminated() && found[0] == null && System.currentTimeMillis() < deadline) {
            try { Thread.sleep(100); } catch (InterruptedException ignored) { break; }
        }
        pool.shutdownNow();
        return found[0];
    }

    private boolean probeHealth(String baseUrl) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(baseUrl + "/api/health");
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(450);
            conn.setReadTimeout(600);
            conn.setRequestMethod("GET");
            if (conn.getResponseCode() == 200) {
                BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream()));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
                br.close();
                return sb.toString().contains("\"ok\":true") || sb.toString().contains("\"ok\": true");
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
        return false;
    }

    private void connectToServer(String baseUrl) {
        if (!connected.compareAndSet(false, true)) return;
        getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_SERVER_URL, baseUrl)
                .apply();
        final String targetUrl = baseUrl + "/tv_v3.html?mesa=t1&app=androidtv";
        mainHandler.post(() -> {
            statusText.setText("Conectado a " + baseUrl + "\nCargando visor...");
            webView.loadUrl(targetUrl);
        });
    }

    private void updateStatus(String msg) {
        mainHandler.post(() -> statusText.setText(msg));
    }

    private void showManualIpDialog() {
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT);
        input.setHint("192.168.100.9");
        String saved = getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_SERVER_URL, "");
        if (!saved.isEmpty()) {
            input.setText(saved.replace("http://", "").replace(":8129", "").replace(":8128", ""));
        }
        new AlertDialog.Builder(this)
                .setTitle("IP de la PC Principal")
                .setMessage("Ingresa la IP que muestra INICIAR_BOLA8_V3.bat:")
                .setView(input)
                .setPositiveButton("Conectar", (d, w) -> {
                    String ip = input.getText().toString().trim();
                    if (!ip.isEmpty()) {
                        String url = ip.startsWith("http") ? ip : ("http://" + ip + ":" + HTTP_TV_PORT);
                        connected.set(false);
                        new Thread(() -> {
                            if (probeHealth(url)) connectToServer(url);
                            else updateStatus("No responde el servidor en " + url);
                        }).start();
                    }
                })
                .setNegativeButton("Cancelar", null)
                .show();
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_MENU) {
            showManualIpDialog();
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_BACK && webView.getVisibility() == View.VISIBLE) {
            showManualIpDialog();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }
}
