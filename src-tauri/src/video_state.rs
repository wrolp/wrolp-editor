//! What the video player remembers between visits.
//!
//! Three things live here, all keyed by the same normalized path as drafts, versions and the
//! PDF positions, so one file means one entry wherever it is opened:
//!
//! - where each video was left and whether it has been watched to the end;
//! - the order a folder's playlist was dragged into, when the reader chose that order by hand;
//! - how the player itself is set up (what happens at the end of a video, which edge the
//!   playlist takes, whether it stays hidden, and the sort the list is shown in).
//!
//! Every write announces itself on [`EVENT`], because a video can be playing in a second
//! window while the first one is still showing the same playlist.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tauri::{AppHandle, Emitter};

const FILE: &str = "video-state.json";
/// Bounded like the other per-file stores: a forgotten video must not grow the file forever.
const MAX_FILES: usize = 500;
/// Folders whose hand-made order is remembered, and how many names one of them may hold.
const MAX_FOLDERS: usize = 200;
const MAX_ORDER: usize = 5000;
/// Named playlists the reader may create alongside the default one.
const MAX_PLAYLISTS: usize = 50;
/// Announced after every write; the payload names what changed so a window can merge a single
/// progress entry instead of re-reading the whole store on every tick of playback.
const EVENT: &str = "video-state-changed";

/// One video's place: where it was left, how long it is, and whether it was watched to the end.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct VideoProgress {
  /// Seconds from the start. Zero is "not started" rather than "left at the very beginning".
  pub position: f64,
  /// Seconds the file is long, as the player measured it.
  pub duration: f64,
  /// True once the video reached its end (or came close enough to count as watched).
  pub played: bool,
}

impl VideoProgress {
  /// What the player can honour. A negative or non-finite number is a hand-edited file or a
  /// file that changed underneath the player; both become the start of the video.
  fn cleaned(self) -> Option<Self> {
    let position = if self.position.is_finite() {
      self.position.max(0.0)
    } else {
      0.0
    };
    let duration = if self.duration.is_finite() {
      self.duration.max(0.0)
    } else {
      0.0
    };
    if position == 0.0 && !self.played {
      return None;
    }
    Some(Self {
      position,
      duration,
      played: self.played,
    })
  }
}

/// How the player itself is set up. The values are the strings the frontend uses; they are
/// stored as written because only the player knows which of them it offers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VideoPrefs {
  /// What happens when a video ends: `one` (the same video again), `sequence` (the next one,
  /// then stop) or `list` (the next one, wrapping round to the first).
  pub loop_mode: String,
  /// Which edge the playlist takes: `left` or `right`.
  pub side: String,
  /// True when the playlist stays hidden until the pointer reaches its edge.
  pub hidden: bool,
  /// The sort the list is shown in: `manual`, `name`, `mtime`, `size`, `played` or `progress`.
  pub sort_key: String,
  /// True when that sort runs from the largest to the smallest.
  pub sort_desc: bool,
  /// The audio output device the player sends sound to; empty is the system default.
  pub sink_id: String,
  /// True when the audio player repeats its track instead of stopping at the end.
  pub audio_loop: bool,
  /// Manual A/V trim in milliseconds; positive shows the picture earlier.
  pub sync_offset_ms: f64,
  /// The named playlist currently shown; empty selects the default list.
  pub active_playlist: String,
}

impl Default for VideoPrefs {
  fn default() -> Self {
    Self {
      loop_mode: "sequence".into(),
      side: "right".into(),
      hidden: true,
      sort_key: "name".into(),
      sort_desc: false,
      sink_id: String::new(),
      audio_loop: false,
      sync_offset_ms: 0.0,
      active_playlist: String::new(),
    }
  }
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct VideoStore {
  pub version: u32,
  pub items: BTreeMap<String, VideoProgress>,
  /// A folder's hand-made order: the normalized folder path, then the normalized paths of its
  /// videos in the order they were dragged into.
  pub orders: BTreeMap<String, Vec<String>>,
  /// Videos the reader added to the playlist from the Explorer. They belong to no folder's
  /// listing, so they are kept here and shown beside whatever folder is playing.
  pub added: Vec<String>,
  /// Videos the reader took off a folder's list. They are still on disk, and the folder
  /// listing keeps naming them, so the pane needs to know which ones to leave out.
  pub removed: BTreeMap<String, Vec<String>>,
  /// Named playlists the reader builds by hand; each holds its own paths and order.
  pub playlists: Vec<NamedPlaylist>,
  pub prefs: VideoPrefs,
}

/// One named playlist: an id stable across renames, a display name, and its file paths in order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct NamedPlaylist {
  pub id: String,
  pub name: String,
  pub paths: Vec<String>,
}

