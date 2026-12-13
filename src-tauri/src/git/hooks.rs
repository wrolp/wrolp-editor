//! Git hooks: whether a repository has any, and how to let them run.
//!
//! libgit2 does not execute hooks. A repository with a `pre-commit`, `commit-msg` or
//! `prepare-commit-msg` hook therefore needs the real `git` binary for a commit — otherwise the
//! hook silently does not run and, for example, formatting or message checks are skipped
//! without anybody noticing. This module answers "does this repository have hooks?" and runs
//! the one command that has to go through `git`, keeping the rest of the app on libgit2.
//!
//! The hooks are the user's own code: running them is the whole point, not a sandbox escape.

use git2::Repository;
use serde::Serialize;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use super::auth::{host_of, AuthStore};
use super::remote::{GitProgress, Sink};

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HooksInfo {
  /// At least one hook file is present, so a commit has to go through `git`.
  pub enabled: bool,
  /// Where the hooks are read from, for the panel to show.
  pub dir: Option<String>,
  /// The hook names found, sorted; `.sample` files are not hooks.
  pub names: Vec<String>,
}

/// The directory git would read hooks from.
///
/// `core.hooksPath` wins when set. A relative value is relative to the working tree, because
/// that is the directory git runs hooks in; a bare repository has no working tree, so its
/// git directory is the base instead.
///
/// Without `core.hooksPath`, hooks live in the **common** directory, not `repo.path()`: in a
/// linked worktree `path()` is `.git/worktrees/<name>/`, which has no `hooks/`, so opening the
/// worktree found none and pushed straight through libgit2 — the hook never ran. `git rev-parse
/// --git-path hooks` resolves to the same common directory this does.
pub(crate) fn hooks_dir(repo: &Repository) -> PathBuf {
  let configured = repo
    .config()
    .ok()
    .and_then(|config| config.get_path("core.hooksPath").ok());
  match configured {
    Some(path) if path.is_absolute() => path,
    Some(path) => repo
      .workdir()
      .unwrap_or_else(|| repo.path())
      .join(path),
    None => repo.commondir().join("hooks"),
  }
}

/// Every file in the hooks directory that is not one of git's `.sample` templates.
pub(crate) fn list(repo: &Repository) -> HooksInfo {
  let dir = hooks_dir(repo);
  let mut names: Vec<String> = std::fs::read_dir(&dir)
    .map(|entries| {
      entries
        .flatten()
        .filter(|entry| entry.path().is_file())
        .filter_map(|entry| entry.file_name().into_string().ok())
        // `pre-commit.sample` is the template git ships; it is not a hook.
        .filter(|name| !name.ends_with(".sample"))
        .collect()
    })
    .unwrap_or_default();
  names.sort();
  HooksInfo {
    enabled: !names.is_empty(),
    dir: Some(dir.to_string_lossy().into_owned()),
    names,
  }
}

pub(crate) fn has_hooks(repo: &Repository) -> bool {
  list(repo).enabled
}

/// Whether one specific hook exists, which is what decides where an operation runs.
pub(crate) fn has_named(repo: &Repository, name: &str) -> bool {
  list(repo).names.iter().any(|hook| hook == name)
}

/// Run a hook after an operation that libgit2 still performs (`post-checkout`, `post-merge`).
///
/// `git hook run` is git's own way to invoke one hook; it exists since 2.36. A failure is
/// swallowed on purpose: the checkout or merge has already happened, and a hook that refuses or
/// an older git without the subcommand must not turn a finished operation into an error.
pub(crate) fn run(workdir: &Path, name: &str, args: &[&str]) {
  let mut command = crate::hidden_command("git");
  command
    .current_dir(workdir)
    .arg("hook")
    .arg("run")
    .arg(name);
  if !args.is_empty() {
    command.arg("--");
    for arg in args {
      command.arg(arg);
    }
  }
  command
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .env("GIT_TERMINAL_PROMPT", "0");
  if let Ok(mut child) = command.spawn() {
    let _ = child.wait();
  }
}

