//! Commit log and the file list of one commit.
//!
//! The log is read page by page: a repository with a long history must not make the panel wait
//! for all of it, and the first screen only ever needs the newest commits.

use git2::{Commit, Delta, Oid, ReferenceType, Repository, Revwalk, Sort};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

use super::{abs_of, discover, fail, git_path, iso_time, rel_of, short_oid, MAX_STATUS_ENTRIES};

/// A name pointing at a commit, so a graph can label its tips.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RefLabel {
  pub name: String,
  /// `head`, `local`, `remote` or `tag`.
  pub kind: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
  pub oid: String,
  pub short: String,
  pub summary: String,
  pub message: String,
  pub author: String,
  pub email: String,
  /// ISO-8601 in UTC, formatted by the same reader as the version timeline.
  pub time: String,
  pub parents: Vec<String>,
  /// What points here, HEAD first, then local branches, remotes and tags. Empty is ordinary: a
  /// commit in the middle of a history carries no name at all.
  pub refs: Vec<RefLabel>,
  /// The name the file a history was narrowed to carried at this commit, when the request named
  /// one. It differs from the requested path on the commits written before a rename, and it is
  /// what lets the page tell that one file apart from the others a commit touched.
  pub focus_path: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CommitFile {
  pub path: String,
  pub old_path: Option<String>,
  /// A, M, D, R, C, T, U or X.
  pub status: String,
  pub abs: String,
  /// Lines added and deleted in this file, counted the way `git log --stat` does. Zero for a
  /// binary file: there are no lines to count.
  pub added: u32,
  pub deleted: u32,
}

#[tauri::command]
pub async fn git_log(
  root: String,
  limit: Option<u32>,
  skip: Option<u32>,
  all: Option<bool>,
) -> Result<Vec<LogEntry>, String> {
  // A topological walk is laid out over everything the refs reach before the first row comes
  // back, so this is the heaviest read the panel makes and the one that must not hold a worker.
  super::blocking("log", move || {
    log_page(&root, limit, skip, all.unwrap_or(false))
  })
  .await
}

/// One filtered page for the management page.
///
/// The sidebar keeps `git_log`: it shows everything, never filters, and knows nothing about a
/// scope. This shape is for the page that does — besides the rows, it has to say how much of the
/// history was read and whether anything is left, or a filtered list cannot decide between "the
/// walk ended" and "the ceiling stopped it".
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LogPage {
  pub entries: Vec<LogEntry>,
  /// Commits the walk looked at, including every one the text filter rejected.
  pub scanned: u32,
  /// True when the walk reached the end of the reachable history instead of a page boundary.
  pub reached_end: bool,
  /// True when the scan ceiling stopped the walk before the end could be known.
  pub scan_capped: bool,
}

/// How many commits one filtered request may read. A path filter costs a tree diff per commit,
/// so a rare match in a long history must stop with an honest "narrow the filter" instead of
/// walking a hundred thousand commits on a keystroke.
pub(crate) const MAX_SCAN: u32 = 20_000;

/// A page of history narrowed by scope, text and one path.
///
/// `scope` is `all`, `head`, or `ref:<name>`; `text` matches the message, the author's name or
/// email, or the start of the commit hash; `path` keeps only the commits that changed that one
/// file (repository-relative or an absolute path inside the work tree), following the file back
/// through its renames the way `git log --follow` does. Filtering happens inside the walk, so
/// `skip` counts matches rather than raw commits: the page that asks for the next batch must not
/// count the rows the filter rejected.
#[tauri::command]
pub async fn git_log_page(
  root: String,
  limit: Option<u32>,
  skip: Option<u32>,
  scope: Option<String>,
  text: Option<String>,
  path: Option<String>,
) -> Result<LogPage, String> {
  super::blocking("log", move || {
    log_page_filtered(
      &root,
      limit,
      skip,
      scope.as_deref(),
      text.as_deref(),
      path.as_deref(),
    )
  })
  .await
}