impl VideoStore {
  /// Normalize every key, drop what the player cannot use, and cap the maps.
  fn filled(self) -> Self {
    self.rekeyed("", "")
  }

  /// The one normalizing pass every write goes through; an empty `old` is the no-renames case.
  fn rekeyed(mut self, old: &str, new: &str) -> Self {
    self.version = 1;
    let moved = |path: &str| {
      if old.is_empty() {
        path.to_string()
      } else {
        crate::rename::rekey(path, old, new)
      }
    };
    let items = std::mem::take(&mut self.items);
    self.items = items
      .into_iter()
      .filter_map(|(path, progress)| {
        let key = crate::draft::normalize_path(&moved(&path));
        if key.is_empty() {
          return None;
        }
        progress.cleaned().map(|progress| (key, progress))
      })
      .collect();
    if self.items.len() > MAX_FILES {
      // Alphabetically last paths win, as in the other per-file stores: arbitrary, but
      // deterministic, which is all a cap needs.
      let skip = self.items.len() - MAX_FILES;
      self.items = self.items.into_iter().skip(skip).collect();
    }
    let orders = std::mem::take(&mut self.orders);
    self.orders = orders
      .into_iter()
      .filter_map(|(dir, order)| {
        let key = crate::draft::normalize_path(&moved(&dir));
        if key.is_empty() {
          return None;
        }
        let mut seen = std::collections::BTreeSet::new();
        let list: Vec<String> = order
          .into_iter()
          .map(|path| crate::draft::normalize_path(&moved(&path)))
          .filter(|path| !path.is_empty() && seen.insert(path.clone()))
          .take(MAX_ORDER)
          .collect();
        if list.is_empty() {
          return None;
        }
        Some((key, list))
      })
      .collect();
    if self.orders.len() > MAX_FOLDERS {
      let skip = self.orders.len() - MAX_FOLDERS;
      self.orders = self.orders.into_iter().skip(skip).collect();
    }
    let mut seen = std::collections::BTreeSet::new();
    self.added = std::mem::take(&mut self.added)
      .into_iter()
      .map(|path| crate::draft::normalize_path(&moved(&path)))
      .filter(|path| !path.is_empty() && seen.insert(path.clone()))
      .take(MAX_ORDER)
      .collect();
    let removed = std::mem::take(&mut self.removed);
    self.removed = removed
      .into_iter()
      .filter_map(|(dir, list)| {
        let key = crate::draft::normalize_path(&moved(&dir));
        if key.is_empty() {
          return None;
        }
        let mut seen = std::collections::BTreeSet::new();
        let paths: Vec<String> = list
          .into_iter()
          .map(|path| crate::draft::normalize_path(&moved(&path)))
          .filter(|path| !path.is_empty() && seen.insert(path.clone()))
          .take(MAX_ORDER)
          .collect();
        if paths.is_empty() {
          return None;
        }
        Some((key, paths))
      })
      .collect();
    if self.removed.len() > MAX_FOLDERS {
      let skip = self.removed.len() - MAX_FOLDERS;
      self.removed = self.removed.into_iter().skip(skip).collect();
    }
    let mut ids = std::collections::BTreeSet::new();
    self.playlists = std::mem::take(&mut self.playlists)
      .into_iter()
      .filter_map(|list| {
        let id = list.id.trim().to_string();
        let name = list.name.trim().to_string();
        if id.is_empty() || name.is_empty() || !ids.insert(id.clone()) {
          return None;
        }
        let mut seen = std::collections::BTreeSet::new();
        let paths: Vec<String> = list
          .paths
          .into_iter()
          .map(|path| crate::draft::normalize_path(&moved(&path)))
          .filter(|path| !path.is_empty() && seen.insert(path.clone()))
          .take(MAX_ORDER)
          .collect();
        Some(NamedPlaylist { id, name, paths })
      })
      .take(MAX_PLAYLISTS)
      .collect();
    if self.prefs.active_playlist.is_empty()
      || !self
        .playlists
        .iter()
        .any(|list| list.id == self.prefs.active_playlist)
    {
      self.prefs.active_playlist.clear();
    }
    self
  }
}

