package com.wrolp.androidcast;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;

import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;

import java.net.Inet4Address;import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * The Android end of the USB video cast.
 *
 * The phone polls the desktop over the adb-reverse tunnel, plays the HTTP video URL with
 * Media3 ExoPlayer, applies the desktop's play/pause/seek/volume/rate/playlist commands,
 * and reports its real state back. Its own controls send the same commands to the desktop so
 * both screens stay in step.
 */
public class MainActivity extends Activity implements SurfaceHolder.Callback {
  private static final float[] RATES = {0.5f, 0.75f, 1f, 1.25f, 1.5f, 2f, 4f, 6f, 8f, 12f};
  private static final int BAR_COLOR = 0x99000000;
  private static final String DEFAULT_PIN = "123456";

  private SharedPreferences prefs;
  private CastClient client;
  private boolean connected = false;
  private boolean pinError = false;
  private boolean disconnectedByUser = false;
  private Button linkBtn;

  private FrameLayout root;
  private SurfaceView surfaceView;
  private int videoNativeWidth = 0;
  private int videoNativeHeight = 0;
  private SurfaceHolder surfaceHolder;
  private LinearLayout topBar;
  private LinearLayout bottomBar;
  private TextView titleView;
  private TextView statusView;
  private TextView centerView;
  private TextView timeView;
  private SeekBar seekBar;
  private SeekBar volumeBar;
  private ImageButton prevBtn;
  private ImageButton playBtn;
  private ImageButton nextBtn;
  private Button muteBtn;
  private Button rateBtn;
  private FrameLayout playlistOverlay;
  private LinearLayout playlistBox;
  private boolean playlistOpen = false;
  private String playlistSignature = "";

  private ExoPlayer player;
  private boolean surfaceReady = false;
  private boolean prepared = false;
  private String loadedToken = null;
  private CastClient.State currentState;
  private long appliedRev = -1;
  private float currentRate = 1f;
  private boolean endedLocal = false;
  private boolean buffering = false;
  private String errorText = "";
  private int durationMs = 0;
  private boolean scrubbing = false;

  private boolean controlsVisible = true;
  private final Handler uiHandler = new Handler(Looper.getMainLooper());
  private final Runnable hideControlsRunnable = () -> setControlsVisible(false);

  private final Runnable progressRunnable = new Runnable() {
    @Override
    public void run() {
      updateProgressUi();
      uiHandler.postDelayed(this, 250);
    }
  };