pub(crate) fn log_page_filtered(
  root: &str,
  limit: Option<u32>,
  skip: Option<u32>,
  scope: Option<&str>,
  text: Option<&str>,
  path: Option<&str>,
) -> Result<LogPage, String> {
  let opened = discover(root)?;
  let limit = limit.unwrap_or(50).clamp(1, 200) as usize;
  let skip = skip.unwrap_or(0) as usize;
  let needle = text.unwrap_or_default().trim().to_lowercase();
  let scope = scope.map(str::trim).filter(|value| !value.is_empty()).unwrap_or("all");
  let path_filter = path
    .map(|value| repo_filter_path(&opened.workdir, value))
    .transpose()?
    .flatten();
  // The names the requested file has carried, current one first. It grows as the walk meets the
  // commits that renamed it.
  let mut follow = path_filter.map(PathFollow::new);

  let mut walk = opened.repo.revwalk().map_err(|e| fail("log", e))?;
  if !push_scope(&opened.repo, &mut walk, scope)? {
    // An unborn HEAD with nothing else to walk: an empty page, not an error.
    return Ok(LogPage {
      entries: Vec::new(),
      scanned: 0,
      reached_end: true,
      scan_capped: false,
    });
  }
  // The graph leans on this order: a row only ever draws edges to rows below it. A filtered
  // list keeps the same walk, so the order is still the one `git log` would print.
  walk
    .set_sorting(Sort::TOPOLOGICAL | Sort::TIME)
    .map_err(|e| fail("log", e))?;

  let labels = ref_labels(&opened.repo);
  let mut entries = Vec::new();
  let mut matched = 0usize;
  let mut scanned = 0u32;
  let mut reached_end = true;
  let mut scan_capped = false;

  for oid in walk {
    if scanned >= MAX_SCAN {
      reached_end = false;
      scan_capped = true;
      break;
    }
    let Ok(oid) = oid else { continue };
    scanned += 1;
    let Ok(commit) = opened.repo.find_commit(oid) else { continue };
    // The rename chain is a property of the history, not of the filters: it has to be walked for
    // every commit the walk reaches, including the ones the text box rejects. Asking `touches`
    // first is what keeps a rename commit that fails the search from cutting the file's history
    // in two at the move.
    let focus = match follow.as_mut() {
      Some(follow) => match follow.touches(&opened.repo, &commit) {
        Some(focus) => Some(focus),
        None => continue,
      },
      None => None,
    };
    if !matches_text(&commit, &needle) {
      continue;
    }
    if matched < skip {
      matched += 1;
      continue;
    }
    // One match beyond the page is all it takes to know another page exists; reading it is
    // wasted work, and the row itself is not shown.
    if entries.len() >= limit {
      reached_end = false;
      break;
    }
    let mut row = entry(&commit, labels.get(&oid).cloned().unwrap_or_default());
    if let Some(focus) = focus.as_deref() {
      row.focus_path = Some(git_path(focus));
    }
    entries.push(row);
    matched += 1;
  }

  Ok(LogPage {
    entries,
    scanned,
    reached_end,
    scan_capped,
  })
}

/// The repository-relative path a history filter names. A path the caller already has relative
/// to the work tree is accepted as-is (with either separator); an absolute path is resolved the
/// same way a diff or status call resolves it, so it can never escape the work tree.
fn repo_filter_path(workdir: &Path, raw: &str) -> Result<Option<PathBuf>, String> {
  let trimmed = raw.trim();
  if trimmed.is_empty() {
    return Ok(None);
  }
  let candidate = Path::new(trimmed);
  if candidate.is_absolute() {
    return rel_of(workdir, trimmed).map(Some);
  }
  let cleaned = trimmed.replace('\\', "/");
  let mut out = PathBuf::new();
  for component in Path::new(&cleaned).components() {
    match component {
      Component::Normal(part) => out.push(part),
      _ => return Err("git_path_outside".into()),
    }
  }
  if out.as_os_str().is_empty() {
    Ok(None)
  } else {
    Ok(Some(out))
  }
}

/// The names one file has carried while the walk moves back through its history.
///
/// The walk starts with the path the caller asked about and gains the earlier name each time a
/// commit turns out to be the rename that introduced the current one — the same rewrite `git log
/// --follow` makes. Without it the history of a moved file starts at the move, and everything
/// written under the old name is silently left out.
struct PathFollow {
  paths: Vec<PathBuf>,
}

impl PathFollow {
  fn new(path: PathBuf) -> Self {
    Self { paths: vec![path] }
  }