fn store_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
  Ok(crate::draft::store_dir(app)?.join(FILE))
}

/// What a store file's bytes say, cleaned; unreadable bytes say "nothing remembered".
///
/// A broken file costs the player its memory, not the feature: the next write rewrites the
/// file in full, which is also the repair.
fn store_of(bytes: &[u8]) -> VideoStore {
  serde_json::from_slice::<VideoStore>(bytes)
    .map(|store| store.filled())
    .unwrap_or_default()
}

fn load_store(app: &AppHandle) -> Result<VideoStore, String> {
  match std::fs::read(store_path(app)?) {
    Ok(bytes) => Ok(store_of(&bytes)),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(VideoStore::default()),
    Err(e) => Err(format!("state_read:{FILE}: {e}")),
  }
}

fn write_store(app: &AppHandle, store: &VideoStore) -> Result<(), String> {
  let json = serde_json::to_vec_pretty(store).map_err(|e| e.to_string())?;
  crate::commands::write_atomic(&store_path(app)?, &json)
    .map_err(|e| format!("state_write:{FILE}: {e}"))
}

/// Tell every window what changed. A failed announce is not a failed write: the state is on
/// disk either way, and the other window catches up on its next read.
fn announce(app: &AppHandle, payload: serde_json::Value) {
  let _ = app.emit(EVENT, payload);
}

pub fn get(app: &AppHandle) -> Result<VideoStore, String> {
  load_store(app)
}

/// Replace one video's place. A place of zero on a video that was never watched clears the
/// entry rather than storing "not started" for every file the player merely opened.
pub fn save_progress(
  app: &AppHandle,
  path: &str,
  position: f64,
  duration: f64,
  played: bool,
) -> Result<(), String> {
  let key = crate::draft::normalize_path(path);
  if key.is_empty() {
    return Err("path_empty".into());
  }
  let mut store = load_store(app)?.rekeyed("", "");
  match (VideoProgress {
    position,
    duration,
    played,
  })
  .cleaned()
  {
    Some(progress) => store.items.insert(key.clone(), progress),
    None => store.items.remove(&key),
  };
  let store = store.filled();
  write_store(app, &store)?;
  let progress = store.items.get(&key).copied().unwrap_or_default();
  announce(
    app,
    serde_json::json!({ "kind": "progress", "key": key, "progress": progress }),
  );
  Ok(())
}

/// Replace one folder's hand-made order. An empty list forgets the order, which puts the
/// folder back on whichever sort the player is showing.
pub fn save_order(app: &AppHandle, dir: &str, order: Vec<String>) -> Result<(), String> {
  let key = crate::draft::normalize_path(dir);
  if key.is_empty() {
    return Err("path_empty".into());
  }
  let mut store = load_store(app)?.rekeyed("", "");
  if order.is_empty() {
    store.orders.remove(&key);
  } else {
    store.orders.insert(key.clone(), order);
  }
  let store = store.filled();
  write_store(app, &store)?;
  announce(app, serde_json::json!({ "kind": "order", "dir": key }));
  Ok(())
}

pub fn save_prefs(app: &AppHandle, prefs: VideoPrefs) -> Result<(), String> {
  let mut store = load_store(app)?.rekeyed("", "");
  store.prefs = prefs;
  write_store(app, &store)?;
  announce(app, serde_json::json!({ "kind": "prefs" }));
  Ok(())
}

