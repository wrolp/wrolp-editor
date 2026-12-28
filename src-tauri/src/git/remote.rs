//! Remotes: fetch, pull, push, and the conflict resolution that a pull can leave behind.
//!
//! All of this is blocking libgit2 work; the commands run it on a blocking thread and stream
//! progress through a channel. Cancellation is cooperative — the transfer callback returns false
//! as soon as the flag is set — because libgit2 has no other way to stop a transfer.
//!
//! Credentials and host keys are read before the operation starts and captured by the callbacks.
//! A missing credential aborts with `git_auth_required:<host>` and an unknown host key with
//! `git_host_untrusted:<host>|<sha256>`; the panel turns either into a dialog and retries.

use git2::build::{CheckoutBuilder, RepoBuilder};
use git2::cert::Cert;
use git2::{
  BranchType, CertificateCheckStatus, Cred, CredentialType, ErrorCode, FetchOptions, PushOptions,
  RemoteCallbacks, Repository, ResetType,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};

use super::auth::{self, AuthStore, Identity};
use super::merge;
use super::{
  conflict_paths, discover, fail, git_path, rel_of, repo_info, signature, GitLocks, GitOps,
  RepoInfo, MAX_DIFF_BYTES,
};
use crate::commands::{self, SavedFile};
use crate::encoding;
use crate::file_settings;