  /// Whether this commit changed the file against its first parent, and the name the commit holds
  /// it under. When the current name appears or disappears at the commit, that is also where a
  /// rename is looked for.
  fn touches(&mut self, repo: &Repository, commit: &Commit<'_>) -> Option<PathBuf> {
    let Ok(tree) = commit.tree() else {
      return None;
    };
    let parent = commit.parent(0).ok();
    let parent_tree = parent.as_ref().and_then(|parent| parent.tree().ok());
    let mut changed: Vec<PathBuf> = Vec::new();
    let mut changed_name = false;
    for path in &self.paths {
      let current = tree.get_path(path).ok();
      let previous = parent_tree
        .as_ref()
        .and_then(|tree| tree.get_path(path).ok());
      let touched = match (previous, current) {
        (None, None) => false,
        // A root commit counts the path as added; a deletion still belongs to the file's story.
        (None, Some(_)) | (Some(_), None) => {
          changed_name = true;
          true
        }
        (Some(before), Some(after)) => {
          before.id() != after.id() || before.filemode() != after.filemode()
        }
      };
      if touched {
        changed.push(path.clone());
      }
    }
    if changed.is_empty() {
      return None;
    }
    // A rename is invisible to the lookups above: compared path by path the new name reads as an
    // add and the old one as a delete, with nothing tying the two together. Only a tree diff can
    // pair them, and only the commit that moved the file is worth paying for one.
    if changed_name {
      self.follow_rename(repo, parent_tree.as_ref(), &tree);
    }
    // A name the commit still holds is the one its own file list shows; a rename leaves the file
    // under the new name and the old one gone, and a deletion leaves only the old name to report.
    Some(
      changed
        .iter()
        .find(|path| tree.get_path(path).is_ok())
        .cloned()
        .unwrap_or_else(|| changed[0].clone()),
    )
  }

  /// Add the name a rename at this commit moved the file from, so its earlier commits match too.
  fn follow_rename(
    &mut self,
    repo: &Repository,
    parent_tree: Option<&git2::Tree<'_>>,
    tree: &git2::Tree<'_>,
  ) {
    // A root commit holds no earlier name: there is nothing to follow past it.
    let Some(parent_tree) = parent_tree else {
      return;
    };
    let Ok(mut diff) = repo.diff_tree_to_tree(Some(parent_tree), Some(tree), None) else {
      return;
    };
    // The default find options come from the repository's `diff.renames`, which a reader can
    // switch off; following a file's history must not depend on that setting.
    let mut find = git2::DiffFindOptions::new();
    find.renames(true);
    if diff.find_similar(Some(&mut find)).is_err() {
      return;
    }
    for delta in diff.deltas() {
      // Only a rename moves the file itself. A copy leaves the old name in place with a history
      // of its own, which is not this file's to claim.
      if delta.status() != Delta::Renamed {
        continue;
      }
      let Some(new_path) = delta.new_file().path() else {
        continue;
      };
      if !self.paths.iter().any(|known| known.as_path() == new_path) {
        continue;
      }
      if let Some(old_path) = delta.old_file().path() {
        if !self.paths.iter().any(|known| known.as_path() == old_path) {
          self.paths.push(old_path.to_path_buf());
        }
      }
    }
  }
}

/// Push the walk's starting points for a scope. `ref:<name>` accepts a local branch, a
/// remote-tracking branch, a tag or any revision git itself would resolve; the first match wins.
fn push_scope(repo: &Repository, walk: &mut Revwalk<'_>, scope: &str) -> Result<bool, String> {
  if scope == "head" {
    return Ok(walk.push_head().is_ok());
  }
  let Some(name) = scope.strip_prefix("ref:") else {
    return Ok(push_points(repo, walk, true));
  };
  let name = name.trim();
  if name.is_empty() {
    return Err("git_rev_missing".into());
  }
  let commit = ["refs/heads/", "refs/remotes/", "refs/tags/"]
    .iter()
    .find_map(|prefix| {
      repo.find_reference(&format!("{prefix}{name}"))
        .ok()
        .and_then(|reference| reference.peel_to_commit().ok())
    })
    .or_else(|| {
      repo.revparse_single(name)
        .ok()
        .and_then(|object| object.peel_to_commit().ok())
    })
    .ok_or_else(|| "git_rev_missing".to_string())?;
  walk.push(commit.id()).map_err(|e| fail("log", e))?;
  Ok(true)
}

