//! Casting the video player to an Android device over USB or a local network.
//!
//! The desktop runs one small HTTP server on `0.0.0.0:port` (18765 unless the cast pane chose
//! another port): `/video/<token>` streams the file with Range support (seeking works),
//! `/api/state` is polled by the Android app for playback commands, and `/api/report` /
//! `/api/control` carry the phone's state and its own control taps back. Every endpoint except
//! `/apk` requires the pairing PIN in `X-Cast-Pin`. Three ways to reach that server are supported:
//!
//! - `adb reverse tcp:<port> tcp:<port>` for a phone plugged in with USB debugging enabled: the
//!   phone connects to `127.0.0.1:<port>` and the app is launched automatically;
//! - automatic discovery: the phone broadcasts a UDP probe on the local network (Wi-Fi or USB
//!   tethering, e.g. the connection spacedesk uses) to the fixed [`DISCOVERY_PORT`] and the
//!   desktop answers with its address and configured port, so the phone app needs no manual
//!   host at all;
//! - a manually typed address: set the host, port and PIN in the phone app's Connect dialog.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

/// What the cast pane remembers between sessions: where the audio track is played, the TCP
/// port the server listens on, and the PIN a phone must send to reach it.
const PREFS_FILE: &str = "android-cast.json";
/// The pairing code used until the cast pane changes it; the Android client offers the same
/// default so a fresh install connects without typing one first.
pub const DEFAULT_PIN: &str = "123456";
/// The port used when nothing else was chosen; the Android client offers it as its default.
pub const DEFAULT_PORT: u16 = 18765;
/// Where the desktop answers UDP discovery probes. Fixed even when the TCP port is changed,
/// so a phone broadcasting on the default port still learns the configured TCP port.
pub const DISCOVERY_PORT: u16 = 18765;
pub const EVENT: &str = "android-cast-state";
const ANDROID_PACKAGE: &str = "com.wrolp.androidcast";
const ANDROID_ACTIVITY: &str = "com.wrolp.androidcast.MainActivity";
/// A phone that has not polled or reported for this long is shown as disconnected.
const ALIVE_MS: u64 = 2500;

/// Record a sign of life from the phone. A phone that reappears after a quiet
/// spell has restarted its process, and with it the report sequence counter, so
/// the monotonic report guard must start over — otherwise every report carries
/// a sequence number below the last one seen and is dropped as out of order,
/// freezing the panel on a stale snapshot while the phone keeps playing.
fn note_phone_seen(inner: &mut Shared) {
  if inner.last_seen_ms != 0 && now_ms().saturating_sub(inner.last_seen_ms) >= ALIVE_MS {
    inner.last_seq = 0;
  }
  inner.last_seen_ms = now_ms();
}
/// What a discovery probe carries; anything else arriving on the UDP socket is ignored.
const DISCOVERY_PROBE: &[u8] = b"WROLP-CAST-DISCOVER";
/// Request header carrying the PIN; the phone sends it on every API, event and video request.
const PIN_HEADER: &str = "x-cast-pin";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CastPrefs {
  /// True when the audio track plays on the computer and the phone stays muted.
  audio_on_pc: bool,
  /// TCP port the cast server listens on.
  port: u16,
  /// Digits-only pairing code shown in the cast pane; empty until the first load generates one.
  pin: String,
}

impl Default for CastPrefs {
  fn default() -> Self {
    Self {
      audio_on_pc: false,
      port: DEFAULT_PORT,
      pin: String::new(),
    }
  }
}

/// A PIN is four to eight digits: long enough not to be guessed casually, short enough to type
/// from the cast pane on a phone.
fn valid_pin(pin: &str) -> bool {
  (4..=8).contains(&pin.len()) && pin.bytes().all(|b| b.is_ascii_digit())
}

/// A missing or unreadable file is simply the default: a preference is not worth refusing to
/// start a cast over, and the next write replaces it with a clean one. A file without a usable
/// PIN falls back to [`DEFAULT_PIN`] and is written back, so the pane always has a code to show.
fn load_prefs(app: &AppHandle) -> CastPrefs {
  let mut prefs = crate::commands::read_json::<CastPrefs>(app, PREFS_FILE)
    .ok()
    .flatten()
    .unwrap_or_default();
  let mut dirty = false;
  if prefs.port == 0 {
    prefs.port = DEFAULT_PORT;
    dirty = true;
  }
  if !valid_pin(&prefs.pin) {
    prefs.pin = DEFAULT_PIN.to_string();
    dirty = true;
  }
  if dirty {
    crate::commands::write_json(app, PREFS_FILE, &prefs).ok();
  }
  prefs
}

fn write_prefs(app: &AppHandle, prefs: &CastPrefs) {
  let _ = crate::commands::write_json(app, PREFS_FILE, prefs);
}

fn save_audio_pref(app: &AppHandle, audio_on_pc: bool) {
  let mut prefs = load_prefs(app);
  prefs.audio_on_pc = audio_on_pc;
  write_prefs(app, &prefs);
}