pub(crate) type Sink = Arc<dyn Fn(GitProgress) + Send + Sync>;

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitProgress {
  /// starting | receiving | message | merging | writing | done
  pub phase: String,
  pub received: u32,
  pub total: u32,
  pub bytes: u64,
  /// 0–100 for the transfer count; 100 for a phase that has no byte count.
  pub percent: u8,
  /// A line of server output (sideband), when there is one.
  pub text: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RemoteInfo {
  pub name: String,
  /// With any user info stripped: a URL shown on screen must not leak a token.
  pub url: String,
  pub host: Option<String>,
  /// The remote this clone talks to when nothing else names one.
  pub is_default: bool,
}

/// The local config key remembering the default remote. It lives in this clone's own config, so
/// another clone of the same repository keeps its own choice — the same reach as an ignore rule.
const DEFAULT_REMOTE_KEY: &str = "wrolp.defaultRemote";

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PullOutcome {
  /// up_to_date | fast_forward | merged | conflicted
  pub result: String,
  pub conflicted: Vec<String>,
  pub repo: RepoInfo,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PushOutcome {
  pub repo: RepoInfo,
  pub upstream: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConflictSides {
  pub path: String,
  pub base: Option<String>,
  pub ours: Option<String>,
  pub theirs: Option<String>,
  /// The working tree text, which is where git has already put the markers.
  pub merged: Option<String>,
  /// Any side (or the working tree) is binary: the graphical merge is not available.
  pub binary: bool,
  /// Canonical encoding name for the working tree, or the preference when it is gone.
  pub encoding: String,
  pub bom: bool,
  /// `lf`, `crlf`, or empty when the file has no break yet.
  pub eol: String,
  /// The working tree text is above the diff ceiling and was not carried.
  pub too_large: bool,
  /// What a three-way merge of the three sides produced, when it settled at least one region.
  /// Regions both sides changed differently are still marked, in git's spelling.
  pub auto_merged: Option<String>,
  /// How many regions the merge settled without asking.
  pub autosolved: usize,
}

/// Every configured remote, with its URL stripped of user info for display.
///
/// This used to be a plain command, which put `Repository::discover` on the main thread: opening
/// the repository reads its config, and switching repository in the panel is exactly when this
/// runs, so a slow disk froze the window itself rather than just the list.
#[tauri::command]
pub async fn git_remotes(root: String) -> Result<Vec<RemoteInfo>, String> {
  super::blocking("remotes", move || {
    let opened = discover(&root)?;
    list_remotes(&opened.repo)
  })
  .await
}

/// Every configured remote, with its URL stripped of user info for display.
fn list_remotes(repo: &Repository) -> Result<Vec<RemoteInfo>, String> {
  let names = repo.remotes().map_err(|e| fail("remote", e))?;
  let default = default_remote_of(repo);
  let mut out = Vec::new();
  for index in 0..names.len() {
    let Ok(Some(name)) = names.get(index) else {
      continue;
    };
    let Ok(remote) = repo.find_remote(name) else {
      continue;
    };
    let url = remote.url().map(str::to_string).unwrap_or_default();
    out.push(RemoteInfo {
      name: name.to_string(),
      host: auth::host_of(&url),
      url: display_url(&url),
      is_default: default.as_deref() == Some(name),
    });
  }
  Ok(out)
}

/// The remote this clone falls back to, when the setting names one that still exists.
pub(crate) fn default_remote_of(repo: &Repository) -> Option<String> {
  let name = stored_default_remote(repo)?;
  repo.find_remote(&name).is_ok().then_some(name)
}

/// The name written in the config, whether or not a remote still holds it. Kept apart from the
/// check above so a rename or a removal can see the choice before it starts pointing at nothing.
fn stored_default_remote(repo: &Repository) -> Option<String> {
  let name = repo
    .config()
    .ok()
    .and_then(|config| config.get_string(DEFAULT_REMOTE_KEY).ok())?;
  let name = name.trim().to_string();
  (!name.is_empty()).then_some(name)
}

/// A name git can use as a config section for a remote. Rejects the shapes `git remote add`
/// rejects: empty, a leading `-` (which would read as a flag), whitespace or control characters,
/// and the characters that would leave the `remote "<name>"` section or escape the config path.
fn remote_name_ok(name: &str) -> bool {
  !name.is_empty()
    && !name.starts_with('-')
    && !name.contains("..")
    && name
      .chars()
      .all(|c| !c.is_whitespace() && !c.is_control() && !"/\\~^:?*[".contains(c))
}

/// Add a remote, or point an existing one at a new URL. Returns the whole list so the panel can
/// show the result without a second read.
#[tauri::command(async)]
pub fn git_remote_save(
  root: String,
  name: String,
  url: String,
  locks: State<'_, GitLocks>,
) -> Result<Vec<RemoteInfo>, String> {
  save_remote(&root, &name, &url, &locks)
}

pub(crate) fn save_remote(
  root: &str,
  name: &str,
  url: &str,
  locks: &GitLocks,
) -> Result<Vec<RemoteInfo>, String> {
  let name = name.trim();
  let url = url.trim();
  if !remote_name_ok(name) {
    return Err("git_remote_name".into());
  }
  if url.is_empty() {
    return Err("git_remote_url".into());
  }
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  let repo = &opened.repo;
  if repo.find_remote(name).is_ok() {
    repo
      .remote_set_url(name, url)
      .map_err(|e| fail("remote", e))?;
    // A separate push URL would keep pushing to the old place; the edit is about one address.
    // No pushurl configured is the usual case, and libgit2 reports the absent key as an error —
    // that is the state this call wanted to reach, so only a real failure is passed on.
    if let Err(error) = repo.remote_set_pushurl(name, None) {
      if error.code() != git2::ErrorCode::NotFound {
        return Err(fail("remote", error));
      }
    }
  } else {
    repo.remote(name, url).map_err(|e| fail("remote", e))?;
  }
  list_remotes(repo)
}

#[tauri::command(async)]
pub fn git_remote_remove(
  root: String,
  name: String,
  locks: State<'_, GitLocks>,
) -> Result<Vec<RemoteInfo>, String> {
  remove_remote(&root, &name, &locks)
}

pub(crate) fn remove_remote(
  root: &str,
  name: &str,
  locks: &GitLocks,
) -> Result<Vec<RemoteInfo>, String> {
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  let repo = &opened.repo;
  let name = name.trim();
  if repo.find_remote(name).is_err() {
    return Err("git_remote_missing".into());
  }
  repo.remote_delete(name).map_err(|e| fail("remote", e))?;
  // A default naming the remote that just went away would be a dangling choice; the fallback
  // order then answers on its own.
  if stored_default_remote(repo).as_deref() == Some(name) {
    clear_default_remote(repo)?;
  }
  list_remotes(repo)
}

/// Choose the remote this clone talks to when nothing else names one — the fallback for fetch,
/// pull and push on a branch that tracks nothing yet. `None` clears the choice.
#[tauri::command(async)]
pub fn git_remote_set_default(
  root: String,
  name: Option<String>,
  locks: State<'_, GitLocks>,
) -> Result<Vec<RemoteInfo>, String> {
  set_default_remote(&root, name.as_deref(), &locks)
}

pub(crate) fn set_default_remote(
  root: &str,
  name: Option<&str>,
  locks: &GitLocks,
) -> Result<Vec<RemoteInfo>, String> {
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  let repo = &opened.repo;
  match name.map(str::trim).filter(|name| !name.is_empty()) {
    Some(name) => {
      if repo.find_remote(name).is_err() {
        return Err("git_remote_missing".into());
      }
      let mut config = repo.config().map_err(|e| fail("remote", e))?;
      config
        .set_str(DEFAULT_REMOTE_KEY, name)
        .map_err(|e| fail("remote", e))?;
    }
    None => clear_default_remote(repo)?,
  }
  list_remotes(repo)
}

/// Forget the stored default, if there is one. A missing key is the state wanted, not a failure.
fn clear_default_remote(repo: &Repository) -> Result<(), String> {
  let mut config = repo.config().map_err(|e| fail("remote", e))?;
  if let Err(error) = config.remove(DEFAULT_REMOTE_KEY) {
    if error.code() != ErrorCode::NotFound {
      return Err(fail("remote", error));
    }
  }
  Ok(())
}

/// Rename a remote. A name is part of the configuration — the URL is not the whole identity of a
/// remote — so it is editable like the address itself.
#[tauri::command(async)]
pub fn git_remote_rename(
  root: String,
  name: String,
  new_name: String,
  locks: State<'_, GitLocks>,
) -> Result<Vec<RemoteInfo>, String> {
  rename_remote(&root, &name, &new_name, &locks)
}

pub(crate) fn rename_remote(
  root: &str,
  name: &str,
  new_name: &str,
  locks: &GitLocks,
) -> Result<Vec<RemoteInfo>, String> {
  let name = name.trim();
  let new_name = new_name.trim();
  if !remote_name_ok(new_name) {
    return Err("git_remote_name".into());
  }
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  let repo = &opened.repo;
  if repo.find_remote(name).is_err() {
    return Err("git_remote_missing".into());
  }
  if new_name == name {
    return list_remotes(repo);
  }
  // Two remotes cannot share a name: the second would overwrite the first's configuration
  // without saying so.
  if repo.find_remote(new_name).is_ok() {
    return Err("git_remote_exists".into());
  }
  // libgit2 rewrites the config — the fetch refspec and the branches that track this remote.
  repo
    .remote_rename(name, new_name)
    .map_err(|e| fail("remote", e))?;
  // The remote-tracking refs are not part of that rewrite; left behind they would name a remote
  // that no longer exists, and the branch list and the history chips read those refs.
  move_tracking_refs(repo, name, new_name)?;
  // The stored default names a remote, so it follows the rename instead of pointing at nothing.
  if stored_default_remote(repo).as_deref() == Some(name) {
    let mut config = repo.config().map_err(|e| fail("remote", e))?;
    config
      .set_str(DEFAULT_REMOTE_KEY, new_name)
      .map_err(|e| fail("remote", e))?;
  }
  list_remotes(repo)
}

/// Move `refs/remotes/<old>/*` to `refs/remotes/<new>/*`.
///
/// The names are collected before anything is renamed, because moving a reference while iterating
/// the same set makes the walk skip its sibling. A symbolic `HEAD` under the old prefix is written
/// anew with its target rewritten, or it would end up naming a branch that is no longer there.
fn move_tracking_refs(repo: &Repository, old: &str, new: &str) -> Result<(), String> {
  const NOTE: &str = "rename remote";
  let prefix = format!("refs/remotes/{old}/");
  let target = format!("refs/remotes/{new}/");
  let mut direct: Vec<(String, String)> = Vec::new();
  let mut symbolic: Vec<(String, String)> = Vec::new();
  let Ok(references) = repo.references() else {
    return Ok(());
  };
  for reference in references.flatten() {
    let Ok(name) = reference.name() else {
      continue;
    };
    let Some(rest) = name.strip_prefix(&prefix) else {
      continue;
    };
    let to = format!("{target}{rest}");
    let is_symbolic = reference
      .symbolic_target()
      .ok()
      .flatten()
      .is_some();
    if is_symbolic {
      symbolic.push((name.to_string(), to));
    } else {
      direct.push((name.to_string(), to));
    }
  }
  for (from, to) in direct {
    let Ok(mut reference) = repo.find_reference(&from) else {
      continue;
    };
    reference
      .rename(&to, true, NOTE)
      .map_err(|e| fail("remote", e))?;
  }
  for (from, to) in symbolic {
    let Ok(mut reference) = repo.find_reference(&from) else {
      continue;
    };
    let tip = reference.symbolic_target().ok().flatten();
    // A target outside the moved prefix is kept as it is; only the name inside it changes.
    let rewritten = tip.map(|tip| match tip.strip_prefix(&prefix) {
      Some(rest) => format!("{target}{rest}"),
      None => tip.to_string(),
    });
    if let Some(rewritten) = rewritten.as_deref() {
      repo
        .reference_symbolic(&to, rewritten, true, NOTE)
        .map_err(|e| fail("remote", e))?;
    }
    reference.delete().map_err(|e| fail("remote", e))?;
  }
  Ok(())
}

#[tauri::command]
pub async fn git_fetch(
  app: AppHandle,
  ops: State<'_, GitOps>,
  locks: State<'_, GitLocks>,
  root: String,
  remote: Option<String>,
  op_id: String,
  on_progress: Channel<GitProgress>,
) -> Result<RepoInfo, String> {
  let auth = AuthStore::load(&app)?;
  let cancel = ops.begin(&op_id)?;
  let ops = ops.inner().clone();
  let locks = locks.inner().clone();
  let sink = channel_sink(on_progress);
  let joined = tauri::async_runtime::spawn_blocking(move || {
    fetch_core(&root, remote.as_deref(), &auth, &locks, cancel, sink)
  })
  .await;
  ops.end(&op_id);
  joined.map_err(|e| format!("git_fetch:{e}"))?
}

#[tauri::command]
pub async fn git_pull(
  app: AppHandle,
  ops: State<'_, GitOps>,
  locks: State<'_, GitLocks>,
  root: String,
  remote: Option<String>,
  op_id: String,
  on_progress: Channel<GitProgress>,
) -> Result<PullOutcome, String> {
  let auth = AuthStore::load(&app)?;
  let identity = auth.identity.clone();
  let cancel = ops.begin(&op_id)?;
  let ops = ops.inner().clone();
  let locks = locks.inner().clone();
  let sink = channel_sink(on_progress);
  let root_for_hooks = root.clone();
  let joined = tauri::async_runtime::spawn_blocking(move || {
    pull_core(
      &root,
      remote.as_deref(),
      &auth,
      identity.as_ref(),
      &locks,
      cancel,
      sink,
    )
  })
  .await;
  ops.end(&op_id);
  let outcome = joined.map_err(|e| format!("git_pull:{e}"))??;
  // git runs `post-merge` after a pull that landed; a conflicted one is not a finished merge,
  // and running the hook there would tell tools about a merge that has not happened.
  if outcome.result != "conflicted" {
    super::hooks::run_in_root(&root_for_hooks, "post-merge", &["0"]);
  }
  Ok(outcome)
}

#[tauri::command]
pub async fn git_push(
  app: AppHandle,
  ops: State<'_, GitOps>,
  locks: State<'_, GitLocks>,
  root: String,
  remote: Option<String>,
  tags: Option<bool>,
  force: Option<bool>,
  op_id: String,
  on_progress: Channel<GitProgress>,
) -> Result<PushOutcome, String> {
  let auth = AuthStore::load(&app)?;
  let cancel = ops.begin(&op_id)?;
  let ops = ops.inner().clone();
  let locks = locks.inner().clone();
  let sink = channel_sink(on_progress);
  let joined = tauri::async_runtime::spawn_blocking(move || {
    push_core(
      &root,
      remote.as_deref(),
      tags.unwrap_or(false),
      force.unwrap_or(false),
      &auth,
      &locks,
      cancel,
      sink,
    )
  })
  .await;
  ops.end(&op_id);
  joined.map_err(|e| format!("git_push:{e}"))?
}

/// Clone a remote into `<parent>/<name>`, for the folder that has no repository of its own.
///
/// Same callbacks as fetch: the credentials and the host-key prompt apply, progress streams, and
/// a cancel stops the transfer. A failed clone removes the half-written folder, because the next
/// attempt would otherwise stop at "that folder already exists".
///
/// Unlike fetch and push it takes no per-folder lock: a clone only creates its own subfolder,
/// and a retry has to be able to start while a cancelled attempt is still winding down.
#[tauri::command]
pub async fn git_clone(
  app: AppHandle,
  ops: State<'_, GitOps>,
  url: String,
  parent: String,
  name: String,
  op_id: String,
  on_progress: Channel<GitProgress>,
) -> Result<String, String> {
  let auth = AuthStore::load(&app)?;
  let cancel = ops.begin(&op_id)?;
  let ops = ops.inner().clone();
  let sink = channel_sink(on_progress);
  let joined = tauri::async_runtime::spawn_blocking(move || {
    clone_core(&url, &parent, &name, &auth, cancel, sink)
  })
  .await;
  ops.end(&op_id);
  joined.map_err(|e| format!("git_clone:{e}"))?
}

/// Remove a folder, giving a scanner or a synced file a moment to let go.
///
/// A failed clone has to leave nothing behind, or the next attempt stops at "that folder
/// already exists" for a folder nobody finished. Windows can hold a freshly written directory
/// for a moment, so the removal is retried rather than reported as done on the first refusal.
fn remove_tree(path: &Path) {
  for attempt in 0..6 {
    match fs::remove_dir_all(path) {
      Ok(()) => return,
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
      Err(_) if attempt < 5 => std::thread::sleep(Duration::from_millis(120)),
      Err(_) => return,
    }
  }
}

/// Remove the temporary clone folders an earlier build left in this parent.
///
/// Those builds cloned into `.<name>.clone-<pid>-<nanos>` and renamed it into place; when the
/// rename was refused the folder stayed. The prefix is this app's own spelling, so a sweep
/// cannot take a folder the reader made.
fn sweep_clone_leftovers(parent: &Path, name: &str) {
  let prefix = format!(".{name}.clone-");
  let Ok(entries) = fs::read_dir(parent) else {
    return;
  };
  for entry in entries.flatten() {
    if entry.file_name().to_string_lossy().starts_with(&prefix) && entry.path().is_dir() {
      remove_tree(&entry.path());
    }
  }
}

/// A folder name a clone may create: one path segment, nothing Windows would trim or refuse.
fn clone_name_ok(name: &str) -> bool {
  !name.is_empty()
    && name == name.trim()
    && name != "."
    && name != ".."
    && !name.ends_with('.')
    && !name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
    && !name.chars().any(char::is_control)
}

pub(crate) fn clone_core(
  url: &str,
  parent: &str,
  name: &str,
  auth: &AuthStore,
  cancel: Arc<AtomicBool>,
  sink: Sink,
) -> Result<String, String> {
  let url = url.trim();
  if url.is_empty() {
    return Err("git_clone_url".into());
  }
  if !clone_name_ok(name) {
    return Err("git_clone_name".into());
  }
  let parent = crate::draft::normalize_path(parent);
  let parent_path = Path::new(&parent);
  if parent.is_empty() || !parent_path.is_dir() {
    // Its own code rather than `git_no_folder`: the dialog lets the reader name any folder,
    // and "no folder is open" would describe the window instead of the path they typed.
    return Err("git_clone_folder".into());
  }
  let target = parent_path.join(name);
  if target.exists() {
    return Err("git_clone_exists".into());
  }
  // No per-folder lock here, unlike fetch and push: a clone only creates its own subfolder.
  // The name is claimed atomically below instead, so two clones of the same name cannot end up
  // in one folder. A lock would make a retry fail with "another git operation is running"
  // while a cancelled attempt is still winding down — exactly when a retry is wanted.
  //
  // An earlier build cloned into a hidden temporary directory and renamed it into place. That
  // rename is what Windows refused with "access denied" on folders that allow creating but
  // not deleting, and its copy fallback left the temporary directory behind. Cleaning up the
  // leftovers of those attempts is the only thing left to do with them.
  sweep_clone_leftovers(parent_path, name);
  preflight(url, &cancel)?;
  if cancel.load(Ordering::Relaxed) {
    return Err("git_canceled".into());
  }
  // Claim the name in one step. The loser of a race hears "already exists" rather than
  // starting a transfer into a folder the winner is already writing.
  match fs::create_dir(&target) {
    Ok(()) => {}
    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
      return Err("git_clone_exists".into());
    }
    Err(error) => {
      return Err(format!("git_clone_create:{} — {error}", target.display()));
    }
  }

  let hostkey: HostKeyNote = Arc::new(Mutex::new(None));
  let cert: CertNote = Arc::new(Mutex::new(None));
  let callbacks = callbacks(
    auth,
    Arc::clone(&cancel),
    sink.clone(),
    Arc::clone(&hostkey),
    Arc::clone(&cert),
  );
  let mut fetch = FetchOptions::new();
  fetch.remote_callbacks(callbacks);
  let mut builder = RepoBuilder::new();
  builder.fetch_options(fetch);
  sink(starting());
  match builder.clone(url, &target) {
    Ok(_) => {
      sink(done());
      Ok(target.to_string_lossy().to_string())
    }
    Err(error) => {
      let message = cert_note(&cert, &error)
        .or_else(|| hostkey_note(&hostkey))
        .unwrap_or_else(|| remote_fail("clone", error, &cancel));
      // A folder with half a clone in it is worse than none: it makes the retry fail for a
      // reason that has nothing to do with the server, and the folder was created by this
      // attempt alone.
      remove_tree(&target);
      Err(message)
    }
  }
}

fn channel_sink(channel: Channel<GitProgress>) -> Sink {
  Arc::new(move |progress| {
    let _ = channel.send(progress);
  })
}

pub(crate) fn fetch_core(
  root: &str,
  remote: Option<&str>,
  auth: &AuthStore,
  locks: &GitLocks,
  cancel: Arc<AtomicBool>,
  sink: Sink,
) -> Result<RepoInfo, String> {
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  let name = remote_name(&opened.repo, remote)?;
  sink(starting());
  fetch_into(
    &opened.repo,
    &name,
    auth,
    Arc::clone(&cancel),
    Arc::clone(&sink),
  )?;
  sink(done());
  let _ = cancel;
  Ok(repo_info(&opened, root))
}

pub(crate) fn pull_core(
  root: &str,
  remote: Option<&str>,
  auth: &AuthStore,
  identity: Option<&Identity>,
  locks: &GitLocks,
  cancel: Arc<AtomicBool>,
  sink: Sink,
) -> Result<PullOutcome, String> {
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  // A pull writes into the work tree. During another unfinished merge/rebase that is a second
  // operation on top of the first, which this panel cannot finish or explain afterwards.
  if opened.repo.state() != git2::RepositoryState::Clean {
    return Err("git_state_busy".into());
  }
  // A dirty work tree is not a reason to refuse: `git pull` only minds the files it has to write,
  // and the safe checkouts below leave every other edit alone. The one thing a merge cannot carry
  // is the index — its commit is built from it, so staged work would be folded into the merge.
  // That is checked where the merge path begins, after the fetch says which path this pull takes.
  let name = remote_name(&opened.repo, remote)?;
  sink(starting());
  fetch_into(
    &opened.repo,
    &name,
    auth,
    Arc::clone(&cancel),
    Arc::clone(&sink),
  )?;
  if cancel.load(Ordering::Relaxed) {
    return Err("git_canceled".into());
  }

  let repo = &opened.repo;
  let branch = repo
    .head()
    .ok()
    .and_then(|head| head.shorthand().ok().map(str::to_string))
    .ok_or_else(|| "git_detached".to_string())?;
  let refname = format!("refs/remotes/{name}/{branch}");
  let reference = repo
    .find_reference(&refname)
    .map_err(|_| "git_no_upstream".to_string())?;
  let annotated = repo
    .reference_to_annotated_commit(&reference)
    .map_err(|e| fail("rev", e))?;
  let (analysis, _) = repo
    .merge_analysis(&[&annotated])
    .map_err(|e| fail("merge", e))?;

  if analysis.is_up_to_date() {
    sink(done());
    return Ok(PullOutcome {
      result: "up_to_date".into(),
      conflicted: Vec::new(),
      repo: repo_info(&opened, root),
    });
  }

  if analysis.is_fast_forward() {
    sink(phase("writing"));
    let target = annotated.id();
    let object = repo.find_object(target, None).map_err(|e| fail("rev", e))?;
    let mut checkout = CheckoutBuilder::new();
    checkout.safe();
    repo
      .checkout_tree(&object, Some(&mut checkout))
      .map_err(|e| pull_checkout_error("checkout", e))?;
    let mut branch_ref = repo
      .find_reference(&format!("refs/heads/{branch}"))
      .map_err(|e| fail("head", e))?;
    branch_ref
      .set_target(target, "pull: fast-forward")
      .map_err(|e| fail("merge", e))?;
    sink(done());
    return Ok(PullOutcome {
      result: "fast_forward".into(),
      conflicted: Vec::new(),
      repo: repo_info(&opened, root),
    });
  }

  if !analysis.is_normal() {
    return Err("git_pull_unsupported".into());
  }

  // The merge commit is written from the index, so staged work would ride along in it — that is
  // the reader's decision to make, not the pull's.
  if has_staged_changes(repo)? {
    return Err("git_pull_staged".into());
  }

  sink(phase("merging"));
  let mut checkout = CheckoutBuilder::new();
  checkout.safe().conflict_style_merge(true);
  repo
    .merge(&[&annotated], None, Some(&mut checkout))
    .map_err(|e| pull_checkout_error("merge", e))?;
  let mut index = repo.index().map_err(|e| fail("index", e))?;
  let conflicted = conflict_paths(&index)?;
  if !conflicted.is_empty() {
    sink(done());
    return Ok(PullOutcome {
      result: "conflicted".into(),
      conflicted,
      repo: repo_info(&opened, root),
    });
  }
  let tree_oid = index.write_tree().map_err(|e| fail("merge", e))?;
  let tree = repo.find_tree(tree_oid).map_err(|e| fail("tree", e))?;
  let head_commit = repo
    .head()
    .and_then(|head| head.peel_to_commit())
    .map_err(|e| fail("head", e))?;
  let merge_commit = repo
    .find_commit(annotated.id())
    .map_err(|e| fail("rev", e))?;
  let author = signature(repo, identity)?;
  let message = format!("Merge remote-tracking branch '{name}/{branch}'");
  repo
    .commit(
      Some("HEAD"),
      &author,
      &author,
      &message,
      &tree,
      &[&head_commit, &merge_commit],
    )
    .map_err(|e| fail("commit", e))?;
  repo.cleanup_state().map_err(|e| fail("merge", e))?;
  sink(done());
  Ok(PullOutcome {
    result: "merged".into(),
    conflicted: Vec::new(),
    repo: repo_info(&opened, root),
  })
}

/// The checkout behind a pull refuses to overwrite a local edit. That refusal is reported as edits
/// standing in the way rather than as a raw git failure; the work tree is left as it was.
fn pull_checkout_error(context: &str, error: git2::Error) -> String {
  if error.code() == ErrorCode::Conflict {
    "git_pull_dirty".into()
  } else {
    fail(context, error)
  }
}

/// Whether the index holds changes against HEAD. A real merge builds its commit out of the index,
/// so pulling over staged work would fold it into the merge commit.
fn has_staged_changes(repo: &Repository) -> Result<bool, String> {
  let head = repo.head().ok().and_then(|head| head.peel_to_tree().ok());
  let diff = repo
    .diff_tree_to_index(head.as_ref(), None, None)
    .map_err(|e| fail("diff", e))?;
  Ok(diff.deltas().next().is_some())
}

/// The refs one push sends: the current branch, and every tag when asked.
///
/// A forced push prefixes each refspec with `+`, the same spelling `git push --force` uses:
/// the remote ref may then move somewhere that is not a fast-forward — or, for a tag, to a
/// different object entirely.
fn push_refspecs(branch: &str, target_branch: &str, tags: bool, force: bool) -> Vec<String> {
  let plus = if force { "+" } else { "" };
  let mut refspecs = vec![format!(
    "{plus}refs/heads/{branch}:refs/heads/{target_branch}"
  )];
  if tags {
    refspecs.push(format!("{plus}refs/tags/*:refs/tags/*"));
  }
  refspecs
}

pub(crate) fn push_core(
  root: &str,
  remote: Option<&str>,
  tags: bool,
  force: bool,
  auth: &AuthStore,
  locks: &GitLocks,
  cancel: Arc<AtomicBool>,
  sink: Sink,
) -> Result<PushOutcome, String> {
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  let repo = &opened.repo;
  if repo.head_detached().unwrap_or(false) {
    return Err("git_detached".into());
  }
  let head = repo.head().map_err(|e| fail("head", e))?;
  let branch = head
    .shorthand()
    .ok()
    .map(str::to_string)
    .ok_or_else(|| "git_detached".to_string())?;
  let oid = head.target().ok_or_else(|| "git_detached".to_string())?;
  let name = remote_name(repo, remote)?;
  let upstream = upstream_of(repo, &branch);
  // The branch name a push updates is the upstream's only when pushing to the remote that
  // upstream names. Pushing a copy to a second remote must not carry the first remote's branch
  // name — or take its upstream away afterwards.
  let target_branch = match &upstream {
    Some((remote, target)) if remote == &name => target.clone(),
    _ => branch.clone(),
  };
  let refspecs = push_refspecs(&branch, &target_branch, tags, force);
  let mut remote = repo.find_remote(&name).map_err(|e| fail("remote", e))?;

  // `pre-push` only runs under the real git. When one exists, the whole push is handed to it —
  // libgit2 would upload the refs and never give the hook a chance to refuse.
  if super::hooks::has_named(repo, "pre-push") {
    let url = remote.url().unwrap_or_default().to_string();
    super::hooks::push(
      &opened.workdir,
      &name,
      &refspecs,
      &url,
      auth,
      &cancel,
      &sink,
    )?;
    // Same bookkeeping as the libgit2 path: the remote branch now holds what the local one
    // does, and the upstream is recorded if this push owns it.
    let tracking = format!("refs/remotes/{name}/{target_branch}");
    let _ = repo.reference(&tracking, oid, true, "push");
    let claims_upstream = upstream
      .as_ref()
      .map(|(remote, target)| remote == &name && target == &target_branch)
      .unwrap_or(true);
    if claims_upstream {
      if let Ok(mut branch_ref) = repo.find_branch(&branch, BranchType::Local) {
        let _ = branch_ref.set_upstream(Some(&format!("{name}/{target_branch}")));
      }
    }
    return Ok(PushOutcome {
      repo: repo_info(&opened, root),
      upstream: Some(format!("{name}/{target_branch}")),
    });
  }

  let rejected: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
  let hostkey: HostKeyNote = Arc::new(Mutex::new(None));
  let cert: CertNote = Arc::new(Mutex::new(None));
  let mut callbacks = callbacks(
    auth,
    Arc::clone(&cancel),
    sink.clone(),
    Arc::clone(&hostkey),
    Arc::clone(&cert),
  );
  {
    let rejected = Arc::clone(&rejected);
    let cancel = Arc::clone(&cancel);
    callbacks.push_update_reference(move |refname, status| {
      if cancel.load(Ordering::Relaxed) {
        return Err(git2::Error::from_str("git_canceled"));
      }
      if let Some(status) = status {
        if let Ok(mut list) = rejected.lock() {
          list.push(format!("{refname}: {status}"));
        }
      }
      Ok(())
    });
  }
  preflight(remote.url().unwrap_or_default(), &cancel)?;
  // The connect probe is cancellable; a click that landed while it waited must stop here rather
  // than let the handshake start anyway.
  if cancel.load(Ordering::Relaxed) {
    return Err("git_canceled".into());
  }
  let mut options = PushOptions::new();
  options.remote_callbacks(callbacks);
  sink(starting());
  // A host key the panel should ask about wins over what the transport wrote in its place;
  // `remote_fail` still handles everything else, including authentication.
  let refs: Vec<&str> = refspecs.iter().map(String::as_str).collect();
  if let Err(e) = remote.push(&refs, Some(&mut options)) {
    return Err(
      cert_note(&cert, &e)
        .or_else(|| hostkey_note(&hostkey))
        .unwrap_or_else(|| remote_fail("push", e, &cancel)),
    );
  }
  // A cancel that landed as the last object went out is still a cancel: the caller asked to stop,
  // and reporting success would leave the panel claiming an upload the user already gave up on.
  if cancel.load(Ordering::Relaxed) {
    return Err("git_canceled".into());
  }
  if let Some(reason) = rejected.lock().ok().and_then(|list| list.first().cloned()) {
    return Err(format!("git_push_rejected:{reason}"));
  }

  // The remote branch now holds what the local one does. Recording that locally makes
  // ahead/behind right immediately instead of on the next fetch.
  let tracking = format!("refs/remotes/{name}/{target_branch}");
  let _ = repo.reference(&tracking, oid, true, "push");
  let claims_upstream = upstream
    .as_ref()
    .map(|(remote, target)| remote == &name && target == &target_branch)
    .unwrap_or(true);
  if claims_upstream {
    if let Ok(mut branch_ref) = repo.find_branch(&branch, BranchType::Local) {
      let _ = branch_ref.set_upstream(Some(&format!("{name}/{target_branch}")));
    }
  }
  sink(done());
  Ok(PushOutcome {
    repo: repo_info(&opened, root),
    upstream: Some(format!("{name}/{target_branch}")),
  })
}

fn fetch_into(
  repo: &Repository,
  name: &str,
  auth: &AuthStore,
  cancel: Arc<AtomicBool>,
  sink: Sink,
) -> Result<(), String> {
  let mut remote = repo.find_remote(name).map_err(|e| fail("remote", e))?;
  preflight(remote.url().unwrap_or_default(), &cancel)?;
  let hostkey: HostKeyNote = Arc::new(Mutex::new(None));
  let cert: CertNote = Arc::new(Mutex::new(None));
  let mut options = FetchOptions::new();
  options.remote_callbacks(callbacks(
    auth,
    Arc::clone(&cancel),
    sink,
    Arc::clone(&hostkey),
    Arc::clone(&cert),
  ));
  // Same as push: the refusal recorded by the callback outranks libgit2's replacement string.
  if let Err(e) = remote.fetch::<&str>(&[], Some(&mut options), None) {
    return Err(
      cert_note(&cert, &e)
        .or_else(|| hostkey_note(&hostkey))
        .unwrap_or_else(|| remote_fail("fetch", e, &cancel)),
    );
  }
  Ok(())
}

/// The remote to talk to: the one asked for, else the default this clone remembers, else the
/// current branch's upstream, else `origin`, else the first configured one.
///
/// The stored default outranks the upstream for both directions: a reader who set one means "this
/// is my remote", and having the buttons silently use a different host because the branch was
/// cloned from somewhere else is what the setting exists to stop.
pub(crate) fn remote_name(repo: &Repository, wanted: Option<&str>) -> Result<String, String> {
  if let Some(name) = wanted.map(str::trim).filter(|name| !name.is_empty()) {
    return Ok(name.to_string());
  }
  if let Some(name) = default_remote_of(repo) {
    return Ok(name);
  }
  if let Some(name) = upstream_remote(repo) {
    return Ok(name);
  }
  if repo.find_remote("origin").is_ok() {
    return Ok("origin".into());
  }
  let names = repo.remotes().map_err(|e| fail("remote", e))?;
  names
    .get(0)
    .ok()
    .flatten()
    .map(str::to_string)
    .ok_or_else(|| "git_no_remote".to_string())
}

fn upstream_remote(repo: &Repository) -> Option<String> {
  let head = repo.head().ok()?;
  let branch = repo
    .find_branch(head.shorthand().ok()?, BranchType::Local)
    .ok()?;
  let upstream = branch.upstream().ok()?;
  let name = upstream.get().name().ok()?.to_string();
  let rest = name.strip_prefix("refs/remotes/")?;
  rest.split('/').next().map(str::to_string)
}

/// The remote and branch a local branch tracks, from `refs/remotes/<remote>/<branch>`.
fn upstream_of(repo: &Repository, branch: &str) -> Option<(String, String)> {
  let branch = repo.find_branch(branch, BranchType::Local).ok()?;
  let upstream = branch.upstream().ok()?;
  let name = upstream.get().name().ok()?.to_string();
  let rest = name.strip_prefix("refs/remotes/")?;
  let (remote, target) = rest.split_once('/')?;
  Some((remote.to_string(), target.to_string()))
}

/// What the certificate callback refused, if it refused.
///
/// libgit2 does not carry a callback's error text out of the SSH transport: when the check fails
/// the transport sets its own `invalid or unknown remote ssh hostkey` (`ssh_libssh2.c`), which
/// names neither the host nor the fingerprint the panel needs to ask about. The callback leaves
/// its answer in this slot instead, and the operation reports that in preference to the string
/// libgit2 put in its place.
type HostKeyNote = Arc<Mutex<Option<String>>>;

/// The refusal the certificate callback recorded, if any.
fn hostkey_note(slot: &HostKeyNote) -> Option<String> {
  slot.lock().ok().and_then(|note| note.clone())
}

/// Record a refused host key and fail the check with the same text.
fn refuse(slot: &HostKeyNote, message: String) -> Result<CertificateCheckStatus, git2::Error> {
  if let Ok(mut note) = slot.lock() {
    *note = Some(message.clone());
  }
  Err(git2::Error::from_str(&message))
}

/// An HTTPS certificate the system refused, kept for the caller.
///
/// The certificate callback cannot refuse an X509 certificate directly: it is shown one for
/// every HTTPS connection, including the ones the system is perfectly happy with, and the
/// question "did the system accept this?" is not passed through by git2. So the callback records
/// what it saw, lets the system decide, and the operation turns a certificate failure into a
/// prompt using this note.
#[derive(Clone)]
struct CertRefusal {
  host: String,
  fingerprint: String,
  /// The host already had an accepted certificate with a different fingerprint.
  changed: bool,
}

type CertNote = Arc<Mutex<Option<CertRefusal>>>;

/// The structured refusal for a certificate failure, if this operation saw a certificate.
fn cert_note(slot: &CertNote, error: &git2::Error) -> Option<String> {
  // Only a certificate failure is about the certificate. A valid one is seen on a connection
  // that can fail later for an unrelated reason, and prompting then would be wrong.
  if error.code() != ErrorCode::Certificate {
    return None;
  }
  let refusal = slot.lock().ok()?.clone()?;
  let code = if refusal.changed {
    "git_cert_changed"
  } else {
    "git_cert_untrusted"
  };
  Some(format!("{code}:{}|{}", refusal.host, refusal.fingerprint))
}

/// SHA-256 of a certificate's DER, in lowercase hex — the value shown to the user and stored
/// when they accept it.
fn cert_fingerprint(der: &[u8]) -> String {
  Sha256::digest(der)
    .iter()
    .map(|byte| format!("{byte:02x}"))
    .collect()
}

fn callbacks(
  auth: &AuthStore,
  cancel: Arc<AtomicBool>,
  sink: Sink,
  hostkey_slot: HostKeyNote,
  cert_slot: CertNote,
) -> RemoteCallbacks<'static> {
  let mut callbacks = RemoteCallbacks::new();
  let auth = auth.clone();
  // Where the SSH credential sequence has got to, for this connection only.
  let ssh_step = Arc::new(Mutex::new(0usize));

  {
    let auth = auth.clone();
    let cancel = Arc::clone(&cancel);
    let ssh_step = Arc::clone(&ssh_step);
    callbacks.credentials(move |url, username, allowed| {
      // A cancel that lands while the transport is negotiating ends the attempt at the next
      // question it asks, instead of waiting for a server that is not answering.
      if cancel.load(Ordering::Relaxed) {
        return Err(git2::Error::from_str("git_canceled"));
      }
      let host = auth::host_of(url).unwrap_or_default();
      if allowed.contains(CredentialType::USERNAME) {
        let user = username
          .map(str::to_string)
          .or_else(|| lookup(&auth.https, &host).map(|c| c.username.clone()))
          .unwrap_or_else(|| "git".to_string());
        return Cred::username(&user);
      }
      if allowed.contains(CredentialType::USER_PASS_PLAINTEXT) {
        if let Some(credential) = lookup(&auth.https, &host) {
          // The password lives in the credential store, not in the file the store was loaded
          // from. A host that once had one but cannot recall it now needs a new answer, not a
          // silent anonymous attempt that turns into a confusing authentication error.
          let Some(secret) = auth.https_secret(&host) else {
            return Err(git2::Error::from_str(&format!("git_auth_required:{host}")));
          };
          return Cred::userpass_plaintext(&credential.username, &secret);
        }
        return Err(git2::Error::from_str(&format!("git_auth_required:{host}")));
      }
      if allowed.contains(CredentialType::SSH_KEY) {
        let user = username.unwrap_or("git");
        // Which candidate this connection has already offered. A rejected key must not be
        // offered again: the second attempt is the next one, and running out is what turns
        // into "give me a key" instead of an endless refusal.
        let mut step = ssh_step.lock().ok();
        let index = match step.as_mut() {
          Some(counter) => {
            let current = **counter;
            **counter += 1;
            current
          }
          None => 0,
        };
        let stored = lookup(&auth.ssh, &host).filter(|credential| {
          !credential.key_path.is_empty() && Path::new(&credential.key_path).is_file()
        });
        let defaults = auth::default_ssh_keys();
        let mut slot = 0;
        if let Some(credential) = stored {
          if index == slot {
            return Cred::ssh_key(
              user,
              None,
              Path::new(&credential.key_path),
              auth.ssh_passphrase(&host).as_deref(),
            );
          }
          slot += 1;
        }
        for path in &defaults {
          if index == slot {
            return Cred::ssh_key(user, None, path, None);
          }
          slot += 1;
        }
        // The agent goes last: when it holds nothing, it cannot stand in the way of a key file.
        if index == slot {
          if let Ok(credential) = Cred::ssh_key_from_agent(user) {
            return Ok(credential);
          }
        }
        return Err(git2::Error::from_str(&format!("git_auth_required:{host}")));
      }
      Cred::default()
    });
  }

  {
    let auth = auth.clone();
    let cancel = Arc::clone(&cancel);
    let cert_slot = Arc::clone(&cert_slot);
    callbacks.certificate_check(move |cert: &Cert<'_>, host| {
      if cancel.load(Ordering::Relaxed) {
        return Err(git2::Error::from_str("git_canceled"));
      }
      if let Some(x509) = cert.as_x509() {
        let fingerprint = cert_fingerprint(x509.data());
        let key = host.to_ascii_lowercase();
        let accepted = auth.https_certs.get(&key);
        if accepted.is_some_and(|known| known.eq_ignore_ascii_case(&fingerprint)) {
          return Ok(CertificateCheckStatus::CertificateOk);
        }
        if let Ok(mut note) = cert_slot.lock() {
          *note = Some(CertRefusal {
            host: key,
            fingerprint,
            changed: accepted.is_some(),
          });
        }
        // The system decides for every certificate the user has not accepted yet: a valid one
        // passes silently, and an invalid one fails here with the note left for the caller.
        return Ok(CertificateCheckStatus::CertificatePassthrough);
      }
      let Some(hostkey) = cert.as_hostkey() else {
        return Ok(CertificateCheckStatus::CertificatePassthrough);
      };
      let Some(hash) = hostkey.hash_sha256() else {
        return Ok(CertificateCheckStatus::CertificatePassthrough);
      };
      let fingerprint: String = hash.iter().map(|byte| format!("{byte:02x}")).collect();
      let key = host.to_ascii_lowercase();
      let trusted = auth.known_hosts.get(&key).or_else(|| {
        key
          .split(':')
          .next()
          .and_then(|bare| auth.known_hosts.get(bare))
      });
      match trusted {
        Some(trusted) if trusted.eq_ignore_ascii_case(&fingerprint) => {
          Ok(CertificateCheckStatus::CertificateOk)
        }
        Some(_) => refuse(
          &hostkey_slot,
          format!("git_host_changed:{host}|{fingerprint}"),
        ),
        None => refuse(
          &hostkey_slot,
          format!("git_host_untrusted:{host}|{fingerprint}"),
        ),
      }
    });
  }

  {
    let sink = Arc::clone(&sink);
    let cancel = Arc::clone(&cancel);
    let last = Arc::new(AtomicU64::new(0));
    callbacks.transfer_progress(move |stats| {
      if cancel.load(Ordering::Relaxed) {
        return false;
      }
      let total = stats.total_objects() as u32;
      let received = stats.received_objects() as u32;
      let percent = if total > 0 {
        ((received.min(total) as u64 * 100) / total as u64) as u8
      } else {
        0
      };
      emit(
        &sink,
        &last,
        GitProgress {
          phase: "receiving".into(),
          received,
          total,
          bytes: stats.received_bytes() as u64,
          percent,
          text: None,
        },
      );
      true
    });
  }

  // What a push reports while it uploads. `transfer_progress` is the fetch side of the same
  // idea and never fires for a push, so without this the upload is silent — and, more to the
  // point, a cancel clicked mid-upload had no callback to stop it.
  {
    let sink = Arc::clone(&sink);
    let cancel = Arc::clone(&cancel);
    let last = Arc::new(AtomicU64::new(0));
    callbacks.push_transfer_progress(move |current, total, bytes| {
      // This binding cannot abort a push — its callback returns nothing — so the cancel flag is
      // answered by the negotiation and sideband callbacks. What this adds is the upload being
      // visible at all, instead of a progress bar that sits still while objects go out.
      if cancel.load(Ordering::Relaxed) {
        return;
      }
      let percent = if total > 0 {
        ((current as u64 * 100) / total as u64) as u8
      } else {
        0
      };
      emit(
        &sink,
        &last,
        GitProgress {
          phase: "sending".into(),
          received: current as u32,
          total: total as u32,
          bytes: bytes as u64,
          percent,
          text: None,
        },
      );
    });
  }

  // Called once between negotiation and the upload; an error here cancels the push. This is the
  // last point libgit2 lets a cancel stop the operation before objects start moving.
  {
    let cancel = Arc::clone(&cancel);
    callbacks.push_negotiation(move |_updates| {
      if cancel.load(Ordering::Relaxed) {
        Err(git2::Error::from_str("git_canceled"))
      } else {
        Ok(())
      }
    });
  }

  {
    let sink = Arc::clone(&sink);
    let cancel = Arc::clone(&cancel);
    let last = Arc::new(AtomicU64::new(0));
    callbacks.sideband_progress(move |data| {
      if cancel.load(Ordering::Relaxed) {
        return false;
      }
      let text = String::from_utf8_lossy(data).trim().to_string();
      if !text.is_empty() {
        emit(
          &sink,
          &last,
          GitProgress {
            phase: "message".into(),
            text: Some(text),
            ..GitProgress::default()
          },
        );
      }
      true
    });
  }

  callbacks
}

