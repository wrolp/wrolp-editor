//! Repository-level tests against real temporary work trees.
//!
//! No mocks: the behaviours worth pinning here — what `git status` reports after an edit, what
//! discard puts back, which branch a checkout lands on — are all libgit2's answers, and a fake
//! would only test the fake. Remotes are exercised in the transport tests where they appear.

use super::auth::{ssh_keys_in, AuthStore};
use super::branch::{branches_of, create_branch, delete_branch, switch_branch};
use super::diff::{commit_patch_of, diff_of, file_at_of, promisor_remote};
use super::history::{commit_files, commit_stats, head_commit, log_page, log_page_filtered};
use super::hooks::list as hooks_list;
use super::index::{amend_commit, commit, discard, stage, unstage};
use super::local::{
  assume_unchanged, local_add_ignore, local_ignore, local_state, local_unignore, local_view,
  repo_ignore,
};
use super::remote::{
  clone_core, conflict_sides_of, delete_resolution, fetch_core, merge_abort, pull_core, push_core,
  remote_name, remove_remote, rename_remote, resolve_conflict, save_remote, set_default_remote,
  write_resolution, Sink,
};
use super::refs::{checkout_commit, create_tag, delete_tag, reset_to};
use super::repos::scan_repos;
use super::status::{status_of, summary_of};
use super::{discover, rel_of, GitLocks};
use git2::build::CheckoutBuilder;
use git2::{IndexAddOption, Repository};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use crate::encoding;

struct Fixture {
  dir: PathBuf,
}

impl Drop for Fixture {
  fn drop(&mut self) {
    let _ = fs::remove_dir_all(&self.dir);
  }
}

fn fixture(name: &str) -> Fixture {
  let dir = std::env::temp_dir().join(format!("wrolp-git-{}-{}", std::process::id(), name));
  let _ = fs::remove_dir_all(&dir);
  fs::create_dir_all(&dir).unwrap();
  Fixture { dir }
}

fn init(fixture: &Fixture) -> Repository {
  let repo = Repository::init(&fixture.dir).unwrap();
  let mut config = repo.config().unwrap();
  config.set_str("user.name", "Test").unwrap();
  config.set_str("user.email", "test@example.com").unwrap();
  // The machine's global `core.autocrlf` must not decide what these byte-level tests see.
  config.set_bool("core.autocrlf", false).unwrap();
  drop(config);
  repo
}

fn root(fixture: &Fixture) -> String {
  fixture.dir.to_string_lossy().into_owned()
}

fn write(fixture: &Fixture, name: &str, text: &str) -> String {
  let path = fixture.dir.join(name);
  if let Some(parent) = path.parent() {
    fs::create_dir_all(parent).unwrap();
  }
  fs::write(&path, text).unwrap();
  path.to_string_lossy().into_owned()
}

fn locks() -> GitLocks {
  GitLocks::default()
}

#[test]
fn unborn_repository_reports_no_branch_commits_or_changes() {
  let fixture = fixture("unborn");
  let _repo = init(&fixture);

  let status = status_of(&root(&fixture)).unwrap();
  assert!(status.repo.head.unborn);
  assert!(status.repo.head.branch.is_some());
  assert!(status.files.is_empty());
  assert!(log_page(&root(&fixture), None, None, false)
    .unwrap()
    .is_empty());
  assert!(status.repo.state == "clean");
}

#[test]
fn stage_commit_and_log_a_new_file() {
  let fixture = fixture("first-commit");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");

  stage(&root(&fixture), &[file], &locks()).unwrap();
  let status = status_of(&root(&fixture)).unwrap();
  assert_eq!(status.staged, 1);
  assert_eq!(status.files[0].index.as_deref(), Some("A"));

  let result = commit(&root(&fixture), "first", None, &locks()).unwrap();
  assert_eq!(result.summary, "first");
  assert_eq!(result.short.len(), 8);

  let status = status_of(&root(&fixture)).unwrap();
  assert!(!status.repo.head.unborn);
  assert!(status.files.is_empty());

  let log = log_page(&root(&fixture), None, None, false).unwrap();
  assert_eq!(log.len(), 1);
  assert_eq!(log[0].summary, "first");
  assert_eq!(log[0].author, "Test");
  let files = commit_files(&root(&fixture), &result.oid).unwrap();
  assert_eq!(files.len(), 1);
  assert_eq!(files[0].path, "a.txt");
  assert_eq!(files[0].status, "A");
  // The one line the file holds is what `--stat` would show as added.
  assert_eq!((files[0].added, files[0].deleted), (1, 0));
}

#[test]
fn a_committed_rename_lists_once_as_renamed() {
  let fixture = fixture("committed-rename");
  let _repo = init(&fixture);
  let old = write(&fixture, "a.txt", "one\ntwo\nthree\n");
  stage(&root(&fixture), &[old.clone()], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();

  let renamed = fixture.dir.join("b.txt");
  fs::rename(&old, &renamed).unwrap();
  let renamed = renamed.to_string_lossy().into_owned();
  stage(&root(&fixture), &[renamed], &locks()).unwrap();
  let result = commit(&root(&fixture), "move it", None, &locks()).unwrap();

  // The changed-file list and the history column describe the same single rename.
  let files = commit_files(&root(&fixture), &result.oid).unwrap();
  assert_eq!(files.len(), 1);
  assert_eq!(files[0].status, "R");
  assert_eq!(files[0].path, "b.txt");
  assert_eq!(files[0].old_path.as_deref(), Some("a.txt"));
  let stats = commit_stats(&root(&fixture), &[result.oid.clone()]).unwrap();
  assert_eq!(
    (stats[0].added, stats[0].deleted, stats[0].renamed),
    (0, 0, 1)
  );
}

/// A repository with a hook is committed through the system `git`, because libgit2 would skip
/// the hook silently. The marker file is the proof: only the hook writes it.
#[test]
fn a_hook_makes_the_commit_go_through_git() {
  let fixture = fixture("commit-hooks");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[file], &locks()).unwrap();

  let hooks = fixture.dir.join(".git").join("hooks");
  fs::create_dir_all(&hooks).unwrap();
  // Hooks run with the working tree as their directory, so a relative marker path works on
  // every platform; the shebang is what Windows' sh needs.
  fs::write(
    hooks.join("pre-commit"),
    "#!/bin/sh\necho ran > hook-ran.txt\n",
  )
  .unwrap();

  assert!(hooks_list(&discover(&root(&fixture)).unwrap().repo).enabled);
  let result = commit(&root(&fixture), "with hook", None, &locks()).unwrap();

  assert!(
    fixture.dir.join("hook-ran.txt").exists(),
    "the pre-commit hook must have run"
  );
  assert_eq!(result.summary, "with hook");
  assert_eq!(result.short.len(), 8);
}

/// The default keys are tried in ssh's order, and only the ones that exist are offered.
#[test]
fn default_ssh_keys_follow_ssh_order() {
  let fixture = fixture("ssh-keys");
  let ssh = fixture.dir.join(".ssh");
  fs::create_dir_all(&ssh).unwrap();
  fs::write(ssh.join("id_rsa"), "key").unwrap();
  fs::write(ssh.join("id_ed25519"), "key").unwrap();

  let names: Vec<String> = ssh_keys_in(&fixture.dir)
    .iter()
    .map(|path| path.file_name().unwrap().to_string_lossy().into_owned())
    .collect();
  assert_eq!(names, vec!["id_ed25519", "id_rsa"]);
}

/// A branch switch is still libgit2's work, but git's `post-checkout` must hear about it.
#[test]
fn a_checkout_runs_the_post_checkout_hook() {
  let fixture = fixture("post-checkout-hook");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[file], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();
  create_branch(&root(&fixture), "dev", false, None, &locks()).unwrap();

  let hooks = fixture.dir.join(".git").join("hooks");
  fs::create_dir_all(&hooks).unwrap();
  fs::write(
    hooks.join("post-checkout"),
    "#!/bin/sh\necho ran > checkout-ran.txt\n",
  )
  .unwrap();

  switch_branch(&root(&fixture), "dev", &locks()).unwrap();
  assert!(
    fixture.dir.join("checkout-ran.txt").exists(),
    "the post-checkout hook must have run"
  );
}

/// A push with a `pre-push` hook goes through git: the marker it writes is the proof, and the
/// remote receives the branch afterwards.
#[test]
fn a_pre_push_hook_runs_the_push_through_git() {
  let fixture = fixture("pre-push-hook");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[file], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();
  let branch = status_of(&root(&fixture))
    .unwrap()
    .repo
    .head
    .branch
    .unwrap();

  let remote_dir = fixture.dir.join("remote.git");
  Repository::init_bare(&remote_dir).unwrap();
  save_remote(
    &root(&fixture),
    "origin",
    &remote_dir.to_string_lossy(),
    &locks(),
  )
  .unwrap();

  let hooks = fixture.dir.join(".git").join("hooks");
  fs::create_dir_all(&hooks).unwrap();
  fs::write(
    hooks.join("pre-push"),
    "#!/bin/sh\necho ran > pre-push-ran.txt\n",
  )
  .unwrap();

  push_now(&root(&fixture));
  assert!(
    fixture.dir.join("pre-push-ran.txt").exists(),
    "the pre-push hook must have run"
  );
  let bare = Repository::open_bare(&remote_dir).unwrap();
  assert!(
    bare
      .find_reference(&format!("refs/heads/{branch}"))
      .is_ok(),
    "the branch must have reached the remote"
  );
}

/// The hook's exit status is the push's: a refusing hook must leave the remote untouched.
#[test]
fn a_failing_pre_push_hook_stops_the_push() {
  let fixture = fixture("pre-push-refuse");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[file], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();
  let branch = status_of(&root(&fixture))
    .unwrap()
    .repo
    .head
    .branch
    .unwrap();

  let remote_dir = fixture.dir.join("remote.git");
  Repository::init_bare(&remote_dir).unwrap();
  save_remote(
    &root(&fixture),
    "origin",
    &remote_dir.to_string_lossy(),
    &locks(),
  )
  .unwrap();

  let hooks = fixture.dir.join(".git").join("hooks");
  fs::create_dir_all(&hooks).unwrap();
  // stdout, not stderr: git reports a hook's stdout too, and the caller must not drop it.
  fs::write(
    hooks.join("pre-push"),
    "#!/bin/sh\necho no pushing today\nexit 1\n",
  )
  .unwrap();

  let (sink, _phases) = quiet();
  let result = push_core(
    &root(&fixture),
    None,
    false,
    false,
    &AuthStore::default(),
    &locks(),
    not_canceled(),
    sink,
  );
  let error = result.err().expect("the hook's refusal must reach the caller");
  // The hook's own words are what the toast shows; losing them leaves "push failed" with no
  // explanation. Several lines are expected and must survive whole.
  assert!(
    error.contains("no pushing today"),
    "the hook's message must be part of the error: {error}"
  );
  let bare = Repository::open_bare(&remote_dir).unwrap();
  assert!(
    bare
      .find_reference(&format!("refs/heads/{branch}"))
      .is_err(),
    "nothing may be pushed when the hook refuses"
  );
}

/// `soft` moves HEAD and leaves the files; `hard` also rewrites the working tree, so a commit
/// dropped by the reset stops existing on disk.
#[test]
fn reset_moves_head_and_hard_discards() {
  let fixture = fixture("reset");
  let _repo = init(&fixture);
  let a = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[a], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();
  let first = head_commit(&root(&fixture)).unwrap().expect("head commit").oid;
  let b = write(&fixture, "b.txt", "two\n");
  stage(&root(&fixture), &[b], &locks()).unwrap();
  commit(&root(&fixture), "second", None, &locks()).unwrap();
  let second = head_commit(&root(&fixture)).unwrap().expect("head commit").oid;

  // `hard` from a clean tree discards the dropped commit's file.
  reset_to(&root(&fixture), &first, "hard", &locks()).unwrap();
  assert_eq!(
    head_commit(&root(&fixture)).unwrap().expect("head commit").oid,
    first
  );
  assert!(!fixture.dir.join("b.txt").exists(), "hard discards b.txt");

  // `soft` only moves HEAD: build one more commit, then pull the branch back to it.
  let c = write(&fixture, "c.txt", "three\n");
  stage(&root(&fixture), &[c], &locks()).unwrap();
  commit(&root(&fixture), "third", None, &locks()).unwrap();
  reset_to(&root(&fixture), &second, "soft", &locks()).unwrap();
  assert_eq!(
    head_commit(&root(&fixture)).unwrap().expect("head commit").oid,
    second
  );
  assert!(fixture.dir.join("c.txt").exists(), "soft keeps the files");
}

/// A tag is a name for a commit: checking that commit out is a detached HEAD, and deleting the
/// tag removes only the name.
#[test]
fn checkout_commit_detaches_and_delete_tag_removes() {
  let fixture = fixture("refs-ops");
  let _repo = init(&fixture);
  let a = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[a], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();
  let first = head_commit(&root(&fixture)).unwrap().expect("head commit").oid;
  let b = write(&fixture, "b.txt", "two\n");
  stage(&root(&fixture), &[b], &locks()).unwrap();
  commit(&root(&fixture), "second", None, &locks()).unwrap();
  let second = head_commit(&root(&fixture)).unwrap().expect("head commit").oid;

  let repo = Repository::open(&root(&fixture)).unwrap();
  let target = git2::Oid::from_str(&first).unwrap();
  let object = repo.find_object(target, None).unwrap();
  repo.tag_lightweight("v1", &object, false).unwrap();

  checkout_commit(&root(&fixture), &first, &locks()).unwrap();
  assert!(repo.head_detached().unwrap(), "checking out a tag detaches HEAD");
  assert_eq!(
    head_commit(&root(&fixture)).unwrap().expect("head commit").oid,
    first
  );

  checkout_commit(&root(&fixture), &second, &locks()).unwrap();
  delete_tag(&root(&fixture), "v1", &locks()).unwrap();
  assert!(Repository::open(&root(&fixture))
    .unwrap()
    .find_reference("refs/tags/v1")
    .is_err());
}