/// Put one video on the playlist the reader builds from the Explorer. Answers false when it was
/// already there, which is what lets the caller say so instead of pretending to have added it.
pub fn add_to_playlist(app: &AppHandle, path: &str) -> Result<bool, String> {
  let key = crate::draft::normalize_path(path);
  if key.is_empty() {
    return Err("path_empty".into());
  }
  let mut store = load_store(app)?.rekeyed("", "");
  if store.added.iter().any(|added| added == &key) {
    return Ok(false);
  }
  store.added.push(key);
  let store = store.filled();
  write_store(app, &store)?;
  announce(app, serde_json::json!({ "kind": "playlist" }));
  Ok(true)
}

/// Take one video off the playlist. A file the folder listing names is remembered as removed
/// for that folder, since the listing will keep naming it; one that was added from the Explorer
/// simply leaves the added list. An empty `dir` removes an added video and nothing else.
pub fn remove_from_playlist(app: &AppHandle, path: &str, dir: &str) -> Result<(), String> {
  let key = crate::draft::normalize_path(path);
  if key.is_empty() {
    return Err("path_empty".into());
  }
  let mut store = load_store(app)?.rekeyed("", "");
  store.added.retain(|added| added != &key);
  let dir_key = crate::draft::normalize_path(dir);
  if !dir_key.is_empty() {
    let list = store.removed.entry(dir_key.clone()).or_default();
    if !list.contains(&key) {
      list.push(key.clone());
    }
    if let Some(order) = store.orders.get_mut(&dir_key) {
      order.retain(|entry| entry != &key);
    }
  }
  let store = store.filled();
  write_store(app, &store)?;
  announce(app, serde_json::json!({ "kind": "playlist" }));
  Ok(())
}

/// Forget paths that no longer exist: they leave the added list, every hand-made order and
/// every folder's removed list, so nothing keeps naming a file the disk does not have.
pub fn forget_paths(app: &AppHandle, paths: Vec<String>) -> Result<(), String> {
  let keys: std::collections::BTreeSet<String> = paths
    .iter()
    .map(|path| crate::draft::normalize_path(path))
    .filter(|path| !path.is_empty())
    .collect();
  if keys.is_empty() {
    return Ok(());
  }
  let mut store = load_store(app)?.rekeyed("", "");
  store.added.retain(|added| !keys.contains(added));
  for order in store.orders.values_mut() {
    order.retain(|entry| !keys.contains(entry));
  }
  for list in store.removed.values_mut() {
    list.retain(|entry| !keys.contains(entry));
  }
  let store = store.filled();
  write_store(app, &store)?;
  announce(app, serde_json::json!({ "kind": "playlist" }));
  Ok(())
}

/// Re-home the places and orders of `old` and of everything inside it after a rename moved
/// them.
pub fn rekey_prefix(app: &AppHandle, old: &str, new: &str) -> Result<(), String> {
  let store = load_store(app)?.rekeyed(old, new);
  write_store(app, &store)
}

#[tauri::command]
pub fn video_state_get(app: AppHandle) -> Result<VideoStore, String> {
  get(&app)
}

#[tauri::command]
pub fn video_progress_save(
  app: AppHandle,
  path: String,
  position: f64,
  duration: f64,
  played: bool,
) -> Result<(), String> {
  save_progress(&app, &path, position, duration, played)
}

#[tauri::command]
pub fn video_order_save(app: AppHandle, dir: String, order: Vec<String>) -> Result<(), String> {
  save_order(&app, &dir, order)
}

#[tauri::command]
pub fn video_prefs_save(app: AppHandle, prefs: VideoPrefs) -> Result<(), String> {
  save_prefs(&app, prefs)
}

#[tauri::command]
pub fn video_playlist_add(app: AppHandle, path: String) -> Result<bool, String> {
  add_to_playlist(&app, &path)
}

#[tauri::command]
pub fn video_playlist_remove(app: AppHandle, path: String, dir: String) -> Result<(), String> {
  remove_from_playlist(&app, &path, &dir)
}

#[tauri::command]
pub fn video_playlist_forget(app: AppHandle, paths: Vec<String>) -> Result<(), String> {
  forget_paths(&app, paths)
}

#[tauri::command]
pub fn video_named_list_create(app: AppHandle, name: String) -> Result<String, String> {
  create_named_list(&app, &name)
}