fn lookup<'a, T>(map: &'a BTreeMap<String, T>, host: &str) -> Option<&'a T> {
  let host = host.to_ascii_lowercase();
  map
    .get(&host)
    .or_else(|| host.split(':').next().and_then(|bare| map.get(bare)))
}

fn emit(sink: &Sink, last: &AtomicU64, progress: GitProgress) {
  let now = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|duration| duration.as_millis() as u64)
    .unwrap_or(0);
  let previous = last.load(Ordering::Relaxed);
  if progress.percent >= 100 || now.saturating_sub(previous) >= 120 {
    last.store(now, Ordering::Relaxed);
    sink(progress);
  }
}

fn starting() -> GitProgress {
  GitProgress {
    phase: "starting".into(),
    ..GitProgress::default()
  }
}

fn phase(name: &str) -> GitProgress {
  GitProgress {
    phase: name.into(),
    percent: 100,
    ..GitProgress::default()
  }
}

fn done() -> GitProgress {
  GitProgress {
    phase: "done".into(),
    percent: 100,
    ..GitProgress::default()
  }
}

/// A bounded connection check before libgit2 starts.
///
/// libgit2 has no connect timeout, and its cancel callbacks only run once a transfer is under
/// way: a route that silently drops packets leaves the panel on "connecting" for minutes with a
/// Cancel button that cannot do anything. This opens one TCP connection with a deadline first.
/// It is skipped for local paths and when a system proxy is configured, because in that case the
/// proxy — not a direct socket — is what has to answer.
fn preflight(url: &str, cancel: &AtomicBool) -> Result<(), String> {
  let Some((host, port)) = socket_target(url) else {
    return Ok(());
  };
  // A configured system proxy only carries HTTP(S); SSH still needs a direct socket.
  let proxied_http =
    (url.starts_with("http://") || url.starts_with("https://")) && system_proxy_configured();
  if proxied_http {
    return Ok(());
  }
  if cancel.load(Ordering::Relaxed) {
    return Err("git_canceled".into());
  }
  let target = socket_address(&host, port);
  let addresses = match resolve(&target) {
    Ok(addresses) => addresses,
    Err(error) => {
      return if cancel.load(Ordering::Relaxed) {
        Err("git_canceled".into())
      } else {
        Err(error)
      };
    }
  };
  for address in addresses {
    if TcpStream::connect_timeout(&address, Duration::from_secs(4)).is_ok() {
      return Ok(());
    }
    if cancel.load(Ordering::Relaxed) {
      return Err("git_canceled".into());
    }
  }
  if cancel.load(Ordering::Relaxed) {
    return Err("git_canceled".into());
  }
  Err(format!("git_network:{host}"))
}