/// A tag with no message is lightweight (points straight at the commit); a message makes it an
/// annotated tag, which is a first-class object of its own.
#[test]
fn create_tag_makes_a_lightweight_or_annotated_ref() {
  let fixture = fixture("create-tag");
  let _repo = init(&fixture);
  let a = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[a], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();

  create_tag(&root(&fixture), "v1", None, None, &locks()).unwrap();
  create_tag(&root(&fixture), "v2", Some("release"), None, &locks()).unwrap();

  let repo = Repository::open(&root(&fixture)).unwrap();
  let v1 = repo.find_reference("refs/tags/v1").unwrap();
  let v2 = repo.find_reference("refs/tags/v2").unwrap();
  // A lightweight tag points straight at the commit, so peeling it to a tag object fails;
  // an annotated tag peels to the tag object it was written as.
  assert!(v1.peel_to_tag().is_err(), "v1 is lightweight");
  assert!(v2.peel_to_tag().is_ok(), "v2 is annotated");
}

/// "Create branch from this commit" must start at that commit, not at HEAD.
#[test]
fn create_branch_starts_at_the_named_commit() {
  let fixture = fixture("create-branch-at");
  let _repo = init(&fixture);
  let a = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[a], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();
  let first = head_commit(&root(&fixture)).unwrap().expect("head commit").oid;
  let b = write(&fixture, "b.txt", "two\n");
  stage(&root(&fixture), &[b], &locks()).unwrap();
  commit(&root(&fixture), "second", None, &locks()).unwrap();

  create_branch(&root(&fixture), "from-first", false, Some(&first), &locks()).unwrap();
  let repo = Repository::open(&root(&fixture)).unwrap();
  let tip = repo
    .find_branch("from-first", git2::BranchType::Local)
    .unwrap()
    .get()
    .target()
    .unwrap();
  assert_eq!(tip.to_string(), first, "the branch must start at the named commit");
}

/// A linked worktree keeps no hooks of its own: they live in the common directory, which is
/// why opening the worktree used to find none and push straight past the hook.
#[test]
fn a_linked_worktree_reads_the_common_hooks_directory() {
  let fixture = fixture("worktree-hooks");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[file], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();

  let hooks = fixture.dir.join(".git").join("hooks");
  fs::create_dir_all(&hooks).unwrap();
  fs::write(hooks.join("pre-push"), "#!/bin/sh\nexit 0\n").unwrap();

  let worktree = fixture.dir.join("linked");
  let output = std::process::Command::new("git")
    .arg("-C")
    .arg(&fixture.dir)
    .args(["worktree", "add", "--quiet", "--detach"])
    .arg(&worktree)
    .output()
    .unwrap();
  assert!(
    output.status.success(),
    "git worktree add failed: {}",
    String::from_utf8_lossy(&output.stderr)
  );

  let opened = discover(&worktree.to_string_lossy().into_owned()).unwrap();
  let info = hooks_list(&opened.repo);
  assert!(info.enabled, "the worktree must see the repository's hooks");
  assert!(info.names.iter().any(|name| name == "pre-push"));
}

#[test]
fn empty_message_and_nothing_staged_are_refused() {
  let fixture = fixture("empty");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  assert_eq!(
    commit(&root(&fixture), "  ", None, &locks()).unwrap_err(),
    "git_empty_message"
  );
  assert_eq!(
    commit(&root(&fixture), "first", None, &locks()).unwrap_err(),
    "git_nothing_staged"
  );
  stage(&root(&fixture), &[file], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();
  assert_eq!(
    commit(&root(&fixture), "again", None, &locks()).unwrap_err(),
    "git_nothing_staged"
  );
}

#[test]
fn a_file_reads_as_the_commit_holds_it() {
  let fixture = fixture("file-at-commit");
  let _repo = init(&fixture);
  let file = write(&fixture, "docs/a.md", "first\n");
  stage(&root(&fixture), &[file.clone()], &locks()).unwrap();
  let first = commit(&root(&fixture), "first", None, &locks()).unwrap();

  // The working tree moves on; the commit's version must not.
  write(&fixture, "docs/a.md", "second\n");
  stage(&root(&fixture), &[file.clone()], &locks()).unwrap();
  commit(&root(&fixture), "second", None, &locks()).unwrap();

  let old = file_at_of(&root(&fixture), &file, &first.oid, "auto").unwrap();
  assert_eq!(old.text, "first\n");
  assert_eq!(old.name, "a.md");
  assert!(!old.missing);
  assert!(!old.binary);

  // A path a later commit added is missing from the earlier one, not an empty file.
  let later = write(&fixture, "docs/b.md", "later\n");
  stage(&root(&fixture), &[later.clone()], &locks()).unwrap();
  commit(&root(&fixture), "third", None, &locks()).unwrap();
  let absent = file_at_of(&root(&fixture), &later, &first.oid, "auto").unwrap();
  assert!(absent.missing);
  assert_eq!(absent.text, "");
}

#[test]
fn diff_and_discard_both_sides_of_an_edit() {
  let fixture = fixture("diff");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[file.clone()], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();

  write(&fixture, "a.txt", "two\n");
  let status = status_of(&root(&fixture)).unwrap();
  assert_eq!(status.files[0].workdir.as_deref(), Some("M"));

  let diff = diff_of(&root(&fixture), &file, None, "workdir", None, "auto").unwrap();
  assert_eq!(diff.left.text, "one\n");
  assert_eq!(diff.right.text, "two\n");
  assert!(!diff.binary);

  discard(&root(&fixture), &[file.clone()], &locks()).unwrap();
  assert_eq!(fs::read_to_string(PathBuf::from(&file)).unwrap(), "one\n");
  assert!(status_of(&root(&fixture)).unwrap().files.is_empty());

  // Staged text is the right-hand side of the index diff, while HEAD is the left.
  write(&fixture, "a.txt", "three\n");
  stage(&root(&fixture), &[file.clone()], &locks()).unwrap();
  let diff = diff_of(&root(&fixture), &file, None, "index", None, "auto").unwrap();
  assert_eq!(diff.left.text, "one\n");
  assert_eq!(diff.right.text, "three\n");
  unstage(&root(&fixture), &[file.clone()], &locks()).unwrap();
  let status = status_of(&root(&fixture)).unwrap();
  assert_eq!(status.staged, 0);
  assert_eq!(status.files[0].workdir.as_deref(), Some("M"));
}

#[test]
fn untracked_file_is_deleted_by_discard() {
  let fixture = fixture("untracked");
  let _repo = init(&fixture);
  let file = write(&fixture, "notes/new.txt", "scratch\n");

  let status = status_of(&root(&fixture)).unwrap();
  assert_eq!(status.untracked, 1);
  assert_eq!(status.files[0].kind, "untracked");
  assert_eq!(status.files[0].workdir.as_deref(), Some("?"));

  diff_of(&root(&fixture), &file, None, "workdir", None, "auto").unwrap();

  discard(&root(&fixture), &[file.clone()], &locks()).unwrap();
  assert!(!PathBuf::from(&file).exists());
  assert!(status_of(&root(&fixture)).unwrap().files.is_empty());
}

#[test]
fn unstage_in_an_unborn_repository_keeps_the_file() {
  let fixture = fixture("unstage-unborn");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[file.clone()], &locks()).unwrap();
  assert_eq!(status_of(&root(&fixture)).unwrap().staged, 1);

  unstage(&root(&fixture), &[file.clone()], &locks()).unwrap();
  let status = status_of(&root(&fixture)).unwrap();
  assert_eq!(status.staged, 0);
  assert_eq!(status.untracked, 1);
  assert!(PathBuf::from(&file).exists());
}

#[test]
fn log_lists_a_linear_history_newest_first() {
  let fixture = fixture("log-order");
  let repo = init(&fixture);
  for index in 1..=5 {
    write(
      &fixture,
      "a.txt",
      &format!(
        "{index}
"
      ),
    );
    commit_all(&repo, &format!("c{index}"));
  }
  let log = log_page(&root(&fixture), None, None, false).unwrap();
  let summaries: Vec<&str> = log.iter().map(|entry| entry.summary.as_str()).collect();
  assert_eq!(summaries, vec!["c5", "c4", "c3", "c2", "c1"]);
}

#[test]
fn ignored_paths_are_reported_but_not_counted_as_changes() {
  let fixture = fixture("status-ignored");
  let repo = init(&fixture);
  write(&fixture, ".gitignore", "*.log\nbuild/\n");
  write(&fixture, "kept.txt", "one\n");
  commit_all(&repo, "first");

  write(&fixture, "debug.log", "x\n");
  write(&fixture, "build/out.bin", "x\n");
  write(&fixture, "new.txt", "x\n");

  let status = status_of(&root(&fixture)).unwrap();
  // The ignored file and the ignored directory are reported for the Explorer's decoration…
  assert!(status
    .files
    .iter()
    .any(|file| file.path == "debug.log" && file.kind == "ignored"));
  assert!(status
    .files
    .iter()
    .any(|file| file.path.starts_with("build") && file.kind == "ignored"));
  // …and an ignored directory arrives as one path, not one per file inside it.
  assert!(!status
    .files
    .iter()
    .any(|file| file.path.contains("out.bin")));
  // They are not changes: the counters and the untracked file are unaffected.
  assert!(status
    .files
    .iter()
    .any(|file| file.path == "new.txt" && file.kind == "untracked"));
  assert_eq!(status.untracked, 1);
  // `changed` counts the working-tree half, and a new file has one (`?`); the two ignored paths
  // are still not part of it.
  assert_eq!(status.changed, 1);
  assert_eq!(status.staged, 0);
}

#[test]
fn paging_walks_the_same_history_once() {
  let fixture = fixture("log-pages");
  let repo = init(&fixture);
  for index in 1..=5 {
    write(&fixture, "a.txt", &format!("{index}\n"));
    commit_all(&repo, &format!("c{index}"));
  }

  let whole = log_page(&root(&fixture), None, None, false).unwrap();
  let expected = vec!["c5", "c4", "c3", "c2", "c1"];
  let summaries: Vec<&str> = whole.iter().map(|entry| entry.summary.as_str()).collect();
  assert_eq!(summaries, expected);

  // What "load all" leans on: skip counts rows already read, and the order does not depend on
  // the page boundaries. Two rows at a time must concatenate to the same list.
  let mut paged: Vec<String> = Vec::new();
  let mut skip = 0u32;
  while paged.len() < whole.len() {
    let page = log_page(&root(&fixture), Some(2), Some(skip), false).unwrap();
    if page.is_empty() {
      break;
    }
    skip += page.len() as u32;
    paged.extend(page.into_iter().map(|entry| entry.summary));
  }
  assert_eq!(paged, expected);
}

#[test]
fn every_ref_can_be_walked_and_its_tip_is_labelled() {
  let fixture = fixture("log-refs");
  let repo = init(&fixture);
  write(&fixture, "a.txt", "one\n");
  commit_all(&repo, "first");
  let base = repo.head().unwrap().shorthand().unwrap().to_string();
  let first = repo.head().unwrap().peel_to_commit().unwrap();
  let tree = first.tree().unwrap();
  let signature = repo.signature().unwrap();
  // Two branches off one commit, created without a checkout: the graph is about refs, not files.
  repo
    .commit(
      Some("refs/heads/side"),
      &signature,
      &signature,
      "side work",
      &tree,
      &[&first],
    )
    .unwrap();
  repo
    .commit(
      Some("HEAD"),
      &signature,
      &signature,
      "main work",
      &tree,
      &[&first],
    )
    .unwrap();

  // HEAD alone still shows one branch, which is what the panel has always done.
  let head_only = log_page(&root(&fixture), None, None, false).unwrap();
  assert_eq!(head_only.len(), 2);
  assert!(!head_only.iter().any(|entry| entry.summary == "side work"));

  // Every ref: the other branch is in the list, and its tip carries the name.
  let all = log_page(&root(&fixture), None, None, true).unwrap();
  assert_eq!(all.len(), 3);
  let side = all
    .iter()
    .find(|entry| entry.summary == "side work")
    .unwrap();
  assert!(side
    .refs
    .iter()
    .any(|label| label.name == "side" && label.kind == "local"));
  let tip = all
    .iter()
    .find(|entry| entry.summary == "main work")
    .unwrap();
  assert_eq!(
    tip.refs.first().map(|label| label.kind.as_str()),
    Some("head")
  );
  assert!(tip.refs.iter().any(|label| label.name == "HEAD"));
  assert!(tip
    .refs
    .iter()
    .any(|label| label.name == base && label.kind == "local"));
  assert!(side.refs.iter().all(|label| label.kind != "head"));
}

