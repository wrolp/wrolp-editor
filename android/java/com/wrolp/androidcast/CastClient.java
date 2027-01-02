package com.wrolp.androidcast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Talks to the desktop's small HTTP server over the adb-reverse tunnel.
 *
 * The desktop is the source of truth for what should be playing; this client polls
 * {@code /api/state}, reports what the phone is actually doing to {@code /api/report}, and
 * forwards the phone's own control taps to {@code /api/control}.
 */
public class CastClient {
  public interface Listener {
    /** A fresh state snapshot from the desktop. Called on the polling thread. */
    void onState(State state);

    /** Connection status changed, or a connection error should be shown. */
    void onConnection(boolean connected, String message);

    /** A desktop answered a discovery probe; the caller should switch to this address. */
    void onDiscovered(String host, int port);
  }

  public static class State {
    public boolean active;
    public long rev;
    public String token = "";
    public String title = "";
    public String videoUrl = "";
    public int index;
    public int playlistLength;
    public String[] playlistNames = new String[0];
    public boolean playing;
    public boolean audioOnPc;
    public double position;
    public double volume = 1.0;
    public boolean muted;
    public double rate = 1.0;
    public double duration;
    public boolean ready;
    public boolean buffering;
    public boolean ended;
    public String error = "";
    public boolean connected;
  }

  private final Listener listener;
  private volatile String baseUrl;
  private volatile String pin = "";
  private final AtomicBoolean running = new AtomicBoolean(false);
  // Seeded from the wall clock so a restarted app never re-uses low sequence
  // numbers: the desktop drops reports as out-of-order when their seq is not
  // above the highest one it has seen, and a process restart would otherwise
  // make every report look ancient and silently freeze the desktop panel.
  private final AtomicLong reportSeq = new AtomicLong(System.currentTimeMillis());
  private final ExecutorService posts = Executors.newCachedThreadPool();
  private Thread thread;
  private volatile boolean connected = false;
  private volatile boolean reportedConnection = false;
  private volatile boolean discoveryEnabled = true;
  private long lastDiscoveryMs = 0L;
  private int discoveryFailures = 0;

  /** How often a disconnected client probes the network for a desktop, in ms. */
  private static final long DISCOVERY_EVERY_MS = 3000L;
  /** UDP payload the desktop recognises; see android_cast.rs. */
  private static final byte[] DISCOVERY_PROBE =
      "WROLP-CAST-DISCOVER".getBytes(StandardCharsets.US_ASCII);

  public CastClient(String baseUrl, Listener listener) {
    this.baseUrl = baseUrl;
    this.listener = listener;
  }

  public String getBaseUrl() {
    return baseUrl;
  }

  public void setBaseUrl(String next) {
    baseUrl = next;
  }

  /** Pairing code shown by the desktop cast pane; sent as `X-Cast-Pin` on every request. */
  public void setPin(String next) {
    pin = next == null ? "" : next.trim();
  }

  /** False when the address was typed by hand and discovery must not replace it. */
  public void setDiscoveryEnabled(boolean enabled) {
    discoveryEnabled = enabled;
  }

  public void start() {
    if (!running.compareAndSet(false, true)) return;
    thread = new Thread(this::streamLoop, "wrolp-cast-stream");
    thread.setDaemon(true);
    thread.start();
  }

  public void stop() {
    running.set(false);
    if (thread != null) thread.interrupt();
    posts.shutdownNow();
  }

  private void markConnected(boolean ok, String message) {
    boolean changed = !reportedConnection || connected != ok;
    connected = ok;
    reportedConnection = true;
    if (changed) listener.onConnection(ok, message);
  }

