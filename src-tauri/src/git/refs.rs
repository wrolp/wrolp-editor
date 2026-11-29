//! Moving and removing references from the history view: reset the current branch to an older
//! commit, check a commit out detached (a tag is a name for a commit), and delete a tag.
//!
//! Reset is the one destructive operation here, so it is gated the same way a discard is: the
//! whole thing asks for a mode, and `hard` — the one that touches the working tree — refuses a
//! dirty tree rather than silently throwing the changes away.

use git2::ResetType;
use tauri::State;

use super::status::is_dirty;
use super::{discover, fail, GitLocks};

/// A reset target and mode, one Tauri command for all three flavours.
#[tauri::command(async)]
pub fn git_reset(
  root: String,
  oid: String,
  mode: String,
  locks: State<'_, GitLocks>,
) -> Result<(), String> {
  reset_to(&root, &oid, &mode, &locks)
}

pub(crate) fn reset_to(root: &str, oid: &str, mode: &str, locks: &GitLocks) -> Result<(), String> {
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  if opened.repo.state() != git2::RepositoryState::Clean {
    return Err("git_state_busy".into());
  }
  let kind = match mode {
    "soft" => ResetType::Soft,
    "mixed" => ResetType::Mixed,
    "hard" => ResetType::Hard,
    _ => return Err("git_reset_unknown".into()),
  };
  // `hard` rewrites the working tree: changes there would be gone, so they must be a decision
  // the reader already made, not an accident. soft and mixed leave the files alone.
  if kind == ResetType::Hard && is_dirty(&opened.repo)? {
    return Err("git_dirty".into());
  }
  let target = git2::Oid::from_str(oid).map_err(|_| "git_rev_missing".to_string())?;
  let commit = opened
    .repo
    .find_commit(target)
    .map_err(|_| "git_rev_missing".to_string())?;
  // `checkout_opts` is what makes `hard` actually rewrite the working tree; with `None` the
  // index moves but the files stay, which would silently keep a discarded commit's changes.
  opened
    .repo
    .reset(
      &commit.as_object(),
      kind,
      Some(git2::build::CheckoutBuilder::new().force()),
    )
    .map_err(|e| fail("reset", e))
}

/// Check a commit out with a detached HEAD, which is how a tag is opened: the tag is a name,
/// and the working tree should show its commit without pretending a branch points at it.
#[tauri::command(async)]
pub fn git_checkout_commit(
  root: String,
  oid: String,
  locks: State<'_, GitLocks>,
) -> Result<(), String> {
  checkout_commit(&root, &oid, &locks)
}

pub(crate) fn checkout_commit(root: &str, oid: &str, locks: &GitLocks) -> Result<(), String> {
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  if opened.repo.state() != git2::RepositoryState::Clean {
    return Err("git_state_busy".into());
  }
  if is_dirty(&opened.repo)? {
    return Err("git_dirty".into());
  }
  let target = git2::Oid::from_str(oid).map_err(|_| "git_rev_missing".to_string())?;
  let commit = opened
    .repo
    .find_commit(target)
    .map_err(|_| "git_rev_missing".to_string())?;
  opened
    .repo
    .set_head_detached(commit.id())
    .map_err(|e| fail("checkout", e))?;
  opened
    .repo
    .checkout_head(Some(git2::build::CheckoutBuilder::new().force()))
    .map_err(|e| fail("checkout", e))
}

/// Delete a local tag. Annotated and lightweight tags are the same `refs/tags/` reference here.
#[tauri::command(async)]
pub fn git_delete_tag(root: String, name: String, locks: State<'_, GitLocks>) -> Result<(), String> {
  delete_tag(&root, &name, &locks)
}

pub(crate) fn delete_tag(root: &str, name: &str, locks: &GitLocks) -> Result<(), String> {
  let opened = discover(root)?;
  let _guard = locks.acquire(&opened.workdir)?;
  let mut reference = opened
    .repo
    .find_reference(&format!("refs/tags/{name}"))
    .map_err(|_| "git_tag_missing".to_string())?;
  reference
    .delete()
    .map_err(|e| fail("tag", e))
}