/// The management page's filtered walk: scope chooses the starting points, text matches the
/// message, the author or a hash prefix, and `skip` counts matches rather than raw commits.
#[test]
fn a_filtered_page_honours_scope_text_and_pages() {
  let fixture = fixture("log-page-filter");
  let repo = init(&fixture);
  write(&fixture, "a.txt", "one\n");
  commit_all(&repo, "first work");
  let first = repo.head().unwrap().peel_to_commit().unwrap();
  let tree = first.tree().unwrap();
  let signature = repo.signature().unwrap();
  repo
    .commit(
      Some("refs/heads/side"),
      &signature,
      &signature,
      "side work",
      &tree,
      &[&first],
    )
    .unwrap();
  let main = repo
    .commit(
      Some("HEAD"),
      &signature,
      &signature,
      "main work",
      &tree,
      &[&first],
    )
    .unwrap();
  let root = root(&fixture);

  // Every ref: three commits, all of them read, and the walk knows it reached the end.
  let all = log_page_filtered(&root, None, None, Some("all"), None, None).unwrap();
  assert_eq!(all.entries.len(), 3);
  assert_eq!(all.scanned, 3);
  assert!(all.reached_end);
  assert!(!all.scan_capped);

  // HEAD alone: the other branch's tip is not in the list.
  let head = log_page_filtered(&root, None, None, Some("head"), None, None).unwrap();
  let summaries: Vec<&str> = head
    .entries
    .iter()
    .map(|entry| entry.summary.as_str())
    .collect();
  assert_eq!(summaries, vec!["main work", "first work"]);

  // A named branch is its own history, including the shared ancestor.
  let side = log_page_filtered(&root, None, None, Some("ref:side"), None, None).unwrap();
  let summaries: Vec<&str> = side
    .entries
    .iter()
    .map(|entry| entry.summary.as_str())
    .collect();
  assert_eq!(summaries, vec!["side work", "first work"]);

  // Text is case-insensitive and searches the whole message.
  let text = log_page_filtered(&root, None, None, Some("all"), Some("MAIN"), None).unwrap();
  assert_eq!(text.entries.len(), 1);
  assert_eq!(text.entries[0].summary, "main work");
  assert_eq!(text.scanned, 3);

  // The author's email is part of the quick search.
  let mail = log_page_filtered(&root, None, None, Some("all"), Some("example.com"), None).unwrap();
  assert_eq!(mail.entries.len(), 3);

  // A hash prefix finds exactly the commit it names.
  let prefix = &main.to_string()[..8];
  let by_hash = log_page_filtered(&root, None, None, Some("all"), Some(prefix), None).unwrap();
  assert_eq!(by_hash.entries.len(), 1);
  assert_eq!(by_hash.entries[0].oid, main.to_string());

  // Pages: `skip` counts matches, and the commit after a full page is what proves more exist.
  let page1 = log_page_filtered(&root, Some(2), None, Some("all"), None, None).unwrap();
  assert_eq!(page1.entries.len(), 2);
  assert!(!page1.reached_end);
  let page2 = log_page_filtered(&root, Some(2), Some(2), Some("all"), None, None).unwrap();
  assert_eq!(page2.entries.len(), 1);
  assert!(page2.reached_end);

  // A scope that names nothing is an error the page can report, not an empty history.
  match log_page_filtered(&root, None, None, Some("ref:missing"), None, None) {
    Err(code) => assert_eq!(code, "git_rev_missing"),
    Ok(_) => panic!("an unknown ref must not read as an empty history"),
  }
}

/// A file's history: only the commits that changed that path, from the first commit that held it
/// to the last edit, with the path accepted relative or absolute and combined with the text box.
#[test]
fn a_filtered_page_narrows_history_to_one_path() {
  let fixture = fixture("log-page-path");
  let repo = init(&fixture);
  write(&fixture, "src/a.txt", "one\n");
  write(&fixture, "src/b.txt", "one\n");
  commit_all(&repo, "both files");
  write(&fixture, "src/a.txt", "two\n");
  commit_all(&repo, "change a");
  write(&fixture, "src/b.txt", "two\n");
  commit_all(&repo, "change b");
  write(&fixture, "src/a.txt", "three\n");
  write(&fixture, "src/b.txt", "three\n");
  commit_all(&repo, "both again");
  let root = root(&fixture);

  let a = log_page_filtered(&root, None, None, Some("all"), None, Some("src/a.txt")).unwrap();
  let summaries: Vec<&str> = a
    .entries
    .iter()
    .map(|entry| entry.summary.as_str())
    .collect();
  assert_eq!(summaries, vec!["both again", "change a", "both files"]);
  assert_eq!(a.scanned, 4);
  assert!(a.reached_end);
  assert!(!a.scan_capped);

  // Backslashes are accepted for a path typed on Windows.
  let b = log_page_filtered(&root, None, None, Some("all"), None, Some("src\\b.txt")).unwrap();
  let summaries: Vec<&str> = b
    .entries
    .iter()
    .map(|entry| entry.summary.as_str())
    .collect();
  assert_eq!(summaries, vec!["both again", "change b", "both files"]);

  // An absolute path inside the work tree names the same file.
  let abs = fixture.dir.join("src").join("a.txt");
  let abs_text = abs.to_string_lossy().into_owned();
  let absolute =
    log_page_filtered(&root, None, None, Some("all"), None, Some(&abs_text)).unwrap();
  assert_eq!(absolute.entries.len(), 3);

  // The path narrows alongside the text filter rather than replacing it.
  let combined =
    log_page_filtered(&root, None, None, Some("all"), Some("change"), Some("src/a.txt"))
      .unwrap();
  assert_eq!(combined.entries.len(), 1);
  assert_eq!(combined.entries[0].summary, "change a");

  // A path no commit holds is an empty history, not an error.
  let missing =
    log_page_filtered(&root, None, None, Some("all"), None, Some("src/missing.txt")).unwrap();
  assert!(missing.entries.is_empty());
  assert!(missing.reached_end);

  // A path trying to escape the repository is refused.
  match log_page_filtered(&root, None, None, Some("all"), None, Some("../outside.txt")) {
    Err(code) => assert_eq!(code, "git_path_outside"),
    Ok(_) => panic!("a path outside the work tree must not read as a history"),
  }
}

/// A moved file's history reaches back past the move: the commits under its old name are the same
/// file, which is what `git log --follow` shows and what a reader opening the history expects.
#[test]
fn a_file_history_follows_its_renames() {
  let fixture = fixture("log-page-follow");
  let repo = init(&fixture);
  write(&fixture, "src/a.txt", "one\ntwo\nthree\n");
  commit_all(&repo, "create a");
  write(&fixture, "src/a.txt", "one\ntwo\nthree\nfour\n");
  commit_all(&repo, "edit a");

  let moved = fixture.dir.join("notes").join("b.txt");
  fs::create_dir_all(moved.parent().unwrap()).unwrap();
  fs::rename(fixture.dir.join("src/a.txt"), &moved).unwrap();
  let moved = moved.to_string_lossy().into_owned();
  stage(&root(&fixture), &[moved], &locks()).unwrap();
  commit(&root(&fixture), "move a to notes/b", None, &locks()).unwrap();

  write(&fixture, "notes/b.txt", "one\ntwo\nthree\nfour\nfive\n");
  commit_all(&repo, "edit b");
  let root = root(&fixture);

  let history =
    log_page_filtered(&root, None, None, Some("all"), None, Some("notes/b.txt")).unwrap();
  let summaries: Vec<&str> = history
    .entries
    .iter()
    .map(|entry| entry.summary.as_str())
    .collect();
  assert_eq!(
    summaries,
    vec!["edit b", "move a to notes/b", "edit a", "create a"]
  );
  assert!(history.reached_end);
  // Each row names the file as that commit holds it, which is what tells the page which path of
  // the commit's file list is the one its history is about.
  let focuses: Vec<Option<&str>> = history
    .entries
    .iter()
    .map(|entry| entry.focus_path.as_deref())
    .collect();
  assert_eq!(
    focuses,
    vec![
      Some("notes/b.txt"),
      Some("notes/b.txt"),
      Some("src/a.txt"),
      Some("src/a.txt")
    ]
  );

  // `skip` counts matches, and every page rebuilds the chain from the top: the second page still
  // has to hold the commits written under the old name.
  let page2 =
    log_page_filtered(&root, Some(2), Some(2), Some("all"), None, Some("notes/b.txt")).unwrap();
  let summaries: Vec<&str> = page2
    .entries
    .iter()
    .map(|entry| entry.summary.as_str())
    .collect();
  assert_eq!(summaries, vec!["edit a", "create a"]);

  // The chain is walked through the commits the search rejects, so a query does not cut the
  // history in two at the move.
  let searched =
    log_page_filtered(&root, None, None, Some("all"), Some("edit"), Some("notes/b.txt")).unwrap();
  let summaries: Vec<&str> = searched
    .entries
    .iter()
    .map(|entry| entry.summary.as_str())
    .collect();
  assert_eq!(summaries, vec!["edit b", "edit a"]);
}

#[test]
fn a_merge_keeps_both_parents_and_tags_name_their_tip() {
  let fixture = fixture("log-merge");
  let repo = init(&fixture);
  write(&fixture, "a.txt", "one\n");
  commit_all(&repo, "first");
  let first = repo.head().unwrap().peel_to_commit().unwrap();
  let tree = first.tree().unwrap();
  let signature = repo.signature().unwrap();
  let side = repo
    .commit(
      Some("refs/heads/side"),
      &signature,
      &signature,
      "side work",
      &tree,
      &[&first],
    )
    .unwrap();
  let side = repo.find_commit(side).unwrap();
  let main = repo
    .commit(
      Some("HEAD"),
      &signature,
      &signature,
      "main work",
      &tree,
      &[&first],
    )
    .unwrap();
  let main = repo.find_commit(main).unwrap();
  repo
    .commit(
      Some("HEAD"),
      &signature,
      &signature,
      "merge side",
      &tree,
      &[&main, &side],
    )
    .unwrap();

  let tip = repo.head().unwrap().peel(git2::ObjectType::Any).unwrap();
  repo.tag_lightweight("v1", &tip, false).unwrap();
  repo
    .tag("v2", &tip, &signature, "annotated", false)
    .unwrap();

  let all = log_page(&root(&fixture), None, None, true).unwrap();
  assert_eq!(all.len(), 4);
  let merge = all
    .iter()
    .find(|entry| entry.summary == "merge side")
    .unwrap();
  assert_eq!(merge.parents.len(), 2);
  // Both tags point at the merge, lightweight and annotated alike.
  assert!(merge
    .refs
    .iter()
    .any(|label| label.name == "v1" && label.kind == "tag"));
  assert!(merge
    .refs
    .iter()
    .any(|label| label.name == "v2" && label.kind == "tag"));
  // The branch that was only reachable through the merge is in the list.
  assert!(all.iter().any(|entry| entry.summary == "side work"));
}