/// Compare a supplied PIN with the configured one without stopping at the first differing byte.
fn pin_matches(expected: &str, given: &str) -> bool {
  expected.len() == given.len()
    && expected
      .bytes()
      .zip(given.bytes())
      .fold(0u8, |acc, (a, b)| acc | (a ^ b))
      == 0
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CastPlaylistItem {
  pub path: String,
  pub name: String,
  /// Last write time in epoch milliseconds, for the pane's size/date sorts.
  pub mtime: f64,
  /// File size in bytes, for the pane's size sort.
  pub bytes: f64,
  /// The file has been played to its end, either in an earlier session or during this cast.
  pub watched: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AdbStatus {
  pub available: bool,
  pub devices: usize,
  pub serial: String,
  pub reversed: bool,
  pub launched: bool,
  pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CastState {
  pub active: bool,
  pub session: u64,
  pub rev: u64,
  pub token: String,
  pub video_url: String,
  pub path: String,
  pub title: String,
  pub playlist: Vec<CastPlaylistItem>,
  pub index: usize,
  /// The playback state the desktop wants the phone to be in.
  pub playing: bool,
  /// The desktop plays the audio track itself and the phone keeps only the picture.
  pub audio_on_pc: bool,
  /// The position the desktop wants the phone at; kept in step with reports while no seek is
  /// pending, so a volume or rate command never drags the phone back to an old second.
  pub position: f64,
  pub volume: f64,
  pub muted: bool,
  pub rate: f64,
  /// The phone's latest report.
  pub report_playing: bool,
  pub duration: f64,
  pub ready: bool,
  pub buffering: bool,
  pub ended: bool,
  pub error: String,
  pub connected: bool,
  pub port: u16,
  /// The computer's LAN IPv4 address, for connecting without adb (Wi-Fi / USB tethering).
  pub host: String,
  pub device_url: String,
  /// The pairing code the phone must send as `X-Cast-Pin` to reach the endpoints.
  pub pin: String,
  pub adb: AdbStatus,
  /// Internal: the revision the tracked position was last taken from. Not on the wire.
  #[serde(skip)]
  pub pos_rev: u64,
}

struct Shared {
  state: CastState,
  app: Option<AppHandle>,
  last_seen_ms: u64,
  /// The highest report sequence number seen; reports can race over separate connections,
  /// and an older one landing after a newer one must not drag the position backwards.
  last_seq: u64,
  /// Bumped on every mutation; the SSE stream waits on [`UPDATED`] and sends a fresh
  /// snapshot when it moves, so changes reach the phone in milliseconds.
  bump: u64,
}

/// Signalled whenever `bump` moves; the SSE stream sleeps on it between events.
static UPDATED: std::sync::Condvar = std::sync::Condvar::new();

static SHARED: Mutex<Option<Arc<Mutex<Shared>>>> = Mutex::new(None);

/// The accept loop currently serving connections, with the port it was bound on, so changing
/// the configured port can close the old socket and bind the new one.
struct Listener {
  port: u16,
  stop: Arc<AtomicBool>,
}

static LISTENER: Mutex<Option<Listener>> = Mutex::new(None);

fn now_ms() -> u64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_millis() as u64)
    .unwrap_or(0)
}

fn snapshot(inner: &Shared) -> CastState {
  let mut state = inner.state.clone();
  state.connected = state.active
    && inner.last_seen_ms != 0
    && now_ms().saturating_sub(inner.last_seen_ms) < ALIVE_MS;
  state
}

fn emit_state(shared: &Arc<Mutex<Shared>>) {
  let (app, state) = {
    let mut inner = match shared.lock() {
      Ok(inner) => inner,
      Err(_) => return,
    };
    inner.bump += 1;
    UPDATED.notify_all();
    (inner.app.clone(), snapshot(&inner))
  };
  if let Some(app) = app {
    let _ = app.emit(EVENT, state);
  }
}

/// Answer UDP discovery probes so a phone on the same network finds this desktop without
/// typing an address. The reply is sent back through a socket connected to the asking peer,
/// so its source address is the interface IP the phone can actually reach; its `port` is the
/// running server's port, so a custom TCP port is still discovered on the fixed probe port.
fn ensure_discovery(shared: Arc<Mutex<Shared>>) {
  static DISCOVERY: std::sync::Once = std::sync::Once::new();
  DISCOVERY.call_once(move || {
    std::thread::spawn(move || {
      let Ok(socket) = UdpSocket::bind(("0.0.0.0", DISCOVERY_PORT)) else {
        return;
      };
      let mut buf = [0u8; 64];
      loop {
        let Ok((len, peer)) = socket.recv_from(&mut buf) else {
          continue;
        };
        if !buf[..len].starts_with(DISCOVERY_PROBE) {
          continue;
        }
        let Ok(reply) = UdpSocket::bind(("0.0.0.0", 0)) else {
          continue;
        };
        if reply.connect(peer).is_err() {
          continue;
        }
        let host = reply
          .local_addr()
          .ok()
          .and_then(|addr| match addr.ip() {
            std::net::IpAddr::V4(ip) => Some(ip.to_string()),
            std::net::IpAddr::V6(_) => None,
          })
          .unwrap_or_else(|| "127.0.0.1".to_string());
        let port = shared
          .lock()
          .map(|inner| inner.state.port)
          .unwrap_or(DEFAULT_PORT);
        let body = serde_json::json!({ "host": host, "port": port }).to_string();
        let _ = reply.send(body.as_bytes());
      }
    });
  });
}

/// Bind and start accepting on `port`. A listener already on another port is stopped after the
/// new socket is up, so a failed bind leaves the old one serving.
fn ensure_listener(shared: &Arc<Mutex<Shared>>, port: u16) -> Result<(), String> {
  let mut guard = LISTENER
    .lock()
    .map_err(|_| "android cast listener is unavailable".to_string())?;
  if let Some(current) = guard.as_ref() {
    if current.port == port {
      return Ok(());
    }
  }
  let listener = TcpListener::bind(("0.0.0.0", port))
    .map_err(|e| format!("cannot listen on port {port}: {e}"))?;
  listener.set_nonblocking(true).ok();
  let stop = Arc::new(AtomicBool::new(false));
  let thread_stop = stop.clone();
  let thread_shared = shared.clone();
  std::thread::spawn(move || loop {
    if thread_stop.load(Ordering::Relaxed) {
      break;
    }
    match listener.accept() {
      Ok((stream, _)) => {
        let _ = stream.set_nonblocking(false);
        let shared = thread_shared.clone();
        std::thread::spawn(move || {
          let _ = handle_connection(stream, shared);
        });
      }
      Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
        std::thread::sleep(Duration::from_millis(20));
      }
      Err(_) => std::thread::sleep(Duration::from_millis(20)),
    }
  });
  let previous = guard.replace(Listener { port, stop });
  if let Some(old) = previous {
    old.stop.store(true, Ordering::Relaxed);
  }
  Ok(())
}

fn prefs_for(app: Option<&AppHandle>) -> CastPrefs {
  match app {
    Some(app) => load_prefs(app),
    None => CastPrefs {
      audio_on_pc: false,
      port: DEFAULT_PORT,
      pin: DEFAULT_PIN.to_string(),
    },
  }
}

fn ensure_server(app: Option<&AppHandle>) -> Result<Arc<Mutex<Shared>>, String> {
  let prefs = prefs_for(app);
  let host = local_ip();
  let mut guard = SHARED
    .lock()
    .map_err(|_| "android cast state is unavailable".to_string())?;
  if let Some(existing) = guard.as_ref() {
    ensure_listener(existing, prefs.port)?;
    if let Ok(mut inner) = existing.lock() {
      if let Some(app) = app {
        if inner.app.is_none() {
          inner.app = Some(app.clone());
        }
      }
      let changed = inner.state.port != prefs.port || inner.state.pin != prefs.pin;
      inner.state.port = prefs.port;
      inner.state.pin = prefs.pin.clone();
      inner.state.host = host.clone();
      inner.state.device_url = format!("http://{host}:{}", prefs.port);
      if changed {
        inner.last_seen_ms = 0;
        inner.bump += 1;
        UPDATED.notify_all();
      }
    }
    return Ok(existing.clone());
  }
  let shared = Arc::new(Mutex::new(Shared {
    state: CastState {
      port: prefs.port,
      pin: prefs.pin.clone(),
      host: host.clone(),
      device_url: format!("http://{host}:{}", prefs.port),
      volume: 1.0,
      rate: 1.0,
      ..Default::default()
    },
    app: app.cloned(),
    last_seen_ms: 0,
    last_seq: 0,
    bump: 0,
  }));
  ensure_listener(&shared, prefs.port)?;
  ensure_discovery(shared.clone());
  *guard = Some(shared.clone());
  Ok(shared)
}