/// `host:port`, with IPv6 hosts bracketed so `to_socket_addrs` can parse them.
fn socket_address(host: &str, port: u16) -> String {
  if host.contains(':') {
    format!("[{host}]:{port}")
  } else {
    format!("{host}:{port}")
  }
}

fn resolve(target: &str) -> Result<Vec<SocketAddr>, String> {
  let (sender, receiver) = mpsc::channel();
  let owned = target.to_string();
  std::thread::spawn(move || {
    let result = owned
      .to_socket_addrs()
      .map(|addresses| addresses.collect::<Vec<_>>());
    let _ = sender.send(result);
  });
  match receiver.recv_timeout(Duration::from_secs(4)) {
    Ok(Ok(addresses)) if !addresses.is_empty() => Ok(addresses),
    _ => Err(format!(
      "git_network:{}",
      target
        .rsplit_once(':')
        .map(|(host, _)| host)
        .unwrap_or(target)
    )),
  }
}

/// The `host:port` a remote URL talks to, or `None` for a local path.
fn socket_target(url: &str) -> Option<(String, u16)> {
  if url.is_empty() || url.starts_with("file://") || Path::new(url).is_absolute() {
    return None;
  }
  if let Some(rest) = url.strip_prefix("https://") {
    return Some(host_port(rest, 443));
  }
  if let Some(rest) = url.strip_prefix("http://") {
    return Some(host_port(rest, 80));
  }
  if let Some(rest) = url.strip_prefix("ssh://") {
    return Some(host_port(rest, 22));
  }
  // scp-like `[user@]host:path`. A Windows drive path never reaches here: `D:/x` is absolute.
  let after_at = url.rsplit_once('@')?.1;
  let (host, _) = after_at.split_once(':')?;
  if host.is_empty() || host.contains('/') {
    return None;
  }
  Some((host.to_string(), 22))
}