#[test]
fn unstaging_a_rename_restores_both_paths() {
  let fixture = fixture("rename-unstage");
  let _repo = init(&fixture);
  let old = write(
    &fixture, "a.txt", "one
",
  );
  stage(&root(&fixture), &[old.clone()], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();

  let renamed = fixture.dir.join("b.txt");
  fs::rename(&old, &renamed).unwrap();
  let renamed = renamed.to_string_lossy().into_owned();
  stage(&root(&fixture), &[old.clone(), renamed.clone()], &locks()).unwrap();
  let status = status_of(&root(&fixture)).unwrap();
  assert_eq!(status.staged, 1);
  assert_eq!(status.files[0].index.as_deref(), Some("R"));
  assert_eq!(status.files[0].old_path.as_deref(), Some("a.txt"));

  unstage(&root(&fixture), &[renamed], &locks()).unwrap();
  let status = status_of(&root(&fixture)).unwrap();
  assert_eq!(status.staged, 0);
  let paths: Vec<(&str, &str, Option<&str>, Option<&str>)> = status
    .files
    .iter()
    .map(|file| {
      (
        file.path.as_str(),
        file.kind.as_str(),
        file.workdir.as_deref(),
        file.old_path.as_deref(),
      )
    })
    .collect();
  assert_eq!(
    paths,
    vec![("b.txt", "tracked", Some("R"), Some("a.txt"))]
  );
  assert_eq!(status.changed, 1);
  assert_eq!(status.untracked, 0);
}

#[test]
fn an_unstaged_rename_is_one_row_and_staging_it_moves_the_index() {
  let fixture = fixture("rename-workdir-stage");
  let _repo = init(&fixture);
  let old = write(&fixture, "a.txt", "same content\n");
  stage(&root(&fixture), &[old.clone()], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();

  let renamed = fixture.dir.join("b.txt");
  fs::rename(&old, &renamed).unwrap();
  let renamed = renamed.to_string_lossy().into_owned();

  // One working-tree entry, carrying the old path and the R letter in the changes column.
  let status = status_of(&root(&fixture)).unwrap();
  assert_eq!(status.files.len(), 1);
  assert_eq!(status.files[0].path, "b.txt");
  assert_eq!(status.files[0].old_path.as_deref(), Some("a.txt"));
  assert_eq!(status.files[0].index, None);
  assert_eq!(status.files[0].workdir.as_deref(), Some("R"));
  assert_eq!(status.staged, 0);
  assert_eq!(status.changed, 1);
  assert_eq!(summary_of(&root(&fixture)).unwrap().files, 1);

  // Opening the row compares the index copy at the old path with the file at the new one.
  let diff = diff_of(
    &root(&fixture),
    &renamed,
    Some("a.txt"),
    "workdir",
    None,
    "auto",
  )
  .unwrap();
  assert!(!diff.left.missing);
  assert_eq!(diff.left.text, "same content\n");
  assert_eq!(diff.right.text, "same content\n");

  // Staging that one row stages both halves, so the staged list is one R as well.
  stage(&root(&fixture), &[renamed], &locks()).unwrap();
  let status = status_of(&root(&fixture)).unwrap();
  assert_eq!(status.files.len(), 1);
  assert_eq!(status.files[0].path, "b.txt");
  assert_eq!(status.files[0].old_path.as_deref(), Some("a.txt"));
  assert_eq!(status.files[0].index.as_deref(), Some("R"));
  assert_eq!(status.staged, 1);
  assert_eq!(status.changed, 0);
}

#[test]
fn discarding_an_unstaged_rename_puts_the_old_file_back() {
  let fixture = fixture("rename-workdir-discard");
  let _repo = init(&fixture);
  let old = write(&fixture, "a.txt", "same content\n");
  stage(&root(&fixture), &[old.clone()], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();

  let renamed = fixture.dir.join("b.txt");
  fs::rename(&old, &renamed).unwrap();
  let renamed = renamed.to_string_lossy().into_owned();
  discard(&root(&fixture), &[renamed], &locks()).unwrap();

  assert!(fixture.dir.join("a.txt").exists());
  assert!(!fixture.dir.join("b.txt").exists());
  assert!(status_of(&root(&fixture)).unwrap().files.is_empty());
}

#[test]
fn a_commit_on_another_branch_diffs_from_its_own_tree() {
  let fixture = fixture("other-branch-diff");
  let _repo = init(&fixture);
  let base_file = write(&fixture, "base.txt", "one\n");
  stage(&root(&fixture), &[base_file], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();
  let base = status_of(&root(&fixture))
    .unwrap()
    .repo
    .head
    .branch
    .unwrap();

  create_branch(&root(&fixture), "dev", true, None, &locks()).unwrap();
  write(&fixture, "base.txt", "one\ntwo\n");
  write(&fixture, "dev.txt", "only on dev\n");
  let changed = fixture.dir.join("base.txt").to_string_lossy().into_owned();
  let added = fixture.dir.join("dev.txt").to_string_lossy().into_owned();
  stage(&root(&fixture), &[changed, added], &locks()).unwrap();
  let dev_commit = commit(&root(&fixture), "dev work", None, &locks()).unwrap();

  switch_branch(&root(&fixture), &base, &locks()).unwrap();

  // The list and the diff are two different reads: the list only needs trees, and only the diff
  // reads blob contents, so a commit on a branch this checkout is not on must still answer.
  let files = commit_files(&root(&fixture), &dev_commit.oid).unwrap();
  let by_path = |name: &str| files.iter().find(|f| f.path == name).cloned().expect(name);
  // One line gained, none lost; a new file is all additions.
  let modified = by_path("base.txt");
  assert_eq!((modified.added, modified.deleted), (1, 0));
  assert_eq!((by_path("dev.txt").added, by_path("dev.txt").deleted), (1, 0));
  let diff = diff_of(
    &root(&fixture),
    &modified.abs,
    modified.old_path.as_deref(),
    "commit",
    Some(&dev_commit.oid),
    "auto",
  )
  .unwrap();
  assert_eq!(diff.left.text, "one\n");
  assert_eq!(diff.right.text, "one\ntwo\n");
  assert!(!diff.left.missing && !diff.right.missing);

  let added = by_path("dev.txt");
  let diff = diff_of(
    &root(&fixture),
    &added.abs,
    added.old_path.as_deref(),
    "commit",
    Some(&dev_commit.oid),
    "auto",
  )
  .unwrap();
  assert!(diff.left.missing);
  assert_eq!(diff.right.text, "only on dev\n");
}

#[test]
fn a_missing_blob_without_a_promisor_remote_keeps_the_plain_error() {
  let fixture = fixture("missing-blob");
  let repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[file], &locks()).unwrap();
  let result = commit(&root(&fixture), "first", None, &locks()).unwrap();

  // Loose object, written by the commit above; removing it leaves a tree that names a blob the
  // odb no longer holds. Nothing about that repository promises a download, so it must stay an
  // error rather than reach for the network.
  let head = repo.head().unwrap().peel_to_commit().unwrap();
  let oid = head.tree().unwrap().get_name("a.txt").unwrap().id();
  let hex = oid.to_string();
  let loose = fixture
    .dir
    .join(".git")
    .join("objects")
    .join(&hex[..2])
    .join(&hex[2..]);
  assert!(loose.exists(), "expected a loose object at {}", loose.display());
  fs::remove_file(&loose).unwrap();

  let error = diff_of(
    &root(&fixture),
    &fixture.dir.join("a.txt").to_string_lossy().into_owned(),
    None,
    "commit",
    Some(&result.oid),
    "auto",
  )
  .err()
  .expect("the blob object is gone, so the read must fail");
  assert!(error.starts_with("git_blob:"), "unexpected error: {error}");
}

/// A commit's patch names the commit and holds the lines it changed.
#[test]
fn a_commit_patch_holds_its_diff() {
  let fixture = fixture("commit-patch");
  let _repo = init(&fixture);
  let a = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[a], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();
  let oid = head_commit(&root(&fixture)).unwrap().expect("head commit").oid;

  let patch = commit_patch_of(&root(&fixture), std::slice::from_ref(&oid)).unwrap();
  assert!(patch.contains(&oid), "the patch names the commit");
  assert!(patch.contains("a.txt"), "the patch names the file");
  assert!(patch.contains("+one"), "the added line is in the patch");
}

#[test]
fn a_promisor_remote_is_read_from_the_repository_config() {
  let fixture = fixture("promisor-config");
  let repo = init(&fixture);
  assert!(!promisor_remote(&repo));
  repo
    .remote("origin", "https://example.invalid/repo.git")
    .unwrap();
  let mut config = repo.config().unwrap();
  config.set_bool("remote.origin.promisor", true).unwrap();
  assert!(promisor_remote(&repo));
  config.set_bool("remote.origin.promisor", false).unwrap();
  assert!(!promisor_remote(&repo));
}

/// A partial clone can only be made by git itself, so this is the one test that runs the git
/// binary; a machine without it says so instead of passing quietly.
#[test]
fn a_missing_blob_is_downloaded_through_the_promisor_remote() {
  if std::process::Command::new("git")
    .arg("--version")
    .output()
    .is_err()
  {
    eprintln!("skipped: git is not installed");
    return;
  }
  let fixture = fixture("partial-clone");
  let git = |dir: &Path, args: &[&str]| {
    let output = std::process::Command::new("git")
      .arg("-C")
      .arg(dir)
      .args(args)
      .output()
      .unwrap();
    assert!(
      output.status.success(),
      "git {args:?} failed: {}",
      String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
  };
  let origin = fixture.dir.join("origin.git");
  fs::create_dir_all(&origin).unwrap();
  git(&origin, &["init", "--bare", "--quiet"]);
  git(&origin, &["config", "uploadpack.allowFilter", "true"]);
  // Lazy fetching wants one object by id, without a ref that advertises it.
  git(&origin, &["config", "uploadpack.allowAnySHA1InWant", "true"]);

  let seed = fixture.dir.join("seed");
  fs::create_dir_all(&seed).unwrap();
  git(&seed, &["init", "--quiet", "-b", "main"]);
  git(&seed, &["config", "user.name", "Test"]);
  git(&seed, &["config", "user.email", "test@example.com"]);
  fs::write(seed.join("base.txt"), "one\n").unwrap();
  git(&seed, &["add", "base.txt"]);
  git(&seed, &["commit", "--quiet", "-m", "first"]);
  git(&seed, &["checkout", "--quiet", "-b", "dev"]);
  fs::write(seed.join("dev.txt"), "only on dev\n").unwrap();
  git(&seed, &["add", "dev.txt"]);
  git(&seed, &["commit", "--quiet", "-m", "dev work"]);
  let url = format!(
    "file:///{}",
    origin.to_string_lossy().replace('\\', "/")
  );
  git(&seed, &["remote", "add", "origin", &url]);
  git(&seed, &["push", "--quiet", "origin", "main", "dev"]);

  let clone = fixture.dir.join("clone");
  let clone_root = clone.to_string_lossy().into_owned();
  let output = std::process::Command::new("git")
    .args(["clone", "--quiet", "--no-local", "--filter=blob:none", &url])
    .arg(&clone)
    .output()
    .unwrap();
  assert!(
    output.status.success(),
    "clone failed: {}",
    String::from_utf8_lossy(&output.stderr)
  );

  let dev_commit = git(&clone, &["rev-parse", "origin/dev"]);
  let repo = Repository::open(&clone).unwrap();
  let commit = repo
    .revparse_single(&dev_commit)
    .unwrap()
    .peel_to_commit()
    .unwrap();
  let blob = commit.tree().unwrap().get_name("dev.txt").unwrap().id();
  assert!(
    repo.find_blob(blob).is_err(),
    "the fixture is wrong: the clone already holds dev.txt"
  );

  // The checkout only ever needed main's blobs; this one lives only on the other branch, so
  // reading it is the exact click the panel makes from the history.
  let diff = diff_of(
    &clone_root,
    &clone.join("dev.txt").to_string_lossy().into_owned(),
    None,
    "commit",
    Some(&dev_commit),
    "auto",
  )
  .unwrap();
  assert!(diff.left.missing);
  assert_eq!(diff.right.text, "only on dev\n");
  // The download is kept: the next read of the same blob is local.
  assert!(repo.find_blob(blob).is_ok());
}

#[test]
fn branching_switches_and_refuses_to_lose_changes() {
  let fixture = fixture("branches");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  stage(&root(&fixture), &[file.clone()], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();
  let base = status_of(&root(&fixture))
    .unwrap()
    .repo
    .head
    .branch
    .unwrap();

  create_branch(&root(&fixture), "feature", true, None, &locks()).unwrap();
  assert_eq!(
    status_of(&root(&fixture))
      .unwrap()
      .repo
      .head
      .branch
      .as_deref(),
    Some("feature")
  );
  assert!(branches_of(&root(&fixture))
    .unwrap()
    .iter()
    .any(|b| b.name == "feature" && b.current));

  write(&fixture, "a.txt", "dirty\n");
  assert_eq!(
    switch_branch(&root(&fixture), &base, &locks()).unwrap_err(),
    "git_dirty"
  );
  discard(&root(&fixture), &[file], &locks()).unwrap();
  switch_branch(&root(&fixture), &base, &locks()).unwrap();
  assert_eq!(
    status_of(&root(&fixture))
      .unwrap()
      .repo
      .head
      .branch
      .as_deref(),
    Some(base.as_str())
  );

  assert_eq!(
    delete_branch(&root(&fixture), &base, false, &locks()).unwrap_err(),
    "git_branch_current"
  );
  delete_branch(&root(&fixture), "feature", false, &locks()).unwrap();
  assert!(!branches_of(&root(&fixture))
    .unwrap()
    .iter()
    .any(|b| b.name == "feature"));
  assert_eq!(
    switch_branch(&root(&fixture), "feature", &locks()).unwrap_err(),
    "git_branch_missing"
  );

  // A branch with work of its own is not deleted on the ordinary confirmation.
  create_branch(&root(&fixture), "unmerged", true, None, &locks()).unwrap();
  let extra = write(
    &fixture,
    "u.txt",
    "unmerged work
",
  );
  stage(&root(&fixture), &[extra], &locks()).unwrap();
  commit(&root(&fixture), "unmerged work", None, &locks()).unwrap();
  switch_branch(&root(&fixture), &base, &locks()).unwrap();
  assert_eq!(
    delete_branch(&root(&fixture), "unmerged", false, &locks()).unwrap_err(),
    "git_branch_unmerged"
  );
  delete_branch(&root(&fixture), "unmerged", true, &locks()).unwrap();
  assert!(!branches_of(&root(&fixture))
    .unwrap()
    .iter()
    .any(|branch| branch.name == "unmerged"));
}

#[test]
fn a_canceled_fetch_reports_cancellation() {
  let remote = Fixture {
    dir: {
      let dir = std::env::temp_dir().join(format!("wrolp-git-cancel-{}", std::process::id()));
      let _ = fs::remove_dir_all(&dir);
      fs::create_dir_all(&dir).unwrap();
      Repository::init_bare(&dir).unwrap();
      dir
    },
  };
  let url = remote.dir.to_string_lossy().into_owned();

  let a = fixture("cancel-a");
  let repo_a = Repository::init(&a.dir).unwrap();
  set_identity(&repo_a);
  add_remote(&repo_a, "origin", &url);
  write(
    &a, "a.txt", "one
",
  );
  commit_all(&repo_a, "base");
  push_now(&root(&a));
  let branch = repo_a.head().unwrap().shorthand().unwrap().to_string();
  Repository::open_bare(&remote.dir)
    .unwrap()
    .set_head(&format!("refs/heads/{branch}"))
    .unwrap();

  let b = fixture("cancel-b");
  let repo_b = Repository::clone(&url, &b.dir).unwrap();
  set_identity(&repo_b);
  write(
    &b, "a.txt", "two
",
  );
  commit_all(&repo_b, "second");
  push_now(&root(&b));

  // The flag is already set, so the first transfer callback must stop the fetch. This pins the
  // half of cancellation the panel owns: `git_cancel` sets this same flag on the same operation.
  let cancel = Arc::new(AtomicBool::new(true));
  let (sink, _) = quiet();
  let result = fetch_core(
    &root(&a),
    None,
    &AuthStore::default(),
    &GitLocks::default(),
    Arc::clone(&cancel),
    sink,
  );
  let error = match result {
    Ok(_) => panic!("a canceled fetch must not report success"),
    Err(error) => error,
  };
  assert_eq!(error, "git_canceled");
}

#[test]
fn a_remote_tracking_branch_checks_out_as_a_local_one() {
  let fixture = fixture("remote-checkout");
  let _repo = init(&fixture);
  let file = write(
    &fixture, "a.txt", "one
",
  );
  stage(&root(&fixture), &[file], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();
  let base = status_of(&root(&fixture))
    .unwrap()
    .repo
    .head
    .branch
    .unwrap();

  let repo = Repository::open(&fixture.dir).unwrap();
  add_remote(&repo, "origin", "D:/nowhere.git");
  let oid = repo.head().unwrap().target().unwrap();
  repo
    .reference("refs/remotes/origin/feature", oid, true, "test")
    .unwrap();

  switch_branch(&root(&fixture), "origin/feature", &locks()).unwrap();
  let status = status_of(&root(&fixture)).unwrap();
  assert_eq!(status.repo.head.branch.as_deref(), Some("feature"));
  assert_eq!(status.repo.head.upstream.as_deref(), Some("origin/feature"));

  // The local branch now exists; asking again is a name clash, not a second checkout.
  assert_eq!(
    switch_branch(&root(&fixture), "origin/feature", &locks()).unwrap_err(),
    "git_branch_exists"
  );

  switch_branch(&root(&fixture), &base, &locks()).unwrap();
  assert_eq!(
    status_of(&root(&fixture))
      .unwrap()
      .repo
      .head
      .branch
      .as_deref(),
    Some(base.as_str())
  );
}

#[test]
fn paths_outside_the_work_tree_are_refused() {
  let fixture = fixture("outside");
  let _repo = init(&fixture);
  let workdir = fixture.dir.clone();
  let outside = fixture.dir.parent().unwrap().join("elsewhere.txt");
  let outside = outside.to_string_lossy().into_owned();
  assert_eq!(rel_of(&workdir, &outside).unwrap_err(), "git_path_outside");
  assert_eq!(
    stage(&root(&fixture), &[outside], &locks()).unwrap_err(),
    "git_path_outside"
  );
}

fn set_identity(repo: &Repository) {
  let mut config = repo.config().unwrap();
  config.set_str("user.name", "Test").unwrap();
  config.set_str("user.email", "test@example.com").unwrap();
}

fn add_remote(repo: &Repository, name: &str, url: &str) {
  repo.remote(name, url).unwrap();
  let mut config = repo.config().unwrap();
  config
    .set_str(
      &format!("remote.{name}.fetch"),
      &format!("+refs/heads/*:refs/remotes/{name}/*"),
    )
    .unwrap();
}

fn repo_in(dir: &Path) -> Repository {
  fs::create_dir_all(dir).unwrap();
  Repository::init(dir).unwrap()
}

fn commit_all(repo: &Repository, message: &str) {
  let mut index = repo.index().unwrap();
  index
    .add_all(["*"].iter(), IndexAddOption::DEFAULT, None)
    .unwrap();
  index.write().unwrap();
  let tree_id = index.write_tree().unwrap();
  drop(index);
  let tree = repo.find_tree(tree_id).unwrap();
  let signature = repo.signature().unwrap();
  let head = repo.head().ok().and_then(|head| head.peel_to_commit().ok());
  let parents: Vec<&git2::Commit<'_>> = head.iter().collect();
  repo
    .commit(
      Some("HEAD"),
      &signature,
      &signature,
      message,
      &tree,
      &parents,
    )
    .unwrap();
}

fn quiet() -> (Sink, Arc<Mutex<Vec<String>>>) {
  let phases = Arc::new(Mutex::new(Vec::new()));
  let captured = Arc::clone(&phases);
  (
    Arc::new(move |progress| {
      if let Ok(mut list) = captured.lock() {
        list.push(progress.phase);
      }
    }),
    phases,
  )
}

fn not_canceled() -> Arc<AtomicBool> {
  Arc::new(AtomicBool::new(false))
}

fn push_now(root: &str) {
  let (sink, phases) = quiet();
  push_core(
    root,
    None,
    false,
    false,
    &AuthStore::default(),
    &GitLocks::default(),
    not_canceled(),
    sink,
  )
  .unwrap();
  assert!(phases.lock().unwrap().iter().any(|phase| phase == "done"));
}

#[test]
fn local_remote_fetch_fast_forward_merge_conflict_and_push() {
  let remote = Fixture {
    dir: {
      let dir = std::env::temp_dir().join(format!("wrolp-git-remote-{}", std::process::id()));
      let _ = fs::remove_dir_all(&dir);
      fs::create_dir_all(&dir).unwrap();
      Repository::init_bare(&dir).unwrap();
      dir
    },
  };
  let url = remote.dir.to_string_lossy().into_owned();

  let a = fixture("work-a");
  let repo_a = Repository::init(&a.dir).unwrap();
  set_identity(&repo_a);
  add_remote(&repo_a, "origin", &url);
  write(
    &a,
    "shared.txt",
    "base
",
  );
  commit_all(&repo_a, "base");
  push_now(&root(&a));
  let branch = repo_a.head().unwrap().shorthand().unwrap().to_string();
  Repository::open_bare(&remote.dir)
    .unwrap()
    .set_head(&format!("refs/heads/{branch}"))
    .unwrap();

  let b = fixture("work-b");
  let repo_b = Repository::clone(&url, &b.dir).unwrap();
  set_identity(&repo_b);
  write(
    &b,
    "shared.txt",
    "theirs
",
  );
  commit_all(&repo_b, "theirs");
  push_now(&root(&b));

  let (sink, phases) = quiet();
  let outcome = pull_core(
    &root(&a),
    None,
    &AuthStore::default(),
    None,
    &GitLocks::default(),
    not_canceled(),
    sink,
  )
  .unwrap();
  assert_eq!(outcome.result, "fast_forward");
  assert_eq!(
    fs::read_to_string(a.dir.join("shared.txt")).unwrap(),
    "theirs
"
  );
  assert!(phases.lock().unwrap().iter().any(|phase| phase == "done"));

  write(
    &a,
    "shared.txt",
    "ours
",
  );
  commit_all(&repo_a, "ours");
  write(
    &b,
    "shared.txt",
    "theirs again
",
  );
  commit_all(&repo_b, "theirs again");
  push_now(&root(&b));

  let (sink, _) = quiet();
  let outcome = pull_core(
    &root(&a),
    None,
    &AuthStore::default(),
    None,
    &GitLocks::default(),
    not_canceled(),
    sink,
  )
  .unwrap();
  assert_eq!(outcome.result, "conflicted");
  assert_eq!(outcome.conflicted, vec!["shared.txt".to_string()]);
  let status = status_of(&root(&a)).unwrap();
  assert_eq!(status.conflicted, 1);
  assert_eq!(status.repo.state, "merge");

  let abs = a.dir.join("shared.txt").to_string_lossy().into_owned();
  let sides = conflict_sides_of(&root(&a), &abs, "auto", "lf").unwrap();
  assert_eq!(sides.eol, "lf");
  assert!(!sides.binary);
  assert!(sides.merged.as_deref().unwrap().contains("<<<<<<<"));
  assert_eq!(
    sides.ours.as_deref(),
    Some(
      "ours
"
    )
  );
  assert_eq!(
    sides.theirs.as_deref(),
    Some(
      "theirs again
"
    )
  );

  merge_abort(&root(&a), &GitLocks::default()).unwrap();
  assert_eq!(status_of(&root(&a)).unwrap().repo.state, "clean");
  assert_eq!(
    fs::read_to_string(&abs).unwrap(),
    "ours
"
  );

  let (sink, _) = quiet();
  let outcome = pull_core(
    &root(&a),
    None,
    &AuthStore::default(),
    None,
    &GitLocks::default(),
    not_canceled(),
    sink,
  )
  .unwrap();
  assert_eq!(outcome.result, "conflicted");
  resolve_conflict(&root(&a), &abs, "ours", &GitLocks::default()).unwrap();
  let status = status_of(&root(&a)).unwrap();
  assert_eq!(status.conflicted, 0);
  assert_eq!(status.repo.state, "merge");
  // With the conflicts gone the tree looks clean, but the merge still owns the repository:
  // switching away or pulling again would stack a second operation on it.
  assert_eq!(
    switch_branch(&root(&a), &branch, &GitLocks::default()).unwrap_err(),
    "git_state_busy"
  );
  let (sink, _) = quiet();
  let pull_error = match pull_core(
    &root(&a),
    None,
    &AuthStore::default(),
    None,
    &GitLocks::default(),
    not_canceled(),
    sink,
  ) {
    Ok(_) => panic!("a pull during a merge must be refused"),
    Err(error) => error,
  };
  assert_eq!(pull_error, "git_state_busy");
  commit(&root(&a), "merge", None, &GitLocks::default()).unwrap();
  assert_eq!(status_of(&root(&a)).unwrap().repo.state, "clean");
  let head = repo_a.head().unwrap().target().unwrap();
  assert_eq!(repo_a.find_commit(head).unwrap().parent_count(), 2);

  push_now(&root(&a));

  let (sink, _) = quiet();
  pull_core(
    &root(&b),
    None,
    &AuthStore::default(),
    None,
    &GitLocks::default(),
    not_canceled(),
    sink,
  )
  .unwrap();
  write(
    &b,
    "other.txt",
    "b side
",
  );
  commit_all(&repo_b, "b side");
  push_now(&root(&b));

  write(
    &a,
    "other.txt",
    "a side
",
  );
  commit_all(&repo_a, "a side");
  let (sink, _) = quiet();
  let error = match push_core(
    &root(&a),
    None,
    false,
    false,
    &AuthStore::default(),
    &GitLocks::default(),
    not_canceled(),
    sink,
  ) {
    Ok(_) => panic!("expected the push to be rejected"),
    Err(error) => error,
  };
  assert!(error.starts_with("git_push_rejected"), "{error}");
}

#[test]
fn scanning_reports_nested_repositories_up_to_the_depth() {
  let workspace = fixture("scan-depth");
  repo_in(&workspace.dir);
  repo_in(&workspace.dir.join("x/repo-one"));
  repo_in(&workspace.dir.join("x/y/repo-two"));

  let shallow = scan_repos(&workspace.dir.to_string_lossy(), 2).unwrap();
  let relatives: Vec<&str> = shallow
    .repos
    .iter()
    .map(|entry| entry.relative.as_str())
    .collect();
  assert_eq!(relatives, vec![".", "x/repo-one"]);
  assert_eq!(shallow.repos[0].source, "root");

  let deep = scan_repos(&workspace.dir.to_string_lossy(), 3).unwrap();
  let relatives: Vec<&str> = deep
    .repos
    .iter()
    .map(|entry| entry.relative.as_str())
    .collect();
  assert_eq!(relatives, vec![".", "x/repo-one", "x/y/repo-two"]);
}

#[test]
fn depth_zero_reports_only_the_folder_itself() {
  let workspace = fixture("scan-zero");
  repo_in(&workspace.dir.join("sub"));

  let scan = scan_repos(&workspace.dir.to_string_lossy(), 0).unwrap();
  assert!(scan.repos.is_empty());

  repo_in(&workspace.dir);
  let scan = scan_repos(&workspace.dir.to_string_lossy(), 0).unwrap();
  assert_eq!(scan.repos.len(), 1);
  assert_eq!(scan.repos[0].source, "root");
}

#[test]
fn a_parent_repository_comes_before_nested_ones() {
  let parent = fixture("scan-parent");
  repo_in(&parent.dir);
  let workspace = parent.dir.join("work/sub");
  fs::create_dir_all(&workspace).unwrap();
  repo_in(&workspace.join("inner"));

  let scan = scan_repos(&workspace.to_string_lossy(), 2).unwrap();
  let sources: Vec<&str> = scan
    .repos
    .iter()
    .map(|entry| entry.source.as_str())
    .collect();
  assert_eq!(sources, vec!["parent", "scan"]);
  assert!(scan.repos[0].relative.starts_with("../"));
  assert_eq!(scan.repos[1].relative, "inner");
}

#[test]
fn ignored_bare_and_git_file_folders_are_not_listed() {
  let workspace = fixture("scan-ignored");
  repo_in(&workspace.dir.join("node_modules/pkg"));
  repo_in(&workspace.dir.join("target/pkg"));
  fs::create_dir_all(workspace.dir.join("bare.git")).unwrap();
  Repository::init_bare(workspace.dir.join("bare.git")).unwrap();
  let linked = workspace.dir.join("linked");
  fs::create_dir_all(linked.join("inside")).unwrap();
  fs::write(
    linked.join(".git"),
    "gitdir: elsewhere
",
  )
  .unwrap();
  repo_in(&linked.join("inside"));

  let scan = scan_repos(&workspace.dir.to_string_lossy(), 2).unwrap();
  assert!(scan.repos.is_empty(), "{:?}", scan.repos);
}

#[test]
fn a_found_repository_is_a_boundary() {
  let workspace = fixture("scan-boundary");
  repo_in(&workspace.dir.join("repo"));
  repo_in(&workspace.dir.join("repo/vendor"));

  let scan = scan_repos(&workspace.dir.to_string_lossy(), 3).unwrap();
  let relatives: Vec<&str> = scan
    .repos
    .iter()
    .map(|entry| entry.relative.as_str())
    .collect();
  assert_eq!(relatives, vec!["repo"]);
}

#[test]
fn the_summary_counts_the_same_changes_as_status() {
  let fixture = fixture("summary-counts");
  let _repo = init(&fixture);
  let tracked = write(
    &fixture, "a.txt", "one
",
  );
  stage(&root(&fixture), &[tracked.clone()], &locks()).unwrap();
  commit(&root(&fixture), "first", None, &locks()).unwrap();
  write(
    &fixture, "a.txt", "two
",
  );
  write(
    &fixture,
    "staged.txt",
    "staged
",
  );
  stage(
    &root(&fixture),
    &[write(
      &fixture,
      "staged.txt",
      "staged
",
    )],
    &locks(),
  )
  .unwrap();
  write(
    &fixture, "new.txt", "new
",
  );
  // An ignored path is not a change. The panel carries it so the Explorer can grey it out; the
  // summary neither reports it nor asks libgit2 to resolve the ignore rules for it.
  write(&fixture, ".gitignore", "*.log\n");
  write(&fixture, "debug.log", "noise\n");

  let status = status_of(&root(&fixture)).unwrap();
  let summary = summary_of(&root(&fixture)).unwrap();
  assert!(
    status.files.iter().any(|file| file.kind == "ignored"),
    "the panel is the one that reports ignored paths"
  );
  assert_eq!(summary.staged, status.staged);
  assert_eq!(summary.changed, status.changed);
  assert_eq!(summary.untracked, status.untracked);
  assert_eq!(summary.conflicted, status.conflicted);
  // Counted against the panel's list minus its ignored entries, which is the lineup the two
  // numbers have always shared.
  let changed_paths = status
    .files
    .iter()
    .filter(|file| file.kind != "ignored")
    .count();
  assert_eq!(summary.files, changed_paths);
}

fn merge_branch(repo: &Repository, name: &str) {
  let reference = repo.find_reference(&format!("refs/heads/{name}")).unwrap();
  let annotated = repo.reference_to_annotated_commit(&reference).unwrap();
  let mut checkout = CheckoutBuilder::new();
  checkout.conflict_style_merge(true);
  repo
    .merge(&[&annotated], None, Some(&mut checkout))
    .unwrap();
}

fn commit_path(root: &str, path: &str, message: &str) {
  stage(root, &[path.to_string()], &locks()).unwrap();
  commit(root, message, None, &locks()).unwrap();
}

fn conflict_fixture(name: &str, base: &[u8], ours: &[u8], theirs: &[u8]) -> Fixture {
  let fixture = fixture(name);
  let repo = init(&fixture);
  let file = fixture.dir.join("a.txt");
  let file_text = file.to_string_lossy().into_owned();
  let root = root(&fixture);
  fs::write(&file, base).unwrap();
  commit_path(&root, &file_text, "base");
  let base_branch = status_of(&root).unwrap().repo.head.branch.unwrap();
  let head = repo.head().unwrap().peel_to_commit().unwrap();
  repo.branch("theirs", &head, false).unwrap();
  drop(head);
  switch_branch(&root, "theirs", &locks()).unwrap();
  fs::write(&file, theirs).unwrap();
  commit_path(&root, &file_text, "theirs");
  switch_branch(&root, &base_branch, &locks()).unwrap();
  fs::write(&file, ours).unwrap();
  commit_path(&root, &file_text, "ours");
  merge_branch(&repo, "theirs");
  fixture
}

#[test]
fn a_merge_result_is_written_in_the_files_own_encoding_and_crlf() {
  let base = encoding::encode("first\r\nsecond\r\nthird\r\n", "gbk", false).unwrap();
  let ours = encoding::encode("first\r\nours\r\nthird\r\n", "gbk", false).unwrap();
  let theirs = encoding::encode("first\r\ntheirs\r\nthird\r\n", "gbk", false).unwrap();
  let fixture = conflict_fixture("merge-write-gbk", &base, &ours, &theirs);
  let root = root(&fixture);
  let abs = fixture.dir.join("a.txt").to_string_lossy().into_owned();

  let sides = conflict_sides_of(&root, &abs, "gbk", "lf").unwrap();
  assert!(!sides.binary);
  assert_eq!(sides.eol, "crlf");
  assert_eq!(
    sides.encoding,
    encoding::resolve_for_write("gbk").unwrap().name()
  );
  assert!(sides.merged.as_deref().unwrap().contains("<<<<<<<"));

  let saved = write_resolution(&root, &abs, "first\nours\nthird\n", "gbk", "lf", &locks()).unwrap();
  assert_eq!(
    saved.encoding,
    encoding::resolve_for_write("gbk").unwrap().name()
  );
  assert_eq!(
    fs::read(&abs).unwrap(),
    encoding::encode("first\r\nours\r\nthird\r\n", "gbk", false).unwrap()
  );
  let status = status_of(&root).unwrap();
  assert_eq!(status.conflicted, 0);
  assert!(status.files.iter().all(|file| file.kind != "conflicted"));
}

#[test]
fn a_bom_and_crlf_survive_the_merge_write() {
  let base = encoding::encode("one\r\ntwo\r\n", "utf-8", true).unwrap();
  let ours = encoding::encode("one\r\nmine\r\n", "utf-8", true).unwrap();
  let theirs = encoding::encode("one\r\nyours\r\n", "utf-8", true).unwrap();
  let fixture = conflict_fixture("merge-write-bom", &base, &ours, &theirs);
  let root = root(&fixture);
  let abs = fixture.dir.join("a.txt").to_string_lossy().into_owned();

  let sides = conflict_sides_of(&root, &abs, "utf-8", "lf").unwrap();
  assert!(sides.bom);
  assert_eq!(sides.eol, "crlf");
  write_resolution(&root, &abs, "one\nboth\n", "utf-8", "lf", &locks()).unwrap();
  assert_eq!(
    fs::read(&abs).unwrap(),
    encoding::encode("one\r\nboth\r\n", "utf-8", true).unwrap()
  );
  assert_eq!(status_of(&root).unwrap().conflicted, 0);
}

#[test]
fn a_deleted_side_can_be_resolved_by_deleting_the_file() {
  let fixture = fixture("merge-delete");
  let repo = init(&fixture);
  let root = root(&fixture);
  let file = fixture.dir.join("a.txt");
  let file_text = file.to_string_lossy().into_owned();
  fs::write(&file, "one\n").unwrap();
  commit_path(&root, &file_text, "base");
  let base_branch = status_of(&root).unwrap().repo.head.branch.unwrap();
  let head = repo.head().unwrap().peel_to_commit().unwrap();
  repo.branch("theirs", &head, false).unwrap();
  drop(head);
  switch_branch(&root, "theirs", &locks()).unwrap();
  fs::remove_file(&file).unwrap();
  commit_path(&root, &file_text, "theirs deletes");
  switch_branch(&root, &base_branch, &locks()).unwrap();
  fs::write(&file, "two\n").unwrap();
  commit_path(&root, &file_text, "ours edits");
  merge_branch(&repo, "theirs");

  let sides = conflict_sides_of(&root, &file_text, "auto", "lf").unwrap();
  assert!(sides.theirs.is_none());
  delete_resolution(&root, &file_text, &locks()).unwrap();
  assert!(!file.exists());
  let status = status_of(&root).unwrap();
  assert_eq!(status.conflicted, 0);
  assert!(status
    .files
    .iter()
    .any(|entry| entry.path == "a.txt" && entry.index.as_deref() == Some("D")));
}

#[test]
fn choosing_a_missing_side_deletes_instead_of_writing_an_empty_file() {
  let fixture = fixture("merge-delete-resolve");
  let repo = init(&fixture);
  let root = root(&fixture);
  let file = fixture.dir.join("a.txt");
  let file_text = file.to_string_lossy().into_owned();
  fs::write(&file, "one\n").unwrap();
  commit_path(&root, &file_text, "base");
  let base_branch = status_of(&root).unwrap().repo.head.branch.unwrap();
  let head = repo.head().unwrap().peel_to_commit().unwrap();
  repo.branch("theirs", &head, false).unwrap();
  drop(head);
  switch_branch(&root, "theirs", &locks()).unwrap();
  fs::remove_file(&file).unwrap();
  commit_path(&root, &file_text, "theirs deletes");
  switch_branch(&root, &base_branch, &locks()).unwrap();
  fs::write(&file, "two\n").unwrap();
  commit_path(&root, &file_text, "ours edits");
  merge_branch(&repo, "theirs");

  resolve_conflict(&root, &file_text, "theirs", &locks()).unwrap();
  assert!(!file.exists());
  assert_eq!(status_of(&root).unwrap().conflicted, 0);
}

#[test]
fn writing_a_resolution_needs_a_conflict() {
  let fixture = fixture("merge-not-conflicted");
  let _repo = init(&fixture);
  let root = root(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  commit_path(&root, &file, "base");
  let error = match write_resolution(&root, &file, "two\n", "utf-8", "lf", &locks()) {
    Ok(_) => panic!("a non-conflicted path must be refused"),
    Err(error) => error,
  };
  assert_eq!(error, "git_not_conflicted");
  assert_eq!(
    delete_resolution(&root, &file, &locks()).unwrap_err(),
    "git_not_conflicted"
  );
}

fn exclude_file(fixture: &Fixture) -> PathBuf {
  fixture.dir.join(".git").join("info").join("exclude")
}

fn exclude_text(fixture: &Fixture) -> String {
  fs::read_to_string(exclude_file(fixture)).unwrap_or_default()
}

#[test]
fn local_ignore_hides_untracked_paths_and_stays_idempotent() {
  let fixture = fixture("local-ignore-file");
  let _repo = init(&fixture);
  let file = write(&fixture, "local.config.json", "{}\n");

  local_ignore(&file, &locks()).unwrap();
  assert!(exclude_text(&fixture)
    .lines()
    .any(|line| line == "/local.config.json"));

  let status = status_of(&root(&fixture)).unwrap();
  assert_eq!(status.untracked, 0);
  assert!(status
    .files
    .iter()
    .any(|entry| entry.path == "local.config.json" && entry.kind == "ignored"));

  local_ignore(&file, &locks()).unwrap();
  assert_eq!(
    exclude_text(&fixture).matches("/local.config.json").count(),
    1
  );
}

#[test]
fn local_ignore_of_a_directory_leaves_tracked_files_alone() {
  let fixture = fixture("local-ignore-dir");
  let _repo = init(&fixture);
  let kept = write(&fixture, "build/kept.txt", "one\n");
  commit_path(&root(&fixture), &kept, "first");
  write(&fixture, "build/out.txt", "x\n");
  write(&fixture, "build/kept.txt", "two\n");

  let dir = fixture.dir.join("build");
  local_ignore(&dir.to_string_lossy(), &locks()).unwrap();
  assert!(exclude_text(&fixture).lines().any(|line| line == "/build/"));

  let status = status_of(&root(&fixture)).unwrap();
  assert!(!status
    .files
    .iter()
    .any(|entry| entry.path == "build/out.txt" && entry.kind == "untracked"));
  // Ignore rules never apply to a tracked file: its change is still a change.
  assert!(status
    .files
    .iter()
    .any(|entry| entry.path == "build/kept.txt" && entry.workdir.as_deref() == Some("M")));
}

#[test]
fn local_ignore_refuses_a_tracked_path() {
  let fixture = fixture("local-ignore-tracked");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  commit_path(&root(&fixture), &file, "first");

  assert_eq!(local_ignore(&file, &locks()).unwrap_err(), "git_tracked");
  assert!(!exclude_text(&fixture).contains("/a.txt"));
}

#[test]
fn local_ignore_does_not_duplicate_a_gitignore_rule() {
  let fixture = fixture("local-ignore-gitignore");
  let _repo = init(&fixture);
  write(&fixture, ".gitignore", "*.log\n");
  let file = write(&fixture, "debug.log", "x\n");

  assert_eq!(
    local_ignore(&file, &locks()).unwrap_err(),
    "git_already_ignored"
  );
  assert!(!exclude_text(&fixture).contains("debug.log"));
}

#[test]
fn local_ignore_separates_its_line_from_an_unterminated_file() {
  let fixture = fixture("local-ignore-newline");
  let _repo = init(&fixture);
  fs::create_dir_all(fixture.dir.join(".git").join("info")).unwrap();
  fs::write(
    exclude_file(&fixture),
    "# a comment without a final newline",
  )
  .unwrap();
  let file = write(&fixture, "a.txt", "x\n");

  local_ignore(&file, &locks()).unwrap();
  assert!(exclude_text(&fixture).contains("\n/a.txt\n"));
  assert_eq!(status_of(&root(&fixture)).unwrap().untracked, 0);
}

#[test]
fn local_add_ignore_appends_patterns_once_and_rejects_invalid_lines() {
  let fixture = fixture("local-add-ignore");
  let _repo = init(&fixture);
  fs::create_dir_all(fixture.dir.join(".git").join("info")).unwrap();
  fs::write(exclude_file(&fixture), "# keep without a newline").unwrap();

  local_add_ignore(&root(&fixture), "  /dist-check/  ", &locks()).unwrap();
  local_add_ignore(&root(&fixture), "/dist-check/", &locks()).unwrap();
  assert_eq!(exclude_text(&fixture), "# keep without a newline\n/dist-check/\n");

  for bad in ["", "   ", "/a\n/b", "/a\r/b", "# comment"] {
    assert_eq!(
      local_add_ignore(&root(&fixture), bad, &locks()).unwrap_err(),
      "git_pattern_invalid"
    );
  }
  assert_eq!(exclude_text(&fixture), "# keep without a newline\n/dist-check/\n");
}

#[test]
fn local_unignore_removes_only_the_named_line_and_keeps_the_rest() {
  let fixture = fixture("local-unignore");
  let _repo = init(&fixture);
  fs::create_dir_all(fixture.dir.join(".git").join("info")).unwrap();
  fs::write(exclude_file(&fixture), "# keep\r\n/a.txt\r\n/nested/\r\n").unwrap();

  local_unignore(&root(&fixture), "/a.txt", &locks()).unwrap();
  assert_eq!(exclude_text(&fixture), "# keep\r\n/nested/\r\n");
  assert_eq!(
    local_unignore(&root(&fixture), "/a.txt", &locks()).unwrap_err(),
    "git_no_local_ignore"
  );
  assert_eq!(
    local_unignore(&root(&fixture), "", &locks()).unwrap_err(),
    "git_pattern_invalid"
  );
}

#[test]
fn local_ignore_escapes_pattern_characters_and_anchors_the_path() {
  let fixture = fixture("local-ignore-chars");
  let _repo = init(&fixture);
  let bracket = write(&fixture, "a[1].txt", "x\n");
  let hash = write(&fixture, "#note.txt", "x\n");

  local_ignore(&bracket, &locks()).unwrap();
  local_ignore(&hash, &locks()).unwrap();
  let text = exclude_text(&fixture);
  assert!(text.lines().any(|line| line == "/a\\[1\\].txt"));
  assert!(text.lines().any(|line| line == "/#note.txt"));
  assert_eq!(status_of(&root(&fixture)).unwrap().untracked, 0);
}

#[test]
fn assume_unchanged_hides_edits_and_can_be_cleared() {
  let fixture = fixture("assume-unchanged");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  commit_path(&root(&fixture), &file, "first");
  write(&fixture, "a.txt", "two\n");
  let entry = &status_of(&root(&fixture)).unwrap().files[0];
  assert_eq!(entry.workdir.as_deref(), Some("M"));

  assert_eq!(
    assume_unchanged(&root(&fixture), &[file.clone()], true, &locks()).unwrap(),
    1
  );
  assert!(status_of(&root(&fixture)).unwrap().files.is_empty());
  // The worktree is untouched: only the index's opinion of it changed.
  assert_eq!(fs::read_to_string(&file).unwrap(), "two\n");

  // The bit lives in the index file, so a fresh repository handle still sees it.
  let reopened = Repository::open(&fixture.dir).unwrap();
  let index = reopened.index().unwrap();
  let entry = index.get_path(Path::new("a.txt"), 0).unwrap();
  assert!(entry.flags & git2::IndexEntryFlag::VALID.bits() != 0);

  assert_eq!(
    assume_unchanged(&root(&fixture), &[file.clone()], false, &locks()).unwrap(),
    1
  );
  let entry = &status_of(&root(&fixture)).unwrap().files[0];
  assert_eq!(entry.workdir.as_deref(), Some("M"));
}

#[test]
fn assume_unchanged_keeps_the_staged_half_visible() {
  let fixture = fixture("assume-staged");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  commit_path(&root(&fixture), &file, "first");
  write(&fixture, "a.txt", "two\n");
  stage(&root(&fixture), &[file.clone()], &locks()).unwrap();
  write(&fixture, "a.txt", "three\n");

  assume_unchanged(&root(&fixture), &[file.clone()], true, &locks()).unwrap();
  let status = status_of(&root(&fixture)).unwrap();
  let entry = status
    .files
    .iter()
    .find(|file| file.path == "a.txt")
    .expect("the staged half is still a change");
  assert_eq!(entry.index.as_deref(), Some("M"));
  assert_eq!(entry.workdir, None);
}

#[test]
fn assume_unchanged_refuses_untracked_paths_and_an_empty_enable() {
  let fixture = fixture("assume-untracked");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");

  assert_eq!(
    assume_unchanged(&root(&fixture), &[file], true, &locks()).unwrap_err(),
    "git_untracked"
  );
  assert_eq!(
    assume_unchanged(&root(&fixture), &[], true, &locks()).unwrap_err(),
    "git_paths_empty"
  );
}

#[test]
fn local_view_and_state_describe_both_kinds_of_local_state() {
  let fixture = fixture("local-state");
  let _repo = init(&fixture);
  let tracked = write(&fixture, "kept.txt", "one\n");
  commit_path(&root(&fixture), &tracked, "first");
  write(&fixture, "kept.txt", "two\n");
  assume_unchanged(&root(&fixture), &[tracked.clone()], true, &locks()).unwrap();

  let ignored_dir = fixture.dir.join("build");
  fs::create_dir_all(&ignored_dir).unwrap();
  write(&fixture, "build/out.txt", "x\n");
  local_ignore(&ignored_dir.to_string_lossy(), &locks()).unwrap();

  let view = local_view(&root(&fixture)).unwrap();
  assert!(view.ignores.iter().any(|line| line == "/build/"));
  assert_eq!(view.assumed.len(), 1);
  assert_eq!(view.assumed[0].path, "kept.txt");
  assert!(!view.truncated);

  let state = local_state(&tracked).unwrap();
  assert_eq!(state.rel_path, "kept.txt");
  assert!(state.tracked);
  assert!(state.assumed);
  assert!(!state.ignored);
  assert_eq!(state.local_pattern, None);

  let inside = fixture.dir.join("build").join("out.txt");
  let state = local_state(&inside.to_string_lossy()).unwrap();
  assert!(!state.tracked);
  assert!(state.ignored);
  assert_eq!(state.local_pattern.as_deref(), Some("/build/"));

  let state = local_state(&ignored_dir.to_string_lossy()).unwrap();
  assert!(!state.tracked);
  assert!(state.ignored);
  assert_eq!(state.local_pattern.as_deref(), Some("/build/"));
}

#[test]
fn local_view_caps_its_pattern_list() {
  let fixture = fixture("local-view-cap");
  let _repo = init(&fixture);
  fs::create_dir_all(fixture.dir.join(".git").join("info")).unwrap();
  let text: String = (0..501).map(|n| format!("/file-{n}.txt\n")).collect();
  fs::write(exclude_file(&fixture), text).unwrap();

  let view = local_view(&root(&fixture)).unwrap();
  assert_eq!(view.ignores.len(), 500);
  assert!(view.truncated);
}

#[test]
fn amend_replaces_the_head_and_keeps_the_original_author() {
  let fixture = fixture("amend-author");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  commit_path(&root(&fixture), &file, "first");

  // The amend runs as someone else: the author must still be the person who wrote the commit,
  // while the committer records who rewrote it.
  let reopened = Repository::open(&fixture.dir).unwrap();
  let mut config = reopened.config().unwrap();
  config.set_str("user.name", "Later").unwrap();
  config.set_str("user.email", "later@example.com").unwrap();
  drop(config);

  write(&fixture, "a.txt", "two\n");
  stage(&root(&fixture), &[file.clone()], &locks()).unwrap();
  let result = amend_commit(&root(&fixture), "second", None, &locks()).unwrap();

  let repo = Repository::open(&fixture.dir).unwrap();
  let head = repo.head().unwrap().peel_to_commit().unwrap();
  assert_eq!(head.id().to_string(), result.oid);
  assert_eq!(
    head.message().ok().map(|text| text.trim_end()),
    Some("second")
  );
  assert_eq!(head.author().name().ok(), Some("Test"));
  assert_eq!(head.committer().name().ok(), Some("Later"));
  assert_eq!(head.parent_count(), 0);
  let blob = head
    .tree()
    .unwrap()
    .get_path(Path::new("a.txt"))
    .unwrap()
    .to_object(&repo)
    .unwrap();
  assert_eq!(blob.as_blob().unwrap().content(), b"two\n");
}

#[test]
fn amend_can_change_only_the_message() {
  let fixture = fixture("amend-message");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  commit_path(&root(&fixture), &file, "first");
  let before = head_commit(&root(&fixture)).unwrap().unwrap();
  let before_tree = Repository::open(&fixture.dir)
    .unwrap()
    .head()
    .unwrap()
    .peel_to_commit()
    .unwrap()
    .tree_id();

  let result = amend_commit(&root(&fixture), "first, reworded", None, &locks()).unwrap();
  let after = head_commit(&root(&fixture)).unwrap().unwrap();
  assert_eq!(after.oid, result.oid);
  assert_ne!(after.oid, before.oid);
  assert_eq!(after.message.trim_end(), "first, reworded");

  let after_tree = Repository::open(&fixture.dir)
    .unwrap()
    .head()
    .unwrap()
    .peel_to_commit()
    .unwrap()
    .tree_id();
  assert_eq!(before_tree, after_tree);
}

#[test]
fn amend_keeps_the_parent_of_a_non_root_commit() {
  let fixture = fixture("amend-parent");
  let _repo = init(&fixture);
  let first = write(&fixture, "a.txt", "one\n");
  commit_path(&root(&fixture), &first, "first");
  let first_oid = head_commit(&root(&fixture)).unwrap().unwrap().oid;
  let second = write(&fixture, "b.txt", "two\n");
  commit_path(&root(&fixture), &second, "second");

  let result = amend_commit(&root(&fixture), "second, reworded", None, &locks()).unwrap();
  let repo = Repository::open(&fixture.dir).unwrap();
  let head = repo.head().unwrap().peel_to_commit().unwrap();
  assert_eq!(head.id().to_string(), result.oid);
  assert_eq!(head.parent_count(), 1);
  assert_eq!(head.parent_id(0).unwrap().to_string(), first_oid);
}

#[test]
fn amend_with_nothing_to_change_is_refused() {
  let fixture = fixture("amend-noop");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  commit_path(&root(&fixture), &file, "first");

  assert_eq!(
    amend_commit(&root(&fixture), "first", None, &locks()).unwrap_err(),
    "git_nothing_to_amend"
  );
}

#[test]
fn amend_on_an_unborn_branch_is_refused() {
  let fixture = fixture("amend-unborn");
  let _repo = init(&fixture);

  assert!(head_commit(&root(&fixture)).unwrap().is_none());
  assert_eq!(
    amend_commit(&root(&fixture), "first", None, &locks()).unwrap_err(),
    "git_no_head"
  );
}

#[test]
fn amend_during_a_merge_is_refused() {
  let fixture = fixture("amend-merge");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  commit_path(&root(&fixture), &file, "first");
  let head = Repository::open(&fixture.dir)
    .unwrap()
    .head()
    .unwrap()
    .peel_to_commit()
    .unwrap()
    .id();
  fs::write(
    fixture.dir.join(".git").join("MERGE_HEAD"),
    format!("{head}\n"),
  )
  .unwrap();

  assert_eq!(
    amend_commit(&root(&fixture), "first", None, &locks()).unwrap_err(),
    "git_amend_merge"
  );
}

#[test]
fn head_commit_reports_the_message_the_amend_box_prefills() {
  let fixture = fixture("head-commit");
  let _repo = init(&fixture);
  let file = write(&fixture, "a.txt", "one\n");
  commit_path(&root(&fixture), &file, "first line\n\nbody");

  let head = head_commit(&root(&fixture)).unwrap().unwrap();
  assert_eq!(head.message.trim_end(), "first line\n\nbody");
  assert_eq!(head.short.len(), 8);
}

#[test]
fn remotes_can_be_added_edited_and_removed() {
  let fixture = fixture("remotes-manage");
  let _repo = init(&fixture);
  let added = save_remote(
    &root(&fixture),
    "origin",
    "https://example.com/a.git",
    &locks(),
  )
  .unwrap();
  assert_eq!(added.len(), 1);
  assert_eq!(added[0].name, "origin");
  assert_eq!(added[0].url, "https://example.com/a.git");
  assert_eq!(added[0].host.as_deref(), Some("example.com"));

  // The same name is an edit, not a second remote.
  let edited = save_remote(&root(&fixture), "origin", "git@example.com:b.git", &locks()).unwrap();
  assert_eq!(edited.len(), 1);
  // User info is stripped from what the panel displays, but the config keeps the exact URL.
  assert_eq!(edited[0].url, "example.com:b.git");
  let reopened = Repository::open(&fixture.dir).unwrap();
  assert_eq!(
    reopened.find_remote("origin").unwrap().url().unwrap(),
    "git@example.com:b.git"
  );
  drop(reopened);

  let removed = remove_remote(&root(&fixture), "origin", &locks()).unwrap();
  assert!(removed.is_empty());
  assert!(Repository::open(&fixture.dir)
    .unwrap()
    .find_remote("origin")
    .is_err());
}

#[test]
fn adding_a_path_to_gitignore_writes_one_anchored_line() {
  let fixture = fixture("repo-ignore");
  let _repo = init(&fixture);
  let file = write(
    &fixture,
    "build.log",
    "noise
",
  );
  let tracked = write(
    &fixture, "a.txt", "one
",
  );
  stage(&root(&fixture), &[tracked.clone()], &locks()).unwrap();
  let ignore_file = fixture.dir.join(".gitignore");

  repo_ignore(&file, &locks()).unwrap();
  let text = fs::read_to_string(&ignore_file).unwrap();
  assert!(text.lines().any(|line| line == "/build.log"), "{text}");

  // Clicking twice is one wish: the line is not written again.
  repo_ignore(&file, &locks()).unwrap();
  let again = fs::read_to_string(&ignore_file).unwrap();
  assert_eq!(again.matches("/build.log").count(), 1, "{again}");

  // A path in the index belongs to the repository, not to an ignore file.
  assert_eq!(repo_ignore(&tracked, &locks()).unwrap_err(), "git_tracked");
}

#[test]
fn a_clone_lands_in_the_named_folder_and_refuses_an_existing_one() {
  let origin = fixture("clone-origin");
  let _repo = init(&origin);
  let file = write(
    &origin,
    "a.txt",
    "from the remote
",
  );
  stage(&root(&origin), &[file], &locks()).unwrap();
  commit(&root(&origin), "first", None, &locks()).unwrap();

  let dest = fixture("clone-dest");
  let (sink, phases) = quiet();
  let out = clone_core(
    &root(&origin),
    &root(&dest),
    "copy",
    &AuthStore::default(),
    not_canceled(),
    sink,
  )
  .unwrap();
  assert_eq!(
    fs::read_to_string(Path::new(&out).join("a.txt")).unwrap(),
    "from the remote
"
  );
  assert!(phases.lock().unwrap().iter().any(|phase| phase == "done"));

  // The name is the folder: a second clone into it is refused rather than merged into it.
  let (sink, _) = quiet();
  assert_eq!(
    clone_core(
      &root(&origin),
      &root(&dest),
      "copy",
      &AuthStore::default(),
      not_canceled(),
      sink,
    )
    .unwrap_err(),
    "git_clone_exists"
  );
}

/// The folder is named by the reader now, so a path that is not there has to say so rather
/// than fall back to the window's own folder. Checked before the network is touched.
#[test]
fn a_clone_refuses_a_missing_folder() {
  let dest = fixture("clone-missing-dest");
  let base = root(&dest);
  let missing = Path::new(&base).join("no-such-folder");
  let (sink, _) = quiet();
  assert_eq!(
    clone_core(
      "https://example.invalid/repo.git",
      &missing.to_string_lossy(),
      "copy",
      &AuthStore::default(),
      not_canceled(),
      sink,
    )
    .unwrap_err(),
    "git_clone_folder"
  );
}

#[test]
fn a_remote_needs_a_valid_name_and_a_url() {
  let fixture = fixture("remotes-invalid");
  let _repo = init(&fixture);
  for name in ["", "a b", "-origin", "a/b"] {
    assert_eq!(
      save_remote(&root(&fixture), name, "https://example.com/a.git", &locks()).unwrap_err(),
      "git_remote_name"
    );
  }
  assert_eq!(
    save_remote(&root(&fixture), "origin", "   ", &locks()).unwrap_err(),
    "git_remote_url"
  );
  assert_eq!(
    remove_remote(&root(&fixture), "origin", &locks()).unwrap_err(),
    "git_remote_missing"
  );
}

/// A remote's name is its identity in the configuration, so it is editable like the address: the
/// rename rewrites the config and carries the tracking refs, and the branch list keeps working.
#[test]
fn renaming_a_remote_moves_its_config_and_tracking_refs() {
  let fixture = fixture("remote-rename");
  let repo = init(&fixture);
  save_remote(&root(&fixture), "origin", "https://example.com/a.git", &locks()).unwrap();
  write(&fixture, "a.txt", "one\n");
  commit_all(&repo, "first");
  let head = repo.head().unwrap().peel_to_commit().unwrap();
  // What a fetch would have left behind: one branch, and the symbolic HEAD a clone writes.
  repo
    .reference("refs/remotes/origin/main", head.id(), true, "test")
    .unwrap();
  repo
    .reference_symbolic(
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
      true,
      "test",
    )
    .unwrap();

  let list = rename_remote(&root(&fixture), "origin", "upstream", &locks()).unwrap();
  assert_eq!(list.len(), 1);
  assert_eq!(list[0].name, "upstream");
  // The address is carried over rather than treated as a new remote.
  assert_eq!(list[0].url, "https://example.com/a.git");
  assert!(repo.find_remote("origin").is_err());
  assert!(repo.find_reference("refs/remotes/origin/main").is_err());
  let moved = repo.find_reference("refs/remotes/upstream/main").unwrap();
  assert_eq!(moved.target(), Some(head.id()));
  let symbolic = repo.find_reference("refs/remotes/upstream/HEAD").unwrap();
  assert_eq!(
    symbolic.symbolic_target().unwrap(),
    Some("refs/remotes/upstream/main")
  );

  // A name another remote already holds, or one git cannot store, is refused untouched.
  save_remote(&root(&fixture), "origin", "https://example.com/b.git", &locks()).unwrap();
  assert_eq!(
    rename_remote(&root(&fixture), "origin", "upstream", &locks()).unwrap_err(),
    "git_remote_exists"
  );
  assert_eq!(
    rename_remote(&root(&fixture), "upstream", "a b", &locks()).unwrap_err(),
    "git_remote_name"
  );
  assert_eq!(
    rename_remote(&root(&fixture), "gone", "kept", &locks()).unwrap_err(),
    "git_remote_missing"
  );
}

/// The default remote is a remembered choice in this clone's config: it answers when nothing else
/// names a remote, it follows a rename, and removing the remote clears it.
#[test]
fn a_default_remote_is_remembered_and_follows_the_remote() {
  let fixture = fixture("remote-default");
  let repo = init(&fixture);
  save_remote(&root(&fixture), "origin", "https://example.com/a.git", &locks()).unwrap();
  save_remote(&root(&fixture), "backup", "https://example.com/b.git", &locks()).unwrap();

  let list = set_default_remote(&root(&fixture), Some("backup"), &locks()).unwrap();
  assert!(list.iter().any(|item| item.name == "backup" && item.is_default));
  assert!(!list.iter().any(|item| item.name == "origin" && item.is_default));
  // The fallback order asks the stored default before `origin`.
  assert_eq!(remote_name(&repo, None).unwrap(), "backup");

  // A rename keeps the choice: the setting names a remote, so it moves with it.
  rename_remote(&root(&fixture), "backup", "mirror", &locks()).unwrap();
  assert_eq!(remote_name(&repo, None).unwrap(), "mirror");

  // Removing the remote clears the choice rather than leaving a name that is gone.
  remove_remote(&root(&fixture), "mirror", &locks()).unwrap();
  assert_eq!(remote_name(&repo, None).unwrap(), "origin");

  // An explicit clear works, and a name no remote holds is refused.
  set_default_remote(&root(&fixture), Some("origin"), &locks()).unwrap();
  let list = set_default_remote(&root(&fixture), None, &locks()).unwrap();
  assert!(!list.iter().any(|item| item.is_default));
  assert_eq!(
    set_default_remote(&root(&fixture), Some("gone"), &locks()).unwrap_err(),
    "git_remote_missing"
  );
}

/// `git pull` never asked for a clean work tree: it minds only the files it writes. An edit to a
/// file the incoming side leaves alone survives a pull, an edit it would overwrite is refused with
/// its own message, and staged work blocks only the merge path, whose commit is built from the
/// index.
#[test]
fn a_pull_leaves_unrelated_edits_alone_and_refuses_only_what_it_would_overwrite() {
  let remote = Fixture {
    dir: {
      let dir =
        std::env::temp_dir().join(format!("wrolp-git-pull-dirty-{}", std::process::id()));
      let _ = fs::remove_dir_all(&dir);
      fs::create_dir_all(&dir).unwrap();
      Repository::init_bare(&dir).unwrap();
      dir
    },
  };
  let url = remote.dir.to_string_lossy().into_owned();

  let a = fixture("pull-dirty-a");
  let repo_a = Repository::init(&a.dir).unwrap();
  set_identity(&repo_a);
  add_remote(&repo_a, "origin", &url);
  write(&a, "shared.txt", "base\n");
  write(&a, "other.txt", "keep\n");
  commit_all(&repo_a, "base");
  push_now(&root(&a));
  let branch = repo_a.head().unwrap().shorthand().unwrap().to_string();
  Repository::open_bare(&remote.dir)
    .unwrap()
    .set_head(&format!("refs/heads/{branch}"))
    .unwrap();

  let b = fixture("pull-dirty-b");
  let repo_b = Repository::clone(&url, &b.dir).unwrap();
  set_identity(&repo_b);
  write(&b, "other.txt", "theirs\n");
  commit_all(&repo_b, "their edit");
  push_now(&root(&b));

  // The pull writes another file; the local edit here is somebody else's business.
  write(&a, "shared.txt", "local edit\n");
  let (sink, _) = quiet();
  let outcome = pull_core(
    &root(&a),
    None,
    &AuthStore::default(),
    None,
    &GitLocks::default(),
    not_canceled(),
    sink,
  )
  .unwrap();
  assert_eq!(outcome.result, "fast_forward");
  assert_eq!(
    fs::read_to_string(a.dir.join("other.txt")).unwrap(),
    "theirs\n"
  );
  assert_eq!(
    fs::read_to_string(a.dir.join("shared.txt")).unwrap(),
    "local edit\n"
  );

  // The same pull over an edit to the file it writes is refused, and nothing moves.
  write(&b, "shared.txt", "remote\n");
  commit_all(&repo_b, "their shared");
  push_now(&root(&b));
  let before = repo_a.head().unwrap().peel_to_commit().unwrap().id();
  let (sink, _) = quiet();
  let refused = match pull_core(
    &root(&a),
    None,
    &AuthStore::default(),
    None,
    &GitLocks::default(),
    not_canceled(),
    sink,
  ) {
    Err(code) => code,
    Ok(_) => panic!("a pull that would overwrite an edit must be refused"),
  };
  assert_eq!(refused, "git_pull_dirty");
  assert_eq!(
    repo_a.head().unwrap().peel_to_commit().unwrap().id(),
    before
  );
  assert_eq!(
    fs::read_to_string(a.dir.join("shared.txt")).unwrap(),
    "local edit\n"
  );

  // A real merge builds its commit from the index, so staged work blocks it instead of riding
  // along inside the merge commit.
  write(&a, "shared.txt", "local shared\n");
  commit_all(&repo_a, "local shared");
  write(&a, "other.txt", "staged\n");
  stage(
    &root(&a),
    &[a.dir.join("other.txt").to_string_lossy().into_owned()],
    &locks(),
  )
  .unwrap();
  let (sink, _) = quiet();
  let refused = match pull_core(
    &root(&a),
    None,
    &AuthStore::default(),
    None,
    &GitLocks::default(),
    not_canceled(),
    sink,
  ) {
    Err(code) => code,
    Ok(_) => panic!("a merge over staged changes must be refused"),
  };
  assert_eq!(refused, "git_pull_staged");
  assert_eq!(status_of(&root(&a)).unwrap().repo.state, "clean");
}

/// A stored default is where a push goes even when the branch tracks another remote — the weight
/// git gives `remote.pushDefault` over `branch.<name>.remote`.
#[test]
fn a_push_follows_the_default_remote_over_the_branch_upstream() {
  let primary = Fixture {
    dir: {
      let dir =
        std::env::temp_dir().join(format!("wrolp-git-push-default-a-{}", std::process::id()));
      let _ = fs::remove_dir_all(&dir);
      fs::create_dir_all(&dir).unwrap();
      Repository::init_bare(&dir).unwrap();
      dir
    },
  };
  let backup = Fixture {
    dir: {
      let dir =
        std::env::temp_dir().join(format!("wrolp-git-push-default-b-{}", std::process::id()));
      let _ = fs::remove_dir_all(&dir);
      fs::create_dir_all(&dir).unwrap();
      Repository::init_bare(&dir).unwrap();
      dir
    },
  };

  let work = fixture("push-default");
  let repo = Repository::init(&work.dir).unwrap();
  set_identity(&repo);
  add_remote(&repo, "origin", &primary.dir.to_string_lossy());
  add_remote(&repo, "backup", &backup.dir.to_string_lossy());
  write(&work, "a.txt", "one\n");
  commit_all(&repo, "first");
  // The first push is what gives the branch an upstream; that is the claim the default overrides.
  push_now(&root(&work));
  let branch = repo.head().unwrap().shorthand().unwrap().to_string();
  let tracked = repo
    .find_branch(&branch, git2::BranchType::Local)
    .unwrap()
    .upstream()
    .unwrap()
    .get()
    .name()
    .unwrap()
    .to_string();
  assert_eq!(tracked, format!("refs/remotes/origin/{branch}"));

  set_default_remote(&root(&work), Some("backup"), &locks()).unwrap();
  let first = repo.head().unwrap().target().unwrap();
  write(&work, "a.txt", "two\n");
  commit_all(&repo, "second");
  push_now(&root(&work));
  let head = repo.head().unwrap().target().unwrap();

  let backup_tip = Repository::open_bare(&backup.dir)
    .unwrap()
    .find_reference(&format!("refs/heads/{branch}"))
    .unwrap()
    .target();
  assert_eq!(backup_tip, Some(head));
  let primary_tip = Repository::open_bare(&primary.dir)
    .unwrap()
    .find_reference(&format!("refs/heads/{branch}"))
    .unwrap()
    .target();
  assert_eq!(primary_tip, Some(first));

  // The push went to the default remote, so the ahead counter compares against that remote's
  // copy of the branch and reads zero — the configured upstream on origin is still behind.
  let head = status_of(&root(&work)).unwrap().repo.head;
  assert_eq!(head.ahead, 0);
  assert_eq!(head.behind, 0);
}