  /**
   * One long-lived Server-Sent Events connection replaces the old request/response polling:
   * every desktop-side change arrives within milliseconds, and a missed keepalive (or a
   * dropped stream) is simply a reconnect. The first snapshot still comes from /api/state so
   * there is something to render before the stream's first event.
   */
  private void streamLoop() {
    while (running.get()) {
      try {
        String text = request("GET", baseUrl + "/api/state", null);
        listener.onState(parseState(new JSONObject(text)));
        markConnected(true, null);
        HttpURLConnection connection = openEventStream(baseUrl + "/api/events");
        int code = connection.getResponseCode();
        if (code >= 400) throw new IOException("HTTP " + code);
        BufferedReader reader =
            new BufferedReader(
                new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8));
        String line;
        while ((line = reader.readLine()) != null) {
          if (!line.startsWith("data:")) continue;
          String payload = line.substring(5).trim();
          if (payload.isEmpty()) continue;
          listener.onState(parseState(new JSONObject(payload)));
        }
        throw new IOException("event stream closed");
      } catch (Exception error) {
        markConnected(false, error.getMessage());
        maybeDiscover();
      }
      try {
        Thread.sleep(300);
      } catch (InterruptedException interrupted) {
        break;
      }
    }
  }

  private HttpURLConnection openEventStream(String url) throws IOException {
    HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
    connection.setConnectTimeout(1500);
    // The desktop pings every 15s; anything silent longer than that is dead.
    connection.setReadTimeout(30000);
    connection.setRequestMethod("GET");
    connection.setRequestProperty("Accept", "text/event-stream");
    connection.setRequestProperty("X-Cast-Pin", pin);
    connection.setUseCaches(false);
    return connection;
  }

  private static State parseState(JSONObject obj) {
    State state = new State();
    state.active = obj.optBoolean("active", false);
    state.rev = obj.optLong("rev", 0);
    state.token = obj.optString("token", "");
    state.title = obj.optString("title", "");
    state.videoUrl = obj.optString("videoUrl", "");
    state.index = obj.optInt("index", 0);
    JSONArray playlist = obj.optJSONArray("playlist");
    state.playlistLength = playlist == null ? 1 : playlist.length();
    if (playlist != null) {
      state.playlistNames = new String[playlist.length()];
      for (int i = 0; i < playlist.length(); i++) {
        JSONObject item = playlist.optJSONObject(i);
        state.playlistNames[i] = item != null ? item.optString("name", "") : "";
      }
    }
    state.playing = obj.optBoolean("playing", false);
    state.audioOnPc = obj.optBoolean("audioOnPc", false);
    state.position = obj.optDouble("position", 0.0);
    state.volume = obj.optDouble("volume", 1.0);
    state.muted = obj.optBoolean("muted", false);
    state.rate = obj.optDouble("rate", 1.0);
    state.duration = obj.optDouble("duration", 0.0);
    state.ready = obj.optBoolean("ready", false);
    state.buffering = obj.optBoolean("buffering", false);
    state.ended = obj.optBoolean("ended", false);
    state.error = obj.optString("error", "");
    state.connected = obj.optBoolean("connected", false);
    return state;
  }

  public void report(
      long rev,
      boolean playing,
      double position,
      double duration,
      boolean ready,
      boolean buffering,
      boolean ended,
      String error
  ) {
    if (!running.get()) return;
    posts.execute(() -> {
      try {
        JSONObject body = new JSONObject();
        body.put("seq", reportSeq.incrementAndGet());        body.put("rev", rev);
        body.put("playing", playing);
        body.put("position", position);
        body.put("duration", duration);
        body.put("ready", ready);
        body.put("buffering", buffering);
        body.put("ended", ended);
        body.put("error", error == null ? "" : error);
        request("POST", baseUrl + "/api/report", body.toString());
      } catch (Exception ignored) {
        // The poller owns connection status; a lost report is retried on the next tick.
      }
    });
  }

  public void control(String action, Double value) {
    control(action, value, null);
  }

  /** Send a phone control tagged with the revision it came from; a stale one is ignored. */
  public void control(String action, Double value, Long rev) {
    if (!running.get()) return;
    posts.execute(() -> {
      try {
        JSONObject body = new JSONObject();
        body.put("action", action);
        if (value != null) body.put("value", value.doubleValue());
        if (rev != null) body.put("rev", rev.longValue());
        request("POST", baseUrl + "/api/control", body.toString());
      } catch (Exception ignored) {
      }
    });
  }

  /**
   * While disconnected, probe the local network for a desktop every few seconds. A reply
   * switches the client to the answered address; after several silent rounds the loopback
   * address is offered once, so a debug cable with `adb reverse` still gets picked up even
   * when no LAN route to the desktop exists.
   */
  private void maybeDiscover() {
    if (!discoveryEnabled) return;
    long now = System.currentTimeMillis();
    if (now - lastDiscoveryMs < DISCOVERY_EVERY_MS) return;
    lastDiscoveryMs = now;
    Found found = discoverOnce();
    if (found != null) {
      discoveryFailures = 0;
      listener.onDiscovered(found.host, found.port);
      return;
    }
    discoveryFailures++;
    if (discoveryFailures % 5 == 0) {
      listener.onDiscovered("127.0.0.1", currentPort());
    }
  }

  /** Port in the current base URL, or the default when it cannot be read. */
  private int currentPort() {
    try {
      int port = new URL(baseUrl).getPort();
      return port > 0 ? port : 18765;
    } catch (Exception error) {
      return 18765;
    }
  }

  /** One discovery answer: the desktop's address and the TCP port it is serving on. */
  private static class Found {
    final String host;
    final int port;

    Found(String host, int port) {
      this.host = host;
      this.port = port;
    }
  }

  /** One broadcast probe on every multicast-capable interface; the first reply wins. */
  private Found discoverOnce() {
    DatagramSocket socket = null;
    try {
      socket = new DatagramSocket();
      socket.setSoTimeout(700);
      socket.setBroadcast(true);
      List<InetAddress> targets = new ArrayList<>();
      try {
        Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
        while (interfaces.hasMoreElements()) {
          NetworkInterface nif = interfaces.nextElement();
          if (!nif.isUp() || nif.isLoopback()) continue;
          for (InterfaceAddress address : nif.getInterfaceAddresses()) {
            InetAddress broadcast = address.getBroadcast();
            if (broadcast != null && !targets.contains(broadcast)) targets.add(broadcast);
          }
        }
      } catch (Exception ignored) {
        // The global broadcast below still goes out.
      }
      try {
        targets.add(InetAddress.getByName("255.255.255.255"));
      } catch (Exception ignored) {
      }
      for (InetAddress target : targets) {
        DatagramPacket packet = new DatagramPacket(
            DISCOVERY_PROBE, DISCOVERY_PROBE.length, target, 18765);
        try {
          socket.send(packet);
        } catch (Exception ignored) {
          // An interface without a route simply does not answer.
        }
      }
      byte[] buffer = new byte[256];
      DatagramPacket reply = new DatagramPacket(buffer, buffer.length);
      socket.receive(reply);
      JSONObject answer =
          new JSONObject(new String(buffer, 0, reply.getLength(), StandardCharsets.UTF_8));
      String host = answer.optString("host", "");
      if (host.isEmpty()) return null;
      int port = answer.optInt("port", 18765);
      if (port <= 0 || port > 65535) port = 18765;
      return new Found(host, port);
    } catch (Exception error) {
      return null;
    } finally {
      if (socket != null) socket.close();
    }
  }

  private String request(String method, String url, String body) throws IOException {
    HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
    connection.setConnectTimeout(1200);
    connection.setReadTimeout(1800);
    connection.setRequestMethod(method);
    connection.setRequestProperty("Connection", "close");
    connection.setRequestProperty("X-Cast-Pin", pin);
    connection.setUseCaches(false);
    if (body != null) {
      byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
      connection.setDoOutput(true);
      connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
      connection.setFixedLengthStreamingMode(bytes.length);
      OutputStream out = connection.getOutputStream();
      try {
        out.write(bytes);
      } finally {
        out.close();
      }
    }
    int code = connection.getResponseCode();
    InputStream stream = code >= 400 ? connection.getErrorStream() : connection.getInputStream();
    if (stream == null) {
      connection.disconnect();
      throw new IOException("HTTP " + code);
    }
    ByteArrayOutputStream buffer = new ByteArrayOutputStream();
    byte[] chunk = new byte[4096];
    int read;
    try {
      while ((read = stream.read(chunk)) != -1) {
        buffer.write(chunk, 0, read);
      }
    } finally {
      stream.close();
      connection.disconnect();
    }
    String text = buffer.toString("UTF-8");
    if (code >= 400) throw new IOException("HTTP " + code + ": " + text);
    return text;
  }
}