/// Whether one commit passes the quick search. An empty needle passes everything.
fn matches_text(commit: &Commit<'_>, needle: &str) -> bool {
  if needle.is_empty() {
    return true;
  }
  let author = commit.author();
  let fields = [author.name(), author.email(), commit.message()];
  if fields
    .iter()
    .flatten()
    .any(|value| value.to_lowercase().contains(needle))
  {
    return true;
  }
  // A hash is matched from its start: a short string that appears inside another commit's hash
  // is not that commit. Four characters is the shortest prefix worth calling a search.
  needle.len() >= 4
    && needle.chars().all(|c| c.is_ascii_hexdigit())
    && commit.id().to_string().starts_with(needle)
}

/// One page of the log.
///
/// `all` decides what the walk starts from: HEAD alone, or every branch, tag and remote-tracking
/// ref. The default stays HEAD-only because that is what the panel has always shown; a graph needs
/// the rest, or a merge has a second parent that was never loaded and nothing to join.
pub(crate) fn log_page(
  root: &str,
  limit: Option<u32>,
  skip: Option<u32>,
  all: bool,
) -> Result<Vec<LogEntry>, String> {
  let opened = discover(root)?;
  let limit = limit.unwrap_or(50).clamp(1, 200) as usize;
  let skip = skip.unwrap_or(0) as usize;
  let mut walk = opened.repo.revwalk().map_err(|e| fail("log", e))?;
  if !push_points(&opened.repo, &mut walk, all) {
    // Unborn HEAD and nothing else to walk: an empty timeline, not an error.
    return Ok(Vec::new());
  }
  // Time alone leaves commits made within the same second in whatever order the walker
  // reached them; topology keeps a linear history strictly parent-after-child, so `git log`
  // order is the one the user expects even for a burst of commits. A graph leans on this too:
  // a row only ever draws edges to rows below it.
  walk
    .set_sorting(Sort::TOPOLOGICAL | Sort::TIME)
    .map_err(|e| fail("log", e))?;

  let labels = ref_labels(&opened.repo);
  let mut out = Vec::new();
  for (index, oid) in walk.enumerate() {
    if index < skip {
      continue;
    }
    if out.len() >= limit {
      break;
    }
    let oid = oid.map_err(|e| fail("log", e))?;
    let commit = opened.repo.find_commit(oid).map_err(|e| fail("log", e))?;
    out.push(entry(
      &commit,
      labels.get(&oid).cloned().unwrap_or_default(),
    ));
  }
  Ok(out)
}

/// Every starting point of the walk: HEAD alone, or every branch, tag and remote-tracking ref.
///
/// Returns false when nothing could be pushed, which is how an unborn repository reads as an
/// empty timeline. A reference that cannot be peeled — a tag on a blob, a damaged ref — is
/// skipped rather than failing the whole page.
fn push_points(repo: &Repository, walk: &mut Revwalk<'_>, all: bool) -> bool {
  let mut pushed = walk.push_head().is_ok();
  if !all {
    return pushed;
  }
  let Ok(references) = repo.references() else {
    return pushed;
  };
  for reference in references.flatten() {
    // `origin/HEAD` and friends are symbolic: they name another ref rather than a commit, and
    // pushing one would only add a second chip to the same tip.
    if reference.kind() != Some(ReferenceType::Direct) {
      continue;
    }
    let Ok(name) = reference.name() else {
      continue;
    };
    if !(name.starts_with("refs/heads/")
      || name.starts_with("refs/remotes/")
      || name.starts_with("refs/tags/"))
    {
      continue;
    }
    // Annotated tags point at a tag object; the walk needs the commit behind it.
    let Ok(commit) = reference.peel_to_commit() else {
      continue;
    };
    if walk.push(commit.id()).is_ok() {
      pushed = true;
    }
  }
  pushed
}