fn host_port(rest: &str, default_port: u16) -> (String, u16) {
  let authority = rest.split('/').next().unwrap_or(rest);
  let host = authority.rsplit('@').next().unwrap_or(authority);
  match host.rsplit_once(':') {
    Some((name, port)) if port.parse::<u16>().is_ok() => (
      name
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string(),
      port.parse().unwrap_or(default_port),
    ),
    _ => (
      host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string(),
      default_port,
    ),
  }
}

#[cfg(windows)]
fn system_proxy_configured() -> bool {
  use winreg::enums::HKEY_CURRENT_USER;
  use winreg::RegKey;
  RegKey::predef(HKEY_CURRENT_USER)
    .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
    .and_then(|key| key.get_value::<u32, _>("ProxyEnable"))
    .map(|enabled| enabled == 1)
    .unwrap_or(false)
}

#[cfg(not(windows))]
fn system_proxy_configured() -> bool {
  false
}

/// Errors raised inside a callback keep their structured code; everything else is a transport
/// failure with the stage name the frontend localizes.
fn remote_fail(stage: &str, error: git2::Error, cancel: &AtomicBool) -> String {
  let message = error.message().to_string();
  for code in [
    "git_auth_required:",
    "git_auth_failed",
    "git_host_untrusted:",
    "git_host_changed:",
  ] {
    if let Some(position) = message.find(code) {
      return message[position..].to_string();
    }
  }
  if cancel.load(Ordering::Relaxed)
    || message
      .to_ascii_lowercase()
      .contains("callback returned error")
  {
    return "git_canceled".into();
  }
  // libgit2 reports a credential it has already tried as "too many redirects or
  // authentication replays", not as an Auth error. It is a rejected credential all the same,
  // and the panel should reopen the form rather than show a transport failure.
  let lower = message.to_ascii_lowercase();
  if error.code() == ErrorCode::Auth
    || lower.contains("authentication replays")
    || lower.contains("authentication required")
    || lower.contains("failed to authenticate")
  {
    return "git_auth_failed".into();
  }
  // A transport failure is reported by the OS, and its sentence is in the OS language — a
  // Chinese Windows puts "操作超时" in the middle of an English dialog. These are the two
  // sentences a reader can act on, so they get the app's own words and the system text is
  // dropped; anything else still carries its detail, which is usually the server's answer.
  if lower.contains("timed out") || lower.contains("timeout") || message.contains("超时") {
    return "git_timeout".into();
  }
  if lower.contains("failed to receive response")
    || lower.contains("failed to connect")
    || lower.contains("failed to send request")
    || lower.contains("could not resolve host")
    || message.contains("无法连接")
  {
    return "git_connection".into();
  }
  // libgit2 refuses a non-fast-forward push itself, before the per-ref callback reports the
  // server's answer. It is still a rejection, and the panel should say so rather than show a
  // transport failure for the one case users meet most.
  if stage == "push" {
    let lower = message.to_ascii_lowercase();
    if lower.contains("not present locally")
      || lower.contains("non-fast-forward")
      || lower.contains("non-fastforwardable")
      || lower.contains("non fast forward")
      || lower.contains("fetch first")
      || lower.contains("failed to update ref")
    {
      let cut: String = message.chars().take(160).collect();
      return format!("git_push_rejected:{cut}");
    }
  }
  fail(stage, error)
}