  private final Runnable reportRunnable = new Runnable() {
    @Override
    public void run() {
      reportNow();
      uiHandler.postDelayed(this, 500);
    }
  };

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    prefs = getSharedPreferences("cast", MODE_PRIVATE);
    buildUi();
    applyImmersive();
  }

  @Override
  protected void onStart() {
    super.onStart();
    // Polling and reporting live only while this activity is on screen. A stopped copy that
    // kept reporting after its surface was destroyed sent ready=false/duration=0 every half
    // second, which made the desktop timeline flip between real values and empty ones.
    if (!disconnectedByUser) {
      startClient();
    } else {
      statusView.setText("Disconnected");
      updateStatusText();
    }
    uiHandler.removeCallbacks(progressRunnable);
    uiHandler.removeCallbacks(reportRunnable);
    uiHandler.post(progressRunnable);
    uiHandler.postDelayed(reportRunnable, 500);
  }

  @Override
  protected void onStop() {
    uiHandler.removeCallbacks(progressRunnable);
    uiHandler.removeCallbacks(reportRunnable);
    uiHandler.removeCallbacks(hideControlsRunnable);
    if (client != null) {
      client.stop();
      client = null;
    }
    connected = false;
    super.onStop();
  }

  @Override
  protected void onDestroy() {
    uiHandler.removeCallbacksAndMessages(null);
    if (client != null) client.stop();
    releasePlayer();
    super.onDestroy();
  }

  @Override
  public void onWindowFocusChanged(boolean hasFocus) {
    super.onWindowFocusChanged(hasFocus);
    if (hasFocus) applyImmersive();
  }

  private int dp(float value) {
    return Math.round(value * getResources().getDisplayMetrics().density);
  }

  private String baseUrl() {
    String host = prefs.getString("host", "127.0.0.1");
    int port = prefs.getInt("port", 18765);
    return "http://" + host + ":" + port;
  }

  /** The stored PIN, or the editor's default until the user saves one here. */
  private String currentPin() {
    String pin = prefs.getString("pin", "");
    return pin.isEmpty() ? DEFAULT_PIN : pin;
  }

  /**
   * How the phone reached the computer: loopback means the USB debugging tunnel, otherwise
   * match the host's subnet against the system's Wi-Fi and USB-tethering networks.
   */
  private String connectionLabel() {
    String host = prefs.getString("host", "127.0.0.1");
    if ("127.0.0.1".equals(host) || "localhost".equals(host)) {
      return "USB (adb reverse)";
    }
    ConnectivityManager cm =
        (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
    if (cm != null) {
      int dot = host.lastIndexOf('.');
      String prefix = dot > 0 ? host.substring(0, dot) + "." : "";
      // USB tethering shows up as rndis0/usbncm0 with its own /24 subnet, but Android does
      // not publish it as a ConnectivityManager network, so match the interface directly.
      try {
        Enumeration<NetworkInterface> nifs = NetworkInterface.getNetworkInterfaces();
        while (nifs.hasMoreElements()) {
          NetworkInterface nif = nifs.nextElement();
          if (!nif.isUp() || nif.isLoopback()) continue;
          String name = nif.getName().toLowerCase(Locale.US);
          Enumeration<InetAddress> addrs = nif.getInetAddresses();
          while (addrs.hasMoreElements()) {
            InetAddress addr = addrs.nextElement();
            if (!(addr instanceof Inet4Address)) continue;
            if (!prefix.isEmpty() && !addr.getHostAddress().startsWith(prefix)) continue;
            if (name.startsWith("rndis") || name.startsWith("usb")) return "USB tethering";
            if (name.startsWith("wlan") || name.startsWith("wi-fi")) return "Wi-Fi";
          }
        }
      } catch (Exception ignored) {
        // Fall through to the ConnectivityManager transports below.
      }
      boolean wifi = false;
      boolean usb = false;
      for (Network network : cm.getAllNetworks()) {
        NetworkCapabilities caps = cm.getNetworkCapabilities(network);
        if (caps == null) continue;
        boolean matches = false;
        if (!prefix.isEmpty()) {
          LinkProperties props = cm.getLinkProperties(network);
          if (props != null) {
            for (LinkAddress address : props.getLinkAddresses()) {
              if (address.getAddress().getHostAddress().startsWith(prefix)) {
                matches = true;
                break;
              }
            }
          }
        }
        if (!matches) continue;
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_USB)) usb = true;
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) wifi = true;
      }
      if (usb) return "USB tethering";
      if (wifi) return "Wi-Fi";
      NetworkCapabilities active = cm.getNetworkCapabilities(cm.getActiveNetwork());
      if (active != null) {
        if (active.hasTransport(NetworkCapabilities.TRANSPORT_USB)) return "USB tethering";
        if (active.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return "Wi-Fi";
      }
    }
    return "Local network";
  }

  private void startClient() {
    if (disconnectedByUser) return;
    if (client != null) client.stop();
    client = new CastClient(baseUrl(), new CastClient.Listener() {
      @Override
      public void onState(CastClient.State state) {
        runOnUiThread(() -> handleState(state));
      }

      @Override
      public void onConnection(boolean ok, String message) {
        runOnUiThread(() -> {
          if (disconnectedByUser) {
            statusView.setText("Disconnected");
            updateLinkButton();
            return;
          }
          connected = ok;
          pinError = !ok && message != null && message.contains("401");
          statusView.setText(
              ok
                  ? "Connected · " + connectionLabel()
                  : pinError
                      ? "PIN required"
                      : "Waiting: " + baseUrl());
          updateStatusText();
        });
      }

      @Override
      public void onDiscovered(String host, int port) {
        runOnUiThread(() -> {
          if (disconnectedByUser || prefs.getBoolean("manual", false)) return;
          String current = prefs.getString("host", "127.0.0.1");
          int currentPort = prefs.getInt("port", 18765);
          if (host.equals(current) && port == currentPort) return;
          prefs.edit().putString("host", host).putInt("port", port).apply();
          reconnect();
          updateStatusText();
        });
      }
    });
    client.setDiscoveryEnabled(!prefs.getBoolean("manual", false));
    client.setPin(currentPin());
    client.start();
  }

  private void applyImmersive() {
    Window window = getWindow();
    window.setStatusBarColor(Color.TRANSPARENT);
    window.setNavigationBarColor(Color.TRANSPARENT);
    if (Build.VERSION.SDK_INT >= 30) {
      WindowInsetsController controller = window.getInsetsController();
      if (controller != null) {
        controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
        controller.setSystemBarsBehavior(
            WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
      }
    } else {
      window.getDecorView().setSystemUiVisibility(
          View.SYSTEM_UI_FLAG_FULLSCREEN
              | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
              | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
              | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
              | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
              | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
    }
  }

  private void buildUi() {
    root = new FrameLayout(this);
    root.setBackgroundColor(Color.BLACK);
    surfaceView = new SurfaceView(this);
    root.addView(surfaceView, surfaceParams());
    surfaceHolder = surfaceView.getHolder();
    surfaceHolder.addCallback(this);

    FrameLayout overlay = new FrameLayout(this);
    root.addView(overlay,
        new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

    // Top bar: title, connection state, settings.
    topBar = new LinearLayout(this);
    topBar.setOrientation(LinearLayout.HORIZONTAL);
    topBar.setGravity(Gravity.CENTER_VERTICAL);
    topBar.setBackgroundColor(BAR_COLOR);
    topBar.setPadding(dp(14), dp(8), dp(10), dp(8));
    titleView = new TextView(this);
    titleView.setText("WROLP Cast");
    titleView.setTextColor(Color.WHITE);
    titleView.setTextSize(15);
    titleView.setSingleLine(true);
    titleView.setEllipsize(android.text.TextUtils.TruncateAt.END);
    topBar.addView(titleView,
        new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
    statusView = new TextView(this);
    statusView.setText("Waiting for connection...");
    statusView.setTextColor(0xffb9c2cf);
    statusView.setTextSize(12);
    statusView.setMaxWidth(dp(180));
    statusView.setSingleLine(true);
    statusView.setEllipsize(android.text.TextUtils.TruncateAt.END);
    topBar.addView(statusView);
    Button playlistBtn = new Button(this);
    playlistBtn.setText("Playlist");
    playlistBtn.setTextSize(12);
    playlistBtn.setTextColor(Color.WHITE);
    playlistBtn.setBackgroundColor(Color.TRANSPARENT);
    playlistBtn.setPadding(dp(10), dp(4), dp(10), dp(4));
    playlistBtn.setOnClickListener(v -> {
      showControls();
      togglePlaylist();
    });
    topBar.addView(playlistBtn);
    Button settingsBtn = new Button(this);
    settingsBtn.setText("Connect");
    settingsBtn.setTextSize(12);
    settingsBtn.setTextColor(Color.WHITE);
    settingsBtn.setBackgroundColor(Color.TRANSPARENT);
    settingsBtn.setPadding(dp(10), dp(4), dp(10), dp(4));
    settingsBtn.setOnClickListener(v -> {
      showControls();
      showConnectDialog();
    });
    topBar.addView(settingsBtn);
    linkBtn = new Button(this);
    linkBtn.setTextSize(12);
    linkBtn.setTextColor(Color.WHITE);
    linkBtn.setBackgroundColor(Color.TRANSPARENT);
    linkBtn.setPadding(dp(10), dp(4), dp(10), dp(4));
    linkBtn.setOnClickListener(v -> {
      showControls();
      if (disconnectedByUser) reconnect();
      else disconnect();
    });
    topBar.addView(linkBtn);
    updateLinkButton();
    overlay.addView(topBar, topLayoutParams(Gravity.TOP));

    // Centre message: waiting / buffering / ended / error.
    centerView = new TextView(this);
    centerView.setTextColor(Color.WHITE);
    centerView.setTextSize(16);
    centerView.setGravity(Gravity.CENTER);
    centerView.setPadding(dp(18), dp(12), dp(18), dp(12));
    centerView.setBackgroundColor(0x77000000);
    centerView.setVisibility(View.GONE);
    overlay.addView(centerView,
        new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.CENTER));

    // Bottom controls.
    bottomBar = new LinearLayout(this);
    bottomBar.setOrientation(LinearLayout.VERTICAL);
    bottomBar.setBackgroundColor(BAR_COLOR);
    bottomBar.setPadding(dp(12), dp(8), dp(12), dp(10));

    LinearLayout progressRow = new LinearLayout(this);
    progressRow.setOrientation(LinearLayout.HORIZONTAL);
    progressRow.setGravity(Gravity.CENTER_VERTICAL);
    timeView = new TextView(this);
    timeView.setText("--:-- / --:--");
    timeView.setTextColor(Color.WHITE);
    timeView.setTextSize(12);
    timeView.setPadding(0, 0, dp(10), 0);
    progressRow.addView(timeView);
    seekBar = new SeekBar(this);
    seekBar.setMax(1);
    seekBar.setProgress(0);
    progressRow.addView(seekBar,
        new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
    bottomBar.addView(progressRow);

    LinearLayout buttonRow = new LinearLayout(this);
    buttonRow.setOrientation(LinearLayout.HORIZONTAL);
    buttonRow.setGravity(Gravity.CENTER_VERTICAL);
    prevBtn = iconButton(android.R.drawable.ic_media_previous);
    playBtn = iconButton(android.R.drawable.ic_media_play);
    nextBtn = iconButton(android.R.drawable.ic_media_next);
    buttonRow.addView(prevBtn);
    buttonRow.addView(playBtn);
    buttonRow.addView(nextBtn);

    View spacer = new View(this);
    buttonRow.addView(spacer,
        new LinearLayout.LayoutParams(0, 1, 1f));

    muteBtn = new Button(this);
    muteBtn.setText("Mute");
    styleTextButton(muteBtn);
    buttonRow.addView(muteBtn);

    volumeBar = new SeekBar(this);
    volumeBar.setMax(100);
    volumeBar.setProgress(100);
    buttonRow.addView(volumeBar,
        new LinearLayout.LayoutParams(dp(96), ViewGroup.LayoutParams.WRAP_CONTENT));

    rateBtn = new Button(this);
    rateBtn.setText("1x");
    styleTextButton(rateBtn);
    buttonRow.addView(rateBtn);

    bottomBar.addView(buttonRow);
    overlay.addView(bottomBar, topLayoutParams(Gravity.BOTTOM));

    // Playlist: the desktop's video list for this cast session, opened by the top bar button.
    playlistOverlay = new FrameLayout(this);
    playlistOverlay.setBackgroundColor(0xaa000000);
    playlistOverlay.setVisibility(View.GONE);
    playlistOverlay.setOnClickListener(v -> hidePlaylist());
    ScrollView playlistScroll = new ScrollView(this);
    int maxHeight = (int) (getResources().getDisplayMetrics().heightPixels * 0.7);
    playlistBox = new LinearLayout(this);
    playlistBox.setOrientation(LinearLayout.VERTICAL);
    playlistBox.setBackgroundColor(0xff141821);
    playlistBox.setPadding(dp(6), dp(6), dp(6), dp(6));
    playlistBox.setClickable(true);
    playlistScroll.addView(playlistBox,
        new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
    FrameLayout.LayoutParams playlistParams = new FrameLayout.LayoutParams(
        dp(320), ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER);
    playlistParams.setMargins(dp(16), dp(16), dp(16), dp(16));
    playlistParams.height = Math.min(dp(420), maxHeight);
    playlistOverlay.addView(playlistScroll, playlistParams);
    overlay.addView(playlistOverlay,
        new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

    overlay.setOnClickListener(v -> toggleControls());
    surfaceView.setOnClickListener(v -> toggleControls());

    setupListeners();
    root.addOnLayoutChangeListener(
        (v, l, t, r, b, ol, ot, or2, ob) -> surfaceView.post(this::applySurfaceSize));
    setContentView(root);
  }

  /** Layout for the video surface: 0 x 0 means fit the video's own aspect ratio in the window,
      otherwise a centered pixel size chosen in the Connect dialog. */
  private FrameLayout.LayoutParams surfaceParams() {
    int width = prefs.getInt("videoWidth", 0);
    int height = prefs.getInt("videoHeight", 0);
    if (width > 0 || height > 0) {
      return new FrameLayout.LayoutParams(
          width > 0 ? width : ViewGroup.LayoutParams.MATCH_PARENT,
          height > 0 ? height : ViewGroup.LayoutParams.MATCH_PARENT,
          Gravity.CENTER);
    }
    // Auto: fit the video's native aspect ratio inside the window (a player stretches
    // the frame to whatever surface it gets, so the surface itself has to take the ratio).
    int rootW = root != null ? root.getWidth() : 0;
    int rootH = root != null ? root.getHeight() : 0;
    if (videoNativeWidth > 0 && videoNativeHeight > 0 && rootW > 0 && rootH > 0) {
      double scale = Math.min(
          rootW / (double) videoNativeWidth, rootH / (double) videoNativeHeight);
      int w = Math.max(2, ((int) Math.round(videoNativeWidth * scale)) & ~1);
      int h = Math.max(2, ((int) Math.round(videoNativeHeight * scale)) & ~1);
      if (w < rootW || h < rootH) {
        return new FrameLayout.LayoutParams(w, h, Gravity.CENTER);
      }
    }
    return new FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
  }

  /** Re-apply the configured surface size; recreating the surface reloads the current video. */
  private void applySurfaceSize() {
    FrameLayout.LayoutParams next = surfaceParams();
    FrameLayout.LayoutParams current = surfaceView.getLayoutParams() instanceof FrameLayout.LayoutParams
        ? (FrameLayout.LayoutParams) surfaceView.getLayoutParams()
        : null;
    if (current == null
        || current.width != next.width
        || current.height != next.height
        || current.gravity != next.gravity) {
      surfaceView.setLayoutParams(next);
    }
  }

  private FrameLayout.LayoutParams topLayoutParams(int gravity) {
    FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, gravity);
    return params;
  }

  private ImageButton iconButton(int drawable) {
    ImageButton button = new ImageButton(this);
    button.setImageResource(drawable);
    button.setBackgroundColor(Color.TRANSPARENT);
    button.setImageTintList(ColorStateList.valueOf(Color.WHITE));
    button.setPadding(dp(12), dp(8), dp(12), dp(8));
    return button;
  }

  private void styleTextButton(Button button) {
    button.setTextColor(Color.WHITE);
    button.setTextSize(12);
    button.setBackgroundColor(Color.TRANSPARENT);
    button.setPadding(dp(10), dp(4), dp(10), dp(4));
    button.setMinWidth(0);
    button.setMinimumWidth(0);
  }

  private void setupListeners() {
    prevBtn.setOnClickListener(v -> {
      showControls();
      if (client != null) client.control("prev", null);
    });
    nextBtn.setOnClickListener(v -> {
      showControls();
      if (client != null) client.control("next", null);
    });
    playBtn.setOnClickListener(v -> {
      showControls();
      toggleLocalPlay();
    });
    muteBtn.setOnClickListener(v -> {
      showControls();
      if (client != null) client.control("toggleMute", null);
    });
    rateBtn.setOnClickListener(v -> {
      showControls();
      cycleRate();
    });

    seekBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
      @Override
      public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
        if (fromUser) {
          timeView.setText(formatTime(progress) + " / " + formatTime(durationMs));
        }
      }

      @Override
      public void onStartTrackingTouch(SeekBar bar) {
        scrubbing = true;
        uiHandler.removeCallbacks(hideControlsRunnable);
      }

      @Override
      public void onStopTrackingTouch(SeekBar bar) {
        scrubbing = false;
        int target = bar.getProgress();
        endedLocal = false;
        if (player != null && prepared) {
          try {
            player.seekTo(target);
          } catch (Exception ignored) {
          }
        }
        if (client != null) client.control("seek", target / 1000.0);
        reportNow();
        scheduleHideControls();
      }
    });

    volumeBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
      @Override
      public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
        if (!fromUser) return;
        float level = progress / 100f;
        if (player != null && prepared) {
          try {
            player.setVolume(level);
          } catch (Exception ignored) {
          }
        }
      }

      @Override
      public void onStartTrackingTouch(SeekBar bar) {
        uiHandler.removeCallbacks(hideControlsRunnable);
      }

      @Override
      public void onStopTrackingTouch(SeekBar bar) {
        float level = bar.getProgress() / 100f;
        if (client != null) {
          if (currentState != null && currentState.muted) {
            client.control("mute", 0.0);
          }
          client.control("volume", (double) level);
        }
        scheduleHideControls();
      }
    });
  }

  private void toggleLocalPlay() {
    if (player == null || !prepared) return;
    try {
      if (player.isPlaying()) {
        player.pause();
        if (client != null) client.control("pause", null);
      } else {
        if (endedLocal) {
          endedLocal = false;
          player.seekTo(0);
        }
        player.play();
        if (client != null) client.control("play", null);
      }
    } catch (Exception error) {
      errorText = String.valueOf(error.getMessage());
    }
    updatePlayButton();
    updateStatusText();
    reportNow();
  }

  private void cycleRate() {
    float current = currentState != null ? (float) currentState.rate : currentRate;
    int index = 0;
    for (int i = 0; i < RATES.length; i++) {
      if (Math.abs(RATES[i] - current) < 0.01f) {
        index = i;
        break;
      }
    }
    float next = RATES[(index + 1) % RATES.length];
    currentRate = next;
    rateBtn.setText(formatRate(next));
    boolean shouldPlay = player != null && prepared && player.isPlaying();
    applyRate(next, shouldPlay);
    if (client != null) client.control("rate", (double) next);
    reportNow();
  }

  private static String formatRate(float rate) {
    if (Math.abs(rate - Math.round(rate)) < 0.01f) {
      return String.format(Locale.US, "%dx", Math.round(rate));
    }
    return String.format(Locale.US, "%.2fx", rate).replaceAll("0x$", "x");
  }

  private void showConnectDialog() {
    LinearLayout box = new LinearLayout(this);
    box.setOrientation(LinearLayout.VERTICAL);
    box.setPadding(dp(20), dp(8), dp(20), 0);
    EditText hostEdit = new EditText(this);
    hostEdit.setHint("Host (default 127.0.0.1)");
    hostEdit.setText(prefs.getString("host", "127.0.0.1"));
    box.addView(hostEdit);
    EditText portEdit = new EditText(this);
    portEdit.setHint("Port (default 18765)");
    portEdit.setInputType(InputType.TYPE_CLASS_NUMBER);
    portEdit.setText(String.valueOf(prefs.getInt("port", 18765)));
    box.addView(portEdit);
    EditText pinEdit = new EditText(this);
    pinEdit.setHint("PIN shown on the computer");
    pinEdit.setInputType(InputType.TYPE_CLASS_NUMBER);
    pinEdit.setText(currentPin());
    box.addView(pinEdit);
    TextView sizeLabel = new TextView(this);
    sizeLabel.setText("Video size (px, 0 = full screen)");
    sizeLabel.setTextSize(12);
    sizeLabel.setPadding(0, dp(8), 0, dp(2));
    box.addView(sizeLabel);
    int savedWidth = prefs.getInt("videoWidth", 0);
    int savedHeight = prefs.getInt("videoHeight", 0);
    SizePreset[] presets = sizePresets();
    final int customIndex = presets.length - 1;
    Spinner sizeSpinner = new Spinner(this);
    sizeSpinner.setAdapter(new ArrayAdapter<>(
        this, android.R.layout.simple_spinner_dropdown_item, presets));
    int initial = customIndex;
    for (int i = 0; i < presets.length; i++) {
      if (presets[i].width == savedWidth && presets[i].height == savedHeight) {
        initial = i;
        break;
      }
    }
    sizeSpinner.setSelection(initial, false);
    box.addView(sizeSpinner);
    EditText widthEdit = new EditText(this);
    widthEdit.setHint("Width (px)");
    widthEdit.setInputType(InputType.TYPE_CLASS_NUMBER);
    if (savedWidth > 0) widthEdit.setText(String.valueOf(savedWidth));
    box.addView(widthEdit);
    EditText heightEdit = new EditText(this);
    heightEdit.setHint("Height (px)");
    heightEdit.setInputType(InputType.TYPE_CLASS_NUMBER);
    if (savedHeight > 0) heightEdit.setText(String.valueOf(savedHeight));
    box.addView(heightEdit);
    final boolean[] applyingPreset = {false};
    sizeSpinner.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
      @Override
      public void onItemSelected(AdapterView<?> parent, View view, int pos, long id) {
        SizePreset preset = presets[pos];
        if (preset.width < 0) return;
        applyingPreset[0] = true;
        widthEdit.setText(preset.width == 0 ? "" : String.valueOf(preset.width));
        heightEdit.setText(preset.height == 0 ? "" : String.valueOf(preset.height));
        applyingPreset[0] = false;
      }

      @Override
      public void onNothingSelected(AdapterView<?> parent) {
      }
    });
    TextWatcher customWatch = new TextWatcher() {
      @Override
      public void beforeTextChanged(CharSequence s, int start, int count, int after) {
      }

      @Override
      public void onTextChanged(CharSequence s, int start, int before, int count) {
      }

      @Override
      public void afterTextChanged(Editable s) {
        if (!applyingPreset[0] && sizeSpinner.getSelectedItemPosition() != customIndex) {
          sizeSpinner.setSelection(customIndex, false);
        }
      }
    };
    widthEdit.addTextChangedListener(customWatch);
    heightEdit.addTextChangedListener(customWatch);
    CheckBox autoBox = new CheckBox(this);
    autoBox.setText("Find the computer automatically on this network");
    autoBox.setChecked(!prefs.getBoolean("manual", false));
    box.addView(autoBox);
    TextView hint = new TextView(this);
    hint.setTextSize(12);
    hint.setPadding(0, dp(8), 0, 0);
    hint.setText("Auto: finds the computer on the same Wi-Fi or USB tethering and uses the "
        + "address above as a fallback.\n"
        + "Manual: connects only to the address above; use 127.0.0.1 for USB with "
        + "adb reverse.\n"
        + "The PIN is shown in the editor's cast pane and is required to connect.");
    box.addView(hint);
    ScrollView scroll = new ScrollView(this);
    // The dialog is scrollable on short screens, but the platform's thick scrollbar would be
    // the only non-app chrome inside it; touch scrolling works without drawing the bar.
    scroll.setVerticalScrollBarEnabled(false);
    scroll.addView(box);
    new AlertDialog.Builder(this)
        .setTitle("Connect to computer")
        .setView(scroll)
        .setNeutralButton("USB tethering", (dialog, which) -> openTetherSettings())
        .setPositiveButton("Connect", (dialog, which) -> {
          String host = hostEdit.getText().toString().trim();
          if (host.isEmpty()) host = "127.0.0.1";
          int port;
          try {
            port = Integer.parseInt(portEdit.getText().toString().trim());
          } catch (NumberFormatException error) {
            port = 18765;
          }
          if (port <= 0 || port > 65535) port = 18765;
          String pin = pinEdit.getText().toString().trim();
          if (pin.isEmpty()) pin = DEFAULT_PIN;
          int videoWidth = parseDimension(widthEdit.getText().toString());
          int videoHeight = parseDimension(heightEdit.getText().toString());
          boolean manual = !autoBox.isChecked();
          prefs.edit()
              .putString("host", host)
              .putInt("port", port)
              .putString("pin", pin)
              .putInt("videoWidth", videoWidth)
              .putInt("videoHeight", videoHeight)
              .putBoolean("manual", manual)
              .apply();
          applySurfaceSize();
          reconnect();
          Toast.makeText(this, "Connecting to " + baseUrl(), Toast.LENGTH_SHORT).show();
        })
        .setNegativeButton("Cancel", null)
        .show();
  }

  /** A screen-derived size option for the playback surface; -1 x -1 means custom input. */
  private static class SizePreset {
    final String label;
    final int width;
    final int height;

    SizePreset(String label, int width, int height) {
      this.label = label;
      this.width = width;
      this.height = height;
    }

    @Override
    public String toString() {
      return label;
    }
  }

  /** Full screen plus aspect-ratio sizes that fit the current phone screen, and Custom. */
  private SizePreset[] sizePresets() {
    DisplayMetrics metrics = new DisplayMetrics();
    getWindowManager().getDefaultDisplay().getRealMetrics(metrics);
    int screenW = metrics.widthPixels;
    int screenH = metrics.heightPixels;
    ArrayList<SizePreset> list = new ArrayList<>();
    list.add(new SizePreset("Full screen (0 x 0)", 0, 0));
    addAspectPreset(list, screenW, screenH, 16, 9, "16:9");
    addAspectPreset(list, screenW, screenH, 4, 3, "4:3");
    addAspectPreset(list, screenW, screenH, 1, 1, "1:1");
    addAspectPreset(list, screenW, screenH, 21, 9, "21:9");
    addAspectPreset(list, screenW, screenH, 9, 16, "9:16");
    list.add(new SizePreset("Custom", -1, -1));
    return list.toArray(new SizePreset[0]);
  }

  private static void addAspectPreset(
      ArrayList<SizePreset> out, int screenW, int screenH, int ratioW, int ratioH, String name) {
    int w = screenW;
    int h = (int) Math.round((double) screenW * ratioH / ratioW);
    if (h > screenH) {
      h = screenH;
      w = (int) Math.round((double) screenH * ratioW / ratioH);
    }
    // Even dimensions keep video decoders happy.
    w = Math.max(2, w & ~1);
    h = Math.max(2, h & ~1);
    out.add(new SizePreset(name + " (" + w + " x " + h + ")", w, h));
  }

  /** A surface dimension in pixels; blank or invalid becomes 0 (full screen / match parent). */
  private static int parseDimension(String text) {
    try {
      int value = Integer.parseInt(text.trim());
      return value > 0 ? Math.min(value, 10000) : 0;
    } catch (NumberFormatException error) {
      return 0;
    }
  }

  /**
   * Jump to the system page where USB tethering is switched on. Apps cannot turn it on
   * themselves, so the entry opens the settings page (falling back to Wireless settings when a
   * ROM does not expose the tethering page directly).
   */
  private void openTetherSettings() {
    try {
      startActivity(new Intent("android.settings.TETHER_SETTINGS"));
    } catch (Exception error) {
      try {
        startActivity(new Intent(Settings.ACTION_WIRELESS_SETTINGS));
      } catch (Exception ignored) {
        startActivity(new Intent(Settings.ACTION_SETTINGS));
      }
    }
  }

  private void updateLinkButton() {
    if (linkBtn != null) linkBtn.setText(disconnectedByUser ? "Reconnect" : "Disconnect");
  }

  /** Stop talking to the desktop without closing the app or losing its settings. */
  private void disconnect() {
    disconnectedByUser = true;
    connected = false;
    pinError = false;
    if (client != null) {
      client.stop();
      client = null;
    }
    loadedToken = null;
    releasePlayer();
    currentState = null;
    appliedRev = -1;
    errorText = "";
    buffering = false;
    endedLocal = false;
    statusView.setText("Disconnected");
    updateLinkButton();
    updateStatusText();
    updatePlayButton();
  }

  private void reconnect() {
    disconnectedByUser = false;
    connected = false;
    pinError = false;
    startClient();
    loadedToken = null;
    releasePlayer();
    currentState = null;
    appliedRev = -1;
    errorText = "";
    buffering = false;
    endedLocal = false;
    updateLinkButton();
    updateStatusText();
    updatePlayButton();
  }

  private void handleState(CastClient.State state) {
    currentState = state;
    refreshPlaylistIfOpen();
    if (!state.active) {
      if (loadedToken != null || player != null) {
        releasePlayer();
        loadedToken = null;
        appliedRev = -1;
      }
      errorText = "";
      buffering = false;
      endedLocal = false;
      updateStatusText();
      updatePlayButton();
      return;
    }
    if (state.title != null && !state.title.isEmpty()) titleView.setText(state.title);
    if (loadedToken == null || !loadedToken.equals(state.token)) {
      loadedToken = state.token;
      appliedRev = -1;
      errorText = "";
      buffering = false;
      endedLocal = false;
      durationMs = 0;
      if (surfaceReady) loadMedia(state);
      updateStatusText();
      updatePlayButton();
      return;
    }
    if (player == null && surfaceReady) {
      loadMedia(state);
      return;
    }
    if (!prepared && player != null && !errorText.isEmpty()
        && errorReloadRev != state.rev && surfaceReady) {
      // The player errored out (IDLE) and cannot follow anything; a dead player must be
      // rebuilt instead of staying stuck until the track changes. Once per revision: if the
      // rebuild fails again, the next retry waits for the desktop to bump the revision.
      errorReloadRev = (int) state.rev;
      loadMedia(state);
      return;
    }
    if (prepared) {
      applyDesired(state);
    }
    updateStatusText();
    updatePlayButton();
  }

  /** Smallest seek worth following: anything smaller is only report latency. */
  private static final long SEEK_THRESHOLD_MS = 1500;
  /** Whether the just-prepared media has had its initial position/rate applied. */
  private boolean initialApplied = false;
  /** The revision for which an errored-out player was last rebuilt. */
  private int errorReloadRev = -1;
  /** The last known media position while the player was usable, for error reports. */
  private int lastKnownPositionMs = 0;

  private void loadMedia(CastClient.State state) {
    if (!surfaceReady || surfaceHolder == null) return;
    releasePlayer();
    loadedToken = state.token;
    appliedRev = -1;
    initialApplied = false;
    errorReloadRev = -1;
    lastKnownPositionMs = 0;
    errorText = "";
    buffering = false;
    endedLocal = false;
    durationMs = 0;
    currentRate = (float) Math.max(0.25, Math.min(12.0, state.rate));
    try {
      // ExoPlayer keeps the picture on the audio clock (late frames are dropped
      // instead of letting sound run ahead), which the framework MediaPlayer
      // does not do and which showed as audio outpacing the video.
      final ExoPlayer next = new ExoPlayer.Builder(MainActivity.this)
          .setMediaSourceFactory(new DefaultMediaSourceFactory(httpDataSourceFactory()))
          .build();
      player = next;
      next.setAudioAttributes(
          new AudioAttributes.Builder()
              .setUsage(C.USAGE_MEDIA)
              .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
              .build(),
          false);
      next.setVideoSurface(surfaceHolder.getSurface());
      next.addListener(new Player.Listener() {
        @Override
        public void onPlaybackStateChanged(int playbackState) {
          if (player != next) return;
          if (playbackState == Player.STATE_READY) {
            prepared = true;
            buffering = false;
            long duration = next.getDuration();
            if (duration > 0 && duration != C.TIME_UNSET) {
              durationMs = (int) Math.min(duration, Integer.MAX_VALUE);
            }
            // The video size arrives through onVideoSizeChanged before READY;
            // fit the surface to it (deferred so the root has laid out).
            surfaceView.post(MainActivity.this::applySurfaceSize);
            // The initial application runs once per load: a seek inside it puts the player
            // through BUFFERING and READY again, and re-running it there would seek back to
            // the desktop's (possibly stale) position on every READY forever.
            if (!initialApplied) {
              initialApplied = true;
              CastClient.State desired = currentState != null ? currentState : state;
              applyInitial(desired);
            }
            updatePlayButton();
            updateStatusText();
            updateProgressUi();
            reportNow();
            scheduleHideControls();
          } else if (playbackState == Player.STATE_ENDED) {
            endedLocal = true;
            buffering = false;
            // The report below carries the ended state and its revision; the desktop
            // decides whether to replay, advance or stop, so no separate pause command
            // is sent here. No showControls: advancing to the next track should not
            // pop the control overlay up.
            updatePlayButton();
            updateStatusText();
            reportNow();
          } else {
            boolean stalled = playbackState == Player.STATE_BUFFERING;
            if (buffering != stalled) {
              buffering = stalled;
              updateStatusText();
              reportNow();
            }
            if (playbackState == Player.STATE_IDLE) prepared = false;
          }
        }

        @Override
        public void onVideoSizeChanged(VideoSize videoSize) {
          if (player != next || videoSize.width <= 0 || videoSize.height <= 0) return;
          videoNativeWidth = videoSize.width;
          videoNativeHeight = videoSize.height;
          surfaceView.post(MainActivity.this::applySurfaceSize);
        }

        @Override
        public void onPositionDiscontinuity(Player.PositionInfo oldPosition,
                                            Player.PositionInfo newPosition, int reason) {
          if (player != next) return;
          // A seek finished (ours or a revision the desktop pushed): refresh and report.
          updateProgressUi();
          reportNow();
        }

        @Override
        public void onPlayerError(PlaybackException error) {
          if (player != next) return;
          errorText = String.valueOf(error.getErrorCodeName());
          prepared = false;
          buffering = false;
          updateStatusText();
          updatePlayButton();
          reportNow();
        }
      });
      next.setMediaItem(MediaItem.fromUri(
          Uri.parse(client.getBaseUrl() + state.videoUrl)));
      // The PIN rides the HTTP headers of every request the data source makes.
      next.prepare();
    } catch (Exception error) {
      errorText = String.valueOf(error.getMessage());
      prepared = false;
      updateStatusText();
      updatePlayButton();
      reportNow();
    }
  }

  /** Progressive HTTP source carrying the pairing PIN header on every request. */
  private DefaultHttpDataSource.Factory httpDataSourceFactory() {
    Map<String, String> headers = new HashMap<>();
    String pin = currentPin();
    if (!pin.isEmpty()) headers.put("X-Cast-Pin", pin);
    return new DefaultHttpDataSource.Factory()
        .setDefaultRequestProperties(headers)
        .setAllowCrossProtocolRedirects(true);
  }

  /** The phone's own output level: zero while the desktop is playing the audio track. */
  private float outputVolume(CastClient.State state) {
    if (state.audioOnPc) return 0f;
    return state.muted ? 0f : (float) Math.max(0.0, Math.min(1.0, state.volume));
  }

  private void applyInitial(CastClient.State state) {
    if (player == null || !prepared) return;
    try {
      float volume = outputVolume(state);
      player.setVolume(volume);
      if (state.position > 0.5) {
        player.seekTo((int) Math.round(state.position * 1000.0));
      }
      if (state.playing && !state.ended) {
        player.play();
      }
      applyRate((float) Math.max(0.25, Math.min(12.0, state.rate)), state.playing);
      if (!state.playing && player.isPlaying()) player.pause();
      endedLocal = state.ended;
      appliedRev = state.rev;
    } catch (Exception error) {
      errorText = String.valueOf(error.getMessage());
    }
  }

  private void applyDesired(CastClient.State state) {
    if (player == null || !prepared) return;
    try {
      float volume = outputVolume(state);
      player.setVolume(volume);
      float targetRate = (float) Math.max(0.25, Math.min(12.0, state.rate));
      if (Math.abs(targetRate - currentRate) > 0.001f) {
        applyRate(targetRate, state.playing);
        if (!state.playing && player.isPlaying()) player.pause();
      }
      if (state.ended) {
        if (player.isPlaying()) player.pause();
        endedLocal = true;
        appliedRev = state.rev;
        return;
      }
      if (state.playing) {
        if (endedLocal) {
          endedLocal = false;
          player.seekTo(0);
        }
        if (!player.isPlaying()) player.play();
      } else if (player.isPlaying()) {
        player.pause();
      }
      if (!scrubbing && appliedRev != state.rev) {
        // A new revision is a desktop command (a seek, a loop replay, a track change) and is
        // followed exactly. But a target within SEEK_THRESHOLD_MS of where the phone already
        // is is only report latency — the desktop's position is the phone's own from up to a
        // second ago, and seeking to it would rewind playback and could re-seek on every
        // READY, so such small corrections are skipped and the revision just adopted.
        long target = (long) Math.round(state.position * 1000.0);
        long current = player.getCurrentPosition();
        if (Math.abs(target - current) > SEEK_THRESHOLD_MS) {
          player.seekTo(target);
        }
      }
      appliedRev = state.rev;
    } catch (Exception error) {
      errorText = String.valueOf(error.getMessage());
    }
  }

  private void applyRate(float rate, boolean shouldPlay) {
    if (player == null || !prepared) return;
    try {
      // ExoPlayer resamples the audio and drops video frames as needed, so the
      // picture stays on the audio clock at any speed.
      player.setPlaybackSpeed(rate);
      if (!shouldPlay && player.isPlaying()) player.pause();
      currentRate = rate;
    } catch (Exception ignored) {
      // Some devices reject speeds their decoder cannot do; keep the previous rate.
    }
  }

  private void releasePlayer() {
    prepared = false;
    if (player != null) {
      try {
        player.release();
      } catch (Exception ignored) {
      }
      player = null;
    }
    buffering = false;
  }

  private void updatePlayButton() {
    boolean canPlay = player != null && prepared;
    playBtn.setEnabled(canPlay);
    boolean playing = false;
    if (canPlay) {
      try {
        playing = player.isPlaying();
      } catch (Exception ignored) {
      }
    }
    playBtn.setImageResource(playing
        ? android.R.drawable.ic_media_pause
        : android.R.drawable.ic_media_play);
    playBtn.setImageTintList(ColorStateList.valueOf(canPlay ? Color.WHITE : 0x66ffffff));
  }

  private void updateStatusText() {
    String message = "";
    if (!errorText.isEmpty()) {
      message = "Playback error: " + errorText;
    } else if (buffering) {
      message = "Buffering...";
    } else if (endedLocal) {
      message = "Playback ended - press play to restart";
    } else if (currentState != null && currentState.active && !prepared) {
      message = "Loading video...";
    } else if (currentState != null && !currentState.active) {
      message = "Waiting for the desktop to start playback...";
    } else if (!connected) {
      if (disconnectedByUser) {
        message = "Disconnected\nTap Reconnect to restore the connection";
      } else if (pinError) {
        message = "PIN required\nTap Connect and enter the PIN code shown on the computer";
      } else {
        message = prefs.getBoolean("manual", false)
            ? "Waiting for " + baseUrl() + "\nTap Connect to change the address"
            : "Waiting for the computer...\nSame Wi-Fi as the computer, or tap Connect for\n"
                + "USB tethering settings or to enter its address";
      }
    }
    centerView.setText(message);
    centerView.setVisibility(message.isEmpty() ? View.GONE : View.VISIBLE);

    boolean muted = currentState != null && currentState.muted;
    muteBtn.setText(muted ? "Unmute" : "Mute");
    float rate = currentState != null ? (float) currentState.rate : currentRate;
    rateBtn.setText(formatRate(rate));
    if (currentState != null) {
      prevBtn.setEnabled(currentState.playlistLength > 1);
      nextBtn.setEnabled(currentState.playlistLength > 1);
      int volume = Math.round((float) Math.max(0.0, Math.min(1.0, currentState.volume)) * 100);
      if (!volumeBar.isPressed()) volumeBar.setProgress(volume);
      seekBar.setEnabled(prepared && durationMs > 0);
    } else {
      prevBtn.setEnabled(false);
      nextBtn.setEnabled(false);
      seekBar.setEnabled(false);
    }
  }

  private void updateProgressUi() {
    if (player != null && prepared) {
      try {
        long duration = player.getDuration();
        if (duration > 0 && duration != C.TIME_UNSET) {
          durationMs = (int) Math.min(duration, Integer.MAX_VALUE);
        }
        if (!scrubbing) {
          int position = (int) Math.max(0L, player.getCurrentPosition());
          lastKnownPositionMs = position;
          seekBar.setMax(Math.max(1, durationMs));
          seekBar.setProgress(Math.max(0, Math.min(durationMs, position)));
          timeView.setText(formatTime(position) + " / " + formatTime(durationMs));
        }
      } catch (Exception ignored) {
      }
    }
  }

  private void reportNow() {
    if (client == null || currentState == null || !currentState.active) return;
    boolean playing = false;
    double position = lastKnownPositionMs / 1000.0;
    double duration = durationMs / 1000.0;
    boolean ready = false;
    if (player != null && prepared) {
      try {
        ready = true;
        playing = player.isPlaying();
        position = player.getCurrentPosition() / 1000.0;
        lastKnownPositionMs = (int) Math.max(0L, player.getCurrentPosition());
        if (durationMs <= 0) {
          long reportedDuration = player.getDuration();
          if (reportedDuration > 0 && reportedDuration != C.TIME_UNSET) {
            durationMs = (int) Math.min(reportedDuration, Integer.MAX_VALUE);
          }
        }
        duration = durationMs / 1000.0;
      } catch (Exception ignored) {
      }
    }
    client.report(appliedRev, playing, position, duration, ready, buffering, endedLocal, errorText);
  }

  private void setControlsVisible(boolean visible) {
    controlsVisible = visible;
    int state = visible ? View.VISIBLE : View.INVISIBLE;
    topBar.setVisibility(state);
    bottomBar.setVisibility(state);
  }

  private void showControls() {
    uiHandler.removeCallbacks(hideControlsRunnable);
    if (!controlsVisible) setControlsVisible(true);
  }

  private void togglePlaylist() {
    if (playlistOpen) hidePlaylist();
    else showPlaylist();
  }

  private void showPlaylist() {
    playlistOpen = true;
    uiHandler.removeCallbacks(hideControlsRunnable);
    playlistSignature = playlistSignatureOf(currentState);
    rebuildPlaylist();
    playlistOverlay.setVisibility(View.VISIBLE);
  }

  private void hidePlaylist() {
    playlistOpen = false;
    if (playlistOverlay != null) playlistOverlay.setVisibility(View.GONE);
  }

  private void refreshPlaylistIfOpen() {
    if (!playlistOpen) return;
    String signature = playlistSignatureOf(currentState);
    if (!signature.equals(playlistSignature)) {
      playlistSignature = signature;
      rebuildPlaylist();
    }
  }

  private static String playlistSignatureOf(CastClient.State state) {
    if (state == null || state.playlistNames == null) return "";
    StringBuilder builder = new StringBuilder();
    builder.append(state.index).append('|');
    for (String name : state.playlistNames) {
      builder.append(name == null ? "" : name).append('\u0001');
    }
    return builder.toString();
  }

  /** Rebuild the rows from the latest state; called on open and when the list changes. */
  private void rebuildPlaylist() {
    if (playlistBox == null) return;
    playlistBox.removeAllViews();
    CastClient.State state = currentState;
    if (state == null || state.playlistNames == null || state.playlistNames.length == 0) {
      TextView empty = new TextView(this);
      empty.setText("Playlist is empty");
      empty.setTextColor(0xffb9c2cf);
      empty.setTextSize(13);
      empty.setPadding(dp(14), dp(12), dp(14), dp(12));
      playlistBox.addView(empty);
      return;
    }
    for (int i = 0; i < state.playlistNames.length; i++) {
      final int index = i;
      String name = state.playlistNames[i];
      if (name == null || name.isEmpty()) name = "Item " + (i + 1);
      TextView row = new TextView(this);
      row.setText((i + 1) + ".  " + name);
      row.setTextSize(13);
      row.setSingleLine(true);
      row.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
      row.setTextColor(Color.WHITE);
      row.setPadding(dp(14), dp(11), dp(14), dp(11));
      if (i == state.index) row.setBackgroundColor(0x334c8dff);
      row.setOnClickListener(v -> {
        if (client != null) client.control("select", (double) index);
        hidePlaylist();
      });
      playlistBox.addView(row,
          new LinearLayout.LayoutParams(
              ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
    }
  }

  private void toggleControls() {
    if (controlsVisible) {
      uiHandler.removeCallbacks(hideControlsRunnable);
      setControlsVisible(false);
    } else {
      showControls();
      scheduleHideControls();
    }
  }

  private void scheduleHideControls() {
    uiHandler.removeCallbacks(hideControlsRunnable);
    boolean playing = false;
    if (player != null && prepared) {
      try {
        playing = player.isPlaying();
      } catch (Exception ignored) {
      }
    }
    if (playing && !endedLocal && errorText.isEmpty()) {
      uiHandler.postDelayed(hideControlsRunnable, 3500);
    }
  }

  private static String formatTime(int ms) {
    if (ms < 0) return "--:--";
    long total = ms / 1000;
    long hours = total / 3600;
    long minutes = (total % 3600) / 60;
    long seconds = total % 60;
    if (hours > 0) {
      return String.format(Locale.US, "%d:%02d:%02d", hours, minutes, seconds);
    }
    return String.format(Locale.US, "%02d:%02d", minutes, seconds);
  }

  @Override
  public void surfaceCreated(SurfaceHolder holder) {
    surfaceReady = true;
    if (currentState != null && currentState.active) {
      if (player == null || loadedToken == null || !loadedToken.equals(currentState.token)) {
        loadMedia(currentState);
      }
    }
  }

  @Override
  public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
  }

  @Override
  public void surfaceDestroyed(SurfaceHolder holder) {
    surfaceReady = false;
    releasePlayer();
    loadedToken = null;
    appliedRev = -1;
    updatePlayButton();
  }
}