/// The address of this computer on the local network, used when the phone connects over
/// Wi-Fi or USB tethering instead of `adb reverse`. No packets are sent: connecting a UDP
/// socket only asks the OS which interface would route to the internet.
fn local_ip() -> String {
  use std::net::UdpSocket;
  let socket = UdpSocket::bind(("0.0.0.0", 0)).ok();
  socket
    .and_then(|s| s.connect("8.8.8.8:80").ok().map(|_| s))
    .and_then(|s| s.local_addr().ok())
    .map(|a| a.ip().to_string())
    .unwrap_or_else(|| "127.0.0.1".to_string())
}

fn clamp(value: f64, min: f64, max: f64) -> f64 {
  if !value.is_finite() {
    return min;
  }
  value.min(max).max(min)
}

/// Modification time and size of a path, or zeros when the file cannot be read.
fn file_meta(path: &str) -> (f64, f64) {
  match std::fs::metadata(path) {
    Ok(meta) => (crate::commands::mtime_ms(&meta) as f64, meta.len() as f64),
    Err(_) => (0.0, 0.0),
  }
}

fn mime_for(path: &str) -> &'static str {
  let ext = Path::new(path)
    .extension()
    .and_then(|e| e.to_str())
    .unwrap_or("")
    .to_ascii_lowercase();
  match ext.as_str() {
    "mp4" | "m4v" => "video/mp4",
    "webm" => "video/webm",
    "mkv" => "video/x-matroska",
    "mov" => "video/quicktime",
    "avi" => "video/x-msvideo",
    "ts" => "video/mp2t",
    "m3u8" => "application/vnd.apple.mpegurl",
    _ => "application/octet-stream",
  }
}

fn move_playlist(state: &mut CastState, delta: isize) -> Result<(), String> {
  if state.playlist.is_empty() {
    return Err("playlist is empty".into());
  }
  let len = state.playlist.len();
  let next = (state.index as isize + delta).rem_euclid(len as isize) as usize;
  select_index(state, next);
  Ok(())
}

/// Start the playlist entry at `index`, moving the token so both ends reload it.
fn select_index(state: &mut CastState, index: usize) {
  let len = state.playlist.len();
  if len == 0 {
    return;
  }
  let next = index % len;
  let item = state.playlist[next].clone();
  state.index = next;
  state.path = item.path;
  state.title = item.name;
  state.token = format!("{}-{}", state.session, next);
  state.video_url = format!("/video/{}", state.token);
  state.position = 0.0;
  state.playing = true;
  state.ended = false;
  state.ready = false;
  state.buffering = false;
  state.duration = 0.0;
  state.error.clear();
  state.report_playing = false;
  state.rev += 1;
}

fn find_playlist_index(state: &CastState, path: &str) -> Option<usize> {
  let wanted = crate::draft::normalize_path(path);
  state
    .playlist
    .iter()
    .position(|item| item.path == path || crate::draft::normalize_path(&item.path) == wanted)
}

fn apply_action(
  state: &mut CastState,
  action: &str,
  value: Option<f64>,
  path: Option<&str>,
) -> Result<(), String> {
  match action {
    "play" => {
      if let Some(path) = path {
        let Some(index) = find_playlist_index(state, path) else {
          return Err("playlist entry not found".into());
        };
        select_index(state, index);
      } else {
        state.playing = true;
        state.ended = false;
        state.rev += 1;
      }
    }
    "pause" => {
      state.playing = false;
      state.rev += 1;
    }
    "toggle" => {
      state.playing = !state.playing;
      if state.playing {
        state.ended = false;
      }
      state.rev += 1;
    }
    "seek" => {
      let Some(value) = value else {
        return Err("seek needs a position".into());
      };
      if !value.is_finite() {
        return Err("seek position is not finite".into());
      }
      state.position = value.max(0.0);
      state.ended = false;
      state.rev += 1;
    }
    "volume" => {
      let Some(value) = value else {
        return Err("volume needs a level".into());
      };
      state.volume = clamp(value, 0.0, 1.0);
      state.rev += 1;
    }
    "mute" => {
      let Some(value) = value else {
        return Err("mute needs a value".into());
      };
      state.muted = value > 0.5;
      state.rev += 1;
    }
    "toggleMute" => {
      state.muted = !state.muted;
      state.rev += 1;
    }
    "rate" => {
      let Some(value) = value else {
        return Err("rate needs a value".into());
      };
      state.rate = clamp(value, 0.25, 12.0);
      state.rev += 1;
    }
    "audioOnPc" => {
      let Some(value) = value else {
        return Err("audioOnPc needs a value".into());
      };
      state.audio_on_pc = value > 0.5;
      state.rev += 1;
    }
    "next" => move_playlist(state, 1)?,
    "prev" => move_playlist(state, -1)?,
    "select" => {
      let Some(value) = value else {
        return Err("select needs an index".into());
      };
      if !value.is_finite() {
        return Err("select index is not finite".into());
      }
      if state.playlist.is_empty() {
        return Err("playlist is empty".into());
      }
      select_index(state, value.round().max(0.0) as usize);
    }
    "reorder" => {
      let Some(path) = path else {
        return Err("reorder needs a path".into());
      };
      let Some(value) = value else {
        return Err("reorder needs a target index".into());
      };
      if !value.is_finite() {
        return Err("reorder index is not finite".into());
      }
      let Some(from) = find_playlist_index(state, path) else {
        return Err("playlist entry not found".into());
      };
      let len = state.playlist.len();
      let to = (value.round().max(0.0) as usize).min(len - 1);
      if from != to {
        let item = state.playlist.remove(from);
        state.playlist.insert(to, item);
        // The playing entry keeps its place in the index, and its token stays untouched so
        // reordering never reloads the file on the phone.
        if state.index == from {
          state.index = to;
        } else if from < state.index && to >= state.index {
          state.index -= 1;
        } else if from > state.index && to <= state.index {
          state.index += 1;
        }
        state.rev += 1;
      }
    }
    "remove" => {
      let Some(path) = path else {
        return Err("remove needs a path".into());
      };
      let Some(index) = find_playlist_index(state, path) else {
        return Err("playlist entry not found".into());
      };
      state.playlist.remove(index);
      if state.playlist.is_empty() {
        state.index = 0;
        state.rev += 1;
      } else if index == state.index {
        select_index(state, index.min(state.playlist.len() - 1));
      } else {
        if index < state.index {
          state.index -= 1;
        }
        state.rev += 1;
      }
    }
    _ => return Err(format!("unknown action: {action}")),
  }
  Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ReportPayload {
  seq: u64,
  rev: u64,
  playing: bool,
  position: f64,
  duration: f64,
  ready: bool,
  buffering: bool,
  ended: bool,
  error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ControlPayload {
  action: String,
  value: Option<f64>,
  path: Option<String>,
  /// The revision the phone had when it sent the command; a stale control never overrides a
  /// newer state (e.g. the pause a phone sends on completion after the desktop advanced).
  rev: Option<u64>,
}

fn parse_range(header: &str, total: u64) -> Option<(u64, u64)> {
  let rest = header.trim().strip_prefix("bytes=")?;
  let first = rest.split(',').next()?.trim();
  let (start_text, end_text) = first.split_once('-')?;
  if total == 0 {
    return None;
  }
  let (start, end) = if start_text.is_empty() {
    let suffix: u64 = end_text.parse().ok()?;
    if suffix == 0 {
      return None;
    }
    (total.saturating_sub(suffix), total - 1)
  } else {
    let start: u64 = start_text.parse().ok()?;
    let end = if end_text.is_empty() {
      total - 1
    } else {
      end_text.parse::<u64>().ok()?.min(total - 1)
    };
    (start, end)
  };
  if start >= total || end < start {
    return None;
  }
  Some((start, end))
}

fn respond(
  stream: &mut TcpStream,
  status: u16,
  content_type: &str,
  body: &[u8],
) -> std::io::Result<()> {
  let reason = match status {
    200 => "OK",
    204 => "No Content",
    206 => "Partial Content",
    400 => "Bad Request",
    401 => "Unauthorized",
    404 => "Not Found",
    405 => "Method Not Allowed",
    413 => "Payload Too Large",
    416 => "Range Not Satisfiable",
    _ => "Error",
  };
  write!(
    stream,
    "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n",
    body.len()
  )?;
  stream.write_all(body)?;
  stream.flush()
}

fn respond_json(stream: &mut TcpStream, status: u16, body: &[u8]) -> std::io::Result<()> {
  respond(stream, status, "application/json; charset=utf-8", body)
}

/// Server-Sent Events: every state change reaches the phone within milliseconds instead of
/// waiting for its next poll. The current snapshot goes out first, and a comment ping every
/// 15s keeps the idle connection alive; a write error simply ends the handler. The stream also
/// ends if the configured PIN changes, so a re-pairing disconnects a stream opened with the old
/// code instead of letting it keep pushing state.
fn stream_events(
  writer: &mut TcpStream,
  shared: &Arc<Mutex<Shared>>,
  pin: &str,
) -> std::io::Result<()> {
  writer.write_all(
    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
  )?;
  writer.flush()?;
  let mut last_bump = 0u64;
  loop {
    let (bump, body, allowed) = {
      let mut inner = shared
        .lock()
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::Other, "state"))?;
      let allowed = pin_matches(&inner.state.pin, pin);
      if inner.state.active && allowed {
        // An open event stream is itself a sign of life, same as a poll used to be.
        note_phone_seen(&mut inner);
      }
      let snap = snapshot(&inner);
      (
        inner.bump,
        serde_json::to_vec(&snap).unwrap_or_else(|_| b"{}".to_vec()),
        allowed,
      )
    };
    if !allowed {
      return Ok(());
    }
    if bump != last_bump {
      let mut frame = Vec::with_capacity(body.len() + 8);
      frame.extend_from_slice(b"data: ");
      frame.extend_from_slice(&body);
      frame.extend_from_slice(b"\n\n");
      writer.write_all(&frame)?;
    } else {
      writer.write_all(b": ping\n\n")?;
    }
    writer.flush()?;
    last_bump = bump;
    // Sleep until the next change, or until the keepalive is due — no busy waiting.
    let guard = shared
      .lock()
      .map_err(|_| std::io::Error::new(std::io::ErrorKind::Other, "state"))?;
    if guard.bump == last_bump {
      let _ = UPDATED.wait_timeout(guard, Duration::from_secs(15));
    }
  }
}