/// The names each commit carries, keyed by id. Built once per call: asking per commit would walk
/// every reference once per row.
fn ref_labels(repo: &Repository) -> HashMap<Oid, Vec<RefLabel>> {
  let mut map: HashMap<Oid, Vec<RefLabel>> = HashMap::new();
  // HEAD is its own label even when it is attached: the graph draws its ring on this commit, and
  // a detached HEAD has no branch label at all to fall back on.
  if let Ok(head) = repo.head() {
    if let Ok(commit) = head.peel_to_commit() {
      push_label(&mut map, commit.id(), "HEAD", "head");
    }
  }
  if let Ok(references) = repo.references() {
    for reference in references.flatten() {
      if reference.kind() != Some(ReferenceType::Direct) {
        continue;
      }
      let Ok(name) = reference.name() else {
        continue;
      };
      let (kind, short) = if let Some(rest) = name.strip_prefix("refs/heads/") {
        ("local", rest)
      } else if let Some(rest) = name.strip_prefix("refs/remotes/") {
        ("remote", rest)
      } else if let Some(rest) = name.strip_prefix("refs/tags/") {
        ("tag", rest)
      } else {
        continue;
      };
      let Ok(commit) = reference.peel_to_commit() else {
        continue;
      };
      push_label(&mut map, commit.id(), short, kind);
    }
  }
  for labels in map.values_mut() {
    labels.sort_by(|a, b| {
      rank(&a.kind)
        .cmp(&rank(&b.kind))
        .then_with(|| a.name.cmp(&b.name))
    });
  }
  map
}

fn push_label(map: &mut HashMap<Oid, Vec<RefLabel>>, oid: Oid, name: &str, kind: &str) {
  map.entry(oid).or_default().push(RefLabel {
    name: name.to_string(),
    kind: kind.to_string(),
  });
}

/// Chip order on a row: HEAD, then the branches, then what is further away.
fn rank(kind: &str) -> u8 {
  match kind {
    "head" => 0,
    "local" => 1,
    "remote" => 2,
    _ => 3,
  }
}

/// The paths a commit changed against its first parent. A root commit has no parent to be
/// compared with, so every path it holds is shown as added.
#[tauri::command]
pub async fn git_commit_files(root: String, rev: String) -> Result<Vec<CommitFile>, String> {
  super::blocking("commit_files", move || commit_files(&root, &rev)).await
}

pub(crate) fn commit_files(root: &str, rev: &str) -> Result<Vec<CommitFile>, String> {
  let opened = discover(root)?;
  let commit = opened
    .repo
    .revparse_single(rev)
    .and_then(|object| object.peel_to_commit())
    .map_err(|e| fail("rev", e))?;
  let tree = commit.tree().map_err(|e| fail("tree", e))?;
  let parent_tree = commit.parent(0).ok().and_then(|parent| parent.tree().ok());
  let mut diff = opened
    .repo
    .diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), None)
    .map_err(|e| fail("diff", e))?;
  // Without this a move is two deltas, a delete and an add; `commit_stats` already asks for
  // similarity so the history column and this list have to agree on the same single rename.
  let _ = diff.find_similar(None);

  let mut files = Vec::new();
  for (index, delta) in diff.deltas().enumerate() {
    if index >= MAX_STATUS_ENTRIES {
      break;
    }
    let Some(path) = delta.new_file().path().map(git_path) else {
      continue;
    };
    let old_path = delta
      .old_file()
      .path()
      .map(git_path)
      .filter(|old| old != &path);
    // The patch for one delta carries the line counts; a binary delta yields no patch, and a
    // failure here only costs the numbers, not the row.
    let (added, deleted) = match git2::Patch::from_diff(&diff, index) {
      Ok(Some(patch)) => patch
        .line_stats()
        .map(|(_, additions, deletions)| (additions as u32, deletions as u32))
        .unwrap_or((0, 0)),
      _ => (0, 0),
    };
    files.push(CommitFile {
      abs: abs_of(&opened, Path::new(&path)),
      status: delta_letter(delta.status()).to_string(),
      old_path,
      path,
      added,
      deleted,
    });
  }
  files.sort_by(|a, b| a.path.cmp(&b.path));
  Ok(files)
}

/// How many files a commit touched, by kind.
///
/// Renames are detected the way `git log --stat` does it: without `find_similar` every move
/// would be counted as a delete plus an add, and the caller's "renamed" column would stay zero.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CommitStats {
  pub oid: String,
  pub added: u32,
  pub modified: u32,
  pub deleted: u32,
  pub renamed: u32,
}