fn display_url(url: &str) -> String {
  if let Some((scheme, rest)) = url.split_once("://") {
    let (authority, tail) = match rest.split_once('/') {
      Some((authority, tail)) => (authority, Some(tail)),
      None => (rest, None),
    };
    let host = authority.rsplit('@').next().unwrap_or(authority);
    return match tail {
      Some(tail) => format!("{scheme}://{host}/{tail}"),
      None => format!("{scheme}://{host}"),
    };
  }
  url
    .split_once('@')
    .map(|(_, rest)| rest.to_string())
    .unwrap_or_else(|| url.to_string())
}

#[tauri::command(async)]
pub fn git_conflict_sides(
  app: AppHandle,
  root: String,
  path: String,
) -> Result<ConflictSides, String> {
  let normalized = crate::draft::normalize_path(&path);
  let preference =
    file_settings::encoding_for(&app, &normalized, &crate::commands::stored_encoding(&app));
  let default_eol = commands::settings_of(&app).line_ending;
  conflict_sides_of(&root, &path, &preference, &default_eol)
}

pub(crate) fn conflict_sides_of(
  root: &str,
  path: &str,
  preference: &str,
  default_eol: &str,
) -> Result<ConflictSides, String> {
  let opened = discover(root)?;
  let rel = rel_of(&opened.workdir, path)?;
  let rel_text = git_path(&rel);
  let abs = opened.workdir.join(&rel);
  let index = opened.repo.index().map_err(|e| fail("index", e))?;
  let mut sides = ConflictSides {
    path: rel_text.clone(),
    base: None,
    ours: None,
    theirs: None,
    merged: None,
    binary: false,
    encoding: preference.to_string(),
    bom: false,
    eol: default_eol.to_string(),
    too_large: false,
    auto_merged: None,
    autosolved: 0,
  };
  let mut found = false;
  let conflicts = index.conflicts().map_err(|e| fail("index", e))?;
  for conflict in conflicts {
    let conflict = conflict.map_err(|e| fail("index", e))?;
    let entry = conflict
      .our
      .as_ref()
      .or(conflict.their.as_ref())
      .or(conflict.ancestor.as_ref());
    let Some(entry) = entry else { continue };
    if String::from_utf8_lossy(&entry.path).replace('\\', "/") != rel_text {
      continue;
    }
    found = true;
    let (base, base_binary) = decode_blob(&opened.repo, conflict.ancestor.as_ref(), preference)?;
    let (ours, ours_binary) = decode_blob(&opened.repo, conflict.our.as_ref(), preference)?;
    let (theirs, theirs_binary) = decode_blob(&opened.repo, conflict.their.as_ref(), preference)?;
    sides.base = base;
    sides.ours = ours;
    sides.theirs = theirs;
    sides.binary = base_binary || ours_binary || theirs_binary;
    break;
  }
  if !found {
    return Err("git_not_conflicted".into());
  }

  // The working tree is what Apply overwrites, so its encoding, BOM and line endings are the
  // ones that matter — the blobs only contribute their text.
  // The size is checked before the read: the limit exists so a huge file never enters memory,
  // and deciding that afterwards pays the whole cost first.
  match fs::metadata(&abs) {
    Ok(meta) if meta.len() > MAX_DIFF_BYTES as u64 => sides.too_large = true,
    Ok(_) => match fs::read(&abs) {
      Ok(bytes) => {
        if bytes.iter().take(8000).any(|byte| *byte == 0) {
          sides.binary = true;
        } else if !sides.binary {
          let decoded = encoding::decode(&bytes, preference)?;
          sides.merged = Some(decoded.text);
          sides.encoding = decoded.encoding;
          sides.bom = decoded.bom;
          let detected = detect_eol(&bytes);
          if !detected.is_empty() {
            sides.eol = detected;
          }
        }
      }
      // Gone between the metadata call and the read, which is the same as gone.
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
      Err(error) => return Err(format!("git_conflict_read:{error}")),
    },
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
    Err(error) => return Err(format!("git_conflict_read:{error}")),
  }
  if sides.binary {
    sides.merged = None;
  }

  // Most conflicts are not disagreements: the two sides touched different regions, and git
  // only wrote markers because neither was applied. Merging against the base settles those
  // here, so the view opens on the few regions that really need an answer. A binary or
  // oversized file, or one whose working tree is gone, is left exactly as git wrote it.
  if !sides.binary && !sides.too_large && sides.merged.is_some() {
    if let (Some(base), Some(ours), Some(theirs)) = (&sides.base, &sides.ours, &sides.theirs) {
      if let Some((text, settled)) = merge::merge3(base, ours, theirs) {
        if settled > 0 {
          sides.auto_merged = Some(text);
          sides.autosolved = settled;
        }
      }
    }
  }
  Ok(sides)
}