/// Run a named hook for a repository path, for callers that only hold the folder.
pub(crate) fn run_in_root(root: &str, name: &str, args: &[&str]) {
  if let Ok(opened) = super::discover(root) {
    run(&opened.workdir, name, args);
  }
}

/// One-time askpass helper for an HTTPS push: git asks it for the username or the password,
/// and it answers from the environment. The secret never appears in an argument list.
struct Askpass {
  path: PathBuf,
}

impl Drop for Askpass {
  fn drop(&mut self) {
    let _ = std::fs::remove_file(&self.path);
  }
}

/// The helper plus the environment it reads, when the app holds a credential for this URL.
fn askpass_for(url: &str, auth: &AuthStore) -> Option<(Askpass, Vec<(String, String)>)> {
  if !url.starts_with("http://") && !url.starts_with("https://") {
    return None;
  }
  let host = host_of(url)?;
  let credential = auth.https.get(&host)?;
  let secret = auth.https_secret(&host)?;
  if secret.is_empty() {
    return None;
  }
  // The helper is a program git executes directly, so it has to be native to the platform:
  // a .cmd on Windows, a small sh script elsewhere.
  #[cfg(windows)]
  let path = {
    let path = std::env::temp_dir().join(format!("wrolp-askpass-{}.cmd", std::process::id()));
    // `%~1` is the prompt git passes ("Username for 'https://…':"); anything else is the secret.
    let script = "@echo off\r\n\
set \"WROLP_GIT_PROMPT=%~1\"\r\n\
powershell -NoProfile -ExecutionPolicy Bypass -Command \"if($env:WROLP_GIT_PROMPT -match 'sername'){[Console]::Out.Write($env:WROLP_GIT_USER)}else{[Console]::Out.Write($env:WROLP_GIT_PASS)}\"\r\n";
    std::fs::write(&path, script).ok()?;
    path
  };
  #[cfg(not(windows))]
  let path = {
    use std::os::unix::fs::PermissionsExt;
    let path = std::env::temp_dir().join(format!("wrolp-askpass-{}.sh", std::process::id()));
    let script = "#!/bin/sh\ncase \"$1\" in *sername*) printf %s \"$WROLP_GIT_USER\" ;; *) printf %s \"$WROLP_GIT_PASS\" ;; esac\n";
    std::fs::write(&path, script).ok()?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).ok()?;
    path
  };
  Some((
    Askpass { path: path.clone() },
    vec![
      ("GIT_ASKPASS".into(), path.to_string_lossy().into_owned()),
      ("WROLP_GIT_USER".into(), credential.username.clone()),
      ("WROLP_GIT_PASS".into(), secret),
    ],
  ))
}

