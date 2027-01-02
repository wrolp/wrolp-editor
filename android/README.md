---
AIGC:
  Label: "1"
  ContentProducer: 001191340100MA8QP9WJ5400000
  ProduceID: 549593dd-9d17-4ce3-bf8f-029b09126c15:d6358de9-d7ce-4fd7-8b41-bbc40a991099
  ReservedCode1: ""
  ContentPropagator: 001191340100MA8QP9WJ5400000
  PropagateID: 549593dd-9d17-4ce3-bf8f-029b09126c15:d6358de9-d7ce-4fd7-8b41-bbc40a991099
  ReservedCode2: ""
---
# WROLP Cast (Android video client)

English | [Chinese](README.zh.md)

Companion Android client for WROLP Editor's "Play on Android" feature. The phone reaches the computer over USB (through the local tunnel created by `adb reverse`) or over the local network (Wi-Fi or USB tethering, via automatic discovery or a typed host), streams the video from the desktop, and receives/reports playback controls.

## Build

No Gradle required:

```bash
# Windows
set ANDROID_HOME=D:\AndroidSDK
set JAVA_HOME=D:\program\jdk-17.0.6
node build.mjs

# macOS / Linux
ANDROID_HOME="$HOME/Android/Sdk" JAVA_HOME="$JAVA_HOME" node build.mjs
```

Output: `build/WrolpCast-debug.apk`.

On the first build, `build.mjs` runs `fetch-libs.mjs` automatically, which downloads Media3 ExoPlayer and its dependencies from Google Maven / Maven Central into `libs/` (git-ignored); later builds repeat offline.

## Install and connect

```bash
adb install -r build/WrolpCast-debug.apk
adb reverse tcp:18765 tcp:18765
adb shell am start -n com.wrolp.androidcast/.MainActivity
```

The app connects to `http://127.0.0.1:18765` by default (the port forwarded by `adb reverse` to the computer). No USB debugging is required if the phone and computer share a local network (Wi-Fi or USB tethering, e.g. the connection used by spacedesk) — the app then finds the computer automatically, no address to type:

1. Start casting in WROLP Editor; the cast pane shows the computer's LAN address and port (e.g. `http://10.81.197.75:18765`) and the pairing PIN. Both the listening port and the PIN can be changed in that pane.
2. Open `http://<computer-ip>:<port>/apk` in the phone's browser to download and install the APK (or run `adb install -r build/WrolpCast-debug.apk`).
3. Open the app. While it cannot reach the desktop it broadcasts a discovery probe every few seconds and switches to the desktop as soon as one answers (see below). The desktop rejects requests without the right PIN (`HTTP 401`); the app then shows "PIN required" and waits for the PIN to be entered.

A manual connection is always possible from the app's top bar: tap "Connect", enter the Host, Port and PIN, and untick automatic discovery to pin that address (use `127.0.0.1` for `adb reverse`). The "Disconnect" / "Reconnect" button next to it stops or restores the connection without closing the app; a manual disconnect stays disconnected across activity restarts until "Reconnect" is tapped. With discovery left on, the typed address is used as a fallback while the app keeps searching the local network. The PIN defaults to `123456` on both ends until changed in the cast pane. The Connect dialog also has a "USB tethering" button that opens the system page where USB tethering can be switched on, and Video width / height fields (in pixels; `0` = fit the video's own aspect ratio inside the window) that size the centered playback surface, with screen-derived aspect-ratio presets plus a Custom option for typing any size.

### How automatic discovery works

While the app is disconnected, it sends a UDP packet containing the ASCII bytes `WROLP-CAST-DISCOVER` to port `18765` on every broadcast address of its up network interfaces (plus the global `255.255.255.255`), at most once every 3 seconds. The desktop keeps a UDP socket on the fixed port `18765`; on a probe it replies with `{"host": "<ip>", "port": <listening port>}` over a socket connected back to the asker, so the `host` in the reply is the interface IP the phone can actually reach (correct one even with several adapters), and `port` is whatever TCP port the cast pane configured. The app saves that address and starts polling it.

- Broadcasts do not cross routers, so the phone and computer must be on the same subnet (any single Wi-Fi or one USB-tethering link qualifies).
- Windows Firewall must allow inbound UDP 18765 for discovery as well as inbound TCP on the configured listening port (18765 by default) for the stream.
- USB debugging needs no discovery: `adb reverse tcp:<port> tcp:<port>` covers it through the loopback address, and if the LAN route disappears the app periodically retries `127.0.0.1` too.

The desktop server listens on `0.0.0.0:<port>` (configured in the cast pane, 18765 by default), so `adb reverse`, discovery and direct LAN connections all work; allow inbound traffic for the probe port and the configured TCP port in Windows Firewall if the phone cannot reach it.

## Protocol

Every endpoint except `/apk` requires the header `X-Cast-Pin: <pin>`; requests without the configured PIN get `401 Unauthorized`.


- `GET /api/state`: fetch the desktop playback state and commands (`rev`, `token`, `videoUrl`, `playing`, `position`, `volume`, `muted`, `rate`, etc.).
- `GET /api/events`: Server-Sent Events stream; every desktop-side change arrives within milliseconds, with a comment ping every 15s as keepalive. This replaces polling.
- `GET /video/<token>`: video stream with `Range` support.
- `GET /apk`: download the client APK itself, for installing without adb.
- `POST /api/report`: report the phone's actual state (`rev`, `playing`, `position`, `duration`, `ready`, `buffering`, `ended`, `error`).
- `POST /api/control`: send local phone actions back to the desktop (`play`/`pause`/`seek`/`volume`/`mute`/`toggleMute`/`rate`/`next`/`prev`/`select`/`audioOnPc`; the desktop panel also uses `play`/`reorder`/`remove` with a `path` field).
- UDP port 18765: the discovery probe described above.

## Notes

- Playback runs on Media3 ExoPlayer (dependencies fetched by `fetch-libs.mjs`): video rendering strictly follows the audio clock, dropping late frames instead of letting sound run ahead of the picture; rate changes, pauses and seeks stay in sync. Minimum Android 6.0 (API 23).
- Common H.264/AAC MP4 files (preferably with faststart) play directly; other codecs/containers depend on the device decoder.