fn decode_blob(
  repo: &Repository,
  entry: Option<&git2::IndexEntry>,
  preference: &str,
) -> Result<(Option<String>, bool), String> {
  let Some(entry) = entry else {
    return Ok((None, false));
  };
  let blob = repo.find_blob(entry.id).map_err(|e| fail("blob", e))?;
  if blob.is_binary() {
    return Ok((None, true));
  }
  Ok((
    Some(encoding::decode(blob.content(), preference)?.text),
    false,
  ))
}

/// `lf` / `crlf` from the first break a file contains, or empty when it has none.
fn detect_eol(bytes: &[u8]) -> String {
  // Conflict markers are written by libgit2 with LF even when the content around them is
  // CRLF, so a marker line is not evidence of the file's own line endings.
  let mut start = 0;
  while start < bytes.len() {
    let mut end = start;
    while end < bytes.len() && bytes[end] != b'\n' && bytes[end] != b'\r' {
      end += 1;
    }
    if end == bytes.len() {
      return String::new();
    }
    let line = &bytes[start..end];
    let marker = line.starts_with(b"<<<<<<<")
      || line.starts_with(b"=======")
      || line.starts_with(b">>>>>>>")
      || line.starts_with(b"|||||||");
    if !marker {
      return if bytes[end] == b'\r' && bytes.get(end + 1) == Some(&b'\n') {
        "crlf".into()
      } else if bytes[end] == b'\n' {
        "lf".into()
      } else {
        String::new()
      };
    }
    if bytes[end] == b'\r' && bytes.get(end + 1) == Some(&b'\n') {
      start = end + 2;
    } else {
      start = end + 1;
    }
  }
  String::new()
}

/// Whether the index still holds conflict stages for a repository-relative path.
fn conflict_entry(index: &git2::Index, rel: &str) -> Result<bool, String> {
  if !index.has_conflicts() {
    return Ok(false);
  }
  let conflicts = index.conflicts().map_err(|e| fail("index", e))?;
  for conflict in conflicts {
    let conflict = conflict.map_err(|e| fail("index", e))?;
    let entry = conflict
      .our
      .as_ref()
      .or(conflict.their.as_ref())
      .or(conflict.ancestor.as_ref());
    let Some(entry) = entry else { continue };
    if String::from_utf8_lossy(&entry.path).replace('\\', "/") == rel {
      return Ok(true);
    }
  }
  Ok(false)
}

/// Write the merge result over the working copy and mark the path resolved.
#[tauri::command(async)]
pub fn git_write_resolution(
  app: AppHandle,
  root: String,
  path: String,
  content: String,
  locks: State<'_, GitLocks>,
) -> Result<SavedFile, String> {
  let normalized = crate::draft::normalize_path(&path);
  let preference = file_settings::encoding_for(&app, &normalized, &commands::stored_encoding(&app));
  let default_eol = commands::settings_of(&app).line_ending;
  write_resolution(&root, &path, &content, &preference, &default_eol, &locks)
}

pub(crate) fn write_resolution(
  root: &str,
  path: &str,
  content: &str,
  preference: &str,
  default_eol: &str,
  locks: &GitLocks,
) -> Result<SavedFile, String> {
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  let rel = rel_of(&opened.workdir, path)?;
  let rel_text = git_path(&rel);
  let abs = opened.workdir.join(&rel);
  let repo = &opened.repo;
  let mut index = repo.index().map_err(|e| fail("index", e))?;
  if !conflict_entry(&index, &rel_text)? {
    return Err("git_not_conflicted".into());
  }

  // The existing text only chooses the encoding and line endings of the write, so a file past
  // the limit is not read for it: the defaults are used instead of paying for every byte.
  let existing = match fs::metadata(&abs) {
    Ok(meta) if meta.len() <= MAX_DIFF_BYTES as u64 => fs::read(&abs).ok(),
    _ => None,
  };
  let (encoding_name, bom, eol) = match existing.as_ref() {
    Some(bytes) => {
      let decoded = encoding::decode(bytes, preference)?;
      let detected = detect_eol(bytes);
      (
        decoded.encoding,
        decoded.bom,
        if detected.is_empty() {
          default_eol.to_string()
        } else {
          detected
        },
      )
    }
    None => (
      encoding::resolve_for_write(preference)?.name().to_string(),
      false,
      default_eol.to_string(),
    ),
  };
  // Monaco models are LF; the file gets the breaks it had.
  let lf = content.replace("\r\n", "\n").replace('\r', "\n");
  let text = if eol == "crlf" {
    lf.replace('\n', "\r\n")
  } else {
    lf
  };
  let bytes = encoding::encode(&text, &encoding_name, bom)?;
  if bytes.len() as u64 > commands::MAX_FILE_BYTES {
    return Err(format!("file_too_large:{}", bytes.len() / (1024 * 1024)));
  }
  if let Some(parent) = abs.parent() {
    fs::create_dir_all(parent).map_err(|e| format!("dir_create:{e}"))?;
  }
  commands::write_atomic(&abs, &bytes)?;
  index
    .add_path(Path::new(&rel_text))
    .map_err(|e| fail("resolve", e))?;
  index.write().map_err(|e| fail("resolve", e))?;
  let mtime = fs::metadata(&abs)
    .map(|meta| commands::mtime_ms(&meta))
    .unwrap_or(0);
  Ok(SavedFile {
    path: crate::draft::normalize_path(&abs.to_string_lossy()),
    name: crate::draft::display_name(&abs.to_string_lossy()),
    mtime,
    encoding: encoding::resolve_for_write(&encoding_name)?
      .name()
      .to_string(),
    bytes: bytes.len() as u64,
  })
}

/// Remove a file as the resolution (the chosen side does not exist) and mark it resolved.
#[tauri::command(async)]
pub fn git_delete_resolution(
  root: String,
  path: String,
  locks: State<'_, GitLocks>,
) -> Result<(), String> {
  delete_resolution(&root, &path, &locks)
}

pub(crate) fn delete_resolution(root: &str, path: &str, locks: &GitLocks) -> Result<(), String> {
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  let rel = rel_of(&opened.workdir, path)?;
  let rel_text = git_path(&rel);
  let abs = opened.workdir.join(&rel);
  let repo = &opened.repo;
  let mut index = repo.index().map_err(|e| fail("index", e))?;
  if !conflict_entry(&index, &rel_text)? {
    return Err("git_not_conflicted".into());
  }
  match fs::remove_file(&abs) {
    Ok(()) => {}
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
    Err(error) => return Err(format!("git_resolve:{error}")),
  }
  index
    .remove_path(Path::new(&rel_text))
    .map_err(|e| fail("resolve", e))?;
  index.write().map_err(|e| fail("resolve", e))?;
  Ok(())
}

/// Write one side over the working copy and mark the path resolved in the index. `markers`
/// leaves both texts between conflict markers for hand editing; `ours`/`theirs` take that side
/// whole. A delete/delete conflict removes the file.
#[tauri::command(async)]
pub fn git_resolve_conflict(
  root: String,
  path: String,
  choice: String,
  locks: State<'_, GitLocks>,
) -> Result<(), String> {
  resolve_conflict(&root, &path, &choice, &locks)
}

pub(crate) fn resolve_conflict(
  root: &str,
  path: &str,
  choice: &str,
  locks: &GitLocks,
) -> Result<(), String> {
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  let rel = rel_of(&opened.workdir, path)?;
  let rel_text = git_path(&rel);
  let abs = opened.workdir.join(&rel);
  let repo = &opened.repo;
  let mut index = repo.index().map_err(|e| fail("index", e))?;

  let mut ours: Option<Vec<u8>> = None;
  let mut theirs: Option<Vec<u8>> = None;
  let mut found = false;
  let conflicts = index.conflicts().map_err(|e| fail("index", e))?;
  for conflict in conflicts {
    let conflict = conflict.map_err(|e| fail("index", e))?;
    let entry = conflict
      .our
      .as_ref()
      .or(conflict.their.as_ref())
      .or(conflict.ancestor.as_ref());
    let Some(entry) = entry else { continue };
    if String::from_utf8_lossy(&entry.path).replace('\\', "/") != rel_text {
      continue;
    }
    found = true;
    ours = read_entry(repo, conflict.our.as_ref())?;
    theirs = read_entry(repo, conflict.their.as_ref())?;
    break;
  }
  if !found {
    return Err("git_not_conflicted".into());
  }

  let both_missing = ours.is_none() && theirs.is_none();
  let (bytes, remove) = match choice {
    // A side that does not exist means the resolution is that the file is not there. Writing
    // an empty file instead would turn "they deleted it" into "they emptied it".
    "ours" => (ours.clone(), ours.is_none()),
    "theirs" => (theirs.clone(), theirs.is_none()),
    "markers" => (
      if both_missing {
        None
      } else {
        Some(markers(ours.as_deref(), theirs.as_deref()))
      },
      both_missing,
    ),
    _ => return Err("git_resolve_unknown".into()),
  };
  if remove {
    // Both sides deleted the file, or the chosen side did: the resolution is the file not
    // existing.
    match fs::remove_file(&abs) {
      Ok(()) => {}
      Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
      Err(e) => return Err(format!("git_resolve:{e}")),
    }
    index
      .remove_path(Path::new(&rel_text))
      .map_err(|e| fail("resolve", e))?;
  } else {
    fs::write(&abs, bytes.unwrap_or_default()).map_err(|e| format!("git_resolve:{e}"))?;
    // add_path also drops the conflict stages for this path (libgit2 records the old stages in
    // its resolve-undo section), so there is no second index edit to forget.
    index
      .add_path(Path::new(&rel_text))
      .map_err(|e| fail("resolve", e))?;
  }
  index.write().map_err(|e| fail("resolve", e))?;
  Ok(())
}