/// Push through the system `git`, so `pre-push` runs and can refuse the push.
///
/// The app's credentials live in its own credential store, which git does not read, so when a
/// stored credential exists it is handed to git through a temporary askpass helper (HTTPS) or
/// an `ssh -i` command (SSH). Without one, git falls back to its own configuration.
pub(crate) fn push(
  workdir: &Path,
  remote: &str,
  refspecs: &[String],
  url: &str,
  auth: &AuthStore,
  cancel: &AtomicBool,
  sink: &Sink,
) -> Result<(), String> {
  let mut command = crate::hidden_command("git");
  command
    .current_dir(workdir)
    .arg("push")
    .arg(remote)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .env("GIT_TERMINAL_PROMPT", "0");
  for refspec in refspecs {
    command.arg(refspec);
  }

  let askpass = askpass_for(url, auth);
  if let Some((helper, env)) = &askpass {
    let _ = helper;
    for (key, value) in env {
      command.env(key, value);
    }
  }
  // SSH: the key the app already trusts; BatchMode keeps a passphrase prompt from hanging.
  if !url.starts_with("http") {
    if let Some(host) = host_of(url) {
      if let Some(credential) = auth.ssh.get(&host) {
        if !credential.key_path.is_empty() {
          // The saved key is the answer: `IdentitiesOnly` stops ssh from offering the agent's
          // keys first, which a server that counts failures would refuse outright.
          command.env(
            "GIT_SSH_COMMAND",
            format!(
              "ssh -i \"{}\" -o IdentitiesOnly=yes -o BatchMode=yes",
              credential.key_path
            ),
          );
        }
      }
    }
  }

  sink(GitProgress {
    phase: "starting".into(),
    ..GitProgress::default()
  });
  let mut child = command.spawn().map_err(|error| {
    if error.kind() == std::io::ErrorKind::NotFound {
      "git_hooks_no_git".to_string()
    } else {
      format!("git_hooks:{}", error)
    }
  })?;
  // Poll so a cancel in the panel stops the upload; a hook cannot be interrupted, but the
  // transfer itself can.
  loop {
    if cancel.load(Ordering::Relaxed) {
      let _ = child.kill();
      let _ = child.wait();
      return Err("git_canceled".into());
    }
    match child.try_wait() {
      Ok(Some(_)) => break,
      Ok(None) => std::thread::sleep(Duration::from_millis(60)),
      Err(error) => return Err(format!("git_hooks:{}", error)),
    }
  }
  let output = child
    .wait_with_output()
    .map_err(|error| format!("git_hooks:{}", error))?;
  drop(askpass);
  if output.status.success() {
    sink(GitProgress {
      phase: "done".into(),
      percent: 100,
      ..GitProgress::default()
    });
    return Ok(());
  }
  let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
  // The panel's own dialogs key off these codes; git's wording is the only signal available.
  if stderr.contains("Authentication failed")
    || stderr.contains("could not read Username")
    || stderr.contains("Permission denied")
  {
    return Err("git_auth_required".into());
  }
  if stderr.contains("Host key verification failed") {
    return Err("git_host_untrusted".into());
  }
  // The hook's words can land on either stream — git reports a hook's stdout and stderr both —
  // so the two are joined rather than one winning and the other vanishing.
  let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
  let mut detail = String::new();
  for chunk in [&stdout, &stderr] {
    if !chunk.is_empty() {
      if !detail.is_empty() {
        detail.push('\n');
      }
      detail.push_str(chunk);
    }
  }
  Err(format!("git_hooks:{}", detail))
}

/// Commit through the system `git`, so its hooks run.
///
/// The message goes over stdin (`-F -`) rather than the command line: a long message is not an
/// argument-length question, and the shell never sees it. `--cleanup=whitespace` trims the way
/// the panel's own commit box does while keeping lines that start with `#`.
pub(crate) fn commit(workdir: &Path, message: &str, amend: bool) -> Result<(), String> {
  let mut command = crate::hidden_command("git");
  command
    .current_dir(workdir)
    .arg("commit")
    .arg("--cleanup=whitespace")
    .arg("-F")
    .arg("-");
  if amend {
    command.arg("--amend");
  }
  command
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    // A hook must never wait on a terminal prompt the app cannot show.
    .env("GIT_TERMINAL_PROMPT", "0");

  let mut child = command.spawn().map_err(|error| {
    if error.kind() == std::io::ErrorKind::NotFound {
      "git_hooks_no_git".to_string()
    } else {
      format!("git_hooks:{}", error)
    }
  })?;
  if let Some(stdin) = child.stdin.as_mut() {
    stdin
      .write_all(message.as_bytes())
      .map_err(|error| format!("git_hooks:{}", error))?;
  }
  let output = child
    .wait_with_output()
    .map_err(|error| format!("git_hooks:{}", error))?;
  if output.status.success() {
    return Ok(());
  }
  // A failing hook writes the reason it refused — on stdout or stderr, depending on the hook —
  // so both are joined and passed through whole instead of one stream winning and the other
  // being dropped.
  let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
  let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
  let mut detail = String::new();
  for chunk in [&stdout, &stderr] {
    if !chunk.is_empty() {
      if !detail.is_empty() {
        detail.push('\n');
      }
      detail.push_str(chunk);
    }
  }
  Err(format!("git_hooks:{detail}"))
}

#[tauri::command]
pub async fn git_hooks(root: String) -> Result<HooksInfo, String> {
  super::blocking("hooks", move || {
    let opened = super::discover(&root)?;
    Ok(list(&opened.repo))
  })
  .await
}