/// Change counts for a page of commits, computed on request.
///
/// The sidebar never asks for these: each entry costs one tree diff against its first parent,
/// so the history page — which has a column to fill — is the only caller that pays for it.
#[tauri::command]
pub async fn git_commit_stats(root: String, oids: Vec<String>) -> Result<Vec<CommitStats>, String> {
  super::blocking("commit_stats", move || commit_stats(&root, &oids)).await
}

pub(crate) fn commit_stats(root: &str, oids: &[String]) -> Result<Vec<CommitStats>, String> {
  let opened = discover(root)?;
  let mut out = Vec::with_capacity(oids.len());
  // A page is 100–200 rows; anything beyond that is a caller bug, not a longer read.
  for oid in oids.iter().take(200) {
    let Ok(oid) = Oid::from_str(oid) else {
      continue;
    };
    let Ok(commit) = opened.repo.find_commit(oid) else {
      continue;
    };
    let tree = commit.tree().map_err(|e| fail("tree", e))?;
    // A root commit has no parent: every path it holds counts as added, which is what the
    // caller shows for it.
    let parent_tree = commit.parent(0).ok().and_then(|parent| parent.tree().ok());
    let mut diff = opened
      .repo
      .diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), None)
      .map_err(|e| fail("diff", e))?;
    // A failure here only means fewer renames are recognised; the counts are still true as
    // "added + deleted", so the answer is not thrown away over it.
    let _ = diff.find_similar(None);
    let mut stats = CommitStats {
      oid: oid.to_string(),
      added: 0,
      modified: 0,
      deleted: 0,
      renamed: 0,
    };
    for delta in diff.deltas() {
      match delta.status() {
        Delta::Added | Delta::Untracked => stats.added += 1,
        Delta::Deleted => stats.deleted += 1,
        Delta::Renamed | Delta::Copied => stats.renamed += 1,
        _ => stats.modified += 1,
      }
    }
    out.push(stats);
  }
  Ok(out)
}

/// The commit HEAD points at, for prefilling the amend box. `None` on a branch with no commits:
/// there is nothing to amend yet.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HeadCommit {
  pub oid: String,
  pub short: String,
  pub message: String,
}

#[tauri::command]
pub async fn git_head_commit(root: String) -> Result<Option<HeadCommit>, String> {
  super::blocking("head", move || head_commit(&root)).await
}

pub(crate) fn head_commit(root: &str) -> Result<Option<HeadCommit>, String> {
  let opened = discover(root)?;
  // The reference borrows the repository; keep the match out of the tail position so the
  // borrow ends before `opened` is dropped.
  let result = match opened.repo.head() {
    Ok(reference) => {
      let commit = reference.peel_to_commit().map_err(|e| fail("head", e))?;
      Ok(Some(HeadCommit {
        oid: commit.id().to_string(),
        short: short_oid(commit.id()),
        message: commit.message().unwrap_or_default().to_string(),
      }))
    }
    Err(e) if e.code() == git2::ErrorCode::UnbornBranch => Ok(None),
    Err(e) => Err(fail("head", e)),
  };
  result
}

fn entry(commit: &Commit<'_>, refs: Vec<RefLabel>) -> LogEntry {
  let author = commit.author();
  LogEntry {
    oid: commit.id().to_string(),
    short: short_oid(commit.id()),
    summary: commit
      .summary()
      .ok()
      .flatten()
      .unwrap_or_default()
      .to_string(),
    message: commit.message().unwrap_or_default().to_string(),
    author: author.name().unwrap_or("").to_string(),
    email: author.email().unwrap_or("").to_string(),
    time: iso_time(commit.time().seconds()),
    parents: commit.parent_ids().map(|id| id.to_string()).collect(),
    refs,
    focus_path: None,
  }
}

fn delta_letter(delta: Delta) -> &'static str {
  match delta {
    Delta::Added | Delta::Untracked => "A",
    Delta::Deleted => "D",
    Delta::Modified => "M",
    Delta::Renamed => "R",
    Delta::Copied => "C",
    Delta::Typechange => "T",
    Delta::Conflicted => "U",
    _ => "X",
  }
}