#[tauri::command]
pub fn video_named_list_rename(app: AppHandle, id: String, name: String) -> Result<(), String> {
  rename_named_list(&app, &id, &name)
}

#[tauri::command]
pub fn video_named_list_delete(app: AppHandle, id: String) -> Result<(), String> {
  delete_named_list(&app, &id)
}

#[tauri::command]
pub fn video_named_list_items(app: AppHandle, id: String, paths: Vec<String>) -> Result<(), String> {
  set_named_list_items(&app, &id, paths)
}

#[tauri::command]
pub fn video_playlist_add_to(
  app: AppHandle,
  id: String,
  paths: Vec<String>,
) -> Result<usize, String> {
  add_many_to_list(&app, &id, paths)
}

#[tauri::command]
pub fn video_playlist_remove_from(
  app: AppHandle,
  id: String,
  paths: Vec<String>,
) -> Result<(), String> {
  remove_many_from_list(&app, &id, paths)
}

/// Folder path that holds `path` in its listing, used for the `removed` lists of default view.
fn parent_dir_of(path: &str) -> String {
  match path.rfind(['/', '\\']) {
    Some(index) if index > 0 => path[..index].to_string(),
    Some(_) => path[..1].to_string(),
    None => String::new(),
  }
}

pub fn create_named_list(app: &AppHandle, name: &str) -> Result<String, String> {
  let name = name.trim();
  if name.is_empty() {
    return Err("playlist_name_empty".into());
  }
  let mut store = load_store(app)?.rekeyed("", "");
  let base = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|d| d.as_nanos())
    .unwrap_or(0);
  let mut id = format!("pl-{base:x}");
  let mut bump = 0u32;
  while store.playlists.iter().any(|list| list.id == id) {
    bump += 1;
    id = format!("pl-{base:x}-{bump:x}");
  }
  store.playlists.push(NamedPlaylist {
    id: id.clone(),
    name: name.to_string(),
    paths: Vec::new(),
  });
  let store = store.filled();
  write_store(app, &store)?;
  announce(app, serde_json::json!({ "kind": "playlist" }));
  Ok(id)
}

pub fn rename_named_list(app: &AppHandle, id: &str, name: &str) -> Result<(), String> {
  let name = name.trim();
  if name.is_empty() {
    return Err("playlist_name_empty".into());
  }
  let mut store = load_store(app)?.rekeyed("", "");
  if let Some(list) = store.playlists.iter_mut().find(|list| list.id == id) {
    list.name = name.to_string();
  }
  let store = store.filled();
  write_store(app, &store)?;
  announce(app, serde_json::json!({ "kind": "playlist" }));
  Ok(())
}

pub fn delete_named_list(app: &AppHandle, id: &str) -> Result<(), String> {
  let mut store = load_store(app)?.rekeyed("", "");
  store.playlists.retain(|list| list.id != id);
  if store.prefs.active_playlist == id {
    store.prefs.active_playlist.clear();
  }
  let store = store.filled();
  write_store(app, &store)?;
  announce(app, serde_json::json!({ "kind": "playlist" }));
  Ok(())
}

pub fn set_named_list_items(
  app: &AppHandle,
  id: &str,
  paths: Vec<String>,
) -> Result<(), String> {
  let mut store = load_store(app)?.rekeyed("", "");
  let list = store
    .playlists
    .iter_mut()
    .find(|list| list.id == id)
    .ok_or_else(|| "playlist_not_found".to_string())?;
  list.paths = paths;
  let store = store.filled();
  write_store(app, &store)?;
  announce(app, serde_json::json!({ "kind": "playlist" }));
  Ok(())
}

/// Add paths to a named list, or to the shared added list when `id` names no list. Answers how
/// many of them were new, in one write and one announcement.
pub fn add_many_to_list(
  app: &AppHandle,
  id: &str,
  paths: Vec<String>,
) -> Result<usize, String> {
  let mut store = load_store(app)?.rekeyed("", "");
  let named = if id.is_empty() {
    None
  } else {
    store.playlists.iter_mut().find(|list| list.id == id)
  };
  let target = match named {
    Some(list) => &mut list.paths,
    None => &mut store.added,
  };
  let before = target.len();
  target.extend(paths);
  let store = store.filled();
  let after = if id.is_empty() || !store.playlists.iter().any(|l| l.id == id) {
    store.added.len()
  } else {
    store
      .playlists
      .iter()
      .find(|l| l.id == id)
      .map(|l| l.paths.len())
      .unwrap_or(0)
  };
  let added = after.saturating_sub(before);
  if added > 0 {
    write_store(app, &store)?;
    announce(app, serde_json::json!({ "kind": "playlist" }));
  }
  Ok(added)
}