fn handle_connection(stream: TcpStream, shared: Arc<Mutex<Shared>>) -> std::io::Result<()> {
  let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
  let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
  let mut writer = stream.try_clone()?;
  let mut reader = BufReader::new(stream);
  let mut request_line = String::new();
  if reader.read_line(&mut request_line)? == 0 {
    return Ok(());
  }
  let mut parts = request_line.split_whitespace();
  let method = parts.next().unwrap_or("").to_string();
  let target = parts.next().unwrap_or("/").to_string();
  let mut headers: HashMap<String, String> = HashMap::new();
  loop {
    let mut line = String::new();
    if reader.read_line(&mut line)? == 0 {
      break;
    }
    let line = line.trim_end_matches(['\r', '\n']);
    if line.is_empty() {
      break;
    }
    if let Some((key, value)) = line.split_once(':') {
      headers.insert(key.trim().to_ascii_lowercase(), value.trim().to_string());
    }
  }
  let content_length = headers
    .get("content-length")
    .and_then(|v| v.parse::<usize>().ok())
    .unwrap_or(0);
  if content_length > 1_048_576 {
    return respond_json(&mut writer, 413, br#"{"error":"body too large"}"#);
  }
  let mut body = vec![0u8; content_length];
  if content_length > 0 {
    reader.read_exact(&mut body)?;
  }
  let path = match target.split_once('?') {
    Some((path, _)) => path,
    None => target.as_str(),
  };
  let pin = headers.get(PIN_HEADER).map(|v| v.trim()).unwrap_or("");
  if method != "OPTIONS" && path != "/apk" {
    let expected = shared
      .lock()
      .ok()
      .map(|inner| inner.state.pin.clone())
      .unwrap_or_default();
    if !pin_matches(&expected, pin) {
      return respond_json(&mut writer, 401, br#"{"error":"pin required"}"#);
    }
  }

  match (method.as_str(), path) {
    ("GET", "/api/events") => stream_events(&mut writer, &shared, pin),
    ("GET", "/api/state") => {
      let json = {
        let mut inner = match shared.lock() {
          Ok(inner) => inner,
          Err(_) => return respond_json(&mut writer, 500, br#"{"error":"state"}"#),
        };
        if inner.state.active {
          note_phone_seen(&mut inner);
        }
        let snap = snapshot(&inner);
        serde_json::to_vec(&snap).unwrap_or_else(|_| b"{}".to_vec())
      };
      respond_json(&mut writer, 200, &json)
    }
    ("POST", "/api/report") => {
      let payload: ReportPayload = serde_json::from_slice(&body).unwrap_or_default();
      let json = {
        let mut inner = match shared.lock() {
          Ok(inner) => inner,
          Err(_) => return respond_json(&mut writer, 500, br#"{"error":"state"}"#),
        };
        if inner.state.active {
          note_phone_seen(&mut inner);
          // Reports ride separate connections and can arrive out of order; a lower sequence
          // number is an older snapshot and must not overwrite a newer one.
          if payload.seq > 0 && payload.seq <= inner.last_seq {
            let snap = snapshot(&inner);
            serde_json::to_vec(&snap).unwrap_or_else(|_| b"{}".to_vec())
          } else {
            inner.last_seq = payload.seq.max(inner.last_seq + 1);
            // A report from before a seek or a track change is stale: it still proves the phone
            // is alive, but none of its playback fields may overwrite the newer track's state.
            if payload.rev == inner.state.rev {
              let app = inner.app.clone();
              let state = &mut inner.state;
              state.report_playing = payload.playing;
              state.duration = payload.duration.max(0.0);
              state.ready = payload.ready;
              state.buffering = payload.buffering;
              state.ended = payload.ended;
              state.error = payload.error;
              // The position moves forwards inside one revision; only the first report after a
              // seek or track change (pos_rev older than this revision) may move it freely.
              if payload.position.is_finite()
                && (state.pos_rev != state.rev
                  || payload.position >= state.position - 0.05)
              {
                state.position = payload.position.max(0.0);
                state.pos_rev = state.rev;
              }
              if payload.ended {
                if let Some(item) = state.playlist.get_mut(state.index) {
                  item.watched = true;
                }
                // The player's own loop preference decides what an ended video leads to:
                // `one` replays it, `list` wraps to the first entry, `sequence` steps once and
                // stops at the end. The token stays untouched for `one`, so the phone seeks
                // back to zero rather than reloading the file.
                let mode = app
                  .as_ref()
                  .and_then(|app| crate::video_state::get(app).ok())
                  .map(|store| store.prefs.loop_mode)
                  .unwrap_or_else(|| "sequence".to_string());
                match mode.as_str() {
                  "one" => {
                    state.position = 0.0;
                    state.ended = false;
                    state.playing = true;
                    state.report_playing = false;
                    state.rev += 1;
                  }
                  "list" => {
                    let next = (state.index + 1) % state.playlist.len().max(1);
                    select_index(state, next);
                  }
                  _ => {
                    if state.index + 1 < state.playlist.len() {
                      select_index(state, state.index + 1);
                    } else {
                      state.playing = false;
                    }
                  }
                }
              }
            }
            let snap = snapshot(&inner);
            serde_json::to_vec(&snap).unwrap_or_else(|_| b"{}".to_vec())
          }
        } else {
          let snap = snapshot(&inner);
          serde_json::to_vec(&snap).unwrap_or_else(|_| b"{}".to_vec())
        }
      };
      emit_state(&shared);
      respond_json(&mut writer, 200, &json)
    }
    ("POST", "/api/control") => {
      let payload: ControlPayload = serde_json::from_slice(&body).unwrap_or_default();
      let result = {
        let mut inner = match shared.lock() {
          Ok(inner) => inner,
          Err(_) => return respond_json(&mut writer, 500, br#"{"error":"state"}"#),
        };
        let stale = payload.rev.is_some_and(|rev| rev != inner.state.rev);
        if !inner.state.active {
          Err("cast is not active".to_string())
        } else if stale {
          Ok((
            serde_json::to_vec(&snapshot(&inner)).unwrap_or_else(|_| b"{}".to_vec()),
            None,
          ))
        } else {
          let result = apply_action(
            &mut inner.state,
            &payload.action,
            payload.value,
            payload.path.as_deref(),
          );
          let prefs = (payload.action == "audioOnPc")
            .then(|| (inner.app.clone(), inner.state.audio_on_pc));
          let snap = snapshot(&inner);
          result.map(|_| (serde_json::to_vec(&snap).unwrap_or_else(|_| b"{}".to_vec()), prefs))
        }
      };
      match result {
        Ok((json, prefs)) => {
          if let Some((Some(app), audio_on_pc)) = prefs {
            save_audio_pref(&app, audio_on_pc);
          }
          emit_state(&shared);
          respond_json(&mut writer, 200, &json)
        }
        Err(error) => {
          let json = serde_json::json!({ "error": error }).to_string();
          respond_json(&mut writer, 400, json.as_bytes())
        }
      }
    }
    ("GET" | "HEAD", p) if p.starts_with("/video/") || p == "/video" => {
      let token = p.strip_prefix("/video/").unwrap_or("");
      let file_path = {
        let inner = match shared.lock() {
          Ok(inner) => inner,
          Err(_) => return respond_json(&mut writer, 500, br#"{"error":"state"}"#),
        };
        if inner.state.active && !inner.state.token.is_empty() && inner.state.token == token {
          Some(inner.state.path.clone())
        } else {
          None
        }
      };
      let Some(file_path) = file_path else {
        return respond_json(&mut writer, 404, br#"{"error":"no such video"}"#);
      };
      serve_video(&mut writer, &file_path, &headers, method == "HEAD")
    }
    ("GET", "/apk") => serve_apk(&mut writer),
    ("OPTIONS", _) => {
      let _ = write!(
        writer,
        "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, Range\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
      );
      writer.flush()
    }
    _ => respond_json(&mut writer, 404, br#"{"error":"not found"}"#),
  }
}

/// Serve the bundled Android client APK so a phone on the same network can install it
/// without adb, by opening `http://<host>:<port>/apk` in its browser.
fn serve_apk(writer: &mut TcpStream) -> std::io::Result<()> {
  let mut candidates = std::env::current_exe()
    .ok()
    .and_then(|exe| exe.parent().map(|p| p.to_path_buf()))
    .into_iter()
    .flat_map(|dir| {
      std::iter::once(dir.clone()).chain(dir.parent().map(|p| p.to_path_buf()))
    })
    .chain(std::env::current_dir().ok())
    .map(|dir| dir.join("android/build/WrolpCast-debug.apk"));
  let Some(path) = candidates.find(|p| p.is_file()) else {
    return respond_json(writer, 404, br#"{"error":"apk not found"}"#);
  };
  let Ok(bytes) = std::fs::read(&path) else {
    return respond_json(writer, 500, br#"{"error":"apk unreadable"}"#);
  };
  let _ = write!(
    writer,
    "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.android.package-archive\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
    bytes.len()
  );
  writer.write_all(&bytes)?;
  writer.flush()
}

fn serve_video(
  stream: &mut TcpStream,
  file_path: &str,
  headers: &HashMap<String, String>,
  head_only: bool,
) -> std::io::Result<()> {
  let mut file = match File::open(file_path) {
    Ok(file) => file,
    Err(_) => return respond_json(stream, 404, br#"{"error":"file missing"}"#),
  };
  let total = match file.metadata() {
    Ok(meta) => meta.len(),
    Err(_) => return respond_json(stream, 404, br#"{"error":"file missing"}"#),
  };
  let range = match headers.get("range") {
    Some(header) => match parse_range(header, total) {
      Some(range) => Some(range),
      None => {
        let _ = write!(
          stream,
          "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        return stream.flush();
      }
    },
    None => None,
  };
  let (status, start, end) = match range {
    Some((start, end)) => (206, start, end),
    None => (200, 0, total.saturating_sub(1)),
  };
  let length = if total == 0 { 0 } else { end - start + 1 };
  let content_type = mime_for(file_path);
  write!(
    stream,
    "HTTP/1.1 {status} {}\r\nContent-Type: {content_type}\r\nContent-Length: {length}\r\nAccept-Ranges: bytes\r\nConnection: close\r\nCache-Control: no-store\r\n",
    if status == 206 { "Partial Content" } else { "OK" }
  )?;
  if status == 206 {
    write!(stream, "Content-Range: bytes {start}-{end}/{total}\r\n")?;
  }
  write!(stream, "\r\n")?;
  if head_only {
    return stream.flush();
  }
  file.seek(SeekFrom::Start(start))?;
  let mut remaining = length;
  let mut buffer = vec![0u8; 64 * 1024];
  while remaining > 0 {
    let want = remaining.min(buffer.len() as u64) as usize;
    let read = file.read(&mut buffer[..want])?;
    if read == 0 {
      break;
    }
    stream.write_all(&buffer[..read])?;
    remaining -= read as u64;
  }
  stream.flush()
}

fn find_adb() -> Option<PathBuf> {
  if let Ok(value) = std::env::var("ADB") {
    let path = PathBuf::from(value);
    if path.is_file() {
      return Some(path);
    }
  }
  let exe = if cfg!(windows) { "adb.exe" } else { "adb" };
  for key in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
    if let Ok(root) = std::env::var(key) {
      let path = PathBuf::from(root).join("platform-tools").join(exe);
      if path.is_file() {
        return Some(path);
      }
    }
  }
  if let Ok(paths) = std::env::var("PATH") {
    for dir in std::env::split_paths(&paths) {
      let path = dir.join(exe);
      if path.is_file() {
        return Some(path);
      }
    }
  }
  #[cfg(windows)]
  {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
      let path = PathBuf::from(local)
        .join("Android")
        .join("Sdk")
        .join("platform-tools")
        .join(exe);
      if path.is_file() {
        return Some(path);
      }
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
      let path = PathBuf::from(profile)
        .join("AppData")
        .join("Local")
        .join("Android")
        .join("Sdk")
        .join("platform-tools")
        .join(exe);
      if path.is_file() {
        return Some(path);
      }
    }
  }
  None
}

fn adb_setup(port: u16) -> AdbStatus {
  let mut status = AdbStatus::default();
  let Some(adb) = find_adb() else {
    status.message =
      "adb not found. Install Android platform-tools or add adb to PATH".to_string();
    return status;
  };
  status.available = true;
  let adb_text = adb.to_string_lossy().to_string();
  let output = crate::hidden_command(&adb_text).arg("devices").output();
  let Ok(output) = output else {
    status.message = "cannot run adb devices".to_string();
    return status;
  };
  if !output.status.success() {
    status.message = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if status.message.is_empty() {
      status.message = "adb devices failed".to_string();
    }
    return status;
  }
  let text = String::from_utf8_lossy(&output.stdout);
  let mut devices = Vec::new();
  let mut unauthorized = false;
  for line in text.lines().skip(1) {
    let mut parts = line.split_whitespace();
    let Some(serial) = parts.next() else { continue };
    let Some(state) = parts.next() else { continue };
    if state == "device" {
      devices.push(serial.to_string());
    } else if state == "unauthorized" {
      unauthorized = true;
    }
  }
  status.devices = devices.len();
  let Some(serial) = devices.first().cloned() else {
    status.message = if unauthorized {
      "USB debugging is not authorized yet. Tap Allow on the phone".to_string()
    } else {
      "no authorized Android device. Connect over USB and enable USB debugging".to_string()
    };
    return status;
  };
  status.serial = serial.clone();
  let reverse = crate::hidden_command(&adb_text)
    .args([
      "-s",
      &serial,
      "reverse",
      &format!("tcp:{port}"),
      &format!("tcp:{port}"),
    ])
    .output();
  status.reversed = matches!(&reverse, Ok(out) if out.status.success());
  if status.reversed {
    let launch = crate::hidden_command(&adb_text)
      .args([
        "-s",
        &serial,
        "shell",
        "am",
        "start",
        "-n",
        &format!("{ANDROID_PACKAGE}/{ANDROID_ACTIVITY}"),
      ])
      .output();
    status.launched = matches!(&launch, Ok(out) if out.status.success());
    status.message = if status.launched {
      format!("connected to {serial}, client launch attempted on the phone")
    } else {
      format!("connected to {serial}, port reverse established; open the client on the phone")
    };
  } else {
    status.message = format!("connected to {serial}, but adb reverse failed");
  }
  status
}

#[tauri::command]
pub fn android_cast_start(
  app: AppHandle,
  path: String,
  playlist: Option<Vec<CastPlaylistItem>>,
  position: Option<f64>,
) -> Result<CastState, String> {
  if !Path::new(&path).is_file() {
    return Err("the file to play does not exist".to_string());
  }
  let prefs = load_prefs(&app);
  let shared = ensure_server(Some(&app))?;
  let port = prefs.port;
  let adb = adb_setup(port);
  let snap = {
    let mut inner = shared
      .lock()
      .map_err(|_| "android cast state is unavailable".to_string())?;
    let mut items: Vec<CastPlaylistItem> = playlist
      .unwrap_or_default()
      .into_iter()
      .filter(|item| Path::new(&item.path).is_file())
      .collect();
    if !items.iter().any(|item| item.path == path) {
      let name = Path::new(&path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&path)
        .to_string();
      let (mtime, bytes) = file_meta(&path);
      items.insert(
        0,
        CastPlaylistItem {
          path: path.clone(),
          name,
          mtime,
          bytes,
          watched: false,
        },
      );
    }
    let index = items
      .iter()
      .position(|item| item.path == path)
      .unwrap_or(0);
    let session = inner.state.session + 1;
    let token = format!("{session}-{index}");
    let title = items[index].name.clone();
    let state = &mut inner.state;
    state.active = true;
    state.session = session;
    state.rev += 1;
    state.token = token;
    state.video_url = format!("/video/{}", state.token);
    state.path = path;
    state.title = title;
    state.playlist = items;
    state.index = index;
    state.playing = true;
    state.audio_on_pc = prefs.audio_on_pc;
    state.pin = prefs.pin.clone();
    state.position = position.unwrap_or(0.0).max(0.0);
    if !state.volume.is_finite() || state.volume <= 0.0 {
      state.volume = 1.0;
    }
    if !state.rate.is_finite() || state.rate <= 0.0 {
      state.rate = 1.0;
    }
    state.muted = false;
    state.report_playing = false;
    state.duration = 0.0;
    state.ready = false;
    state.buffering = false;
    state.ended = false;
    state.error.clear();
    state.port = port;
    state.adb = adb;
    inner.last_seen_ms = 0;
    snapshot(&inner)
  };
  emit_state(&shared);
  Ok(snap)
}

#[tauri::command]
pub fn android_cast_command(
  app: AppHandle,
  action: String,
  value: Option<f64>,
  path: Option<String>,
) -> Result<CastState, String> {
  let shared = ensure_server(Some(&app))?;
  let snap = {
    let mut inner = shared
      .lock()
      .map_err(|_| "android cast state is unavailable".to_string())?;
    if !inner.state.active {
      return Err("no active cast session".to_string());
    }
    apply_action(&mut inner.state, &action, value, path.as_deref())?;
    if action == "audioOnPc" {
      save_audio_pref(&app, inner.state.audio_on_pc);
    }
    snapshot(&inner)
  };
  emit_state(&shared);
  Ok(snap)
}

/// Replace the cast playlist with the list the desktop pane computed from the player's own
/// playlist: live additions, removals, dragging and sorting all arrive here. The playing entry
/// keeps its token, so a reorder never reloads the file on the phone; removing the playing
/// entry advances to whichever entry takes its slot, as the individual remove action does.
#[tauri::command]
pub fn android_cast_playlist(
  app: AppHandle,
  items: Vec<CastPlaylistItem>,
) -> Result<CastState, String> {
  let shared = ensure_server(Some(&app))?;
  let (changed, snap) = {
    let mut inner = shared
      .lock()
      .map_err(|_| "android cast state is unavailable".to_string())?;
    if !inner.state.active {
      return Err("no active cast session".to_string());
    }
    let old = inner.state.playlist.clone();
    let mut seen = std::collections::BTreeSet::new();
    let mut next: Vec<CastPlaylistItem> = Vec::new();
    for item in items {
      let key = crate::draft::normalize_path(&item.path);
      if key.is_empty() || !seen.insert(key.clone()) {
        continue;
      }
      if !Path::new(&item.path).is_file() {
        continue;
      }
      let previous = old
        .iter()
        .find(|entry| crate::draft::normalize_path(&entry.path) == key);
      let name = if item.name.trim().is_empty() {
        Path::new(&item.path)
          .file_name()
          .and_then(|n| n.to_str())
          .unwrap_or(&item.path)
          .to_string()
      } else {
        item.name
      };
      let (mtime, bytes) = file_meta(&item.path);
      let watched = previous.map(|entry| entry.watched).unwrap_or(false) || item.watched;
      next.push(CastPlaylistItem {
        path: item.path,
        name,
        mtime: if item.mtime > 0.0 { item.mtime } else { mtime },
        bytes: if item.bytes > 0.0 { item.bytes } else { bytes },
        watched,
      });
    }
    let same = old.len() == next.len()
      && old
        .iter()
        .zip(next.iter())
        .all(|(a, b)| a.path == b.path && a.name == b.name);
    if same {
      // Same order and membership: refresh metadata in place without bumping the revision.
      inner.state.playlist = next;
      (false, snapshot(&inner))
    } else {
      let playing = inner.state.path.clone();
      let old_index = inner.state.index;
      let playing_key = crate::draft::normalize_path(&playing);
      let found = next.iter().position(|item| {
        item.path == playing || crate::draft::normalize_path(&item.path) == playing_key
      });
      inner.state.playlist = next;
      match found {
        Some(index) => {
          inner.state.index = index;
          inner.state.rev += 1;
        }
        None => {
          if inner.state.playlist.is_empty() {
            inner.state.index = 0;
            inner.state.rev += 1;
          } else {
            let pos = old_index.min(inner.state.playlist.len() - 1);
            select_index(&mut inner.state, pos);
          }
        }
      }
      (true, snapshot(&inner))
    }
  };
  if changed {
    emit_state(&shared);
  }
  Ok(snap)
}

#[tauri::command]
pub fn android_cast_prepare(app: AppHandle) -> Result<CastState, String> {
  let prefs = load_prefs(&app);
  let shared = ensure_server(Some(&app))?;
  let adb = adb_setup(prefs.port);
  let snap = {
    let mut inner = shared
      .lock()
      .map_err(|_| "android cast state is unavailable".to_string())?;
    inner.state.adb = adb;
    snapshot(&inner)
  };
  emit_state(&shared);
  Ok(snap)
}

/// Change the cast server's port and/or pairing PIN and apply them immediately: the listener
/// rebinds on the new port and the pane (and discovery reply) publish the new values. A port
/// that cannot be bound puts the previous preference back rather than leaving a dead setting.
#[tauri::command]
pub fn android_cast_config(
  app: AppHandle,
  port: u16,
  pin: String,
) -> Result<CastState, String> {
  if port < 1024 {
    return Err("port must be between 1024 and 65535".to_string());
  }
  let pin = pin.trim().to_string();
  if !valid_pin(&pin) {
    return Err("PIN must be 4-8 digits".to_string());
  }
  let previous = load_prefs(&app);
  let prefs = CastPrefs {
    port,
    pin,
    ..previous.clone()
  };
  write_prefs(&app, &prefs);
  let shared = match ensure_server(Some(&app)) {
    Ok(shared) => shared,
    Err(error) => {
      write_prefs(&app, &previous);
      let _ = ensure_server(Some(&app));
      return Err(error);
    }
  };
  let host = local_ip();
  let snap = {
    let mut inner = shared
      .lock()
      .map_err(|_| "android cast state is unavailable".to_string())?;
    let changed = inner.state.port != prefs.port || inner.state.pin != prefs.pin;
    inner.state.port = prefs.port;
    inner.state.pin = prefs.pin.clone();
    inner.state.host = host.clone();
    inner.state.device_url = format!("http://{host}:{}", prefs.port);
    if changed {
      inner.last_seen_ms = 0;
    }
    if inner.state.active {
      inner.state.adb = adb_setup(prefs.port);
    }
    snapshot(&inner)
  };
  emit_state(&shared);
  Ok(snap)
}

#[tauri::command]
pub fn android_cast_state() -> Result<Option<CastState>, String> {
  let guard = SHARED
    .lock()
    .map_err(|_| "android cast state is unavailable".to_string())?;
  let Some(shared) = guard.as_ref() else {
    return Ok(None);
  };
  let inner = shared
    .lock()
    .map_err(|_| "android cast state is unavailable".to_string())?;
  if !inner.state.active {
    return Ok(None);
  }
  Ok(Some(snapshot(&inner)))
}

#[tauri::command]
pub fn android_cast_stop() -> Result<(), String> {
  let guard = SHARED
    .lock()
    .map_err(|_| "android cast state is unavailable".to_string())?;
  if let Some(shared) = guard.as_ref() {
    {
      let mut inner = shared
        .lock()
        .map_err(|_| "android cast state is unavailable".to_string())?;
      inner.state.active = false;
      inner.state.playing = false;
      inner.state.rev += 1;
      inner.last_seen_ms = 0;
    }
    emit_state(shared);
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::io::Read;

  fn http(port: u16, request: &str) -> Vec<u8> {
    // Every API and video request must carry the pairing PIN; insert it after the request line.
    let pinned = match request.split_once("\r\n") {
      Some((line, rest)) => format!("{line}\r\nX-Cast-Pin: {DEFAULT_PIN}\r\n{rest}"),
      None => request.to_string(),
    };
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.write_all(pinned.as_bytes()).unwrap();
    stream
      .set_read_timeout(Some(Duration::from_secs(5)))
      .unwrap();
    let mut response = Vec::new();
    stream.read_to_end(&mut response).unwrap();
    response
  }

  #[test]
  fn ranges_cover_open_suffix_and_invalid_requests() {
    assert_eq!(parse_range("bytes=0-99", 100), Some((0, 99)));
    assert_eq!(parse_range("bytes=10-", 100), Some((10, 99)));
    assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
    assert_eq!(parse_range("bytes=50-20", 100), None);
    assert_eq!(parse_range("bytes=100-", 100), None);
    assert_eq!(parse_range("items=0-1", 100), None);
  }

  #[test]
  fn actions_bump_the_revision_and_clamp_values() {
    let mut state = CastState {
      active: true,
      playlist: vec![
        CastPlaylistItem {
          path: "a.mp4".into(),
          name: "a.mp4".into(),
          ..Default::default()
        },
        CastPlaylistItem {
          path: "b.mp4".into(),
          name: "b.mp4".into(),
          ..Default::default()
        },
      ],
      token: "1-0".into(),
      video_url: "/video/1-0".into(),
      session: 1,
      ..Default::default()
    };
    apply_action(&mut state, "seek", Some(12.0), None).unwrap();
    assert_eq!(state.position, 12.0);
    assert_eq!(state.rev, 1);
    apply_action(&mut state, "volume", Some(4.0), None).unwrap();
    assert_eq!(state.volume, 1.0);
    apply_action(&mut state, "rate", Some(0.1), None).unwrap();
    assert_eq!(state.rate, 0.25);
    apply_action(&mut state, "audioOnPc", Some(1.0), None).unwrap();
    assert!(state.audio_on_pc);
    apply_action(&mut state, "audioOnPc", Some(0.0), None).unwrap();
    assert!(!state.audio_on_pc);
    apply_action(&mut state, "next", None, None).unwrap();
    assert_eq!(state.path, "b.mp4");
    assert_eq!(state.token, "1-1");
    assert_eq!(state.video_url, "/video/1-1");
    assert_eq!(state.position, 0.0);
    apply_action(&mut state, "select", Some(0.0), None).unwrap();
    assert_eq!(state.path, "a.mp4");
    assert_eq!(state.index, 0);
    assert_eq!(state.token, "1-0");
    // Reordering keeps the playing entry's token and moves its index with it.
    let token = state.token.clone();
    apply_action(&mut state, "reorder", Some(1.0), Some("a.mp4")).unwrap();
    assert_eq!(state.path, "a.mp4");
    assert_eq!(state.index, 1);
    assert_eq!(state.token, token);
    assert_eq!(state.playlist[0].path, "b.mp4");
    apply_action(&mut state, "play", None, Some("b.mp4")).unwrap();
    assert_eq!(state.path, "b.mp4");
    assert_eq!(state.index, 0);
    apply_action(&mut state, "remove", None, Some("b.mp4")).unwrap();
    assert_eq!(state.playlist.len(), 1);
    assert_eq!(state.path, "a.mp4");
    assert!(apply_action(&mut state, "unknown", None, None).is_err());
  }

  #[test]
  fn http_server_serves_state_video_and_controls() {
    let shared = ensure_server(None).unwrap();
    let path = std::env::temp_dir().join(format!("wrolp_cast_test_{}.mp4", now_ms()));
    std::fs::write(&path, b"0123456789").unwrap();
    let path_text = path.to_string_lossy().to_string();
    {
      let mut inner = shared.lock().unwrap();
      let state = &mut inner.state;
      state.active = true;
      state.session = 1;
      state.rev = 7;
      state.token = "t1".into();
      state.video_url = "/video/t1".into();
      state.path = path_text.clone();
      state.title = "test.mp4".into();
      state.playlist = vec![CastPlaylistItem {
        path: path_text,
        name: "test.mp4".into(),
        ..Default::default()
      }];
      state.index = 0;
      state.playing = true;
      state.position = 0.0;
      state.volume = 1.0;
      state.rate = 1.0;
      inner.last_seen_ms = 0;
    }

    let state_text = String::from_utf8_lossy(&http(
      DEFAULT_PORT,
      "GET /api/state HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    ))
    .to_string();
    assert!(state_text.contains("200 OK"));
    assert!(state_text.contains("\"videoUrl\":\"/video/t1\""));

    // Without the pairing PIN the endpoints refuse the request.
    let mut unpinned = TcpStream::connect(("127.0.0.1", DEFAULT_PORT)).unwrap();
    unpinned
      .write_all(b"GET /api/state HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
      .unwrap();
    let mut refused = Vec::new();
    unpinned.read_to_end(&mut refused).unwrap();
    assert!(String::from_utf8_lossy(&refused).contains("401 Unauthorized"));

    let range_text = String::from_utf8_lossy(&http(
      DEFAULT_PORT,
      "GET /video/t1 HTTP/1.1\r\nHost: localhost\r\nRange: bytes=2-5\r\nConnection: close\r\n\r\n",
    ))
    .to_string();
    assert!(range_text.contains("206 Partial Content"));
    assert!(range_text.contains("Content-Range: bytes 2-5/10"));
    assert!(range_text.ends_with("2345"));

    let report = r#"{"rev":7,"playing":true,"position":3.5,"duration":10,"ready":true,"buffering":false,"ended":false,"error":""}"#;
    let report_request = format!(
      "POST /api/report HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
      report.len(),
      report
    );
    let report_text = String::from_utf8_lossy(&http(DEFAULT_PORT, &report_request)).to_string();
    assert!(report_text.contains("200 OK"));
    {
      let inner = shared.lock().unwrap();
      assert_eq!(inner.state.position, 3.5);
      assert_eq!(inner.state.duration, 10.0);
      assert!(inner.state.connected);
    }

    let control = r#"{"action":"seek","value":5.0}"#;
    let control_request = format!(
      "POST /api/control HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
      control.len(),
      control
    );
    let control_text = String::from_utf8_lossy(&http(DEFAULT_PORT, &control_request)).to_string();
    assert!(control_text.contains("200 OK"));
    {
      let inner = shared.lock().unwrap();
      assert_eq!(inner.state.position, 5.0);
      assert_eq!(inner.state.rev, 8);
    }

    let _ = std::fs::remove_file(path);
  }
}