fn read_entry(
  repo: &Repository,
  entry: Option<&git2::IndexEntry>,
) -> Result<Option<Vec<u8>>, String> {
  let Some(entry) = entry else {
    return Ok(None);
  };
  let blob = repo.find_blob(entry.id).map_err(|e| fail("blob", e))?;
  Ok(Some(blob.content().to_vec()))
}

fn markers(ours: Option<&[u8]>, theirs: Option<&[u8]>) -> Vec<u8> {
  match (ours, theirs) {
    (Some(ours), Some(theirs)) => {
      let mut out = Vec::new();
      out.extend_from_slice(b"<<<<<<< HEAD\n");
      out.extend_from_slice(ours);
      if !ours.ends_with(b"\n") {
        out.push(b'\n');
      }
      out.extend_from_slice(b"=======\n");
      out.extend_from_slice(theirs);
      if !theirs.ends_with(b"\n") {
        out.push(b'\n');
      }
      out.extend_from_slice(b">>>>>>> MERGE_HEAD\n");
      out
    }
    (Some(one), None) | (None, Some(one)) => one.to_vec(),
    (None, None) => Vec::new(),
  }
}

#[tauri::command(async)]
pub fn git_merge_abort(root: String, locks: State<'_, GitLocks>) -> Result<(), String> {
  merge_abort(&root, &locks)
}

pub(crate) fn merge_abort(root: &str, locks: &GitLocks) -> Result<(), String> {
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  let repo = &opened.repo;
  if repo.state() != git2::RepositoryState::Merge {
    return Err("git_no_merge".into());
  }
  let head = repo
    .head()
    .and_then(|head| head.peel_to_commit())
    .map_err(|e| fail("head", e))?;
  repo.cleanup_state().map_err(|e| fail("merge", e))?;
  repo
    .reset(head.as_object(), ResetType::Hard, None)
    .map_err(|e| fail("merge", e))?;
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::time::{SystemTime, UNIX_EPOCH};

  /// A directory unique to this test run, so the two tests below cannot meet in the temp folder.
  fn scratch(tag: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .map(|d| d.as_nanos())
      .unwrap_or(0);
    std::env::temp_dir().join(format!("wrolp-{tag}-{}-{nanos}", std::process::id()))
  }

  /// A clone that fails leaves no folder behind, so the retry is about the server again rather
  /// than about a folder nobody finished.
  #[test]
  fn a_failed_clone_leaves_no_folder_behind() {
    let base = scratch("clone-fail");
    fs::create_dir_all(&base).expect("parent");
    let plain = base.join("plain.txt");
    fs::write(&plain, b"not a repository").expect("file");
    let sink: Sink = Arc::new(|_| {});
    let error = clone_core(
      &plain.to_string_lossy(),
      &base.to_string_lossy(),
      "copy",
      &AuthStore::default(),
      Arc::new(AtomicBool::new(false)),
      sink,
    )
    .unwrap_err();
    assert!(!base.join("copy").exists(), "{error}");
    let _ = fs::remove_dir_all(&base);
  }

  /// The transport speaks the OS language; the dialog speaks the app's. A timeout and a
  /// connection failure are the two the reader can act on, so they get our own sentence
  /// instead of a Chinese system string inside an English dialog.
  #[test]
  fn a_transport_failure_is_explained_in_the_apps_language() {
    let cancel = AtomicBool::new(false);
    let timeout = git2::Error::new(
      ErrorCode::GenericError,
      git2::ErrorClass::Net,
      "failed to receive response: 操作超时",
    );
    assert_eq!(remote_fail("clone", timeout, &cancel), "git_timeout");
    let connection = git2::Error::new(
      ErrorCode::GenericError,
      git2::ErrorClass::Net,
      "failed to connect: 由于目标计算机积极拒绝，无法连接。",
    );
    assert_eq!(remote_fail("clone", connection, &cancel), "git_connection");
    // Anything else keeps the server's own answer as the detail.
    let other = git2::Error::new(
      ErrorCode::GenericError,
      git2::ErrorClass::Http,
      "request failed with status code: 404",
    );
    assert_eq!(
      remote_fail("fetch", other, &cancel),
      "git_fetch:request failed with status code: 404"
    );
  }

  /// Temporary folders from the build that renamed a clone into place are swept away with the
  /// next clone, and nothing else in the parent is touched.
  #[test]
  fn leftover_clone_folders_are_swept_away() {
    let base = scratch("clone-sweep");
    fs::create_dir_all(base.join(".copy.clone-1-2")).expect("leftover");
    fs::create_dir_all(base.join("keep")).expect("other");
    sweep_clone_leftovers(&base, "copy");
    assert!(!base.join(".copy.clone-1-2").exists());
    assert!(base.join("keep").exists());
    let _ = fs::remove_dir_all(&base);
  }

  /// An HTTPS certificate the system refused is reported in the same structured shape as an SSH
  /// host key, so the panel has one dialog to open — but only when the failure really was the
  /// certificate. A valid certificate seen on a connection that failed later must not prompt.
  #[test]
  fn a_refused_certificate_is_kept_for_the_caller() {
    let slot: CertNote = Arc::new(Mutex::new(Some(CertRefusal {
      host: "example.com".into(),
      fingerprint: "abcd".into(),
      changed: false,
    })));
    let refused = git2::Error::new(
      ErrorCode::Certificate,
      git2::ErrorClass::Http,
      "user cancelled certificate check",
    );
    assert_eq!(
      cert_note(&slot, &refused).as_deref(),
      Some("git_cert_untrusted:example.com|abcd")
    );
    let other = git2::Error::new(ErrorCode::GenericError, git2::ErrorClass::Http, "404");
    assert_eq!(cert_note(&slot, &other), None);

    let changed: CertNote = Arc::new(Mutex::new(Some(CertRefusal {
      host: "example.com".into(),
      fingerprint: "abcd".into(),
      changed: true,
    })));
    assert_eq!(
      cert_note(&changed, &refused).as_deref(),
      Some("git_cert_changed:example.com|abcd")
    );
  }

  #[test]
  fn a_fingerprint_is_sha256_of_the_der() {
    assert_eq!(
      cert_fingerprint(b"hello"),
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    );
  }

  /// The slot exists because libgit2 overwrites the callback's error text with its own
  /// "invalid or unknown remote ssh hostkey"; what the callback recorded has to survive for the
  /// panel to learn which host and fingerprint to ask about.
  #[test]
  fn a_refused_host_key_is_kept_for_the_caller() {
    let slot: HostKeyNote = Arc::new(Mutex::new(None));
    assert_eq!(hostkey_note(&slot), None);

    let refused = refuse(&slot, "git_host_untrusted:github.com|abcd".into());
    assert!(refused.is_err());
    if let Err(error) = refused {
      assert_eq!(error.message(), "git_host_untrusted:github.com|abcd");
    }
    assert_eq!(
      hostkey_note(&slot).as_deref(),
      Some("git_host_untrusted:github.com|abcd")
    );
  }

  #[test]
  fn urls_are_shown_without_credentials() {
    assert_eq!(
      display_url("https://user:token@github.com/a/b.git"),
      "https://github.com/a/b.git"
    );
    assert_eq!(display_url("git@github.com:a/b.git"), "github.com:a/b.git");
  }

  #[test]
  fn only_remote_urls_get_a_socket_preflight() {
    assert_eq!(
      socket_target("https://github.com/a/b.git"),
      Some(("github.com".into(), 443))
    );
    assert_eq!(
      socket_target("https://host:8443/a"),
      Some(("host".into(), 8443))
    );
    assert_eq!(socket_target("ssh://git@host/a"), Some(("host".into(), 22)));
    assert_eq!(
      socket_target("git@host:owner/repo.git"),
      Some(("host".into(), 22))
    );
    assert_eq!(
      socket_target("https://[::1]:8443/x"),
      Some(("::1".into(), 8443))
    );
    assert_eq!(socket_address("::1", 443), "[::1]:443");
    assert_eq!(socket_address("github.com", 22), "github.com:22");
    assert_eq!(socket_target("D:/wrolp/remote.git"), None);
    assert_eq!(socket_target(r"D:\wrolp\remote.git"), None);
    assert_eq!(socket_target("/srv/remote.git"), None);
    assert_eq!(socket_target("file:///tmp/remote.git"), None);
  }

  #[test]
  fn markers_hold_both_sides() {
    let text = String::from_utf8(markers(Some(b"one\n"), Some(b"two\n"))).unwrap();
    assert_eq!(
      text,
      "<<<<<<< HEAD\none\n=======\ntwo\n>>>>>>> MERGE_HEAD\n"
    );
    assert_eq!(markers(Some(b"one"), None), b"one");
  }

  /// A push is the branch alone unless tags were asked for; force is the `+` the remote
  /// understands, applied to whatever that push sends.
  #[test]
  fn push_refspecs_follow_the_requested_shape() {
    assert_eq!(
      push_refspecs("main", "main", false, false),
      vec!["refs/heads/main:refs/heads/main"]
    );
    assert_eq!(
      push_refspecs("main", "trunk", true, false),
      vec![
        "refs/heads/main:refs/heads/trunk",
        "refs/tags/*:refs/tags/*"
      ]
    );
    assert_eq!(
      push_refspecs("main", "main", false, true),
      vec!["+refs/heads/main:refs/heads/main"]
    );
    assert_eq!(
      push_refspecs("main", "main", true, true),
      vec![
        "+refs/heads/main:refs/heads/main",
        "+refs/tags/*:refs/tags/*"
      ]
    );
  }
}