/// Remove paths from a named list; for the default list also mark them removed from the
/// folder listing each one belongs to, matching the single-row remove.
pub fn remove_many_from_list(
  app: &AppHandle,
  id: &str,
  paths: Vec<String>,
) -> Result<(), String> {
  let mut store = load_store(app)?.rekeyed("", "");
  if !id.is_empty() && store.playlists.iter().any(|l| l.id == id) {
    let drop_keys: std::collections::BTreeSet<String> = paths
      .iter()
      .map(|p| crate::draft::normalize_path(p))
      .filter(|p| !p.is_empty())
      .collect();
    if let Some(list) = store.playlists.iter_mut().find(|l| l.id == id) {
      list.paths.retain(|path| !drop_keys.contains(path));
    }
  } else {
    let mut by_dir: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for path in paths {
      let key = crate::draft::normalize_path(&path);
      if key.is_empty() {
        continue;
      }
      store.added.retain(|added| added != &key);
      let dir_key = crate::draft::normalize_path(&parent_dir_of(&key));
      if !dir_key.is_empty() {
        by_dir.entry(dir_key).or_default().push(key);
      }
    }
    for (dir_key, keys) in by_dir {
      let list = store.removed.entry(dir_key.clone()).or_default();
      for key in &keys {
        if !list.contains(key) {
          list.push(key.clone());
        }
      }
      if let Some(order) = store.orders.get_mut(&dir_key) {
        order.retain(|entry| !keys.contains(entry));
      }
    }
  }
  let store = store.filled();
  write_store(app, &store)?;
  announce(app, serde_json::json!({ "kind": "playlist" }));
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn store(items: &[(&str, VideoProgress)], orders: &[(&str, Vec<&str>)]) -> VideoStore {
    VideoStore {
      version: 1,
      items: items
        .iter()
        .map(|(path, progress)| (path.to_string(), *progress))
        .collect(),
      orders: orders
        .iter()
        .map(|(dir, order)| {
          (
            dir.to_string(),
            order.iter().map(|path| path.to_string()).collect(),
          )
        })
        .collect(),
      added: Vec::new(),
      removed: BTreeMap::new(),
      playlists: Vec::new(),
      prefs: VideoPrefs::default(),
    }
  }

  fn at(position: f64, duration: f64, played: bool) -> VideoProgress {
    VideoProgress {
      position,
      duration,
      played,
    }
  }

  /// A video nobody watched and nobody left anywhere is not an entry, and a negative place is
  /// the start rather than a place before it.
  #[test]
  fn unusable_places_are_dropped_or_brought_back() {
    let filled = store(
      &[
        (r"C:\v\a.mp4", at(0.0, 0.0, false)),
        (r"C:\v\b.mp4", at(-4.0, 10.0, true)),
        (r"C:\v\c.mp4", at(f64::NAN, 10.0, true)),
      ],
      &[],
    )
    .filled();
    assert!(filled.items.get(r"c:\v\a.mp4").is_none());
    assert_eq!(filled.items.get(r"c:\v\b.mp4"), Some(&at(0.0, 10.0, true)));
    assert_eq!(filled.items.get(r"c:\v\c.mp4"), Some(&at(0.0, 10.0, true)));
  }

  /// A watched video with no place is still an entry: that is what greys its name in the list.
  #[test]
  fn a_watched_video_without_a_place_is_kept() {
    let filled = store(&[(r"C:\v\a.mp4", at(0.0, 120.0, true))], &[]).filled();
    assert_eq!(
      filled.items.get(r"c:\v\a.mp4"),
      Some(&at(0.0, 120.0, true))
    );
  }

  /// One file is one entry however the frontend spelled its path.
  #[test]
  fn one_file_is_one_entry() {
    let filled = store(&[(r"C:\Videos\a.mp4", at(4.0, 10.0, false))], &[]).filled();
    assert!(filled.items.get(r"c:\videos\a.mp4").is_some());
  }

  /// An order keeps its sequence, loses its duplicates, and forgets a folder it cannot name.
  #[test]
  fn orders_are_deduplicated_and_emptied_out() {
    let filled = store(
      &[],
      &[
        (
          r"C:\Videos",
          vec![r"C:\Videos\a.mp4", r"C:\Videos\a.mp4", r"C:\Videos\b.mp4"],
        ),
        (r"C:\Empty", vec![]),
      ],
    )
    .filled();
    assert_eq!(
      filled.orders.get(r"c:\videos"),
      Some(&vec![r"c:\videos\a.mp4".to_string(), r"c:\videos\b.mp4".to_string()])
    );
    assert!(filled.orders.get(r"c:\empty").is_none());
  }

  /// A rename carries a video's place and its folder's order with it.
  #[test]
  fn a_rename_carries_places_and_orders() {
    let filled = store(
      &[(r"c:\videos\a.mp4", at(9.0, 20.0, true))],
      &[(r"c:\videos", vec![r"c:\videos\a.mp4"])],
    )
    .rekeyed(r"c:\videos", r"c:\moved");
    assert_eq!(
      filled.items.get(r"c:\moved\a.mp4"),
      Some(&at(9.0, 20.0, true))
    );
    assert_eq!(
      filled.orders.get(r"c:\moved"),
      Some(&vec![r"c:\moved\a.mp4".to_string()])
    );
  }

  /// A video added from the Explorer is kept once, and a rename carries it along.
  #[test]
  fn added_videos_are_unique_and_follow_a_rename() {
    let mut base = store(&[], &[]);
    base.added = vec![
      r"C:\v\a.mp4".to_string(),
      r"C:\v\a.mp4".to_string(),
      String::new(),
    ];
    let filled = base.filled();
    assert_eq!(filled.added, vec![r"c:\v\a.mp4".to_string()]);
    let moved = filled.rekeyed(r"c:\v", r"c:\moved");
    assert_eq!(moved.added, vec![r"c:\moved\a.mp4".to_string()]);
  }

  #[test]
  fn named_lists_are_deduped_and_follow_a_rename() {
    let mut base = store(&[], &[]);
    base.playlists = vec![
      NamedPlaylist {
        id: "p1".into(),
        name: " Movies ".into(),
        paths: vec![r"C:\v\a.mp4".into(), r"C:\v\a.mp4".into(), String::new()],
      },
      NamedPlaylist {
        id: "p1".into(),
        name: "dup".into(),
        paths: vec![],
      },
      NamedPlaylist {
        id: " ".into(),
        name: "no id".into(),
        paths: vec![],
      },
    ];
    base.prefs.active_playlist = "missing".into();
    let filled = base.filled();
    assert_eq!(filled.playlists.len(), 1);
    assert_eq!(filled.playlists[0].name, "Movies");
    assert_eq!(filled.playlists[0].paths, vec![r"c:\v\a.mp4".to_string()]);
    assert!(filled.prefs.active_playlist.is_empty());
    let moved = filled.rekeyed(r"c:\v", r"c:\moved");
    assert_eq!(moved.playlists[0].paths, vec![r"c:\moved\a.mp4".to_string()]);
  }

  /// A folder's removed list keeps its files once, and a rename moves the folder and its files.
  #[test]
  fn removed_lists_follow_a_rename() {
    let mut base = store(&[], &[]);
    base.removed.insert(
      r"C:\v".to_string(),
      vec![r"C:\v\a.mp4".to_string(), r"C:\v\a.mp4".to_string()],
    );
    let filled = base.filled();
    assert_eq!(
      filled.removed.get(r"c:\v"),
      Some(&vec![r"c:\v\a.mp4".to_string()])
    );
    let moved = filled.rekeyed(r"c:\v", r"c:\moved");
    assert_eq!(
      moved.removed.get(r"c:\moved"),
      Some(&vec![r"c:\moved\a.mp4".to_string()])
    );
  }
}
