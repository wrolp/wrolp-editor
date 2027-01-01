//! Tauri commands exposed to the frontend: file IO, draft CRUD, directory listings,
//! recently-opened history, settings, tab groups and the context-menu install switch.

use crate::crypto::{self, KEY_LEN};
use crate::draft::{self, Draft, DraftKey};
use crate::group::{GroupStore, TabTransfer};
use crate::unlock::UnlockStore;
use crate::window::{MonitorRect, Placement, WindowState};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};
use zeroize::Zeroize;

/// Files larger than this are refused so Monaco cannot freeze the window.
pub(crate) const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

pub(crate) const GROUPS_FILE: &str = "groups.json";
/// Where the window was last left. Separate from settings: it changes on every drag.
const WINDOW_FILE: &str = "window.json";
/// Raster images: bytes with no text in them, so decoding them as text fails and the file
/// could not be opened at all. SVG is deliberately absent — it is text, and is edited as
/// source. The gallery lists from this table too, so a format added here is one it can show.
pub(crate) const BINARY_EXT: [&str; 11] = [
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "tif", "tiff", "heic",
];

/// Documents the app draws itself instead of editing: a PDF, a Word file, a spreadsheet or a
/// slide deck is rendered by its own viewer from the file's bytes.
///
/// Kept apart from the picture table because a gallery must not offer one of these as an
/// image, while opening one has to succeed: a file the app can show belongs in the recent list
/// and in a restored session, not in the unopenable pile.
const READER_EXT: [&str; 4] = ["pdf", "docx", "xlsx", "pptx"];

/// Whether the editor has no buffer to offer for this path: a picture the previews draw, or a
/// document the reader draws. Reading it for its metadata only is what lets `open_file` succeed.
fn is_binary_ext(path: &str) -> bool {
  match path.rsplit_once('.') {
    Some((_, ext)) => {
      let ext = ext.to_ascii_lowercase();
      BINARY_EXT.contains(&ext.as_str()) || READER_EXT.contains(&ext.as_str())
    }
    None => false,
  }
}

/// A file that decoded "successfully" but is really binary: no BOM, yet NUL bytes. UTF-16 is
/// the one kind of legal text that carries NULs, and it always announces itself with a BOM,
/// so the absence of one is what lets this reject ZIPs and EXEs instead of showing them as a
/// mojibake buffer that a save would write straight back over the original.
pub(crate) fn is_binary_content(bytes: &[u8]) -> bool {
  encoding_rs::Encoding::for_bom(bytes).is_none() && bytes.iter().take(8192).any(|b| *b == 0)
}

/// Whether a path can be handed to the OS's default app. Split out of the command so the
/// checks (but not the actual launch) are unit-testable.
fn check_openable(raw: &str) -> Result<PathBuf, String> {
  if draft::normalize_path(raw).is_empty() {
    return Err("path_empty".into());
  }
  // The OS opens the path as it is spelled on disk, not its lowercased identity.
  let path = PathBuf::from(draft::io_path(raw));
  let meta = std::fs::metadata(&path).map_err(|e| format!("file_access:{e}"))?;
  if !meta.is_file() {
    return Err("file_not_file".into());
  }
  Ok(path)
}
/// Name used before a group was understood as a named set of tabs rather than a folder.
const LEGACY_GROUPS_FILE: &str = "workspaces.json";

/// Paths handed over by the command line or by a second instance.
#[derive(Default)]
pub struct PendingFiles(pub Mutex<Vec<String>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedFile {
  /// Normalized absolute path.
  pub path: String,
  /// The file's own name in the spelling the filesystem reports. `path` is the lowercased
  /// identity on Windows, which is right for keys and wrong for a label — a tab built from it
  /// would disagree with the Explorer row the file was opened from.
  pub name: String,
  pub content: String,
  /// Modification time on disk, epoch milliseconds.
  pub mtime: u64,
  /// What the bytes actually turned out to be, so a save can write the same encoding.
  pub encoding: String,
  /// The file carried a byte-order mark that was stripped from `content`.
  pub bom: bool,
  /// Size on disk, epoch-agnostic byte count. Shown in the status bar.
  pub bytes: u64,
  /// The file is a picture, so `content` is empty and nothing on screen is text. The
  /// frontend shows the image itself and keeps the editor out of the way, so a stray
  /// keystroke cannot write a decoded picture back over the original.
  pub binary: bool,
  /// The file on disk is an encrypted container. `mtime` and `bytes` then describe the
  /// ciphertext, which is what a save has to beat.
  pub encrypted: bool,
  /// Encrypted and no key is available, so `content` is empty because nothing has been
  /// decrypted. The frontend shows a lock instead of an empty buffer: an empty buffer
  /// looks like a file that can be typed into and saved over.
  pub locked: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedFile {
  pub path: String,
  /// The name the write landed under, spelled as the filesystem reports it. Saves that rename
  /// — an untitled buffer given a path — are where a tab learns a name worth showing.
  pub name: String,
  pub mtime: u64,
  /// Encoding actually written, after resolving aliases like "utf8".
  pub encoding: String,
  /// Bytes actually written, which differs from the text length for legacy encodings.
  pub bytes: u64,
}

/// What a file currently is on disk, without reading a byte of it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
  pub path: String,
  pub mtime: u64,
  pub bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsEntry {
  pub name: String,
  pub path: String,
  pub is_dir: bool,
  /// Last write time, epoch milliseconds; 0 when the filesystem reports none. The Explorer
  /// sorts its date order on this, so a listing has to carry it.
  pub mtime: u64,
  /// Size in bytes. A folder reports 0: the listing does not sum what it holds.
  pub bytes: u64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
  pub path: String,
  pub name: String,
  pub opened_at: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
  pub font_size: f64,
  pub minimap: bool,
  pub sidebar_visible: bool,
  /// Show the status bar along the bottom edge. On by default, because the bar is where the
  /// cursor, selection counts, size, encoding and line ending are read. Turning it off gives
  /// the file the whole height, and the choice is remembered like any other layout switch.
  pub show_status_bar: bool,
  pub sidebar_view: String,
  pub sidebar_width: f64,
  /// Text size in the sidebar's list content: the file tree, the recent files and the folder
  /// menu, which are the rules that read `--sidebar-font`. Its own setting because a file name is
  /// read, not edited, and a smaller one of those fits a lot more of the folder on screen.
  /// Defaults to the 12 px the tree was pinned at before this existed, so installing the build
  /// changes nothing until somebody moves the number.
  pub sidebar_font: f64,
  /// How a name too wide for its column or tab is cut: `middle` keeps both ends and puts the
  /// ellipsis between them, `end` keeps the head and lets the name run out at the right edge.
  /// Middle by default, because the end of a file name is where the extension sits and, for a
  /// long name, usually the half that tells two files apart.
  pub explorer_name_ellipsis: String,
  /// How the Explorer orders the rows of a folder: `<name|date|type|size>-<asc|desc>`.
  /// `name-asc` by default, which is the order the listing arrived in before this existed.
  /// Folders always stay above files whatever the order: the tree mixes both, and a file
  /// between two folders reads as a folder somebody forgot to expand.
  pub explorer_sort: String,
  /// UI language code: "en", "zh" or "system" (follow the OS). Anything else is stored as "en",
  /// so a hand-edited or removed language never leaves the interface without a table.
  pub language: String,
  /// Reopen the tabs of the active group on startup.
  pub restore_session: bool,
  /// Reuse one comparison tab: a new comparison replaces the one on screen instead of opening
  /// another. On by default, because stacking comparisons is how the tab strip fills up with
  /// read-only snapshots nobody asked to keep.
  pub compare_reuse_tab: bool,
  /// The comparison view's own switches, remembered rather than reset for every pair: only
  /// the changed lines, and wrapping long ones. How somebody reads a diff is not a property
  /// of one diff, and re-deciding it on each open was the only reason to remember it.
  pub compare_fold: bool,
  /// `None` means "keep following `word_wrap`", so an install that never touched the switch
  /// behaves exactly as it did before this setting existed.
  pub compare_wrap: Option<bool>,
  /// Side-by-side or one column. `None` lets the pane's width decide, which is how a fresh
  /// install and a narrow pane behave; `Some` is the reader's own choice, remembered like the
  /// other two switches because how somebody reads a diff is not a property of one diff.
  pub compare_split: Option<bool>,
  /// What a reopened session does with a draft that differs from the file on disk: `auto`
  /// loads it without asking, `ask` raises the Restore / Discard dialog for each file.
  /// `auto` is the default because the draft is the only copy of that typing, and a dialog
  /// that can be dismissed by reflex throws it away.
  pub draft_restore: String,
  /// Where the Explorer stood before each group kept its own folder. Read once at startup,
  /// to seed the groups of an install from that era; nothing writes it any more, and a new
  /// install leaves it empty, because the folder belongs to a group (`Group::root`).
  pub sidebar_root: String,
  /// Expand folders in the Explorer when a directory is opened. Off by default: a tree
  /// that is already showing what it holds leaves no clue how deep the folder goes.
  pub expand_folders: bool,
  /// How many levels `expand_folders` opens: 1 is the folders directly under the root,
  /// 2 adds their children, and so on. Only read while `expand_folders` is on.
  pub expand_depth: u32,
  /// Show how many files and subdirectories each folder row of the Explorer holds, as a file
  /// icon and a folder icon with their numbers. On by default; off reads nothing extra and
  /// leaves the rows showing names alone.
  pub show_folder_counts: bool,
  /// File types that must not show the "Open with WROLP" verb, as extensions without the
  /// dot (`"png"`). Normalized on save, so what lands in settings.json is what is used.
  pub excluded_extensions: Vec<String>,
  /// Tighten the app chrome (title bar, tabs, sidebar rows, status bar, menus).
  pub compact_mode: bool,
  /// One of the `encoding::CHOICES` labels; `auto` sniffs each file instead.
  pub encoding: String,
  /// Monaco whitespace rendering: none | boundary | selection | all | trailing.
  pub render_whitespace: String,
  pub word_wrap: bool,
  pub sticky_scroll: bool,
  /// Whether the editor's own TypeScript worker validates a buffer. Off by default: the
  /// worker sees one file and nothing it imports — no project, no packages, no tsconfig — so
  /// every import is marked as unresolved. Syntax colouring never depends on it; only the
  /// error underlines follow this switch.
  pub typescript_checks: bool,
  /// Columns per indentation level, 1..=8.
  pub tab_size: u32,
  /// Insert spaces instead of a tab character.
  pub insert_spaces: bool,
  /// Let a file's own content win over the two settings above.
  pub detect_indentation: bool,
  /// Strike out spaces and tabs at the end of a line as the file is saved. Off by default:
  /// markdown means something by two of them, and a file nobody asked to tidy should come back
  /// byte for byte. The editor applies this to the buffer, so the screen shows the saved text.
  pub trim_trailing_whitespace: bool,
  /// Add the line break a file is missing when it is saved. Off by default for the same reason,
  /// and the break that gets added is the one that file already uses.
  pub insert_final_newline: bool,
  /// Write dirty files back on a timer, without being asked. Off by default, and it only ever
  /// touches a file that already exists: an untitled buffer would have to be asked for a name,
  /// which is not a decision a background task gets to make.
  pub auto_save: bool,
  /// Seconds the file on screen must go without an edit before the automatic save writes it. Only
  /// read while `auto_save` is on. A quiet period rather than a polling interval, and counted for
  /// the active tab: an edit starts this file's countdown again, so the write lands on the first
  /// pause instead of in the middle of a sentence.
  pub auto_save_interval: u32,
  /// The line ending for a document that has none of its own: a new file, or one read with no
  /// break in it. A file that came with breaks is written back with those unless its own entry
  /// in `file-settings.json` says otherwise, so this setting never rewrites somebody's
  /// repository underneath them. One of `encoding::LINE_ENDINGS`; the editor applies the choice
  /// to the text, so a save always writes what it showed.
  pub line_ending: String,
  /// Allow scrolling past the end, so the last line can sit above the bottom edge.
  pub scroll_beyond_last_line: bool,
  /// How a file that has a preview opens: auto | text | split | preview. `text` is the
  /// default because a document is opened to be read and written; the preview is one
  /// keystroke away, whereas a preview nobody asked for costs a pane. A picture is not
  /// covered by this choice — its bytes are not text, so it always opens as the picture.
  pub preview_layout: String,
  /// How wide the markdown preview body is inside its pane: narrow | wide | full.
  /// `narrow` and `wide` cap the line length so text stays readable and centre it; `full`
  /// runs the text the width of the pane. A line length is worth capping because a
  /// paragraph that spans a wide window is hard to track back to its next line.
  pub preview_width: String,
  /// Render LaTeX formulas in Markdown — `$...$`, `$$...$$`, `\(...\)`, `\[...\]` and `math`
  /// fences — for files without their own choice. On by default; a file can opt out from the
  /// preview's context menu. Applies to print/PDF, AI answers, sticky notes and Word export.
  pub math_rendering_default: bool,
  /// Per-file formula rendering overrides, keyed by absolute path. A missing key follows
  /// `math_rendering_default`.
  pub math_files: HashMap<String, bool>,
  /// Per-file HTML previews turned dark, keyed by absolute path. A missing key is the page in
  /// its own colours; an entry is the reader's choice from the preview pane's corner button.
  /// Same lifetime as `math_files`: kept across restarts, and a rename rewrites the key.
  pub html_dark_files: HashMap<String, bool>,
  /// The layout each previewable file was last left in, keyed by absolute path:
  /// text | split | preview | wysiwyg. A file with no entry follows `preview_layout`, so only
  /// explicit choices are stored. A rename rewrites the key; an entry for a file since deleted
  /// is harmless and is simply never read.
  pub preview_modes: HashMap<String, String>,
  /// Which side the markdown outline takes in preview-only mode: left | right. Right by
  /// default, so the column does not sit against the Explorer.
  pub toc_side: String,
  /// Open the markdown outline as soon as a document has headings under it, instead of
  /// leaving it folded into the tab in the corner. Off by default: the column takes width
  /// from the page, and a document opened to be read should not lose that width until the
  /// reader asks for the list. Applies when a preview mounts, not to one already on screen.
  pub toc_open: bool,
  /// How wide the markdown outline column is, in CSS pixels. Migrated from the stylesheet's
  /// fixed 216 when the divider was added; dragging the divider writes it back here, so the
  /// width a reader chose outlives the document they chose it on.
  pub toc_width: f64,
  /// Seconds each picture stays on screen in the gallery slideshow. A short list of choices in
  /// the frontend, clamped here so a hand-edited file cannot make the timer absurd.
  pub gallery_interval: u32,
  /// Pixels per second the stacked gallery's automatic scroll moves. Remembered as a setting
  /// so the pace picked in one gallery outlives the tab and the restart.
  pub gallery_scroll_speed: u32,
  /// Start the gallery slideshow over after the last picture instead of stopping on it.
  pub gallery_loop: bool,
  /// Whether the stacked gallery wraps vertically at its ends: scrolling up on the first
  /// picture shows the last, and scrolling down on the last shows the first. Off by default,
  /// so an ordinary column still stops at its ends until the reader asks for the loop.
  pub gallery_stack_loop: bool,
  /// The gallery layout last picked in the toolbar: `stack`, `single`, `slideshow` or `grid`.
  /// Remembered so browsing a folder again opens in the view that was left, instead of always
  /// starting from the stack.
  pub gallery_mode: String,
  /// Whether the stacked view labels each picture with its number and name. On by default:
  /// the column is a long run of pictures, and the reader has to know which one they are on.
  pub gallery_stack_label: bool,
  /// Last stacked-gallery scroll position per folder, in an opaque obfuscated blob written by
  /// the frontend so settings.json does not spell out folder paths and reading positions. The
  /// backend only bounds its size; `lib/stackPositions.ts` is the only reader.
  pub gallery_stack_positions: String,
  /// Width of each picture in the stacked gallery, as a percentage of the column (20 to 100).
  /// Full width by default; narrower values let wide scans fit without changing their files.
  pub gallery_stack_width: u32,
  /// Where that label sits: `tooltip-tl`/`tr`/`bl`/`br` show it on hover in a corner of the
  /// picture, `above-left`/`center`/`right` and `below-*` keep it as a caption line on the
  /// column. The settings file carries these names, so a stale one falls back to the default.
  pub gallery_stack_label_place: String,
  /// What sits behind a picture's transparent pixels: `checker` for the theme's checkerboard,
  /// or a `#rrggbb` colour picked by hand. Only the frontend draws it — this decides which
  /// values are worth handing on, since an unusable one would leave the picture on nothing.
  pub image_backdrop: String,
  /// Recognize the text in a picture as soon as it is shown. Off by default: reading a picture
  /// is a deliberate action unless the reader asked for it to happen on its own.
  pub ocr_auto: bool,
  /// The paper a PDF page is drawn on: a `#rrggbb` colour, white by default, or `night` to turn
  /// the page over. Only the frontend draws it — this decides which values are worth handing on,
  /// since a colour it cannot parse would be dropped by the stylesheet and leave the page
  /// reading as it did before.
  pub pdf_paper: String,
  /// The paper a Word page is drawn on: a `#rrggbb` colour, white by default. There is no night
  /// mode here — a Word document may carry its own colours and pictures, which a page-wide
  /// inversion would turn inside out rather than tone down.
  pub word_paper: String,
  /// Which side the PDF's bookmark column takes: left | right. Kept apart from the markdown
  /// outline's side because the two are read in different panes — a reader may want the one
  /// against the Explorer and the other away from it.
  pub pdf_outline_side: String,
  /// Open a PDF's bookmark column as soon as the document has an outline to show, instead of
  /// leaving it behind the tab in the corner. Off by default, for the same reason as the
  /// markdown outline: the column takes width, and the tab is always there to ask with. Only
  /// ever read when a document is opened, so switching it does not move the column on screen.
  pub pdf_outline_open: bool,
  /// Width of the PDF's bookmark column, in CSS pixels. Remembered like the sidebar's own
  /// width, because a reader who has drawn the column out to fit long headings does not want
  /// to redraw it on every document.
  pub pdf_outline_width: f64,
  /// Which side the Word contents column takes: left | right. Left by default, where the
  /// column first appeared; the PDF bookmarks have their own side for the same reason they
  /// have their own view.
  pub word_toc_side: String,
  /// Colour scheme: system | dark | light. `system` follows the OS preference at runtime,
  /// so a machine that switches at dusk does not need the app restarted.
  pub theme: String,
  /// Which palette a Graphviz DOT drawing is rendered in: auto | dark | light. `auto` follows
  /// the app theme, so a drawing does not arrive as a white sheet on a dark window; the other
  /// two pin it, for a reader who wants the graph's colours independent of the chrome.
  pub dot_theme: String,
  /// What the video playlist does with a file that is no longer on disk: remove | mark.
  /// `remove` takes it off the list; `mark` keeps the row and highlights it.
  pub video_missing: String,
  /// Minutes an encrypted file stays unlocked without being touched. 0 means never lock
  /// automatically, which is a deliberate choice rather than a missing value, so it is
  /// kept as written.
  pub encrypt_idle_minutes: u32,
  /// Record a version of a file each time it is saved by hand. Off by default: versioning writes
  /// to the disk every save and never cleans up on its own, and an editor that fills a drive
  /// without being asked has spent the trust that made it worth opening.
  pub versioning_enabled: bool,
  /// How many versions of one file the list reads. Not a retention limit — history is not trimmed
  /// from the middle, so this only bounds how far the timeline is walked and what crosses IPC.
  pub versioning_show_limit: u32,
  /// Files bigger than this are left out of versioning, in UTF-8 bytes. A whole copy of a large
  /// file every save is not a history, it is a backup with worse ergonomics.
  pub versioning_max_file_size: u64,
  /// Whether a write the automatic save made also records a version. Off by default, and it only
  /// ever matters for a file versioning already covers: the timer runs whether or not anybody is
  /// at the keyboard, so recording it fills the timeline with half-typed lines.
  pub auto_save_versions: bool,
  /// Whether a save asked for by hand is stopped first, to ask what that version is for. Off by
  /// default: a box in the way of `Ctrl+S` is only tolerable when somebody chose it, which is why
  /// this is a separate switch rather than part of versioning itself.
  pub ask_note_on_save: bool,
  /// How many directory levels below the group folder the Source Control panel scans for
  /// repositories. 0 means only the folder itself; 2 is the default. The panel never enters a
  /// repository it has already found, so this bounds the walk rather than the project layout.
  pub git_scan_depth: u32,
  /// Whether the panel's file lists group their rows by folder. Remembered like the comparison
  /// view's own switches: how somebody reads a change list is not a property of one commit, and
  /// re-picking it on every visit is the only reason to store it.
  pub git_tree_view: bool,
  /// Where configuration backups are written. Empty means `wrolp/backups`, beside the state
  /// folder; a path the user picked is kept as given. The folder is created when a backup is
  /// taken or the list is read, so a choice that cannot be reached yet is still remembered.
  pub backup_dir: String,
  /// Where notes live. Empty means the app's own `wrolp/notes` folder. Changing it moves the
  /// pointer, not the files: the old folder keeps everything it had.
  pub notes_dir: String,
  /// Opacity of a sticky note while the pointer is not over it, in percent. Hover restores full
  /// opacity, and 100 turns the fade off.
  pub sticky_idle_opacity: u32,
  /// Whether the writing stays opaque while the paper fades. On by default: the paper can go
  /// fully transparent and the note still reads.
  pub sticky_text_opaque: bool,
  /// Seconds after the pointer leaves a sticky board before its note fades.
  pub sticky_fade_delay: u32,
  /// The paper colors sticky notes draw from. Each note takes one by its path, so a board
  /// with several notes shows the group instead of one repeated color.
  pub sticky_colors: Vec<String>,
  /// How many backups are kept. Older snapshots are deleted when a newer one is written, which is
  /// also what keeps an automatic snapshot from growing the folder without bound.
  pub backup_retain: u32,
  /// Ask the release endpoint whether a newer version exists after startup and every six hours.
  /// On by default; only the check is automatic, installing stays a click.
  pub auto_check_updates: bool,
  /// Whether the AI features are switched on at all. Off by default, so an install that never
  /// touches them shows no half-configured controls.
  pub ai_enabled: bool,
  /// Whether the right-hand chat dock is open. Remembered like the sidebar's visibility, so the
  /// window comes back the way it was left; the dock only appears while `ai_enabled` is on.
  pub ai_open: bool,
  /// Let the chat ask to read and change the file on screen. Off by default; each read and each
  /// proposed replacement still needs its own approval, and nothing outside that one file is
  /// reachable from the tools.
  pub ai_files_enabled: bool,
  /// Width of the right-hand chat dock in CSS pixels. A stored value below the readable
  /// minimum is raised to it; there is no upper bound.
  pub ai_width: f64,
  /// The OpenAI-compatible services the AI features can talk to, at least one. A list rather
  /// than one set of fields: a reader may keep a local Ollama, a work gateway and a cloud
  /// account side by side, each with its own model and key, and switch without retyping any.
  /// Field-level `default` (not the container's) so a file written before this list existed
  /// reads as an empty list, which is what lets `filled` fold the legacy fields into it.
  #[serde(default)]
  pub ai_endpoints: Vec<AiEndpoint>,
  /// The endpoint the AI features use, by id.
  pub ai_active: String,
  /// The endpoint inline completion uses, by id; empty follows `ai_active`. Kept apart
  /// because ghost text has to land within a typing pause while a chat answer does not: the
  /// same reader may want a small fast model here and a big one for everything else.
  pub ai_completion_endpoint: String,
  /// How much one inline completion may cover: `line` finishes the text in front of the caret
  /// (usually the rest of the line), `block` lets the model finish the whole construct — a
  /// statement, a block, a paragraph. Line is the default because ghost text lands within a
  /// typing pause, and a slow local model writes a block far too late to be useful.
  pub ai_completion_length: String,
  /// Legacy single-endpoint fields from before the list existed. Read once, in [`Settings::filled`],
  /// to move an existing URL, model and key into `ai_endpoints`; cleared when that happens and
  /// never written afterwards.
  #[serde(default)]
  pub ai_base_url: String,
  #[serde(default)]
  pub ai_model: String,
  #[serde(default)]
  pub ai_key: String,
  /// How long one AI request may run, in milliseconds.
  pub ai_timeout_ms: u32,
  /// What the chat attaches to a message by default: `selection`, `file` or `none`. The panel
  /// shows the same choice, so a reader who never opens Settings still sees what will be sent.
  pub ai_context_scope: String,
  /// Largest unpacked size one archive may occupy. Checked from the listing and again while
  /// writing, so a header that lies cannot get past it.
  pub archive_max_total_bytes: u64,
  /// Days an unpacked archive's folder survives without being looked at before the next
  /// extract sweeps it. 0 means the copies are deleted when the app closes instead, which is
  /// the default: an archive that needed a password must not leave readable files behind.
  pub archive_keep_days: u32,
  /// Point the Explorer at the unpacked copy as soon as it is ready.
  pub archive_open_after_extract: bool,
}

/// One OpenAI-compatible service in the AI settings.
///
/// The key is Windows DPAPI ciphertext in base64, written by `ai_set_key` alone; it lives in the
/// settings file rather than the credential store because the settings page shows it back, and a
/// value only this Windows account can decrypt is still safe to carry into a backup.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AiEndpoint {
  /// Stable identity: what the key commands name and what `ai_active` points at.
  pub id: String,
  /// A label for the list; empty means "show the host".
  pub name: String,
  pub base_url: String,
  pub model: String,
  /// DPAPI ciphertext, or empty for an endpoint with no key (loopback needs none).
  pub key: String,
}

impl Default for AiEndpoint {
  fn default() -> Self {
    Self {
      id: "default".into(),
      name: String::new(),
      base_url: "https://api.openai.com/v1".into(),
      model: "gpt-4o-mini".into(),
      key: String::new(),
    }
  }
}

/// The paper colors a fresh install starts with; the frontend's `DEFAULT_STICKY_COLORS`
/// matches. A board with several notes spreads them over the cards.
const STICKY_COLORS: [&str; 5] = ["#f6f0c7", "#f2ded2", "#e3edd9", "#dbe6f1", "#e9ddef"];
/// More colors than a board ever needs, and enough for a group to read as a palette.
const STICKY_COLORS_MAX: usize = 8;

/// Used when settings.json is absent or a key is missing, so a first run must not
/// silently turn the sidebar and minimap off.
impl Default for Settings {
  fn default() -> Self {
    Self {
      font_size: 14.0,
      minimap: true,
      sidebar_visible: true,
      show_status_bar: true,
      sidebar_view: "explorer".into(),
      sidebar_width: 240.0,
      sidebar_font: 12.0,
      explorer_name_ellipsis: "middle".into(),
      explorer_sort: "name-asc".into(),
      language: "system".into(),
      restore_session: true,
      compare_reuse_tab: true,
      compare_fold: false,
      compare_wrap: None,
      compare_split: None,
      draft_restore: "auto".into(),
      sidebar_root: String::new(),
      expand_folders: false,
      expand_depth: 1,
      show_folder_counts: true,
      excluded_extensions: Vec::new(),
      compact_mode: false,
      encoding: "auto".into(),
      render_whitespace: "selection".into(),
      word_wrap: false,
      sticky_scroll: true,
      typescript_checks: false,
      tab_size: 2,
      insert_spaces: true,
      detect_indentation: true,
      trim_trailing_whitespace: false,
      insert_final_newline: false,
      auto_save: false,
      auto_save_interval: AUTO_SAVE_DEFAULT_SECONDS,
      line_ending: "lf".into(),
      scroll_beyond_last_line: true,
      preview_layout: "text".into(),
      preview_width: "narrow".into(),
      math_rendering_default: true,
      math_files: HashMap::new(),
      html_dark_files: HashMap::new(),
      preview_modes: HashMap::new(),
      toc_side: "right".into(),
      toc_open: false,
      toc_width: 216.0,
      gallery_interval: GALLERY_INTERVAL_DEFAULT_SECONDS,
      gallery_scroll_speed: GALLERY_SCROLL_SPEED_DEFAULT,
      gallery_loop: true,
      gallery_stack_loop: false,
      gallery_mode: GALLERY_MODE_DEFAULT.into(),
      gallery_stack_label: true,
      gallery_stack_positions: String::new(),
      gallery_stack_width: GALLERY_STACK_WIDTH_DEFAULT,
      gallery_stack_label_place: STACK_LABEL_PLACE_DEFAULT.into(),
      image_backdrop: IMAGE_BACKDROP_CHECKER.into(),
      ocr_auto: false,
      pdf_paper: PDF_PAPER_WHITE.into(),
      word_paper: PDF_PAPER_WHITE.into(),
      pdf_outline_side: "right".into(),
      pdf_outline_open: false,
      pdf_outline_width: 220.0,
      word_toc_side: "left".into(),
      theme: "system".into(),
      dot_theme: "auto".into(),
      video_missing: "remove".into(),
      encrypt_idle_minutes: ENCRYPT_IDLE_DEFAULT_MINUTES,
      versioning_enabled: false,
      versioning_show_limit: VERSIONING_DEFAULT_SHOW_LIMIT,
      versioning_max_file_size: VERSIONING_DEFAULT_MAX_FILE_SIZE,
      auto_save_versions: false,
      ask_note_on_save: false,
      // Empty means `wrolp/backups`, a sibling of the state folder: next to the configuration,
      // without mixing snapshots into the files the app reads as its current state.
      git_scan_depth: 2,
      // Flat by default: a short list of changed files is what most working trees hold, and a
      // folder row per file would be more indentation than information.
      git_tree_view: false,
      backup_dir: String::new(),
      notes_dir: String::new(),
      sticky_idle_opacity: 100,
      sticky_text_opaque: true,
      sticky_fade_delay: 2,
      sticky_colors: STICKY_COLORS.iter().map(|c| (*c).to_string()).collect(),
      backup_retain: crate::backup::DEFAULT_RETAIN,
      auto_check_updates: true,
      ai_enabled: false,
      ai_open: false,
      ai_files_enabled: false,
      ai_width: AI_DOCK_DEFAULT_WIDTH,
      ai_endpoints: vec![AiEndpoint::default()],
      ai_active: "default".into(),
      // Empty means completions follow whatever endpoint is active.
      ai_completion_endpoint: String::new(),
      ai_completion_length: "line".into(),
      // Legacy fields stay empty in a fresh install; `filled` folds them in when it finds them.
      ai_base_url: String::new(),
      ai_model: String::new(),
      ai_key: String::new(),
      ai_timeout_ms: 90_000,
      ai_context_scope: "selection".into(),
      archive_max_total_bytes: 2 * 1024 * 1024 * 1024,
      archive_keep_days: 0,
      archive_open_after_extract: true,
    }
  }
}

/// True for a loopback host, which is the only thing the AI settings accept over plain http.
fn is_loopback(url: &str) -> bool {
  url.starts_with("http://localhost")
    || url.starts_with("http://127.")
    || url.starts_with("http://[::1]")
}

const SIDEBAR_MIN_WIDTH: f64 = 180.0;
const SIDEBAR_MAX_WIDTH: f64 = 640.0;
/// The chat dock needs a readable bubble width. There is no upper bound of its own: the drag
/// stops at the window, where only the sidebar is left beside it.
const AI_DOCK_MIN_WIDTH: f64 = 300.0;
const AI_DOCK_DEFAULT_WIDTH: f64 = 360.0;
/// Sidebar text sizes, in CSS pixels. The low end is the smallest a file name is still read at
/// rather than recognised by shape; the high end is where the tree stops fitting its own column.
const SIDEBAR_FONT_MIN: f64 = 11.0;
const SIDEBAR_FONT_MAX: f64 = 20.0;
/// Where a name too wide for the Explorer's column loses its characters: the middle, or the end.
const NAME_ELLIPSIS: [&str; 2] = ["middle", "end"];
/// The Explorer's row orders: the key the folder is sorted by, then the direction.
const EXPLORER_SORT: [&str; 8] = [
  "name-asc",
  "name-desc",
  "date-asc",
  "date-desc",
  "type-asc",
  "type-desc",
  "size-asc",
  "size-desc",
];
/// The automatic save is off by default, so this is only the pause a fresh install starts with once
/// somebody turns it on: long enough that typing is not interrupted by a write every other second,
/// short enough that leaving the window for a coffee saves the file anyway.
const AUTO_SAVE_DEFAULT_SECONDS: u32 = 5;
const AUTO_SAVE_MAX_SECONDS: u32 = 3600;
/// Whitespace rendering modes Monaco understands.
const RENDER_WHITESPACE: [&str; 5] = ["none", "boundary", "selection", "all", "trailing"];
/// Colour schemes the frontend knows how to apply.
const THEMES: [&str; 3] = ["system", "dark", "light"];
/// Palettes a DOT drawing can be drawn in. `auto` is resolved to one of the other two by the
/// frontend, which is the only place that knows the app's own theme.
const DOT_THEMES: [&str; 3] = ["auto", "dark", "light"];
/// What the video playlist does with a file that is no longer on disk.
const VIDEO_MISSING: [&str; 2] = ["remove", "mark"];
/// What startup does with a draft the file on disk does not have.
const DRAFT_RESTORE: [&str; 2] = ["auto", "ask"];
/// Preview layouts a file can open in. `auto` is the per-kind behaviour the frontend used
/// to hardcode: markdown and SVG side by side, pictures as the picture. `wysiwyg` is the
/// markdown-only layout that edits the rendered page in place.
const PREVIEW_LAYOUT: [&str; 5] = ["auto", "text", "split", "preview", "wysiwyg"];
/// Per-file layouts. `auto` is deliberately absent: an entry exists only because somebody
/// picked a layout for that file, and the fallback stays in `preview_layout`.
const PER_FILE_PREVIEW: [&str; 4] = ["text", "split", "preview", "wysiwyg"];
/// Widths the markdown preview body can take, as capped reading measures. The numbers
/// themselves live in the stylesheet; this only names the three choices.
const PREVIEW_WIDTH: [&str; 3] = ["narrow", "wide", "full"];
/// Sides a column of navigation can take: the markdown outline and the PDF's bookmarks both sit
/// on one edge or the other. Right by default: the Explorer is on the left, and a contents
/// column against it would read as a second sidebar.
const SIDES: [&str; 2] = ["left", "right"];
/// A slideshow interval: long enough to look at the picture, short enough to feel like motion.
const GALLERY_INTERVAL_DEFAULT_SECONDS: u32 = 5;
const GALLERY_INTERVAL_MAX_SECONDS: u32 = 60;
const GALLERY_SCROLL_SPEED_MIN: u32 = 10;
const GALLERY_SCROLL_SPEED_MAX: u32 = 1000;
const GALLERY_SCROLL_SPEED_DEFAULT: u32 = 40;
/// Ceiling on the opaque stacked-gallery position blob, so a hand-edited settings.json cannot
/// carry an arbitrarily large string. The frontend caps the entry count at 200 as well.
const GALLERY_STACK_POSITIONS_MAX_BYTES: usize = 64 * 1024;
const GALLERY_STACK_WIDTH_MIN: u32 = 20;
const GALLERY_STACK_WIDTH_MAX: u32 = 100;
const GALLERY_STACK_WIDTH_DEFAULT: u32 = 100;
/// The gallery layouts the toolbar offers. A stale or hand-edited value reads as the stack,
/// rather than leaving the gallery in a mode name the frontend does not render.
const GALLERY_MODES: [&str; 4] = ["stack", "single", "slideshow", "grid"];
const GALLERY_MODE_DEFAULT: &str = "stack";
/// Where the stacked view may put a picture's number and name: a tooltip at one of the four
/// corners of the picture, or a caption line above or below it, aligned to one of three edges.
/// The names are what the settings file stores, so they do not change with the wording.
const STACK_LABEL_PLACES: [&str; 10] = [
  "tooltip-tl",
  "tooltip-tr",
  "tooltip-bl",
  "tooltip-br",
  "above-left",
  "above-center",
  "above-right",
  "below-left",
  "below-center",
  "below-right",
];
/// The default place, and where a value this build does not know lands: a caption line above
/// the picture, lined up with its left edge.
const STACK_LABEL_PLACE_DEFAULT: &str = "above-left";
/// The picture backdrop that comes from the theme instead of a colour.
const IMAGE_BACKDROP_CHECKER: &str = "checker";
/// White paper: the sheet a PDF is written for, and what "no tint" comes to.
const PDF_PAPER_WHITE: &str = "#ffffff";
/// Night reading: the page is inverted rather than tinted, so the value is a mode, not a colour.
const PDF_PAPER_NIGHT: &str = "night";
/// A key left in memory for a day is not an idle lock any more, so the setting stops there.
const ENCRYPT_IDLE_DEFAULT_MINUTES: u32 = 10;
const ENCRYPT_IDLE_MAX_MINUTES: u32 = 1440;
/// How many versions of one file a list reads. Nothing is deleted when the count is passed — git
/// history is not trimmed from the middle — so this is the depth of a walk and of one IPC payload.
const VERSIONING_DEFAULT_SHOW_LIMIT: u32 = 30;
const VERSIONING_MAX_SHOW_LIMIT: u32 = 500;
/// Half a megabyte of text is a long document, and a version store that takes a whole copy of
/// every save of something bigger stops being a history and becomes a backup.
const VERSIONING_DEFAULT_MAX_FILE_SIZE: u64 = 524_288;
/// The ceiling on that setting. A value above it is either a typo or an intent to version binary
/// files, and neither is what a text editor's history is for.
const VERSIONING_MAX_FILE_SIZE_CEILING: u64 = 33_554_432;

/// A `#rrggbb` colour, lowercased, or nothing when the string is not one. That is the only
/// shape the colour picker produces and the only one worth writing into a stylesheet, so a
/// hand-edited `#FFF000` and a picked one reach the frontend spelled the same way.
fn as_hex_color(value: &str) -> Option<String> {
  let digits = value.strip_prefix('#')?;
  if digits.len() != 6 || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
    return None;
  }
  Some(value.to_ascii_lowercase())
}

impl Settings {
  pub(crate) fn filled(self) -> Self {
    // One list, at least one entry: the settings page always has an endpoint to show, and a
    // hand-edited file with an empty list must not leave the AI commands without a target.
    let mut endpoints = self.ai_endpoints.clone();
    if endpoints.is_empty() {
      let legacy = AiEndpoint {
        id: "default".into(),
        name: String::new(),
        base_url: self.ai_base_url.trim().to_string(),
        model: self.ai_model.trim().to_string(),
        key: self.ai_key.clone(),
      };
      let has_legacy =
        !legacy.base_url.is_empty() || !legacy.model.is_empty() || !legacy.key.trim().is_empty();
      endpoints.push(if has_legacy {
        legacy
      } else {
        AiEndpoint::default()
      });
    }
    // Each endpoint gets the same rules a lone one used to have: an id that can be named, a URL
    // a key may travel over, and a model name rather than an empty box.
    let mut seen = std::collections::HashSet::new();
    let endpoints: Vec<AiEndpoint> = endpoints
      .into_iter()
      .enumerate()
      .map(|(index, mut endpoint)| {
        let id = endpoint.id.trim().to_string();
        let unique = !id.is_empty() && seen.insert(id.clone());
        endpoint.id = if unique {
          id
        } else {
          format!("endpoint-{}", index + 1)
        };
        endpoint.name = endpoint.name.trim().to_string();
        let url = endpoint.base_url.trim();
        endpoint.base_url = if !url.is_empty()
          && (url.starts_with("https://") || (url.starts_with("http://") && is_loopback(url)))
        {
          url.to_string()
        } else {
          "https://api.openai.com/v1".into()
        };
        endpoint.model = if endpoint.model.trim().is_empty() {
          "gpt-4o-mini".into()
        } else {
          endpoint.model.trim().to_string()
        };
        endpoint
      })
      .collect();
    let active = if endpoints
      .iter()
      .any(|endpoint| endpoint.id == self.ai_active)
    {
      self.ai_active.clone()
    } else {
      endpoints[0].id.clone()
    };
    // Empty means "follow the active endpoint". A stale id is cleared rather than pinned to
    // whatever is active now: the reader asked for one endpoint, and silently choosing a
    // different one on their behalf is the kind of quiet substitution this file avoids.
    let completion_endpoint = if endpoints
      .iter()
      .any(|endpoint| endpoint.id == self.ai_completion_endpoint)
    {
      self.ai_completion_endpoint.clone()
    } else {
      String::new()
    };
    Self {
      font_size: if self.font_size > 0.0 {
        self.font_size
      } else {
        14.0
      },
      minimap: self.minimap,
      sidebar_visible: self.sidebar_visible,
      show_status_bar: self.show_status_bar,
      sidebar_view: if self.sidebar_view.is_empty() {
        "explorer".into()
      } else {
        self.sidebar_view
      },
      sidebar_width: if self.sidebar_width <= 0.0 {
        240.0
      } else {
        self
          .sidebar_width
          .clamp(SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH)
      },
      sidebar_font: if self.sidebar_font > 0.0 {
        self.sidebar_font.clamp(SIDEBAR_FONT_MIN, SIDEBAR_FONT_MAX)
      } else {
        12.0
      },
      // A hand-edited value that names neither end reads as the default rather than as the end:
      // this is the one the setting ships with, so it is the one a stale string should mean.
      explorer_name_ellipsis: if NAME_ELLIPSIS.contains(&self.explorer_name_ellipsis.as_str()) {
        self.explorer_name_ellipsis.clone()
      } else {
        "middle".into()
      },
      // Same rule as above: a value this build does not know reads as the order the
      // Explorer used before the setting existed, rather than as a half-applied sort.
      explorer_sort: if EXPLORER_SORT.contains(&self.explorer_sort.as_str()) {
        self.explorer_sort.clone()
      } else {
        "name-asc".into()
      },
      // A fresh install follows the OS; a value this build does not know — hand-edited, or a
      // language that was removed — reads as English rather than leaving the UI to guess.
      language: match self.language.as_str() {
        "" => "system".into(),
        "system" | "en" | "zh" => self.language.clone(),
        _ => "en".into(),
      },
      restore_session: self.restore_session,
      compare_reuse_tab: self.compare_reuse_tab,
      compare_fold: self.compare_fold,
      compare_wrap: self.compare_wrap,
      compare_split: self.compare_split,
      draft_restore: if DRAFT_RESTORE.contains(&self.draft_restore.as_str()) {
        self.draft_restore.clone()
      } else {
        "auto".into()
      },
      sidebar_root: self.sidebar_root.trim().to_string(),
      expand_folders: self.expand_folders,
      // 0 would mean "expand nothing", which is the same as having the setting off at all.
      expand_depth: if self.expand_depth == 0 {
        1
      } else {
        self.expand_depth.min(8)
      },
      show_folder_counts: self.show_folder_counts,
      // Normalized here rather than trusted: this list reaches the registry as key names.
      excluded_extensions: {
        let mut out: Vec<String> = Vec::new();
        for ext in self.excluded_extensions {
          if let Some(clean) = crate::context_menu::sanitize(&ext) {
            if !out.contains(&clean) {
              out.push(clean);
            }
          }
        }
        out.truncate(64);
        out
      },
      compact_mode: self.compact_mode,
      // An unknown encoding or whitespace mode is a stale or hand-edited settings file.
      // Falling back here keeps the editor openable instead of refusing to start.
      encoding: if crate::encoding::is_known(&self.encoding) {
        self.encoding.trim().to_ascii_lowercase()
      } else {
        "auto".into()
      },
      render_whitespace: if RENDER_WHITESPACE.contains(&self.render_whitespace.as_str()) {
        self.render_whitespace.clone()
      } else {
        "selection".into()
      },
      word_wrap: self.word_wrap,
      sticky_scroll: self.sticky_scroll,
      typescript_checks: self.typescript_checks,
      // 0 would mean "collapse every level to nothing", so fall back rather than clamp.
      tab_size: if self.tab_size == 0 {
        2
      } else {
        self.tab_size.min(8)
      },
      insert_spaces: self.insert_spaces,
      detect_indentation: self.detect_indentation,
      trim_trailing_whitespace: self.trim_trailing_whitespace,
      insert_final_newline: self.insert_final_newline,
      auto_save: self.auto_save,
      // One second is already eager; an hour is as good as switching it off, so anything past
      // that is read as a typo rather than an intention.
      auto_save_interval: self.auto_save_interval.clamp(1, AUTO_SAVE_MAX_SECONDS),
      // Same rule as the encoding above: a value the editor cannot use is a stale or
      // hand-edited key, and the safe reading of that is the convention the app started with.
      line_ending: if crate::encoding::is_line_ending(&self.line_ending) {
        crate::encoding::normalize_line_ending(&self.line_ending)
      } else {
        "lf".into()
      },
      scroll_beyond_last_line: self.scroll_beyond_last_line,
      // Hand-edited or older settings can carry anything; an unknown layout would leave the
      // frontend with no mode to show, so fall back to the default rather than trust it.
      preview_layout: if PREVIEW_LAYOUT.contains(&self.preview_layout.as_str()) {
        self.preview_layout.clone()
      } else {
        "text".into()
      },
      preview_width: if PREVIEW_WIDTH.contains(&self.preview_width.as_str()) {
        self.preview_width.clone()
      } else {
        "narrow".into()
      },
      math_rendering_default: self.math_rendering_default,
      math_files: self.math_files,
      html_dark_files: self.html_dark_files,
      gallery_interval: self.gallery_interval.clamp(1, GALLERY_INTERVAL_MAX_SECONDS),
      // Zero means the key was absent in an older settings file: fall back to the default
      // rather than to the minimum, which would make an old install scroll too slowly once it
      // changes the speed for the first time.
      gallery_scroll_speed: if self.gallery_scroll_speed == 0 {
        GALLERY_SCROLL_SPEED_DEFAULT
      } else {
        self.gallery_scroll_speed
          .clamp(GALLERY_SCROLL_SPEED_MIN, GALLERY_SCROLL_SPEED_MAX)
      },
      gallery_loop: self.gallery_loop,
      gallery_stack_loop: self.gallery_stack_loop,
      gallery_mode: if GALLERY_MODES.contains(&self.gallery_mode.as_str()) {
        self.gallery_mode.clone()
      } else {
        GALLERY_MODE_DEFAULT.into()
      },
      gallery_stack_label: self.gallery_stack_label,
      gallery_stack_positions: if self.gallery_stack_positions.len()
        > GALLERY_STACK_POSITIONS_MAX_BYTES
      {
        String::new()
      } else {
        self.gallery_stack_positions
      },
      // Zero means an older settings file had no width key: full width, not the minimum.
      gallery_stack_width: if self.gallery_stack_width == 0 {
        GALLERY_STACK_WIDTH_DEFAULT
      } else {
        self.gallery_stack_width
          .clamp(GALLERY_STACK_WIDTH_MIN, GALLERY_STACK_WIDTH_MAX)
      },
      // A place the frontend cannot draw would leave the label nowhere or in a corner nobody
      // asked for; anything unknown reads as the corner it has always used.
      gallery_stack_label_place: if STACK_LABEL_PLACES
        .contains(&self.gallery_stack_label_place.as_str())
      {
        self.gallery_stack_label_place.clone()
      } else {
        STACK_LABEL_PLACE_DEFAULT.into()
      },
      // The checkerboard or a colour. Anything else is a stale or hand-edited key, and a value
      // the stylesheet cannot use would leave a transparent picture on no backdrop at all.
      image_backdrop: as_hex_color(&self.image_backdrop)
        .unwrap_or_else(|| IMAGE_BACKDROP_CHECKER.into()),
      ocr_auto: self.ocr_auto,
      // A tint the stylesheet cannot parse would leave the page as it was, so a stale or
      // hand-edited key reads as white rather than as a colour that never applies.
      pdf_paper: if self.pdf_paper == PDF_PAPER_NIGHT {
        PDF_PAPER_NIGHT.into()
      } else {
        as_hex_color(&self.pdf_paper).unwrap_or_else(|| PDF_PAPER_WHITE.into())
      },
      word_paper: as_hex_color(&self.word_paper).unwrap_or_else(|| PDF_PAPER_WHITE.into()),
      // An entry is an explicit choice, so anything this build cannot show is dropped rather
      // than carried around forever — the file then falls back to `preview_layout`.
      preview_modes: {
        let mut out = HashMap::new();
        for (path, mode) in self.preview_modes {
          if !path.is_empty() && PER_FILE_PREVIEW.contains(&mode.as_str()) {
            out.insert(path, mode);
          }
        }
        out
      },
      toc_side: if SIDES.contains(&self.toc_side.as_str()) {
        self.toc_side.clone()
      } else {
        "right".into()
      },
      toc_open: self.toc_open,
      // The same range the divider itself enforces: narrower than this the list has no room
      // for a title, wider it is a column of empty space with a stripe of text down one side.
      toc_width: if self.toc_width <= 0.0 {
        216.0
      } else {
        self.toc_width.clamp(140.0, 560.0)
      },
      pdf_outline_side: if SIDES.contains(&self.pdf_outline_side.as_str()) {
        self.pdf_outline_side.clone()
      } else {
        "right".into()
      },
      pdf_outline_open: self.pdf_outline_open,
      // A hand-edited or stale value is held to the same range the drag handle offers.
      pdf_outline_width: if self.pdf_outline_width <= 0.0 {
        220.0
      } else {
        self.pdf_outline_width.clamp(140.0, 560.0)
      },
      word_toc_side: if SIDES.contains(&self.word_toc_side.as_str()) {
        self.word_toc_side.clone()
      } else {
        "left".into()
      },
      // Same reasoning as the layout above: an unknown theme would leave the frontend with
      // no palette to apply, and an app with no palette is worse than one that ignores it.
      theme: if THEMES.contains(&self.theme.as_str()) {
        self.theme.clone()
      } else {
        "system".into()
      },
      // An unknown value has no palette to resolve, so `auto` is the only safe reading: the
      // frontend then follows the app theme instead of pinning one that does not exist.
      dot_theme: if DOT_THEMES.contains(&self.dot_theme.as_str()) {
        self.dot_theme.clone()
      } else {
        "auto".into()
      },
      // An unknown value has no behaviour to resolve, so `remove` is the safe reading: a row
      // for a file that is gone says nothing the reader can act on.
      video_missing: if VIDEO_MISSING.contains(&self.video_missing.as_str()) {
        self.video_missing.clone()
      } else {
        "remove".into()
      },
      // 0 is "never lock" and must survive as written; only the upper end is clamped, since
      // a huge value there is a typo rather than an intention.
      encrypt_idle_minutes: self.encrypt_idle_minutes.min(ENCRYPT_IDLE_MAX_MINUTES),
      versioning_enabled: self.versioning_enabled,
      // 0 would ask for a list that is always empty, which is a mis-click rather than a wish to
      // see no history.
      versioning_show_limit: if self.versioning_show_limit == 0 {
        VERSIONING_DEFAULT_SHOW_LIMIT
      } else {
        self.versioning_show_limit.min(VERSIONING_MAX_SHOW_LIMIT)
      },
      // Same: 0 would refuse every file, so the default is the reading of a stray zero.
      versioning_max_file_size: if self.versioning_max_file_size == 0 {
        VERSIONING_DEFAULT_MAX_FILE_SIZE
      } else {
        self
          .versioning_max_file_size
          .min(VERSIONING_MAX_FILE_SIZE_CEILING)
      },
      auto_save_versions: self.auto_save_versions,
      ask_note_on_save: self.ask_note_on_save,
      git_scan_depth: self.git_scan_depth.min(5),
      git_tree_view: self.git_tree_view,
      backup_dir: self.backup_dir.trim().to_string(),
      notes_dir: self.notes_dir.trim().to_string(),
      // Zero is a real choice: the paper can vanish and leave only the writing.
      sticky_idle_opacity: self.sticky_idle_opacity.clamp(0, 100),
      // A completely transparent paper cannot also lose its text, or the note would vanish
      // with nothing left to click.
      sticky_text_opaque: self.sticky_text_opaque || self.sticky_idle_opacity == 0,
      // A minute is already longer than anyone waits to see a note fade.
      sticky_fade_delay: self.sticky_fade_delay.min(60),
      // The color picker only ever writes `#rrggbb`, so anything else was hand-edited and is
      // dropped rather than written into a background. An empty group falls back to the
      // defaults: a note with no paper color would be an invisible note.
      sticky_colors: {
        let mut colors: Vec<String> = self
          .sticky_colors
          .iter()
          .filter_map(|color| as_hex_color(color.trim()))
          .take(STICKY_COLORS_MAX)
          .collect();
        if colors.is_empty() {
          colors = STICKY_COLORS.iter().map(|c| (*c).to_string()).collect();
        }
        colors
      },
      // A zero would leave no snapshot at all after the next write, and a hundred is already more
      // history than a configuration needs.
      backup_retain: if self.backup_retain == 0 {
        crate::backup::DEFAULT_RETAIN
      } else {
        self.backup_retain.min(crate::backup::MAX_RETAIN)
      },
      auto_check_updates: self.auto_check_updates,
      ai_enabled: self.ai_enabled,
      ai_open: self.ai_open,
      ai_files_enabled: self.ai_files_enabled,
      ai_width: if self.ai_width <= 0.0 {
        AI_DOCK_DEFAULT_WIDTH
      } else {
        self.ai_width.max(AI_DOCK_MIN_WIDTH)
      },
      ai_endpoints: endpoints,
      ai_active: active,
      ai_completion_endpoint: completion_endpoint,
      ai_completion_length: if self.ai_completion_length == "block" {
        "block".into()
      } else {
        "line".into()
      },
      // The legacy copies were folded into the list above. Leaving them would append the old
      // endpoint a second time on the next load.
      ai_base_url: String::new(),
      ai_model: String::new(),
      ai_key: String::new(),
      // 0 is "use the default", the same reading the other timers in this table have.
      ai_timeout_ms: if self.ai_timeout_ms == 0 {
        90_000
      } else {
        self.ai_timeout_ms.clamp(10_000, 180_000)
      },
      ai_context_scope: if matches!(
        self.ai_context_scope.as_str(),
        "selection" | "file" | "none"
      ) {
        self.ai_context_scope
      } else {
        "selection".into()
      },
      // 0 would refuse every archive, which is a stray zero rather than a wish to unpack
      // nothing; the ceiling is the value the code was written against.
      archive_max_total_bytes: if self.archive_max_total_bytes == 0 {
        2 * 1024 * 1024 * 1024
      } else {
        self
          .archive_max_total_bytes
          .clamp(64 * 1024 * 1024, 2 * 1024 * 1024 * 1024)
      },
      archive_keep_days: self.archive_keep_days.min(365),
      archive_open_after_extract: self.archive_open_after_extract,
    }
  }
}

pub(crate) fn read_json<T: for<'de> Deserialize<'de>>(
  app: &AppHandle,
  file: &str,
) -> Result<Option<T>, String> {
  let path = draft::store_dir(app)?.join(file);
  match std::fs::read(&path) {
    Ok(bytes) => serde_json::from_slice::<T>(&bytes)
      .map(Some)
      .map_err(|e| format!("state_parse:{file}: {e}")),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
    Err(e) => Err(format!("state_read:{file}: {e}")),
  }
}

/// Replace `path` with `bytes` without ever leaving a half-written file behind:
/// the whole payload goes to a sibling temp file first, then gets renamed over the target.
///
/// The temp file is flushed to the disk before the rename. Without that, the rename can be
/// durable while the bytes it points at are not, which is the one way this strategy still
/// loses a file after a power cut — and for an encrypted container that is a lost document,
/// not a damaged one. Whatever goes wrong, the temp file is removed instead of being left
/// beside the target for the next attempt to trip over.
///
/// Nothing is deleted on the way. `rename` replaces an existing file on Windows (std passes
/// `MOVEFILE_REPLACE_EXISTING`), so removing the target first would only open a window in
/// which the file does not exist at all.
///
/// The failing step and its I/O error stay structured rather than only as text, so a save can
/// tell a refused permission from any other failure and offer to restart elevated.
#[derive(Debug)]
pub(crate) enum AtomicWriteError {
  TmpWrite(std::io::Error),
  TmpSync(std::io::Error),
  TmpReplace(std::io::Error),
}

impl AtomicWriteError {
  fn io(&self) -> &std::io::Error {
    match self {
      AtomicWriteError::TmpWrite(e)
      | AtomicWriteError::TmpSync(e)
      | AtomicWriteError::TmpReplace(e) => e,
    }
  }

  pub(crate) fn is_permission_denied(&self) -> bool {
    self.io().kind() == std::io::ErrorKind::PermissionDenied
  }
}

impl std::fmt::Display for AtomicWriteError {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    match self {
      AtomicWriteError::TmpWrite(e) => write!(f, "tmp_write:{e}"),
      AtomicWriteError::TmpSync(e) => write!(f, "tmp_sync:{e}"),
      AtomicWriteError::TmpReplace(e) => write!(f, "tmp_replace:{e}"),
    }
  }
}

pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
  write_atomic_io(path, bytes).map_err(|e| e.to_string())
}

/// The same replace as [`write_atomic`], keeping the failing step and I/O error structured for
/// callers that need to tell a permission refusal apart from any other write failure.
fn write_atomic_io(path: &Path, bytes: &[u8]) -> Result<(), AtomicWriteError> {
  // `.tmp` is appended rather than swapped in for the extension: `with_extension` would turn
  // `notes.md` and `notes.txt` into the same temp file in the same directory.
  let tmp = path.with_file_name(format!(
    "{}.tmp",
    path
      .file_name()
      .map(|n| n.to_string_lossy())
      .unwrap_or_default()
  ));
  {
    // The same `tmp_write` prefix a failed write uses: the caller only needs "the temp file
    // could not be produced", and the historical error code stays recognizable.
    let mut file = std::fs::File::create(&tmp).map_err(AtomicWriteError::TmpWrite)?;
    if let Err(e) = file.write_all(bytes) {
      drop(file);
      let _ = std::fs::remove_file(&tmp);
      return Err(AtomicWriteError::TmpWrite(e));
    }
    if let Err(e) = file.sync_all() {
      drop(file);
      let _ = std::fs::remove_file(&tmp);
      return Err(AtomicWriteError::TmpSync(e));
    }
  }
  if let Err(e) = std::fs::rename(&tmp, path) {
    let _ = std::fs::remove_file(&tmp);
    return Err(AtomicWriteError::TmpReplace(e));
  }
  Ok(())
}

/// A save error with the "needs administrator" refusal kept as its own code, so the window can
/// offer to restart elevated instead of only printing the OS message.
fn save_write_error(error: AtomicWriteError) -> String {
  if error.is_permission_denied() {
    format!("save_permission:{}", error.io())
  } else {
    error.to_string()
  }
}

fn save_io_error(prefix: &str, error: std::io::Error) -> String {
  if error.kind() == std::io::ErrorKind::PermissionDenied {
    format!("save_permission:{error}")
  } else {
    format!("{prefix}:{error}")
  }
}

pub(crate) fn write_json<T: Serialize>(
  app: &AppHandle,
  file: &str,
  value: &T,
) -> Result<(), String> {
  let path = draft::store_dir(app)?.join(file);
  let json = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
  write_atomic(&path, &json).map_err(|e| format!("state_write:{file}: {e}"))
}

/// Drained once at startup: paths handed over by "Open with WROLP".
#[tauri::command]
pub fn take_startup_files(state: State<'_, PendingFiles>) -> Vec<String> {
  std::mem::take(&mut state.0.lock().expect("pending files lock poisoned"))
}

/// Modification time as epoch milliseconds, the unit the frontend compares against.
/// A filesystem that reports none yields 0, so it can never look like a change happened.
pub(crate) fn mtime_ms(meta: &std::fs::Metadata) -> u64 {
  meta
    .modified()
    .ok()
    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
    .map(|d| d.as_millis() as u64)
    .unwrap_or(0)
}

/// The `(mtime, bytes)` pair an entry takes into a listing, for the call sites that build an
/// `FsEntry` right after writing to disk. A folder reports 0 bytes, as in the listings.
pub(crate) fn stat_pair(path: &std::path::Path, is_dir: bool) -> (u64, u64) {
  std::fs::metadata(path)
    .map(|meta| (mtime_ms(&meta), if is_dir { 0 } else { meta.len() }))
    .unwrap_or((0, 0))
}

/// A file read off disk past the checks every reader needs: it resolves, it is a file
/// rather than a directory, and it is not bigger than the editor will hold in memory.
/// Shared by the plain and the encrypted open paths so the two cannot drift apart on what
/// counts as openable.
pub(crate) struct SourceFile {
  pub path: String,
  /// The name the filesystem holds, for a label rather than for a key.
  pub name: String,
  pub meta: std::fs::Metadata,
  pub bytes: Vec<u8>,
}

pub(crate) fn read_source(raw: &str) -> Result<SourceFile, String> {
  // Two spellings, two jobs: `path` is the identity every store and comparison uses, `file`
  // is what the filesystem is actually asked to open. Lowercasing the latter would miss a
  // real file in a case-sensitive directory.
  let path = draft::normalize_path(raw);
  if path.is_empty() {
    return Err("path_empty".into());
  }
  let file = PathBuf::from(draft::io_path(raw));
  // Taken from the resolved path rather than from `raw`, so the name is the one on disk even
  // when the caller spelled the path differently.
  let name = file
    .file_name()
    .map(|n| n.to_string_lossy().into_owned())
    .unwrap_or_default();
  let meta = std::fs::metadata(&file).map_err(|e| format!("file_access:{e}"))?;
  if !meta.is_file() {
    return Err("file_not_file".into());
  }
  if meta.len() > MAX_FILE_BYTES {
    return Err(format!("file_too_large:{}", meta.len() / (1024 * 1024)));
  }
  let bytes = std::fs::read(&file).map_err(|e| format!("file_read:{e}"))?;
  Ok(SourceFile {
    path,
    name,
    meta,
    bytes,
  })
}

/// The leading bytes of a file — enough to recognize a container — without reading the rest.
///
/// Drafting and saving ask this of a file they are not otherwise going to read, and the
/// answer has to be cheap because drafting happens while the user types. `None` when there
/// is no file at that path, which for a save is a first write rather than an error.
fn read_head(raw: &str) -> Result<Option<Vec<u8>>, String> {
  if draft::normalize_path(raw).is_empty() {
    return Err("path_empty".into());
  }
  let mut file = match std::fs::File::open(Path::new(&draft::io_path(raw))) {
    Ok(f) => f,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
    Err(e) => return Err(format!("file_read:{e}")),
  };
  let mut head = vec![0u8; crypto::HEADER_LEN];
  let read = file.read(&mut head).map_err(|e| format!("file_read:{e}"))?;
  head.truncate(read);
  Ok(Some(head))
}

/// How the draft of `path` may be written: as it stands, sealed under a cached key, or not
/// at all because the file is a container this session cannot open.
///
/// The disk decides, not a flag handed in by the caller. What a tab believes about its file
/// goes stale — encryption removed in another window, the file replaced underneath us — and
/// asking the disk each time is what keeps the two agreeing. It is self-correcting in both
/// directions: once the encryption goes, the next draft overwrites the sealed one with a
/// plain one at the same file name.
pub(crate) fn draft_key_for(
  app: &AppHandle,
  state: &UnlockStore,
  path: &str,
) -> Result<DraftKey, String> {
  let encrypted = read_head(path)?.is_some_and(|head| crypto::is_container(&head));
  if !encrypted {
    return Ok(DraftKey::Plain);
  }
  let idle = crate::unlock::idle_limit(app);
  Ok(match state.get(path, idle) {
    Some(key) => DraftKey::Sealed(key),
    // Not written at all. Sealing needs a key, and writing the text in the clear next to a
    // document the user encrypted is the one thing encryption was supposed to prevent.
    None => DraftKey::Locked,
  })
}

/// The `OpenedFile` of a container that has just been decrypted. Shared by the open path and
/// by `unlock_file` so the two cannot drift on what an unlocked document reports.
pub(crate) fn decrypted_file(source: SourceFile, content: String) -> OpenedFile {
  OpenedFile {
    path: source.path,
    name: source.name,
    content,
    mtime: mtime_ms(&source.meta),
    // The plaintext of a container is UTF-8 by definition. There is no encoding field in
    // the format: a file decrypted here was written by this editor.
    encoding: "UTF-8".into(),
    bom: false,
    // The ciphertext size, which is what a later save has to beat when it checks whether
    // somebody else wrote the file in between.
    bytes: source.meta.len(),
    binary: false,
    encrypted: true,
    locked: false,
  }
}

/// The `OpenedFile` of a container with no key behind it. Nothing was decrypted, so there is
/// no text and no encoding to report.
pub(crate) fn locked_file(source: SourceFile) -> OpenedFile {
  OpenedFile {
    path: source.path,
    name: source.name,
    content: String::new(),
    mtime: mtime_ms(&source.meta),
    encoding: String::new(),
    bom: false,
    bytes: source.meta.len(),
    binary: false,
    encrypted: true,
    locked: true,
  }
}

/// Open a container with whatever this session already has: a cached key, or a password the
/// user asked to be remembered.
///
/// A container nobody has unlocked opens *locked* instead of failing. The tab exists and
/// shows a lock, and the password is asked for when its contents are wanted, which is what
/// lets a session of encrypted files come back without a wall of dialogs first.
fn open_container(
  app: &AppHandle,
  state: &UnlockStore,
  source: SourceFile,
  record: Option<bool>,
) -> Result<OpenedFile, String> {
  let idle = crate::unlock::idle_limit(app);
  match state.decrypt_if_possible(&source.path, &source.bytes, idle) {
    Some(Ok(plaintext)) => {
      // Strict: a tag that verifies but yields invalid UTF-8 is a damaged file, and showing
      // the replacement characters would invite the user to save them over the original.
      let content = String::from_utf8(plaintext).map_err(|_| "encrypted_corrupt".to_string())?;
      if record.unwrap_or(true) {
        push_history_entry(app, &source.path)?;
      }
      Ok(decrypted_file(source, content))
    }
    Some(Err(e)) => Err(e),
    // No history entry for a locked open. The file was found, not opened; the entry is made
    // by `unlock_file`, at the moment it actually is.
    None => Ok(locked_file(source)),
  }
}

/// One byte range of a file, for a viewer that decodes content itself — the PDF reader.
///
/// pdf.js asks for the cross-reference table and the objects of the page it is about to draw,
/// not for the whole document. Answering those ranges is what lets a scanned book open at the
/// speed of its first page instead of copying every megabyte through IPC first.
///
/// Answered as an IPC binary response rather than JSON: the bytes are then the same size on the
/// wire as on disk, and the webview receives an `ArrayBuffer` it can hand straight to pdf.js.
/// Going through the asset protocol instead would need CORS for a `fetch`, which the images
/// never trip because `<img>` is exempt from it.
///
/// Async, because a range on a slow disk is still a wait and the main thread is busy drawing
/// the page that is already on screen.
#[tauri::command(async)]
pub fn read_file_range(path: String, begin: u64, end: u64) -> Result<tauri::ipc::Response, String> {
  read_range(&path, begin, end).map(tauri::ipc::Response::new)
}

/// The read itself, clamped to the file's own end so a size that went stale between the stat
/// and the read cannot turn into a panic.
fn read_range(path: &str, begin: u64, end: u64) -> Result<Vec<u8>, String> {
  let mut file = std::fs::File::open(path).map_err(|e| format!("fs_read:{e}"))?;
  let len = file.metadata().map_err(|e| format!("fs_read:{e}"))?.len();
  let begin = begin.min(len);
  let end = end.min(len).max(begin);
  if begin > 0 {
    file
      .seek(SeekFrom::Start(begin))
      .map_err(|e| format!("fs_read:{e}"))?;
  }
  let mut bytes = vec![0u8; (end - begin) as usize];
  file
    .read_exact(&mut bytes)
    .map_err(|e| format!("fs_read:{e}"))?;
  Ok(bytes)
}

#[tauri::command(async)]
pub fn open_file(
  app: AppHandle,
  state: State<'_, UnlockStore>,
  path: String,
  record: Option<bool>,
  encoding: Option<String>,
) -> Result<OpenedFile, String> {
  let source = read_source(&path)?;
  // Both encrypted checks come before any decoding. Ciphertext is not text in any encoding,
  // and a buffer decoded from it would be mojibake that must never be written back; a
  // foreign format gets named rather than shown as garbage.
  if crypto::looks_foreign(&source.bytes) {
    return Err("encrypted_foreign_format".into());
  }
  if crypto::is_container(&source.bytes) {
    return open_container(&app, &state, source, record);
  }
  let normalized = source.path;
  // A picture, or a document the reader draws, is not text: decoding one either fails outright
  // (which used to make the file unopenable) or succeeds into a mojibake buffer that must never
  // be written back. It is read for its metadata only, and the frontend draws it.
  let binary = is_binary_ext(&normalized);
  // A picture or a PDF is handled above; for everything else, NUL bytes without a BOM mean the
  // file is not text and the legacy-encoding fallback would only produce a buffer that must
  // never be saved. This must run after that check, or a PNG would lose its preview identity.
  if !binary && is_binary_content(&source.bytes) {
    return Err("binary_content".into());
  }
  // A per-file encoding override wins over the global default, so a file that needs
  // GBK forced on it is honoured before we decode rather than after.
  let global = match encoding.filter(|e| !e.trim().is_empty()) {
    Some(choice) => choice,
    None => stored_encoding(&app),
  };
  let preference = crate::file_settings::encoding_for(&app, &normalized, &global);
  let decoded = if binary {
    None
  } else {
    Some(crate::encoding::decode(&source.bytes, &preference)?)
  };
  let mtime = mtime_ms(&source.meta);

  // Reopening a whole workspace is not "the user just opened these": recording it would
  // bury the files actually touched today under whatever was left open last session.
  if record.unwrap_or(true) {
    push_history_entry(&app, &normalized)?;
  }
  Ok(OpenedFile {
    path: normalized,
    name: source.name,
    content: decoded.as_ref().map(|d| d.text.clone()).unwrap_or_default(),
    mtime,
    encoding: decoded
      .as_ref()
      .map(|d| d.encoding.clone())
      .unwrap_or_default(),
    bom: decoded.as_ref().is_some_and(|d| d.bom),
    bytes: source.meta.len(),
    binary,
    encrypted: false,
    locked: false,
  })
}

/// Open a file with the OS's default application. The frontend offers this for files the
/// editor cannot read (too large, undecodable, a foreign container) and for any file the user
/// would rather hand to something else. The path is validated here; the webview's `open-path`
/// capability stays scoped to the three config folders, so this is the only way out.
#[tauri::command(async)]
pub fn open_in_system(path: String) -> Result<(), String> {
  let file = check_openable(&path)?;
  tauri_plugin_opener::open_path(&file, None::<&str>).map_err(|e| format!("open_system:{e}"))
}

/// Open the OS sound settings, where a program's output device is chosen.
///
/// The player can only route sound to a device the webview has been granted, and the setting
/// that decides which device a program speaks through lives in the system UI, so the pane
/// offers a way straight there instead of telling the reader to find it.
#[tauri::command(async)]
pub fn open_sound_settings() -> Result<(), String> {
  #[cfg(windows)]
  {
    crate::hidden_command("cmd")
      .args(["/c", "start", "", "ms-settings:sound"])
      .spawn()
      .map_err(|e| format!("sound_settings:{e}"))?;
    Ok(())
  }
  #[cfg(not(windows))]
  {
    Err("sound_settings_unsupported".into())
  }
}

/// What the Explorer's Properties dialog shows: the few facts a reader asks of a file.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileProperties {
  /// The spelling the file is opened at, which is what the dialog prints.
  pub path: String,
  pub name: String,
  pub is_dir: bool,
  /// Bytes on disk. A folder has no size of its own, only the sizes of what is inside it, so
  /// this is 0 there and `files` / `dirs` carry the counts instead.
  pub bytes: u64,
  /// Files directly inside a folder; `None` for a file, or a folder that would not open.
  pub files: Option<usize>,
  /// Subdirectories directly inside a folder; `None` for a file, or a folder that would not open.
  pub dirs: Option<usize>,
  /// ISO-8601 in UTC; the dialog prints them in the reader's own timezone.
  pub created: Option<String>,
  pub modified: Option<String>,
  /// The two attributes a reader may actually need to know about.
  pub readonly: bool,
  pub hidden: bool,
}

/// How many files and subdirectories sit directly inside one folder.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirCounts {
  pub files: usize,
  pub dirs: usize,
}

/// A filesystem timestamp as an ISO-8601 instant, or `None` where the platform has no such time.
fn iso_time(value: std::io::Result<std::time::SystemTime>) -> Option<String> {
  let time: chrono::DateTime<chrono::Utc> = value.ok()?.into();
  Some(time.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

/// Counts the entries directly inside a folder, classified the way `list_dir` classifies rows:
/// a symlink to a folder is a subdirectory, everything else is a file.
fn count_children(dir: &Path) -> std::io::Result<DirCounts> {
  let mut files = 0usize;
  let mut dirs = 0usize;
  for item in std::fs::read_dir(dir)?.flatten() {
    let is_sub = match item.file_type() {
      Ok(t) if t.is_symlink() => item.metadata().map(|m| m.is_dir()).unwrap_or(false),
      Ok(t) => t.is_dir(),
      Err(_) => false,
    };
    if is_sub {
      dirs += 1;
    } else {
      files += 1;
    }
  }
  Ok(DirCounts { files, dirs })
}

/// Metadata for the Properties dialog. One call rather than several, because the dialog shows
/// the whole set at once and a file can be renamed between two of them.
#[tauri::command(async)]
pub fn file_properties(path: String) -> Result<FileProperties, String> {
  // The spelling the file is opened at, not the lowercased identity: the dialog prints the
  // name, and a case-sensitive folder would not answer for a lowercased one.
  let path = draft::io_path(&path);
  if path.is_empty() {
    return Err("path_empty".into());
  }
  let target = PathBuf::from(&path);
  let meta = std::fs::metadata(&target).map_err(|e| format!("file_access:{e}"))?;
  let is_dir = meta.is_dir();
  let name = target
    .file_name()
    .map(|n| n.to_string_lossy().into_owned())
    // A drive root or a share has no final segment; its own spelling is its name.
    .unwrap_or_else(|| path.clone());
  let counts = if is_dir { count_children(&target).ok() } else { None };
  #[cfg(windows)]
  let hidden = {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    meta.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0
  };
  #[cfg(not(windows))]
  let hidden = false;
  Ok(FileProperties {
    name,
    // Shown without the `\\?\` prefix canonicalize adds: that is how Windows addresses a long
    // path, not part of the name a reader typed or would recognise. Opening still uses the
    // verbatim form, which is what keeps a path past the 260-character limit working.
    path: draft::strip_verbatim(&path),
    is_dir,
    bytes: if is_dir { 0 } else { meta.len() },
    files: counts.as_ref().map(|c| c.files),
    dirs: counts.as_ref().map(|c| c.dirs),
    created: iso_time(meta.created()),
    modified: iso_time(meta.modified()),
    readonly: meta.permissions().readonly(),
    hidden,
  })
}

/// Counts for one folder row of the Explorer tree, read from the disk without listing the
/// folder's entries — the row shows them beside the name while the folder itself stays folded.
#[tauri::command(async)]
pub fn dir_counts(path: String) -> Result<DirCounts, String> {
  let path = draft::io_path(&path);
  if path.is_empty() {
    return Err("path_empty".into());
  }
  count_children(Path::new(&path)).map_err(|e| format!("dir_read:{e}"))
}

/// Current mtime and size, for the check that asks whether another program wrote the file.
/// `None` when there is no such file any more.
///
/// Answering that by reading the file would make a background poll expensive, so this looks
/// at metadata only. Two very different things come out of it, and they are kept apart:
/// "there is no file there" is an answer the caller can act on, while a failure to *look* —
/// a share that is not answering, a permission that is not granted — is not, and is still an
/// error so the caller keeps what it already has rather than inventing a change.
pub(crate) fn file_stat(raw: &str) -> Result<Option<FileStat>, String> {
  let normalized = draft::normalize_path(raw);
  if normalized.is_empty() {
    return Err("path_empty".into());
  }
  // Stat the spelling on disk, report the identity: the caller compares identities, and a
  // case-sensitive directory would not find the lowercased one.
  let file = PathBuf::from(draft::io_path(raw));
  let meta = match std::fs::metadata(&file) {
    Ok(m) => m,
    // Deleted, moved, or never written: what the tab was built on is gone.
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
    Err(e) => return Err(format!("file_access:{e}")),
  };
  // Something else is there now — a folder, most likely — so there is no text to compare.
  if !meta.is_file() {
    return Ok(None);
  }
  Ok(Some(FileStat {
    path: normalized,
    mtime: mtime_ms(&meta),
    bytes: meta.len(),
  }))
}

#[tauri::command(async)]
pub fn stat_file(path: String) -> Result<Option<FileStat>, String> {
  file_stat(&path)
}

/// One answer per requested path, so a path that could not be looked at is kept apart from a
/// path that is genuinely gone. The batch exists because a sweep of every open tab used to
/// mean one IPC round-trip per file; a single failure no longer has to swallow the others.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatResult {
  pub path: String,
  pub stat: Option<FileStat>,
  /// The reason this one path could not be looked at, if any.
  pub error: Option<String>,
}

#[tauri::command(async)]
pub fn stat_files(paths: Vec<String>) -> Vec<StatResult> {
  paths
    .into_iter()
    .map(|path| {
      let normalized = draft::normalize_path(&path);
      match file_stat(&path) {
        Ok(stat) => StatResult {
          path: normalized,
          stat,
          error: None,
        },
        Err(error) => StatResult {
          path: normalized,
          stat: None,
          error: Some(error),
        },
      }
    })
    .collect()
}

/// The stored settings, cleaned. Missing file is a clean first run, not an error.
pub(crate) fn settings_of(app: &AppHandle) -> Settings {
  read_json::<Settings>(app, "settings.json")
    .ok()
    .flatten()
    .map(|s| s.filled())
    .unwrap_or_default()
}

/// The encoding a save must name explicitly.
///
/// `auto` answers "what is this file", not "what should it be written as". Taking it as UTF-8
/// on the write side is exactly how a GB18030 or BOM file gets silently converted by a save
/// that was meant to write it back unchanged. A caller that cannot name the encoding has a
/// bug, and an error is better than a conversion nobody asked for.
pub(crate) fn write_encoding(raw: Option<String>) -> Result<String, String> {
  match raw.map(|choice| choice.trim().to_string()) {
    Some(choice) if !choice.is_empty() && !choice.eq_ignore_ascii_case("auto") => Ok(choice),
    _ => Err("encoding_required".into()),
  }
}

/// The configured encoding, for callers that read rather than write.
pub(crate) fn stored_encoding(app: &AppHandle) -> String {
  settings_of(app).encoding
}

#[tauri::command(async)]
pub fn save_file(
  app: AppHandle,
  state: State<'_, UnlockStore>,
  path: String,
  content: String,
  encoding: Option<String>,
  bom: Option<bool>,
) -> Result<SavedFile, String> {
  crate::archive::refuse_if_cached(&app, &path)?;
  let normalized = draft::normalize_path(&path);
  if normalized.is_empty() {
    return Err("path_empty".into());
  }
  // Write where the file really lives, not at its lowercased identity. On a case-sensitive
  // directory those are two different files, and the identity one would be a new one.
  let file = PathBuf::from(draft::io_path(&path));
  if let Some(parent) = file.parent() {
    std::fs::create_dir_all(parent).map_err(|e| save_io_error("dir_create", e))?;
  }
  // Whether this save is encrypted is settled by the file on disk, not by anything the
  // caller says: writing ciphertext over a plain file, or plaintext over a container, would
  // both be silent damage. Only a container on disk keeps a file encrypted, which is also
  // what makes removing the encryption stick — the next save writes it plain.
  if read_head(&normalized)?.is_some_and(|head| crypto::is_container(&head)) {
    return save_container(&app, &state, &normalized, &content);
  }
  // Write back in the encoding the file was read in, so a legacy file stays legacy. The
  // choice has to be named: "auto" describes how to read a file, not how to write one.
  let target = write_encoding(encoding)?;
  let written = crate::encoding::encode(&content, &target, bom.unwrap_or(false))?;
  if written.len() as u64 > MAX_FILE_BYTES {
    return Err(format!("file_too_large:{}", written.len() / (1024 * 1024)));
  }
  // Same strategy as a container: a cut-short plain file is recoverable, but there is no
  // reason to expose the window at all when an atomic replace costs only a temp file.
  write_atomic_io(&file, &written).map_err(save_write_error)?;
  let mtime = std::fs::metadata(&file).map(|m| mtime_ms(&m)).unwrap_or(0);
  push_history_entry(&app, &normalized)?;
  Ok(SavedFile {
    path: normalized,
    // Taken from the path the caller gave, which is the spelling it picked in the save
    // dialog. `normalized` is lowercased on Windows and would name the tab wrong.
    name: draft::display_name(&path),
    mtime,
    encoding: crate::encoding::resolve_for_write(&target)?
      .name()
      .to_string(),
    bytes: written.len() as u64,
  })
}

/// Re-encrypt and replace a container.
///
/// The write always goes through the temp file and rename. A plain text file cut short by a
/// crash can be salvaged by hand; a container cut short verifies to nothing and is simply
/// gone, so there is no trade to make here.
fn save_container(
  app: &AppHandle,
  state: &UnlockStore,
  normalized: &str,
  content: &str,
) -> Result<SavedFile, String> {
  let source = read_source(normalized)?;
  let idle = crate::unlock::idle_limit(app);
  let mut key = state
    .get(normalized, idle)
    .ok_or_else(|| "encrypted_locked".to_string())?;
  let written = encrypt_over(&source, &key, content);
  key.zeroize();
  // A key that will not open the file it is about to replace is no key at all: drop it so
  // the next attempt asks for the password instead of failing the same way again.
  if matches!(written, Err(ref e) if e == "encrypted_locked") {
    state.remove(normalized);
  }
  let written = written?;
  // `normalized` is the key the cached key is filed under; the file itself is opened and
  // replaced at the spelling the filesystem reported.
  let file = PathBuf::from(draft::io_path(normalized));
  write_atomic_io(&file, &written).map_err(save_write_error)?;
  let mtime = std::fs::metadata(&file).map(|m| mtime_ms(&m)).unwrap_or(0);
  push_history_entry(app, normalized)?;
  Ok(SavedFile {
    path: normalized.to_string(),
    // The key is lowercased; the name is read back off the file that was just written.
    name: draft::display_name(normalized),
    mtime,
    encoding: "UTF-8".into(),
    bytes: written.len() as u64,
  })
}

/// The ciphertext for `content` under a key that has to open `source` first.
///
/// Verifying is not redundant. Keys are cached per path, and a path can come to hold a
/// different document — replaced by another program, restored from a backup, re-encrypted
/// elsewhere. Writing a cached key into that document's header, whose salt the key was never
/// derived from, produces a file no password can open. Being asked to unlock again is
/// recoverable; that is not.
///
/// The salt and the cost parameters are the file's own, so a save changes neither what
/// password opens the document nor how long deriving it takes.
fn encrypt_over(
  source: &SourceFile,
  key: &[u8; KEY_LEN],
  content: &str,
) -> Result<Vec<u8>, String> {
  let header = crypto::parse_header(&source.bytes)?;
  crypto::decrypt(&source.bytes, key).map_err(|_| "encrypted_locked".to_string())?;
  let written = crypto::encrypt_under(content.as_bytes(), key, header.salt, header.params)?;
  // Checked on the ciphertext, which is what has to fit when the file is read back: the
  // header and the tag make it slightly bigger than the text that went in.
  if written.len() as u64 > MAX_FILE_BYTES {
    return Err(format!("file_too_large:{}", written.len() / (1024 * 1024)));
  }
  Ok(written)
}

/// Directories a document may never be able to read, however it spells the path.
/// Generated from the environment so the list follows the machine it runs on.
pub(crate) fn protected_roots() -> Vec<PathBuf> {
  [
    "USERPROFILE",
    "SystemRoot",
    "ProgramFiles",
    "ProgramFiles(x86)",
  ]
  .iter()
  .filter_map(|name| std::env::var(name).ok())
  .filter(|value| !value.is_empty())
  .map(PathBuf::from)
  .collect()
}

/// True when granting `dir` would hand over a whole drive, the system directory or the
/// user's entire profile.
///
/// A markdown file is allowed to point at images outside its own folder, so the grant
/// follows the references. That only stays reasonable while a document cannot walk up
/// to a root and read everything from there: `notes/a.md` reaching `../shared/logo.png`
/// is a picture next door, whereas reaching the home directory is not. Refusing every
/// ancestor of a protected root draws that line without needing a full path policy.
pub(crate) fn refused_by_scope(dir: &Path, protected: &[PathBuf]) -> bool {
  // `normalize_path` lowercases on Windows while the protected roots come from the
  // environment with their original case, so comparing the two directly would let
  // `c:\users` through as if it were an unrelated folder. Fold both sides first.
  let dir = fold_case(dir);
  // A drive root such as "C:\" has no parent to be anything but a whole disk.
  match dir.parent() {
    Some(parent) if !parent.as_os_str().is_empty() => {}
    _ => return true,
  }
  protected.iter().any(|root| {
    let root = fold_case(root);
    let same_length = root.components().count() == dir.components().count();
    // The root itself, or any folder that contains it.
    (same_length && root.as_path() == dir) || (root.starts_with(&dir) && !same_length)
  })
}

/// The spelling two paths can be compared in. Windows paths are case-insensitive, and the
/// normalized form this app keeps everything in is already lowercase on that platform.
fn fold_case(path: &Path) -> PathBuf {
  if cfg!(windows) {
    PathBuf::from(path.to_string_lossy().to_lowercase())
  } else {
    path.to_path_buf()
  }
}

/// Let the asset protocol read one directory, so markdown can show relative images.
///
/// Called with the folder of each image a document references, so the grant covers the
/// picture and its siblings rather than a fixed subtree. Every folder that is refused
/// here stays unreachable no matter how many `..` segments a document uses.
#[tauri::command(async)]
pub fn allow_asset_dir(app: AppHandle, dir: String) -> Result<(), String> {
  let normalized = draft::normalize_path(&dir);
  let path = Path::new(&normalized);
  if !path.is_dir() {
    return Err("not_a_directory".into());
  }
  if refused_by_scope(path, &protected_roots()) {
    return Err("asset_scope_refused".into());
  }
  app
    .asset_protocol_scope()
    .allow_directory(path, true)
    .map_err(|e| format!("asset_scope:{e}"))
}

/// The largest single image an export will inline, and the largest file an export will write.
pub(crate) const EXPORT_ASSET_MAX: u64 = 12 * 1024 * 1024;
pub(crate) const EXPORT_MAX_BYTES: u64 = 64 * 1024 * 1024;

/// Read one image a document references, as base64. The frontend has already granted the
/// image's directory to the asset protocol for the preview, so the same scope is the lock
/// here — an export cannot turn into a "read any file" back door, and it reads nothing the
/// preview could not have shown anyway.
#[tauri::command(async)]
pub fn read_export_asset(app: AppHandle, path: String) -> Result<String, String> {
  let normalized = draft::normalize_path(&path);
  let file = Path::new(&normalized);
  if !app.asset_protocol_scope().is_allowed(file) {
    return Err("asset_scope_refused".into());
  }
  let meta = std::fs::metadata(file).map_err(|e| format!("file_access:{e}"))?;
  if meta.len() > EXPORT_ASSET_MAX {
    return Err("export_asset_too_large".into());
  }
  let bytes = std::fs::read(file).map_err(|e| format!("file_read:{e}"))?;
  use base64::Engine as _;
  Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Write an exported document (.docx, .pdf) to disk. Base64 rather than a byte array because
/// the invoke payload is JSON and a number array for a few megabytes is both slow and bloated.
/// The file is written atomically so a failed export never leaves a half-written document.
#[tauri::command(async)]
pub fn write_export(path: String, data: String) -> Result<(), String> {
  use base64::Engine as _;
  let bytes = base64::engine::general_purpose::STANDARD
    .decode(data.as_bytes())
    .map_err(|_| "export_decode".to_string())?;
  if bytes.len() as u64 > EXPORT_MAX_BYTES {
    return Err("export_too_large".into());
  }
  let normalized = draft::normalize_path(&path);
  let file = Path::new(&normalized);
  if let Some(parent) = file.parent() {
    if !parent.as_os_str().is_empty() {
      std::fs::create_dir_all(parent).map_err(|e| format!("export_write:{e}"))?;
    }
  }
  write_atomic(file, &bytes).map_err(|e| format!("export_write:{e}"))
}

/// Relaunch this app elevated (UAC on Windows), opening `path` again once the current window is
/// gone. An untitled buffer has no path to reopen: its text comes back through the session's
/// restored group instead.
///
/// The new copy is told the current process id so it can wait for this one to finish closing
/// before the single-instance plugin claims its slot; otherwise the elevated copy would hand its
/// file straight back to the window that is on its way out.
#[tauri::command(async)]
pub fn reopen_as_admin(path: Option<String>) -> Result<(), String> {
  #[cfg(windows)]
  {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::GetLastError;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    const ERROR_CANCELLED: u32 = 1223;

    let exe = std::env::current_exe().map_err(|e| format!("elevate:{e}"))?;
    let mut params = format!("--wait-pid={}", std::process::id());
    if let Some(raw) = path
      .as_deref()
      .map(str::trim)
      .filter(|value| !value.is_empty())
    {
      // The caller holds the identity path; the elevated window should open the file at the
      // spelling it really has on disk. Quotes can never be part of a Windows path, and are
      // stripped here so the argument cannot break out of its quoting.
      let target = draft::strip_verbatim(&draft::io_path(raw));
      if !target.is_empty() {
        params.push_str(&format!(" \"{}\"", target.replace('"', "")));
      }
    }
    let verb: Vec<u16> = "runas".encode_utf16().chain(std::iter::once(0)).collect();
    let file: Vec<u16> = exe
      .as_os_str()
      .encode_wide()
      .chain(std::iter::once(0))
      .collect();
    let args: Vec<u16> = params.encode_utf16().chain(std::iter::once(0)).collect();
    let result = unsafe {
      ShellExecuteW(
        None,
        PCWSTR(verb.as_ptr()),
        PCWSTR(file.as_ptr()),
        PCWSTR(args.as_ptr()),
        PCWSTR::null(),
        SW_SHOWNORMAL,
      )
    };
    // ShellExecuteW reports success as anything above 32; the rest is an error code.
    if result.0 as isize <= 32 {
      let code = unsafe { GetLastError() }.0;
      return Err(if code == ERROR_CANCELLED {
        "elevate_cancelled".into()
      } else {
        format!("elevate:{code}")
      });
    }
    Ok(())
  }
  #[cfg(not(windows))]
  {
    let _ = path;
    Err("elevate_unsupported".into())
  }
}

/// Renders a diagram with a locally installed program, returning SVG.
///
/// The two supported tools are Graphviz and PlantUML, and they are invoked directly — no
/// shell, ever. `Command::new` does not interpret metacharacters, and the document text
/// reaches the program only as the *contents of a file*, never as an argument, so a diagram
/// containing quotes, semicolons or `$(...)` has nothing to escape into. The program name
/// comes from the literal table below rather than from `kind`, so the frontend cannot talk
/// this into running something else.
///
/// Neither tool is required. A missing program is reported as an error the preview shows
/// above the source, which is the whole of the contract: the document stays readable whether
/// or not the user has these installed.
///
/// The drawing always comes back in the palette the source asks for. A dark pane is the
/// frontend's doing: it recolours the finished SVG, because the colours that make a light
/// drawing unreadable on a dark page are usually written into the source itself
/// (`fillcolor="#FFFFFF"`, `fontcolor="#202124"`), where no command-line default reaches.
#[tauri::command(async)]
pub fn render_diagram(kind: String, source: String) -> Result<String, String> {
  // `(program, input extension, args)`. Args are fixed strings except for the two paths,
  // which are generated here and never contain anything from `source`.
  let (program, input_ext, args): (&str, &str, &[&str]) = match kind.as_str() {
    "graphviz" => ("dot", "gv", &["-Tsvg"]),
    "plantuml" => ("plantuml", "puml", &["-tsvg", "-charset", "UTF-8"]),
    _ => return Err("diagram_kind_unknown".into()),
  };

  let stamp = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|d| d.as_nanos())
    .unwrap_or(0);
  let dir = std::env::temp_dir().join(format!("wrolp-diagram-{}-{stamp}", std::process::id()));
  std::fs::create_dir_all(&dir).map_err(|e| format!("diagram_temp:{e}"))?;
  // Every exit path below has to remove this, including the error ones.
  let result = run_diagram(program, input_ext, args, &source, &dir);
  let _ = std::fs::remove_dir_all(&dir);
  result
}

fn run_diagram(
  program: &str,
  input_ext: &str,
  args: &[&str],
  source: &str,
  dir: &Path,
) -> Result<String, String> {
  let input = dir.join(format!("in.{input_ext}"));
  let output = dir.join("out.svg");
  let errors = dir.join("err.txt");
  // UTF-8 with no BOM: PlantUML rejects a byte order mark outright.
  std::fs::write(&input, source.as_bytes()).map_err(|e| format!("diagram_write:{e}"))?;

  let mut command = crate::hidden_command(program);
  command.args(args).arg("-o").arg(&output).arg(&input);
  // Files rather than pipes: the tool writes the SVG itself, so there is no pipe buffer to
  // fill and deadlock on, and stderr goes to a file for the same reason.
  command
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::from(
      std::fs::File::create(&errors).map_err(|e| format!("diagram_stderr:{e}"))?,
    ));

  let mut child = command.spawn().map_err(|e| {
    if e.kind() == std::io::ErrorKind::NotFound {
      format!("diagram_missing:{program}")
    } else {
      format!("diagram_spawn:{e}")
    }
  })?;

  // Bounded without a crate: poll for the exit status until the deadline. PlantUML in
  // particular will sit there indefinitely on a diagram that never terminates.
  let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
  let status = loop {
    match child.try_wait() {
      Ok(Some(status)) => break status,
      Ok(None) if std::time::Instant::now() < deadline => {
        std::thread::sleep(std::time::Duration::from_millis(20));
      }
      Ok(None) => {
        let _ = child.kill();
        let _ = child.wait();
        return Err("diagram_timeout".into());
      }
      Err(e) => return Err(format!("diagram_wait:{e}")),
    }
  };

  let stderr = std::fs::read_to_string(&errors).unwrap_or_default();
  let stderr = stderr.trim();
  let svg = std::fs::read(&output).unwrap_or_default();
  let svg = String::from_utf8_lossy(&svg).into_owned();

  // PlantUML exits 0 on a syntax error and simply draws the error, so the exit code alone
  // would report success for a diagram that did not render.
  let looks_broken = svg.contains("syntax error") || svg.contains("Syntax Error");
  if !status.success() || looks_broken || svg.trim().is_empty() {
    let reason = if !stderr.is_empty() {
      stderr
    } else {
      "diagram_failed"
    };
    let trimmed: String = reason.chars().take(400).collect();
    return Err(if trimmed.is_empty() {
      format!("diagram_exit:{}", status.code().unwrap_or(-1))
    } else {
      trimmed.to_string()
    });
  }

  Ok(strip_xml_preamble(&svg))
}

/// Removes the XML declaration and doctype, which are meaningless once the SVG is embedded
/// in a document that has its own.
fn strip_xml_preamble(svg: &str) -> String {
  let mut rest = svg.trim_start();
  for _ in 0..2 {
    if rest.starts_with("<?xml") {
      match rest.find("?>") {
        Some(at) => rest = rest[at + 2..].trim_start(),
        None => break,
      }
    } else if rest.starts_with("<!DOCTYPE") {
      match rest.find('>') {
        Some(at) => rest = rest[at + 1..].trim_start(),
        None => break,
      }
    } else {
      break;
    }
  }
  rest.to_string()
}

/// Overrides for one file; every field absent means "follow the global default".
#[tauri::command(async)]
pub fn get_file_settings(
  app: AppHandle,
  path: String,
) -> Result<crate::file_settings::FileSettings, String> {
  crate::file_settings::get(&app, &path)
}

#[tauri::command(async)]
pub fn save_file_settings(
  app: AppHandle,
  path: String,
  settings: crate::file_settings::FileSettings,
) -> Result<crate::file_settings::FileSettings, String> {
  crate::file_settings::save(&app, &path, settings)
}

/// Back to the global defaults for this file.
#[tauri::command(async)]
pub fn clear_file_settings(app: AppHandle, path: String) -> Result<(), String> {
  crate::file_settings::clear(&app, &path)
}

/// The draft of `path`, or `None` when there is none to read.
///
/// A sealed draft of a locked file also answers `None`, and deliberately stays on disk: it
/// is not broken, only unreadable until the file is unlocked, and the edits in it come back
/// at that point.
#[tauri::command(async)]
pub fn get_draft(
  app: AppHandle,
  state: State<'_, UnlockStore>,
  path: String,
) -> Result<Option<Draft>, String> {
  let key = draft_key_for(&app, &state, &path)?;
  draft::load(&app, &path, key)
}

/// Write the draft of `path`.
///
/// `Ok(None)` means nothing was written because the file is encrypted and locked. Drafting
/// runs in the background while the user types, so that is not reported as an error: a
/// dialog about something nobody asked for is noise, and saving the document itself fails
/// loudly, so no text is lost without the user being told.
#[tauri::command(async)]
pub fn save_draft(
  app: AppHandle,
  state: State<'_, UnlockStore>,
  path: String,
  content: String,
  cursor: usize,
) -> Result<Option<Draft>, String> {
  let key = draft_key_for(&app, &state, &path)?;
  draft::save(&app, &path, &content, cursor, key)
}

#[tauri::command(async)]
pub fn clear_draft(app: AppHandle, path: String) -> Result<bool, String> {
  draft::clear(&app, &path)
}

/// Directory listing: directories first, then case-insensitive by name.
///
/// Async because a listing is disk work: reading a folder of a few thousand entries used to
/// run on the main thread, which stalled every other command while the window waited.
#[tauri::command(async)]
pub fn list_dir(path: String) -> Result<Vec<FsEntry>, String> {
  const IGNORED: [&str; 4] = ["node_modules", "target", "dist", ".git"];
  let normalized = draft::normalize_path(&path);
  let dir = Path::new(&normalized);
  if !dir.is_dir() {
    return Err("not_a_directory".into());
  }
  let read = std::fs::read_dir(dir).map_err(|e| format!("dir_read:{e}"))?;
  let mut entries: Vec<FsEntry> = Vec::new();
  for item in read.flatten() {
    let name = item.file_name().to_string_lossy().to_string();
    if IGNORED.iter().any(|i| name.eq_ignore_ascii_case(i)) {
      continue;
    }
    // `file_type` reads the type the directory scan already returned; `path().is_dir()`
    // asks the disk again, once per entry, and on Windows that was measured at seconds for
    // a folder of a few thousand files. A symlink is the one case that still needs its
    // target: `file_type` describes the link itself, while the tree shows a link to a
    // folder as a folder.
    let is_dir = match item.file_type() {
      Ok(t) if t.is_symlink() => item.metadata().map(|m| m.is_dir()).unwrap_or(false),
      Ok(t) => t.is_dir(),
      Err(_) => false,
    };
    // The scan already carries the metadata on Windows, so reading it here is not a second
    // trip to the disk. The pair feeds the Explorer's date and size orders.
    let meta = item.metadata().ok();
    let mtime = meta.as_ref().map(mtime_ms).unwrap_or(0);
    let bytes = meta.filter(|_| !is_dir).map(|m| m.len()).unwrap_or(0);
    let entry_path = dir.join(&name);
    entries.push(FsEntry {
      path: entry_path.to_string_lossy().to_string(),
      name: if is_dir { format!("{name}/") } else { name },
      is_dir,
      mtime,
      bytes,
    });
  }
  entries.sort_by(|a, b| {
    b.is_dir
      .cmp(&a.is_dir)
      // The whole name, digits by value: `2.txt` before `10.txt`, which a text sort inverts.
      .then_with(|| crate::name_order::natural_cmp(&a.name, &b.name))
  });
  Ok(entries)
}

/// When each folder last changed, as the filesystem reports it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirStamp {
  pub path: String,
  /// Milliseconds since the Unix epoch, or 0 when the folder cannot be read.
  pub mtime: u64,
}

/// Modification stamps for a set of folders, in the order they were asked for.
///
/// A directory's own stamp moves when an entry inside it is created, removed or renamed, and
/// does not move when a file's contents change — which is exactly the question the Explorer
/// asks: are the names on screen still the names on disk? Reading a folder does not touch its
/// stamp, so asking on a timer cannot make the answer chase itself.
///
/// A folder that cannot be read answers 0: deleted, renamed away, or on a drive that was
/// unplugged. The tree reads that like any other change and re-reads the folder, which is how
/// a row for something that is gone disappears.
///
/// Async for the same reason `list_dir` is: this is disk work, and a folder on a disconnected
/// network share can take seconds to fail.
#[tauri::command(async)]
pub fn dir_stamps(paths: Vec<String>) -> Vec<DirStamp> {
  paths
    .into_iter()
    .map(|path| {
      let mtime = std::fs::metadata(draft::normalize_path(&path))
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|since| since.as_millis() as u64)
        .unwrap_or(0);
      DirStamp { path, mtime }
    })
    .collect()
}

#[tauri::command]
pub fn get_history(app: AppHandle) -> Result<Vec<HistoryEntry>, String> {
  Ok(read_json::<Vec<HistoryEntry>>(&app, "history.json")?.unwrap_or_default())
}

pub(crate) fn push_history_entry(app: &AppHandle, path: &str) -> Result<(), String> {
  // A file opened out of an unpacked archive lives in a folder the next clean-up deletes, so
  // listing it would leave a recent row that opens nothing. Skipped here rather than at each
  // caller: this is the only writer, and opening, saving and the command line all land here.
  if crate::archive::in_cache(app, path) {
    return Ok(());
  }
  let mut history = read_json::<Vec<HistoryEntry>>(app, "history.json")?.unwrap_or_default();
  history.retain(|h| h.path != path);
  // The name a person reads keeps the case the file has, while the stored path stays the
  // lowercased identity every store keys by — the same split the open response makes for the
  // tab, so the recent list and the tab agree. A path with no name of its own (a root) is
  // still listed under its path.
  let display = draft::display_name(path);
  let name = if display.is_empty() {
    path.to_string()
  } else {
    display
  };
  history.insert(
    0,
    HistoryEntry {
      path: path.to_string(),
      name,
      opened_at: chrono::Utc::now().to_rfc3339(),
    },
  );
  history.truncate(50);
  write_json(app, "history.json", &history)?;
  // This is the only place the recent-files list is written, and both opening and saving a
  // file come through it. Announcing it here is what keeps the sidebar honest without the
  // frontend having to guess which of its actions touched the list: opening a file from the
  // Explorer, from the command line, or by handing it to the running window are all the
  // same write, and so is a save that moves an entry back to the top.
  use tauri::Emitter;
  let _ = app.emit("history-changed", ());
  Ok(())
}

#[tauri::command]
pub fn remove_history(app: AppHandle, path: String) -> Result<Vec<HistoryEntry>, String> {
  let target = draft::normalize_path(&path);
  let mut history = read_json::<Vec<HistoryEntry>>(&app, "history.json")?.unwrap_or_default();
  history.retain(|h| draft::normalize_path(&h.path) != target);
  write_json(&app, "history.json", &history)?;
  Ok(history)
}

/// Remove several entries in one write. The list is tiny (capped at 50), so a linear scan per
/// path is cheaper than the machinery of a set, and one command beats N round trips that each
/// rewrite the file.
#[tauri::command]
pub fn remove_history_many(
  app: AppHandle,
  paths: Vec<String>,
) -> Result<Vec<HistoryEntry>, String> {
  let targets: Vec<String> = paths.iter().map(|p| draft::normalize_path(p)).collect();
  let mut history = read_json::<Vec<HistoryEntry>>(&app, "history.json")?.unwrap_or_default();
  history.retain(|h| !targets.contains(&draft::normalize_path(&h.path)));
  write_json(&app, "history.json", &history)?;
  Ok(history)
}

/// Forget every opened file. The list is written empty rather than deleted, so a first run and a
/// cleared one read the same and no caller has to special-case a missing file.
#[tauri::command]
pub fn clear_history(app: AppHandle) -> Result<(), String> {
  write_json(&app, "history.json", &Vec::<HistoryEntry>::new())
}

/// A folder the Explorer has been pointed at, newest first within its group.
///
/// Separate from the file history in `history.json` because the two answer different
/// questions and are pruned differently: a file that has been closed is still a file, whereas
/// a folder on an unplugged drive is not a folder at all. Keeping them apart also means a
/// forward/back pair cannot evict a folder the Explorer is showing.
///
/// Kept in its own file rather than inside the group record because it is written on a best-
/// effort basis: pointing the Explorer somewhere must never fail, and it must not have to share
/// a write with the tabs it is not part of. Which folder the Explorer is *on* stays global.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FolderHistoryEntry {
  pub path: String,
  pub name: String,
  pub opened_at: String,
  /// Whether the folder still exists. Recorded rather than filtered on read, so a folder that
  /// comes back (a drive replugged, a sync folder finished catching up) un-greys itself
  /// instead of having been dropped from the list in the meantime.
  pub exists: bool,
}

/// The most folders kept for one group. Deeper than the file history's fifty because a folder
/// list is a menu of places to go, not a record of what was read, and a project tree rarely
/// lives under one parent.
const FOLDER_HISTORY_MAX: usize = 30;

/// One group's folders, newest first, keyed by group id.
type FolderBuckets = std::collections::BTreeMap<String, Vec<FolderHistoryEntry>>;

/// The bucket for folders opened while no group was on screen.
const FOLDER_BUCKET_NONE: &str = "";

/// `folder-history.json`, in both shapes it has had.
///
/// The list was one history shared by the whole app until each group got its own. `Shared` is
/// still read, so an upgrade does not blank a menu that had entries in it a moment ago.
#[derive(Deserialize)]
#[serde(untagged)]
enum FolderHistoryFile {
  Shared(Vec<FolderHistoryEntry>),
  Scoped(FolderBuckets),
}

/// The buckets on disk, plus the pre-scoping list while the file still holds one.
///
/// A file that cannot be read at all is an empty history rather than an error: the menu is a
/// shortcut, and the folders themselves are on disk regardless of this side file.
fn read_folder_buckets(app: &AppHandle) -> (FolderBuckets, Vec<FolderHistoryEntry>) {
  match read_json::<FolderHistoryFile>(app, "folder-history.json").unwrap_or_default() {
    Some(FolderHistoryFile::Scoped(buckets)) => (buckets, Vec::new()),
    Some(FolderHistoryFile::Shared(shared)) => (FolderBuckets::new(), shared),
    None => (FolderBuckets::new(), Vec::new()),
  }
}

/// The list belonging to `group`, taking over the shared one when this is the first group to
/// have anything recorded. Handing it to the group in use rather than copying it to every
/// group keeps the other groups' menus empty, which is what "each its own" means.
fn bucket_of<'a>(
  buckets: &'a mut FolderBuckets,
  shared: &mut Vec<FolderHistoryEntry>,
  group: &str,
) -> &'a mut Vec<FolderHistoryEntry> {
  let history = buckets.entry(group.to_string()).or_default();
  if history.is_empty() {
    history.append(shared);
  }
  history
}

/// Set `exists` from the disk rather than trusting the file, since a folder can be deleted
/// while the app is closed — the whole point of greying it out rather than dropping it.
fn mark_existing(history: &mut [FolderHistoryEntry]) {
  for entry in history {
    entry.exists = Path::new(&entry.path).is_dir();
  }
}

/// Forget a group's folders when the group itself is gone, so removing a group does not leave
/// its list sitting in the file forever. Read from the store on disk rather than from anything
/// the frontend sends, since this runs while writing a different file.
fn retain_live_groups(app: &AppHandle, buckets: &mut FolderBuckets) {
  let Ok(Some(store)) = read_json::<GroupStore>(app, GROUPS_FILE) else {
    return;
  };
  buckets.retain(|group, _| {
    group == FOLDER_BUCKET_NONE || store.items.iter().any(|item| item.id == *group)
  });
}

#[tauri::command]
pub fn get_folder_history(
  app: AppHandle,
  group: String,
) -> Result<Vec<FolderHistoryEntry>, String> {
  let (mut buckets, shared) = read_folder_buckets(&app);
  // A group with no bucket of its own reads as the shared list for as long as the file has not
  // been scoped, which is exactly what the menu was before this was per group. The first
  // folder recorded converts the file, and from then on an empty bucket is really empty.
  let mut history = buckets.remove(&group).unwrap_or_default();
  if history.is_empty() {
    history = shared;
  }
  mark_existing(&mut history);
  Ok(history)
}

/// Note that the Explorer of group `group` moved to `dir`.
///
/// Best-effort: a history that cannot be written must not stop the folder from opening, so
/// the error is dropped. Nothing in the UI depends on the write having happened, and a toast
/// about a side file would be worse than a folder missing from the menu.
#[tauri::command]
pub fn record_folder_history(app: AppHandle, group: String, dir: String) {
  push_folder_history(&app, &group, &dir);
}

pub(crate) fn push_folder_history(app: &AppHandle, group: &str, dir: &str) {
  let (mut buckets, mut shared) = read_folder_buckets(app);
  let normalized = draft::normalize_path(dir);
  let history = bucket_of(&mut buckets, &mut shared, group);
  // Compared normalized: the same folder reached as `C:\a` and `C:\a\` is one entry, not two
  // that trade places on every visit.
  history.retain(|h| draft::normalize_path(&h.path) != normalized);
  // A drive root has no file name of its own, so `file_name` answers None and the path is its
  // own label — the same fallback the file history uses.
  let name = Path::new(&normalized)
    .file_name()
    .map(|n| n.to_string_lossy().to_string())
    .unwrap_or_else(|| normalized.clone());
  history.insert(
    0,
    FolderHistoryEntry {
      path: normalized,
      name,
      opened_at: chrono::Utc::now().to_rfc3339(),
      exists: true,
    },
  );
  history.truncate(FOLDER_HISTORY_MAX);
  retain_live_groups(app, &mut buckets);
  let _ = write_json(app, "folder-history.json", &buckets);
}

#[tauri::command]
pub fn remove_folder_history(
  app: AppHandle,
  group: String,
  path: String,
) -> Result<Vec<FolderHistoryEntry>, String> {
  let target = draft::normalize_path(&path);
  let (mut buckets, mut shared) = read_folder_buckets(&app);
  let history = bucket_of(&mut buckets, &mut shared, &group);
  history.retain(|h| draft::normalize_path(&h.path) != target);
  let mut out = history.clone();
  retain_live_groups(&app, &mut buckets);
  write_json(&app, "folder-history.json", &buckets)?;
  mark_existing(&mut out);
  Ok(out)
}

/// The settings every reader shares, including the commands that run before the frontend asks.
///
/// A settings file that cannot be parsed is still an error here: the editor must not silently
/// start with defaults and then save them back over whatever the user had. The backup path
/// tolerates it separately, because a broken file is exactly when a snapshot is worth taking.
pub(crate) fn load_settings(app: &AppHandle) -> Result<Settings, String> {
  Ok(
    read_json::<Settings>(app, "settings.json")?
      .unwrap_or_default()
      .filled(),
  )
}

#[tauri::command]
pub fn get_settings(app: AppHandle) -> Result<Settings, String> {
  load_settings(&app)
}

#[tauri::command]
pub fn save_settings(app: AppHandle, mut settings: Settings) -> Result<Settings, String> {
  // The AI keys have commands of their own, and a settings save never carries one: every
  // endpoint in the list keeps whatever ciphertext is already on disk, and a page holding a
  // stale copy cannot put an old key back. An endpoint the page removed takes its key with it.
  let stored = settings_of(&app);
  for endpoint in &mut settings.ai_endpoints {
    endpoint.key = stored
      .ai_endpoints
      .iter()
      .find(|saved| saved.id == endpoint.id)
      .map(|saved| saved.key.clone())
      .unwrap_or_default();
  }
  let settings = settings.filled();
  write_json(&app, "settings.json", &settings)?;
  Ok(settings)
}

/// The folders the user's own work lives in, one line each in Settings → About.
///
/// Asked for rather than assembled in the frontend: `wrolp_dir` is what decides where these
/// are, and a layout spelled out twice is a layout that can be wrong twice.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreDirs {
  /// Settings, groups, history, window placement and the per-file overrides.
  pub state: String,
  /// The unsaved text of every file that has any.
  pub drafts: String,
  /// The version history, which only exists once something has been recorded.
  pub versions: String,
  /// Whether that last folder is there to open. Created on the first recorded save rather than on
  /// startup, so a build with versioning off leaves no trace — and a button that opens a folder
  /// which does not exist is a dead button.
  pub versions_present: bool,
}

#[tauri::command]
pub fn get_store_dirs(app: AppHandle) -> Result<StoreDirs, String> {
  let versions = crate::versioning::base_dir(&app)?;
  let versions_present = versions.exists();
  Ok(StoreDirs {
    state: draft::store_dir(&app)?.to_string_lossy().into_owned(),
    drafts: draft::drafts_dir(&app)?.to_string_lossy().into_owned(),
    versions: versions.to_string_lossy().into_owned(),
    versions_present,
  })
}

/// Whole-store round trip, same shape as settings. A missing file is a clean first run, not
/// an error. Older builds kept this in `workspaces.json`: that name is migrated here, on read,
/// so a failed parse can never be followed by a save that deletes the unreadable original.
#[tauri::command]
pub fn get_groups(app: AppHandle) -> Result<GroupStore, String> {
  if let Some(store) = read_json::<GroupStore>(&app, GROUPS_FILE)? {
    return Ok(store.filled());
  }
  let legacy = read_json::<GroupStore>(&app, LEGACY_GROUPS_FILE)?;
  match legacy {
    Some(legacy) => {
      let store = legacy.filled();
      // The old file stays until the new one is safely on disk.
      write_json(&app, GROUPS_FILE, &store)?;
      let old = draft::store_dir(&app)?.join(LEGACY_GROUPS_FILE);
      if old.exists() {
        let _ = std::fs::remove_file(&old);
      }
      Ok(store)
    }
    None => Ok(GroupStore::default().filled()),
  }
}

#[tauri::command]
pub fn save_groups(app: AppHandle, store: GroupStore) -> Result<GroupStore, String> {
  let store = store.filled().stamp_active();
  write_json(&app, GROUPS_FILE, &store)?;
  Ok(store)
}

/// Re-home tabs between groups. Pure: it takes the store the frontend is holding and hands
/// back the new one, which the frontend then saves in a single write.
#[tauri::command]
pub fn transfer_tabs(store: GroupStore, transfer: TabTransfer) -> GroupStore {
  crate::group::apply_transfer(store, &transfer).filled()
}

/// The rectangle the window was last left in, or `None` on a first run.
#[tauri::command]
pub fn get_window_state(app: AppHandle) -> Result<Option<WindowState>, String> {
  read_json::<WindowState>(&app, WINDOW_FILE)
}

/// Apply the saved rectangle while the window is still hidden, before it is first shown.
///
/// The page used to do this, which showed the configured frame for as long as the webview took
/// to boot and then jumped to the stored size. A file that cannot be read is not worth stopping
/// startup over: the window opens at the configured size, and the page still reports the error.
pub(crate) fn restore_window(app: &AppHandle, window: &tauri::WebviewWindow<tauri::Wry>) {
  if let Ok(Some(state)) = read_json::<WindowState>(app, WINDOW_FILE) {
    let _ = state.apply(window);
  }
}

#[tauri::command]
pub fn save_window_state(app: AppHandle, state: WindowState) -> Result<WindowState, String> {
  write_json(&app, WINDOW_FILE, &state)?;
  Ok(state)
}

/// Decide what to apply given the monitors that exist right now. The geometry judgement
/// lives here (and in `window.rs`) so the fallback rules are unit-tested rather than
/// re-implemented in the page.
#[tauri::command]
pub fn plan_window_placement(
  state: WindowState,
  monitors: Vec<MonitorRect>,
) -> Result<Placement, String> {
  Ok(state.plan(&monitors))
}

/// The verb covers every file, so these lists are about the exclusion masks and about
/// cleaning up what earlier builds wrote. The frontend owns both: the extensions are the
/// types it recognizes, the exclusions are the user's setting.
#[tauri::command]
pub fn context_menu_target(
  extensions: Vec<String>,
) -> Result<crate::context_menu::MenuTarget, String> {
  crate::context_menu::probe(&extensions)
}

#[tauri::command]
pub fn install_context_menu(
  extensions: Vec<String>,
  excluded: Vec<String>,
) -> Result<String, String> {
  crate::context_menu::install(&extensions, &excluded)
}

#[tauri::command]
pub fn uninstall_context_menu(extensions: Vec<String>) -> Result<(), String> {
  crate::context_menu::uninstall(&extensions)
}

/// Queue a path and tell an already-running window about it.
pub fn enqueue_path(app: &AppHandle, raw: &str) {
  let normalized = draft::normalize_path(raw);
  if normalized.is_empty() {
    return;
  }
  {
    let state = app.state::<PendingFiles>();
    state
      .0
      .lock()
      .expect("pending files lock poisoned")
      .push(normalized.clone());
  }
  use tauri::Emitter;
  let _ = app.emit("open-file", normalized);
}

/// Pick file paths out of argv; the context menu hands us the target as `%1`.
pub fn paths_from_args<I, S>(args: I) -> Vec<String>
where
  I: IntoIterator<Item = S>,
  S: AsRef<str>,
{
  args
    .into_iter()
    .skip(1)
    .map(|a| a.as_ref().to_string())
    .filter(|a| !a.is_empty() && !a.starts_with("--") && !a.contains("tauri://"))
    .collect()
}

/// Move and resize a frameless window in one step.
///
/// `setSize` and `setPosition` are two calls, and the frame between them paints the new size
/// at the old place (or the old size at the new one). The collapsed sticky board grows
/// sideways from its pill, so that frame is the pill jumping sideways before the desktop
/// catches up; `SetWindowPos` applies both rectangles at once.
#[tauri::command(async)]
pub fn set_window_frame(
  window: tauri::WebviewWindow,
  x: f64,
  y: f64,
  width: f64,
  height: f64,
  scale: f64,
) -> Result<(), String> {
  #[cfg(windows)]
  {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
      SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER,
    };
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    unsafe {
      SetWindowPos(
        HWND(hwnd.0),
        None,
        (x * scale).round() as i32,
        (y * scale).round() as i32,
        (width * scale).round() as i32,
        (height * scale).round() as i32,
        SWP_NOACTIVATE | SWP_NOZORDER,
      )
      .map_err(|e| e.to_string())?;
    }
    Ok(())
  }
  #[cfg(not(windows))]
  {
    use tauri::{LogicalPosition, LogicalSize};
    window
      .set_size(LogicalSize::new(width, height))
      .map_err(|e| e.to_string())?;
    window
      .set_position(LogicalPosition::new(x, y))
      .map_err(|e| e.to_string())?;
    Ok(())
  }
}

/// Undecorated windows still get Windows 11's one-pixel system border. The sticky board is
/// meant to be just the paper, so DWM is told to draw no border around it.
#[tauri::command(async)]
pub fn remove_window_border(window: tauri::WebviewWindow) -> Result<(), String> {
  #[cfg(windows)]
  {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{
      DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
    };
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    unsafe {
      DwmSetWindowAttribute(
        HWND(hwnd.0),
        DWMWA_BORDER_COLOR,
        &DWMWA_COLOR_NONE as *const _ as *const core::ffi::c_void,
        std::mem::size_of::<u32>() as u32,
      )
      .map_err(|e| e.to_string())?;
    }
  }
  #[cfg(not(windows))]
  let _ = window;
  Ok(())
}

/// The average color of the desktop just outside a sticky board. A faded board lets the
/// desktop through and its writing stays opaque, so the ink has to follow whatever is behind;
/// sampling a thin band around the frame is the only place the board itself paints nothing.
#[derive(Serialize)]
pub struct StickyBackdrop {
  pub r: u8,
  pub g: u8,
  pub b: u8,
}

/// `band` is the thickness of the sampled band in CSS pixels.
#[tauri::command(async)]
pub fn sticky_backdrop(
  window: tauri::WebviewWindow,
  band: f64,
) -> Result<Option<StickyBackdrop>, String> {
  #[cfg(windows)]
  {
    windows_backdrop::sample(&window, band)
  }
  #[cfg(not(windows))]
  {
    let _ = (window, band);
    Ok(None)
  }
}

#[cfg(windows)]
mod windows_backdrop {
  use super::StickyBackdrop;
  use core::ffi::c_void;
  use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
    SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, HDC, HGDIOBJ,
    SRCCOPY,
  };
  use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
  };

  pub fn sample(
    window: &tauri::WebviewWindow,
    band: f64,
  ) -> Result<Option<StickyBackdrop>, String> {
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let origin = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let frame = (
      origin.x,
      origin.y,
      origin.x + size.width as i32,
      origin.y + size.height as i32,
    );
    let band = (band * scale).round().clamp(2.0, 64.0) as i32;

    // Clipped to the desktop: BitBlt cannot read past it, and a board by an edge still has
    // its other sides to average.
    let (vx, vy, vw, vh) = unsafe {
      (
        GetSystemMetrics(SM_XVIRTUALSCREEN),
        GetSystemMetrics(SM_YVIRTUALSCREEN),
        GetSystemMetrics(SM_CXVIRTUALSCREEN),
        GetSystemMetrics(SM_CYVIRTUALSCREEN),
      )
    };
    let x = (frame.0 - band).max(vx);
    let y = (frame.1 - band).max(vy);
    let width = (frame.2 + band).min(vx + vw) - x;
    let height = (frame.3 + band).min(vy + vh) - y;
    if width <= 0 || height <= 0 || vw <= 0 || vh <= 0 {
      return Ok(None);
    }

    unsafe {
      let screen = GetDC(None);
      if screen.is_invalid() {
        return Ok(None);
      }
      let backdrop = average_band(screen, (x, y, width, height), frame);
      ReleaseDC(None, screen);
      Ok(backdrop)
    }
  }

  /// Copies the band into a 32-bit DIB and averages it. CAPTUREBLT keeps layered windows
  /// (which plain BitBlt leaves out) in the picture, so the sample sees the desktop as it is.
  unsafe fn average_band(
    screen: HDC,
    area: (i32, i32, i32, i32),
    frame: (i32, i32, i32, i32),
  ) -> Option<StickyBackdrop> {
    let (x, y, width, height) = area;
    let mem = CreateCompatibleDC(Some(screen));
    if mem.is_invalid() {
      return None;
    }

    let header = BITMAPINFOHEADER {
      biSize: core::mem::size_of::<BITMAPINFOHEADER>() as u32,
      biWidth: width,
      biHeight: -height,
      biPlanes: 1,
      biBitCount: 32,
      biCompression: BI_RGB.0,
      ..Default::default()
    };
    let info = BITMAPINFO {
      bmiHeader: header,
      ..Default::default()
    };
    let mut bits: *mut c_void = core::ptr::null_mut();
    let dib = match CreateDIBSection(Some(mem), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
      Ok(dib) if !bits.is_null() => dib,
      _ => {
        let _ = DeleteDC(mem);
        return None;
      }
    };

    let old = SelectObject(mem, HGDIOBJ(dib.0));
    let backdrop = if BitBlt(
      mem,
      0,
      0,
      width,
      height,
      Some(screen),
      x,
      y,
      SRCCOPY | CAPTUREBLT,
    )
    .is_ok()
    {
      let stride = width as usize * 4;
      let pixels = core::slice::from_raw_parts(bits as *const u8, stride * height as usize);
      let (mut rs, mut gs, mut bs, mut count) = (0u64, 0u64, 0u64, 0u64);
      // Every second pixel is plenty for an average. Pixels over the board itself are left
      // out: only the band outside the frame shows the desktop untouched.
      for py in (0..height as usize).step_by(2) {
        let sy = y + py as i32;
        let outside_rows = sy < frame.1 || sy >= frame.3;
        for px in (0..width as usize).step_by(2) {
          let sx = x + px as i32;
          if !outside_rows && sx >= frame.0 && sx < frame.2 {
            continue;
          }
          let at = py * stride + px * 4;
          bs += pixels[at] as u64;
          gs += pixels[at + 1] as u64;
          rs += pixels[at + 2] as u64;
          count += 1;
        }
      }
      (count > 0).then(|| StickyBackdrop {
        r: (rs / count) as u8,
        g: (gs / count) as u8,
        b: (bs / count) as u8,
      })
    } else {
      None
    };

    SelectObject(mem, old);
    let _ = DeleteObject(HGDIOBJ(dib.0));
    let _ = DeleteDC(mem);
    backdrop
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  /// The Explorer reads names the way a person does: `2.txt` before `10.txt`, folders still
  /// first. A text sort put `10.txt` ahead of `2.txt`.
  #[test]
  fn the_explorer_lists_names_in_the_order_a_person_reads_them() {
    let dir = std::env::temp_dir().join(format!(
      "wrolp-list-{}-{}",
      std::process::id(),
      std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos()
    ));
    std::fs::create_dir_all(dir.join("9folder")).expect("folder");
    for name in ["10.txt", "2.txt", "notes.txt"] {
      std::fs::write(dir.join(name), b"x").expect("file");
    }
    let names: Vec<String> = list_dir(dir.to_string_lossy().to_string())
      .expect("listing")
      .into_iter()
      .map(|e| e.name)
      .collect();
    std::fs::remove_dir_all(&dir).ok();
    assert_eq!(names, vec!["9folder/", "2.txt", "10.txt", "notes.txt"]);
  }

  /// The encrypted AI key has to survive the file it is kept in, and a file written before the
  /// endpoint list existed has to come back as that one endpoint rather than as a fresh default
  /// — otherwise an upgrade silently forgets the URL, model and key it had.
  #[test]
  fn the_ai_keys_survive_a_settings_round_trip() {
    let stored = Settings {
      ai_endpoints: vec![AiEndpoint {
        id: "work".into(),
        key: "ciphertext".into(),
        ..Default::default()
      }],
      ai_active: "work".into(),
      ..Default::default()
    }
    .filled();
    assert_eq!(stored.ai_endpoints.len(), 1);
    assert_eq!(stored.ai_endpoints[0].key, "ciphertext");
    assert_eq!(stored.ai_active, "work");
    let text = serde_json::to_string(&stored).expect("serialize settings");
    let back: Settings = serde_json::from_str(&text).expect("parse settings");
    assert_eq!(back.filled().ai_endpoints[0].key, "ciphertext");

    let legacy: Settings = serde_json::from_str(
      "{\"aiBaseUrl\":\"https://api.deepseek.com/v1\",\"aiModel\":\"deepseek-chat\",\"aiKey\":\"ciphertext\"}",
    )
    .expect("legacy settings");
    let filled = legacy.filled();
    assert_eq!(filled.ai_endpoints.len(), 1);
    assert_eq!(
      filled.ai_endpoints[0].base_url,
      "https://api.deepseek.com/v1"
    );
    assert_eq!(filled.ai_endpoints[0].model, "deepseek-chat");
    assert_eq!(filled.ai_endpoints[0].key, "ciphertext");
    assert!(
      filled.ai_base_url.is_empty(),
      "the legacy copy must not be written again"
    );

    // A file that names an endpoint no longer in the list falls back to the first one.
    let missing = Settings {
      ai_endpoints: vec![AiEndpoint::default()],
      ai_active: "gone".into(),
      ..Default::default()
    }
    .filled();
    assert_eq!(missing.ai_active, "default");
  }

  /// Completion may be pointed at an endpoint of its own; a stale id means "follow the active
  /// one" again rather than an endpoint that does not exist.
  #[test]
  fn the_completion_endpoint_must_name_a_known_endpoint() {
    let kept = Settings {
      ai_endpoints: vec![
        AiEndpoint::default(),
        AiEndpoint {
          id: "fast".into(),
          ..Default::default()
        },
      ],
      ai_completion_endpoint: "fast".into(),
      ..Default::default()
    }
    .filled();
    assert_eq!(kept.ai_completion_endpoint, "fast");

    let cleared = Settings {
      ai_completion_endpoint: "gone".into(),
      ..Default::default()
    }
    .filled();
    assert!(cleared.ai_completion_endpoint.is_empty());
  }

  /// The completion length is a two-value choice; anything else reads as the short default
  /// rather than reaching the prompt builder as an unknown mode.
  #[test]
  fn the_completion_length_is_line_or_block() {
    let kept = Settings {
      ai_completion_length: "block".into(),
      ..Default::default()
    }
    .filled();
    assert_eq!(kept.ai_completion_length, "block");

    let fallback = Settings {
      ai_completion_length: "paragraph".into(),
      ..Default::default()
    }
    .filled();
    assert_eq!(fallback.ai_completion_length, "line");

    assert_eq!(Settings::default().ai_completion_length, "line");
  }

  /// A folder read as missing is greyed out rather than dropped, so the same folder reached
  /// by two spellings must not show up twice.
  #[test]
  fn folder_history_dedupes_on_normalized_path() {
    let mut history = vec![FolderHistoryEntry {
      path: r"C:\a".into(),
      name: "a".into(),
      opened_at: "old".into(),
      exists: true,
    }];
    let target = draft::normalize_path(r"C:\a");
    history.retain(|h| draft::normalize_path(&h.path) != target);
    assert!(
      history.is_empty(),
      "the trailing separator is the same folder"
    );
  }

  /// The list is a menu of places, so it stays short enough to scan.
  #[test]
  fn folder_history_is_bounded() {
    let mut history: Vec<FolderHistoryEntry> = (0..FOLDER_HISTORY_MAX + 10)
      .map(|i| FolderHistoryEntry {
        path: format!(r"C:\d{i}"),
        name: format!("d{i}"),
        opened_at: "now".into(),
        exists: true,
      })
      .collect();
    history.truncate(FOLDER_HISTORY_MAX);
    assert_eq!(history.len(), FOLDER_HISTORY_MAX);
    // Truncation drops the oldest end, which is the far end of the list.
    assert_eq!(history[0].path, r"C:\d0");
  }

  /// A file history written before folders were recorded must still parse, and a folder
  /// entry that lost its `exists` flag (written by the first build) reads as missing rather
  /// than being offered as somewhere to go.
  #[test]
  fn folder_history_reads_an_older_file() {
    let legacy = r#"[{"path":"C:\\a","name":"a","opened_at":"then"}]"#;
    let parsed: Vec<FolderHistoryEntry> = serde_json::from_str(legacy).expect("legacy parses");
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0].path, r"C:\a");
    assert!(
      !parsed[0].exists,
      "a missing flag means unknown, which greys the row"
    );
  }

  /// The two file shapes are told apart by their own JSON: an array was the whole app's list,
  /// an object is one list per group. Reading the wrong one as empty would blank a menu.
  #[test]
  fn folder_history_reads_both_file_shapes() {
    let scoped = r#"{"grp-1":[{"path":"C:\\a","name":"a","openedAt":"then","exists":true}]}"#;
    match serde_json::from_str::<FolderHistoryFile>(scoped).expect("scoped parses") {
      FolderHistoryFile::Scoped(buckets) => assert_eq!(buckets["grp-1"].len(), 1),
      FolderHistoryFile::Shared(_) => panic!("an object is not the shared shape"),
    }
    let shared = r#"[{"path":"C:\\a","name":"a","openedAt":"then","exists":true}]"#;
    match serde_json::from_str::<FolderHistoryFile>(shared).expect("shared parses") {
      FolderHistoryFile::Shared(history) => assert_eq!(history.len(), 1),
      FolderHistoryFile::Scoped(_) => panic!("an array is not the scoped shape"),
    }
  }

  fn folder(path: &str, name: &str) -> FolderHistoryEntry {
    FolderHistoryEntry {
      path: path.into(),
      name: name.into(),
      opened_at: "then".into(),
      exists: true,
    }
  }

  /// The old shared list is handed to the first group that records a folder, and to nobody
  /// else: an upgrade keeps the menu the user was reading without every new group inheriting it.
  #[test]
  fn folder_history_adopts_the_shared_list_once() {
    let mut shared = vec![folder(r"C:\a", "a")];
    let mut buckets = FolderBuckets::new();

    let first = bucket_of(&mut buckets, &mut shared, "grp-1");
    first.insert(0, folder(r"C:\b", "b"));
    assert!(shared.is_empty(), "the list moves rather than being copied");

    let second = bucket_of(&mut buckets, &mut shared, "grp-2");
    assert!(
      second.is_empty(),
      "a group that has not been anywhere shows nothing"
    );
    assert_eq!(
      buckets["grp-1"]
        .iter()
        .map(|e| e.path.as_str())
        .collect::<Vec<_>>(),
      vec![r"C:\b", r"C:\a"],
      "the newest folder leads, and the adopted one follows it"
    );
  }

  /// A group that already has its own list must not have the shared one appended to it, which
  /// is what keeps a folder the user removed from coming back on the next visit.
  #[test]
  fn folder_history_does_not_refill_a_group_that_has_its_own() {
    let mut shared = vec![folder(r"C:\gone", "gone")];
    let mut buckets = FolderBuckets::new();
    buckets.insert("grp-1".into(), vec![folder(r"C:\keep", "keep")]);
    let history = bucket_of(&mut buckets, &mut shared, "grp-1");
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].path, r"C:\keep");
    assert_eq!(shared.len(), 1, "someone else can still claim it");
  }

  /// Pictures and PDFs are read for their metadata only: the previews and the reader draw them,
  /// and neither has a buffer to save. SVG counts as text on purpose: it is edited as source,
  /// and it is the one image the editor can legitimately show both ways.
  #[test]
  fn pictures_and_pdfs_are_treated_as_binary() {
    for name in [
      r"C:\pics\no-extension",
      r"C:\pics\a.svg",
      r"C:\pics\a.md",
      r"C:\pics\a.txt",
    ] {
      assert!(!is_binary_ext(name), "{name} should be read as text");
    }
    // The extension decides, not the case of it: a PNG from a camera is still a PNG.
    for name in [
      r"C:\pics\a.png",
      r"C:\pics\a.JPEG",
      r"C:\pics\a.webp",
      r"C:\pics\a.PNG",
      r"C:\pics\a.gif",
      r"C:\docs\a.pdf",
      r"C:\docs\a.PDF",
    ] {
      assert!(
        is_binary_ext(name),
        "{name} should be opened for its metadata only"
      );
    }
  }

  /// A BOM is a real declaration of text; NUL bytes without one mean binary, so a PDF or a
  /// ZIP is refused rather than shown as a mojibake buffer a save would write straight back.
  #[test]
  fn nul_without_bom_is_binary_content() {
    assert!(!is_binary_content(b"hello world"));
    // UTF-16LE with its BOM: legal text, and the one case of text that contains NULs.
    assert!(!is_binary_content(&[0xFF, 0xFE, b'a', 0x00, b'b', 0x00]));
    // A PNG body: the signature is NUL-free, the chunk data is not.
    let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    png.extend_from_slice(&[0, 0, 0, 0]);
    assert!(is_binary_content(&png));
    // Arbitrary bytes with a NUL among them.
    assert!(is_binary_content(&[0x01, 0x02, 0x00, 0x03]));
    // A NUL beyond the 8 KiB sniff window is ignored, so a big text file is not refused.
    let mut long = vec![b'x'; 9000];
    long.push(0);
    assert!(!is_binary_content(&long));
  }

  #[test]
  fn file_properties_reads_a_real_file_and_rejects_bad_paths() {
    let file = std::env::temp_dir().join("wrolp-properties-test.txt");
    std::fs::write(&file, b"hello").expect("write the sample file");
    let props = file_properties(file.to_string_lossy().into_owned()).expect("read properties");
    assert!(!props.is_dir);
    assert_eq!(props.bytes, 5);
    assert_eq!(props.files, None);
    assert_eq!(props.dirs, None);
    assert_eq!(props.name, "wrolp-properties-test.txt");
    assert!(
      props.modified.is_some(),
      "a written file has a modification time"
    );
    assert!(
      !props.path.starts_with(r"\\?\"),
      "the verbatim prefix canonicalize adds is not part of the path shown"
    );
    assert!(
      props.path.ends_with("wrolp-properties-test.txt"),
      "the displayed path still names the file"
    );
    let _ = std::fs::remove_file(&file);

    assert_eq!(file_properties(String::new()).unwrap_err(), "path_empty");
    assert!(
      file_properties(r"Z:\wrolp-definitely-not-here\nothing.txt".into())
        .unwrap_err()
        .starts_with("file_access:"),
      "a path that does not exist is a file_access error"
    );
  }

  #[test]
  fn file_properties_counts_files_and_subdirectories_separately() {
    let dir = std::env::temp_dir().join("wrolp-properties-counts-test");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("sub")).expect("make the subdirectory");
    std::fs::write(dir.join("a.txt"), b"a").expect("write a");
    std::fs::write(dir.join("b.txt"), b"bb").expect("write b");
    let props = file_properties(dir.to_string_lossy().into_owned()).expect("read properties");
    assert!(props.is_dir);
    assert_eq!(props.files, Some(2));
    assert_eq!(props.dirs, Some(1));
    let counts = dir_counts(dir.to_string_lossy().into_owned()).expect("count children");
    assert_eq!(counts.files, 2);
    assert_eq!(counts.dirs, 1);
    assert_eq!(dir_counts(String::new()).unwrap_err(), "path_empty");
    let _ = std::fs::remove_dir_all(&dir);
  }

  /// The checks run before anything is launched, so they are exercisable without starting a
  /// program. Only the empty-path and missing-file cases are safe to assert here: "is a
  /// directory" depends on the machine's layout.
  #[test]
  fn open_in_system_rejects_bad_paths() {
    assert_eq!(check_openable("").unwrap_err(), "path_empty");
    assert!(
      check_openable(r"Z:\wrolp-definitely-not-here\nothing.txt")
        .unwrap_err()
        .starts_with("file_access:"),
      "a path that does not exist is a file_access error"
    );
  }

  /// A range is read exactly as asked, and one that runs past the end is cut there rather than
  /// failing: the frontend learns the length from a stat, and a file that shrank in between
  /// must still answer the ranges that remain.
  #[test]
  fn file_ranges_are_clamped_to_the_file() {
    let dir = std::env::temp_dir().join(format!("wrolp-range-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    let file = dir.join("a.pdf");
    std::fs::write(&file, b"0123456789").expect("write");
    let path = file.to_string_lossy().into_owned();

    assert_eq!(read_range(&path, 2, 5).unwrap(), b"234");
    assert_eq!(read_range(&path, 6, 100).unwrap(), b"6789");
    assert!(read_range(&path, 20, 30).unwrap().is_empty());
    assert!(read_range(&path, 8, 3).unwrap().is_empty());
    assert!(
      read_range(&dir.join("missing.pdf").to_string_lossy(), 0, 4)
        .unwrap_err()
        .starts_with("fs_read:"),
      "a file that is gone is reported, not read as empty"
    );

    let _ = std::fs::remove_dir_all(&dir);
  }

  #[test]
  fn startup_args_skip_program_and_flags() {
    let got = paths_from_args([
      r"C:\app\wrolp-editor.exe",
      r"C:\notes\a.txt",
      "--internal-flag",
    ]);
    assert_eq!(got, vec![r"C:\notes\a.txt".to_string()]);
  }

  #[test]
  fn first_run_defaults_keep_sidebar_and_minimap_on() {
    let s = Settings::default();
    assert!(s.sidebar_visible);
    assert!(s.show_status_bar);
    assert!(s.minimap);
    assert_eq!(s.sidebar_view, "explorer");
    assert_eq!(s.font_size, 14.0);
    assert_eq!(s.sidebar_width, 240.0);
  }

  /// Every layout toggle writes this map into settings.json, which makes it state a hand edit
  /// can reach: a mode this build does not know, or an entry with no path, is dropped while
  /// real choices survive.
  #[test]
  fn per_file_preview_modes_keep_only_real_choices() {
    let filled = Settings {
      preview_modes: HashMap::from([
        (r"C:\a.md".into(), "split".into()),
        (r"C:\b.md".into(), "sideways".into()),
        ("".into(), "preview".into()),
      ]),
      ..Default::default()
    }
    .filled();
    assert_eq!(filled.preview_modes.len(), 1);
    assert_eq!(
      filled.preview_modes.get(r"C:\a.md").map(String::as_str),
      Some("split")
    );
  }

  /// Backups go beside the state folder unless another one was chosen, and the count is bounded
  /// so a daily snapshot cannot fill a drive. A zero is a mis-click, not a wish to keep none.
  #[test]
  fn backups_default_beside_the_state_and_keep_a_bounded_history() {
    let s = Settings::default();
    assert!(s.backup_dir.is_empty());
    assert_eq!(s.backup_retain, crate::backup::DEFAULT_RETAIN);
    let filled = Settings {
      backup_dir: "   ".into(),
      backup_retain: 0,
      ..Default::default()
    }
    .filled();
    assert_eq!(filled.backup_dir, "");
    assert_eq!(filled.backup_retain, crate::backup::DEFAULT_RETAIN);
    let filled = Settings {
      backup_dir: " D:\\backups ".into(),
      backup_retain: 9_999,
      ..Default::default()
    }
    .filled();
    assert_eq!(filled.backup_dir, "D:\\backups");
    assert_eq!(filled.backup_retain, crate::backup::MAX_RETAIN);
  }

  /// Versioning writes on every hand save and does not clean up afterwards, so a first run must
  /// not have it on — and the two numbers that bound what it costs have to be the ones the README
  /// tells people.
  #[test]
  fn versioning_starts_off_and_its_two_numbers_are_bounded() {
    let s = Settings::default();
    assert!(!s.versioning_enabled);
    assert_eq!(s.versioning_show_limit, 30);
    assert_eq!(s.versioning_max_file_size, 524_288);
    // A zero in either would ask for a list that is always empty or a store that refuses every
    // file, so a zero is read as a mis-click rather than as an intention.
    let filled = Settings {
      versioning_enabled: true,
      versioning_show_limit: 0,
      versioning_max_file_size: 0,
      ..Default::default()
    }
    .filled();
    assert!(filled.versioning_enabled);
    assert_eq!(filled.versioning_show_limit, 30);
    assert_eq!(filled.versioning_max_file_size, 524_288);
    let filled = Settings {
      versioning_show_limit: 9_999,
      versioning_max_file_size: 9_999_999_999,
      ..Default::default()
    }
    .filled();
    assert_eq!(filled.versioning_show_limit, 500);
    assert_eq!(filled.versioning_max_file_size, 33_554_432);
    // The automatic save is a second source of writes over the same setting, and it defaults off
    // too: turning on versioning must not silently mean every timer sweep adds a row.
    assert!(!s.auto_save_versions);
    let filled = Settings {
      auto_save: true,
      versioning_enabled: true,
      auto_save_versions: true,
      ..Default::default()
    }
    .filled();
    assert!(filled.auto_save_versions);
    // Being asked for a word on every hand save is the most intrusive thing versioning can do, so
    // it is its own switch and defaults off whoever has versioning on.
    assert!(!s.ask_note_on_save);
    let filled = Settings {
      versioning_enabled: true,
      ask_note_on_save: true,
      ..Default::default()
    }
    .filled();
    assert!(filled.ask_note_on_save);
  }

  /// The idle lock is the one setting where 0 is a choice rather than a missing value:
  /// it means the user asked for keys to stay in memory. Treating it as unset would
  /// silently re-enable locking, so the distinction is pinned here.
  #[test]
  fn encrypt_idle_minutes_keeps_zero_and_clamps_only_the_top() {
    assert_eq!(Settings::default().encrypt_idle_minutes, 10);
    assert_eq!(
      Settings {
        encrypt_idle_minutes: 0,
        ..Default::default()
      }
      .filled()
      .encrypt_idle_minutes,
      0
    );
    assert_eq!(
      Settings {
        encrypt_idle_minutes: 100_000,
        ..Default::default()
      }
      .filled()
      .encrypt_idle_minutes,
      1440
    );
  }

  /// The asset scope is the one place where a document could ask to read outside its own
  /// folder, so the line has to be pinned by tests rather than by a comment.
  #[test]
  fn asset_scope_allows_neighbours_but_never_a_whole_disk_or_profile() {
    let home = PathBuf::from(r"C:\Users\x");
    let protected = vec![home.clone()];

    let ok = [
      r"C:\Users\x\docs\shared",
      r"C:\Users\x\docs\notes",
      r"C:\Users\x\Downloads",
      r"D:\projects\assets",
    ];
    for dir in ok {
      assert!(
        !refused_by_scope(Path::new(dir), &protected),
        "{dir} should be reachable"
      );
    }

    let refused = [r"C:\", r"C:\Users", r"C:\Users\x"];
    for dir in refused {
      assert!(
        refused_by_scope(Path::new(dir), &protected),
        "{dir} must never be granted"
      );
    }
  }

  #[test]
  fn a_drive_root_is_refused_even_without_protected_roots() {
    assert!(refused_by_scope(Path::new(r"C:\"), &[]));
    assert!(refused_by_scope(Path::new(r"\\server\share"), &[]));
  }

  /// Normalized paths arrive lowercased while the protected roots come from the environment
  /// as written. Neither spelling is allowed to slip past the line.
  #[test]
  fn the_scope_line_ignores_the_case_of_either_side() {
    let protected = vec![PathBuf::from(r"C:\Users\X")];
    for dir in [r"c:\users\x\docs", r"C:\USERS\X\Downloads", r"c:\Users\X\a"] {
      assert!(
        !refused_by_scope(Path::new(dir), &protected),
        "{dir} is inside the profile and must be granted"
      );
    }
    for dir in [r"c:\users", r"C:\USERS", r"c:\Users\X", r"C:\Users\x"] {
      assert!(
        refused_by_scope(Path::new(dir), &protected),
        "{dir} is a protected root or its parent and must be refused"
      );
    }
  }

  /// Compact mode is a deliberate opt-in, so a settings.json written before the key
  /// existed must not come back switched on.
  /// A tab size of 0 would collapse every indentation level, and a huge one is unusable,
  /// so both ends are clamped instead of being taken at face value.
  #[test]
  fn tab_size_is_bounded_and_never_zero() {
    assert_eq!(Settings::default().tab_size, 2);
    for (given, expected) in [(0, 2), (1, 1), (4, 4), (8, 8), (99, 8)] {
      assert_eq!(
        Settings {
          tab_size: given,
          ..Default::default()
        }
        .filled()
        .tab_size,
        expected,
        "tab_size {given} should resolve to {expected}"
      );
    }
  }

  #[test]
  fn missing_indentation_keys_fall_back_to_the_defaults() {
    let s: Settings = serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    let s = s.filled();
    assert_eq!(s.tab_size, 2);
    assert!(s.insert_spaces);
    assert!(s.detect_indentation);
    // Scrolling past the end is on by default, and a settings.json written before the
    // key existed must not silently change how the editor scrolls.
    assert!(s.scroll_beyond_last_line);
    assert!(
      !Settings {
        scroll_beyond_last_line: false,
        ..Default::default()
      }
      .filled()
      .scroll_beyond_last_line
    );
  }

  #[test]
  fn compact_mode_is_off_by_default_and_survives_missing_keys() {
    assert!(!Settings::default().compact_mode);
    let s: Settings = serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    assert!(!s.compact_mode);
    assert!(
      Settings {
        compact_mode: true,
        ..Default::default()
      }
      .filled()
      .compact_mode
    );
  }

  #[test]
  fn dot_theme_defaults_to_auto_and_an_unknown_value_falls_back() {
    assert_eq!(Settings::default().dot_theme, "auto");
    // A settings.json written before the key existed keeps following the app theme.
    let s: Settings = serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    assert_eq!(s.filled().dot_theme, "auto");
    for good in ["auto", "dark", "light"] {
      assert_eq!(
        Settings {
          dot_theme: good.into(),
          ..Default::default()
        }
        .filled()
        .dot_theme,
        good
      );
    }
    assert_eq!(
      Settings {
        dot_theme: "sepia".into(),
        ..Default::default()
      }
      .filled()
      .dot_theme,
      "auto"
    );
  }

  #[test]
  fn theme_defaults_to_system_and_an_unknown_value_falls_back() {
    assert_eq!(Settings::default().theme, "system");
    // A settings.json written before the key existed must not come back dark or light: the
    // container-level `#[serde(default)]` fills it from the same Default.
    let s: Settings = serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    assert_eq!(s.filled().theme, "system");
    for good in ["system", "dark", "light"] {
      assert_eq!(
        Settings {
          theme: good.into(),
          ..Default::default()
        }
        .filled()
        .theme,
        good
      );
    }
    // Hand-edited values must not leave the frontend without a palette to apply.
    assert_eq!(
      Settings {
        theme: "solarized".into(),
        ..Default::default()
      }
      .filled()
      .theme,
      "system"
    );
  }

  /// The paper colour is either something a stylesheet can parse, the night mode, or white itself.
  /// A settings.json written before the key existed must open on white, and a hand-edited value
  /// must not paint the page a colour the browser would drop.
  #[test]
  fn pdf_paper_keeps_only_colours_and_modes() {
    assert_eq!(Settings::default().pdf_paper, "#ffffff");
    let s: Settings = serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    assert_eq!(s.filled().pdf_paper, "#ffffff");
    // The picker writes lowercase, and a hand edit reaches the stylesheet spelled the same way.
    assert_eq!(
      Settings {
        pdf_paper: "#F4ECD8".into(),
        ..Default::default()
      }
      .filled()
      .pdf_paper,
      "#f4ecd8"
    );
    // Night is a mode, not a colour, and is the one non-colour value kept as written.
    assert_eq!(
      Settings {
        pdf_paper: "night".into(),
        ..Default::default()
      }
      .filled()
      .pdf_paper,
      "night"
    );
    for bad in ["sepia", "#f4ec", "ffffff", "#gggggg", "Night"] {
      assert_eq!(
        Settings {
          pdf_paper: bad.into(),
          ..Default::default()
        }
        .filled()
        .pdf_paper,
        "#ffffff"
      );
    }
  }

  /// A Word page takes a tint but not the night mode: this key is a colour or white, never a
  /// mode, because a page-wide inversion would turn a document's own colours inside out.
  #[test]
  fn word_paper_keeps_only_colours() {
    assert_eq!(Settings::default().word_paper, "#ffffff");
    let s: Settings = serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    assert_eq!(s.filled().word_paper, "#ffffff");
    assert_eq!(
      Settings {
        word_paper: "#F4ECD8".into(),
        ..Default::default()
      }
      .filled()
      .word_paper,
      "#f4ecd8"
    );
    assert_eq!(
      Settings {
        word_paper: "night".into(),
        ..Default::default()
      }
      .filled()
      .word_paper,
      "#ffffff"
    );
  }

  /// A column that cannot be placed would sit nowhere. The markdown and PDF columns default to
  /// the right, the edge away from the Explorer; Word's contents first appeared on the left and
  /// keeps it. Anything but the two known words reads as that column's default.
  #[test]
  fn outline_sides_keep_only_known_edges() {
    assert_eq!(Settings::default().toc_side, "right");
    assert_eq!(Settings::default().pdf_outline_side, "right");
    assert_eq!(Settings::default().word_toc_side, "left");
    let partial: Settings =
      serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    let filled = partial.filled();
    assert_eq!(filled.pdf_outline_side, "right");
    assert_eq!(filled.word_toc_side, "left");
    assert_eq!(
      Settings {
        pdf_outline_side: "left".into(),
        ..Default::default()
      }
      .filled()
      .pdf_outline_side,
      "left"
    );
    for bad in ["Left", "top", "", "rightmost"] {
      assert_eq!(
        Settings {
          pdf_outline_side: bad.into(),
          ..Default::default()
        }
        .filled()
        .pdf_outline_side,
        "right"
      );
      assert_eq!(
        Settings {
          word_toc_side: bad.into(),
          ..Default::default()
        }
        .filled()
        .word_toc_side,
        "left"
      );
    }
    assert_eq!(
      Settings {
        word_toc_side: "right".into(),
        ..Default::default()
      }
      .filled()
      .word_toc_side,
      "right"
    );
  }

  /// Both columns stay folded until they are asked for: a settings file that never mentioned
  /// them must not start opening a column the reader is used to seeing closed, and an explicit
  /// choice has to survive the trip back from the file.
  #[test]
  fn outline_open_flags_start_closed_and_keep_their_choice() {
    assert!(!Settings::default().toc_open);
    assert!(!Settings::default().pdf_outline_open);
    let partial: Settings =
      serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    let filled = partial.filled();
    assert!(!filled.toc_open);
    assert!(!filled.pdf_outline_open);
    let opened = Settings {
      toc_open: true,
      pdf_outline_open: true,
      ..Default::default()
    }
    .filled();
    assert!(opened.toc_open);
    assert!(opened.pdf_outline_open);
  }

  /// The outline width a drag wrote has to come back, and a hand-edited file cannot put the
  /// column somewhere it would have no room for a title or the whole page.
  #[test]
  fn the_outline_width_is_clamped_and_kept() {
    assert_eq!(Settings::default().toc_width, 216.0);
    let narrow = Settings {
      toc_width: 10.0,
      ..Default::default()
    }
    .filled();
    assert_eq!(narrow.toc_width, 140.0);
    let wide = Settings {
      toc_width: 9999.0,
      ..Default::default()
    }
    .filled();
    assert_eq!(wide.toc_width, 560.0);
    let kept = Settings {
      toc_width: 300.0,
      ..Default::default()
    }
    .filled();
    assert_eq!(kept.toc_width, 300.0);
  }

  #[test]
  fn language_follows_the_system_by_default_and_only_keeps_known_codes() {
    assert_eq!(Settings::default().language, "system");
    // A settings.json written before the key existed takes the same Default, which is what makes
    // a fresh install open in the OS language without anybody visiting Settings.
    let s: Settings = serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    assert_eq!(s.filled().language, "system");
    for good in ["system", "en", "zh"] {
      assert_eq!(
        Settings {
          language: good.into(),
          ..Default::default()
        }
        .filled()
        .language,
        good
      );
    }
    // A value this build has no table for reads as English rather than being passed through.
    assert_eq!(
      Settings {
        language: "fr".into(),
        ..Default::default()
      }
      .filled()
      .language,
      "en"
    );
    assert_eq!(
      Settings {
        language: String::new(),
        ..Default::default()
      }
      .filled()
      .language,
      "system"
    );
  }

  #[test]
  fn sidebar_width_is_clamped_to_the_draggable_range() {
    assert_eq!(
      Settings {
        sidebar_width: 0.0,
        ..Default::default()
      }
      .filled()
      .sidebar_width,
      240.0
    );
    assert_eq!(
      Settings {
        sidebar_width: 40.0,
        ..Default::default()
      }
      .filled()
      .sidebar_width,
      180.0
    );
    assert_eq!(
      Settings {
        sidebar_width: 5000.0,
        ..Default::default()
      }
      .filled()
      .sidebar_width,
      640.0
    );
  }

  #[test]
  fn sidebar_font_is_clamped_to_the_readable_range() {
    assert_eq!(
      Settings {
        sidebar_font: 0.0,
        ..Default::default()
      }
      .filled()
      .sidebar_font,
      12.0
    );
    assert_eq!(
      Settings {
        sidebar_font: 6.0,
        ..Default::default()
      }
      .filled()
      .sidebar_font,
      11.0
    );
    assert_eq!(
      Settings {
        sidebar_font: 40.0,
        ..Default::default()
      }
      .filled()
      .sidebar_font,
      20.0
    );
    assert_eq!(
      Settings {
        sidebar_font: 13.0,
        ..Default::default()
      }
      .filled()
      .sidebar_font,
      13.0
    );
  }

  #[test]
  fn auto_save_interval_is_bounded_and_off_is_the_default() {
    assert!(!Settings::default().auto_save);
    // 0 would be a sweep every tick of the timer, which is what a typo looks like, not a plan.
    assert_eq!(
      Settings {
        auto_save_interval: 0,
        ..Default::default()
      }
      .filled()
      .auto_save_interval,
      1
    );
    assert_eq!(
      Settings {
        auto_save_interval: 999_999,
        ..Default::default()
      }
      .filled()
      .auto_save_interval,
      3600
    );
    assert_eq!(
      Settings {
        auto_save: true,
        auto_save_interval: 30,
        ..Default::default()
      }
      .filled()
      .auto_save_interval,
      30
    );
  }

  #[test]
  fn settings_defaults_are_applied() {
    let s = Settings {
      font_size: 0.0,
      sidebar_view: String::new(),
      draft_restore: "sometimes".into(),
      ..Default::default()
    }
    .filled();
    assert_eq!(s.font_size, 14.0);
    assert_eq!(s.sidebar_view, "explorer");
    // A draft mode nobody offered is a hand-edited key, and the safer half of the mistake
    // is to load the draft rather than to risk a dialog that gets dismissed by reflex.
    assert_eq!(s.draft_restore, "auto");
    // Formulas are on by default; a file can opt out.
    assert!(s.math_rendering_default);
    assert!(s.math_files.is_empty());
    // An HTML page keeps its own colours until the reader turns it dark, and that choice
    // survives the pass through `filled()` unchanged.
    assert!(s.html_dark_files.is_empty());
    assert_eq!(
      Settings {
        html_dark_files: HashMap::from([(r"C:\a.html".to_string(), true)]),
        ..Default::default()
      }
      .filled()
      .html_dark_files
      .get(r"C:\a.html"),
      Some(&true)
    );
    // A line ending the save path cannot write falls back to the one a new buffer starts on.
    assert_eq!(
      Settings {
        line_ending: "martian".into(),
        ..Default::default()
      }
      .filled()
      .line_ending,
      "lf"
    );
    assert_eq!(
      Settings {
        line_ending: "CRLF".into(),
        ..Default::default()
      }
      .filled()
      .line_ending,
      "crlf"
    );
    assert_eq!(
      Settings {
        draft_restore: "ask".into(),
        ..Default::default()
      }
      .filled()
      .draft_restore,
      "ask"
    );
  }

  /// The stacked view labels each picture by default, as a caption line above it on the left. A
  /// hand-edited or stale place the frontend cannot draw falls back to that place instead of
  /// leaving the label nowhere.
  #[test]
  fn the_stack_label_defaults_to_above_left_and_keeps_known_places() {
    let defaults = Settings::default();
    assert!(defaults.gallery_stack_label);
    assert_eq!(defaults.gallery_stack_label_place, "above-left");
    let partial: Settings =
      serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    let filled = partial.filled();
    assert!(filled.gallery_stack_label);
    assert_eq!(filled.gallery_stack_label_place, "above-left");
    for place in STACK_LABEL_PLACES {
      assert_eq!(
        Settings {
          gallery_stack_label_place: place.into(),
          ..Default::default()
        }
        .filled()
        .gallery_stack_label_place,
        place
      );
    }
    for bad in [
      "",
      "left",
      "Above-Left",
      "above-middle",
      "tooltip",
      "at-left",
    ] {
      assert_eq!(
        Settings {
          gallery_stack_label_place: bad.into(),
          ..Default::default()
        }
        .filled()
        .gallery_stack_label_place,
        "above-left"
      );
    }
    assert!(
      !Settings {
        gallery_stack_label: false,
        ..Default::default()
      }
      .filled()
      .gallery_stack_label
    );
  }

  /// The stacked column stops at its ends until the reader turns the wrap on, and a missing
  /// field in an older settings file reads as that same off rather than as a surprise loop.
  #[test]
  fn the_stack_loop_defaults_off_and_round_trips() {
    assert!(!Settings::default().gallery_stack_loop);
    let partial: Settings =
      serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    assert!(!partial.filled().gallery_stack_loop);
    assert!(
      Settings {
        gallery_stack_loop: true,
        ..Default::default()
      }
      .filled()
      .gallery_stack_loop
    );
  }

  #[test]
  fn gallery_stack_width_defaults_and_clamps() {
    assert_eq!(Settings::default().gallery_stack_width, 100);
    let partial: Settings =
      serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    assert_eq!(partial.filled().gallery_stack_width, 100);
    assert_eq!(
      Settings {
        gallery_stack_width: 55,
        ..Default::default()
      }
      .filled()
      .gallery_stack_width,
      55
    );
    assert_eq!(
      Settings {
        gallery_stack_width: 1,
        ..Default::default()
      }
      .filled()
      .gallery_stack_width,
      20
    );
    assert_eq!(
      Settings {
        gallery_stack_width: 400,
        ..Default::default()
      }
      .filled()
      .gallery_stack_width,
      100
    );
  }

  #[test]
  fn gallery_stack_positions_round_trip_and_bound_the_blob() {
    let blob = "gsp1:c29tZS1vYnNjdXJlZC1ibG9i";
    let filled = Settings {
      gallery_stack_positions: blob.into(),
      ..Default::default()
    }
    .filled();
    assert_eq!(filled.gallery_stack_positions, blob);

    let huge = "x".repeat(GALLERY_STACK_POSITIONS_MAX_BYTES + 1);
    let filled = Settings {
      gallery_stack_positions: huge,
      ..Default::default()
    }
    .filled();
    assert!(filled.gallery_stack_positions.is_empty());
  }

  #[test]
  fn gallery_scroll_speed_defaults_and_round_trips() {
    assert_eq!(Settings::default().gallery_scroll_speed, 40);
    let partial: Settings =
      serde_json::from_str("{\"fontSize\":16.0}").expect("parse partial settings");
    assert_eq!(partial.filled().gallery_scroll_speed, 40);
    assert_eq!(
      Settings {
        gallery_scroll_speed: 1000,
        ..Default::default()
      }
      .filled()
      .gallery_scroll_speed,
      1000
    );
    assert_eq!(
      Settings {
        gallery_scroll_speed: 5000,
        ..Default::default()
      }
      .filled()
      .gallery_scroll_speed,
      1000
    );
  }

  #[test]
  fn explorer_name_ellipsis_is_one_of_the_two_modes() {
    assert_eq!(Settings::default().explorer_name_ellipsis, "middle");
    assert_eq!(
      Settings {
        explorer_name_ellipsis: "end".into(),
        ..Default::default()
      }
      .filled()
      .explorer_name_ellipsis,
      "end"
    );
    // A hand-edited value is not a third mode: it falls back to the one the setting ships with.
    assert_eq!(
      Settings {
        explorer_name_ellipsis: "clip".into(),
        ..Default::default()
      }
      .filled()
      .explorer_name_ellipsis,
      "middle"
    );
  }

  #[test]
  fn explorer_sort_is_one_of_the_known_orders() {
    assert_eq!(Settings::default().explorer_sort, "name-asc");
    assert_eq!(
      Settings {
        explorer_sort: "date-desc".into(),
        ..Default::default()
      }
      .filled()
      .explorer_sort,
      "date-desc"
    );
    // A hand-edited value falls back to the order the Explorer used before the setting.
    assert_eq!(
      Settings {
        explorer_sort: "size-sideways".into(),
        ..Default::default()
      }
      .filled()
      .explorer_sort,
      "name-asc"
    );
  }

  /// An older settings.json has no restoreSession key at all; that must not read as
  /// "the user turned session restore off".
  #[test]
  fn missing_settings_keys_fall_back_to_the_defaults() {
    let s: Settings =
      serde_json::from_str("{\"fontSize\":16.0,\"minimap\":false,\"language\":\"zh\"}")
        .expect("parse partial settings");
    assert!(s.restore_session);
    // A file written before the status bar could be hidden keeps it on screen.
    assert!(s.show_status_bar);
    assert!(!s.minimap);
    assert_eq!(s.font_size, 16.0);
    assert_eq!(s.language, "zh");
    // A settings file written before workspaces were groups has no sidebarRoot at all.
    assert_eq!(s.sidebar_root, "");
    // Same for a file written before the draft prompt became a choice: drafts load quietly.
    assert_eq!(s.draft_restore, "auto");
    // And for one written before line endings could be configured at all.
    assert_eq!(s.line_ending, "lf");
    // The sidebar text of an existing install keeps the 12 px the tree was pinned at.
    assert_eq!(s.sidebar_font, 12.0);
    // A name too long for the column was cut at the end before this was a choice; the new
    // default keeps both ends, and nobody who never opens the setting gets the old behaviour.
    assert_eq!(s.explorer_name_ellipsis, "middle");
    // A file written before the folder counts switch existed shows them, as the feature did.
    assert!(s.show_folder_counts);
    // And a file it saves keeps the whitespace it was written with until somebody asks otherwise.
    assert!(!s.trim_trailing_whitespace);
    assert!(!s.insert_final_newline);
    // Nothing writes to disk on its own in an install that predates the setting.
    assert!(!s.auto_save);
    let filled = s.filled();
    assert_eq!(filled.sidebar_root, "");
    // And the interval it never had is the one a fresh build starts with.
    assert_eq!(filled.auto_save_interval, 5);
  }

  fn scratch_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("wrolp-{}-{}", name, std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
  }

  /// The Explorer's poll asks one question per open folder: has anything in here changed?
  /// A folder's own stamp has to move for an entry appearing or going, and stay put when the
  /// folder is only being read — otherwise the tree would refresh forever.
  #[test]
  fn dir_stamps_move_for_element_changes_only() {
    let dir = scratch_dir("dir-stamps");
    let path = dir.to_string_lossy().to_string();
    std::fs::write(dir.join("seed.txt"), b"seed").expect("seed");
    let first = dir_stamps(vec![path.clone()]);
    assert_eq!(first.len(), 1);
    assert!(first[0].mtime > 0);

    // Reading the listing is not a change to it.
    list_dir(path.clone()).expect("list");
    assert_eq!(dir_stamps(vec![path.clone()])[0].mtime, first[0].mtime);

    // A new entry is, and so is a removed one. The sleep is only there so a filesystem with a
    // coarse clock cannot answer the same number twice by accident.
    std::thread::sleep(std::time::Duration::from_millis(20));
    std::fs::write(dir.join("added.txt"), b"x").expect("add");
    let added = dir_stamps(vec![path.clone()])[0].mtime;
    assert_ne!(added, first[0].mtime);

    std::thread::sleep(std::time::Duration::from_millis(20));
    std::fs::remove_file(dir.join("added.txt")).expect("remove");
    assert_ne!(dir_stamps(vec![path.clone()])[0].mtime, added);

    // A folder that is not there answers 0 rather than failing the whole call.
    let gone = dir.join("gone");
    assert_eq!(
      dir_stamps(vec![gone.to_string_lossy().to_string()])[0].mtime,
      0
    );
    std::fs::remove_dir_all(&dir).ok();
  }

  #[test]
  fn atomic_write_replaces_content_and_leaves_no_temp_file() {
    let dir = scratch_dir("atomic-ok");
    let target = dir.join("store.json");
    std::fs::write(&target, b"old").expect("seed");

    write_atomic(&target, b"{\"version\":1}").expect("write");

    assert_eq!(std::fs::read(&target).expect("read"), b"{\"version\":1}");
    assert!(!dir.join("store.json.tmp").exists());
    std::fs::remove_dir_all(&dir).ok();
  }

  #[test]
  fn failed_atomic_write_leaves_the_previous_file_intact() {
    let dir = scratch_dir("atomic-bad");
    let target = dir.join("store.json");
    std::fs::write(&target, b"old").expect("seed");
    // A directory cannot be swapped in as a file, so this write must fail...
    let blocked = dir.join("blocked");
    std::fs::create_dir_all(&blocked).expect("mkdir");
    assert!(write_atomic(&blocked, b"new").is_err());
    // ...and the state that was already on disk is still readable.
    assert_eq!(std::fs::read(&target).expect("read"), b"old");
    std::fs::remove_dir_all(&dir).ok();
  }

  /// Drafting and saving both ask whether a file is a container, and drafting happens while
  /// the user types, so the answer must not cost a read of the whole document.
  #[test]
  fn the_head_of_a_file_is_enough_to_recognize_a_container() {
    let dir = scratch_dir("read-head");
    let file = dir.join("secret.wrolpenc");
    let mut bytes = crypto::MAGIC.to_vec();
    bytes.extend_from_slice(&[7u8; 4096]);
    std::fs::write(&file, &bytes).expect("write");

    let head = read_head(&file.to_string_lossy())
      .expect("read")
      .expect("a file that is there");
    assert!(crypto::is_container(&head));
    assert_eq!(head.len(), crypto::HEADER_LEN);

    // No file at all is a first save rather than an error.
    let missing = dir.join("missing.wrolpenc");
    assert!(read_head(&missing.to_string_lossy())
      .expect("read")
      .is_none());

    // A short file is reported as itself, not padded into something it is not.
    let short = dir.join("short.txt");
    std::fs::write(&short, b"hi").expect("write");
    assert_eq!(
      read_head(&short.to_string_lossy())
        .expect("read")
        .expect("some"),
      b"hi"
    );
    assert!(!crypto::is_container(b"hi"));
    std::fs::remove_dir_all(&dir).ok();
  }

  #[test]
  fn an_unknown_diagram_kind_never_reaches_a_process() {
    // The program name is chosen from a literal table, so anything else has to be refused
    // before a temporary directory is even made.
    for kind in ["", "sh", "dot; rm -rf /", "C:\\Windows\\System32\\cmd.exe"] {
      assert_eq!(
        render_diagram(kind.to_string(), "digraph{a}".to_string()),
        Err("diagram_kind_unknown".to_string())
      );
    }
  }

  #[test]
  fn a_missing_diagram_program_is_reported_not_panicked() {
    // Nothing here can rely on what is installed, so this asks for a program that cannot
    // exist and checks the failure is a value rather than a panic.
    let err = run_diagram(
      "wrolp-no-such-diagram-program",
      "gv",
      &["-Tsvg"],
      "digraph{a}",
      &std::env::temp_dir(),
    );
    let reason = err.expect_err("a missing program must fail");
    assert!(
      reason.starts_with("diagram_missing:")
        || reason.starts_with("diagram_spawn:")
        || reason.starts_with("diagram_write:"),
      "unexpected reason: {reason}"
    );
  }

  #[test]
  fn the_xml_preamble_is_stripped_and_the_root_svg_is_kept() {
    let svg = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE svg PUBLIC \"-//W3C//DTD SVG 1.1//EN\" \"x.dtd\">\n<svg><g/></svg>";
    assert_eq!(strip_xml_preamble(svg), "<svg><g/></svg>");
    // A document that is only a preamble has nothing to show, which the caller treats as a
    // failure; stripping must not invent content.
    assert_eq!(strip_xml_preamble("<?xml version=\"1.0\"?>"), "");
    // Nothing to strip means nothing is touched.
    assert_eq!(strip_xml_preamble("<svg/>"), "<svg/>");
  }

  /// The render tests each start a `dot` that owns a temporary directory for as long as it
  /// runs, and a count taken beside another render in flight sees that directory. Serialise
  /// the tests that look at the count rather than assume the harness keeps them apart.
  static DIAGRAM_TEMP_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

  fn diagram_temp_lock() -> std::sync::MutexGuard<'static, ()> {
    DIAGRAM_TEMP_LOCK
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }

  #[test]
  fn rendering_a_diagram_leaves_no_temporary_directory_behind() {
    let _serial = diagram_temp_lock();
    let before = temp_diagram_dirs();
    let _ = render_diagram("graphviz".to_string(), "digraph{a}".to_string());
    // Success or failure, the scratch directory is gone either way.
    assert_eq!(temp_diagram_dirs(), before);
  }

  #[test]
  fn graphviz_renders_and_a_syntax_error_is_reported() {
    let _serial = diagram_temp_lock();
    // Only meaningful where graphviz is installed; elsewhere the missing program is itself
    // the thing to assert, so both outcomes are checked rather than one being assumed.
    match render_diagram("graphviz".to_string(), "digraph{a}".to_string()) {
      Ok(svg) => {
        assert!(
          svg.contains("<svg"),
          "expected an svg element, got: {}",
          &svg[..svg.len().min(120)]
        );
        // The preamble is stripped so the drawing can be embedded directly.
        assert!(!svg.contains("<?xml"), "xml declaration should be gone");
        assert!(!svg.contains("<!DOCTYPE"), "doctype should be gone");
      }
      Err(reason) => assert!(
        reason.starts_with("diagram_missing:"),
        "graphviz should either render or be absent, not fail: {reason}"
      ),
    }
    // Broken source must never come back as a drawing, whichever tool produced it.
    if let Ok(svg) = render_diagram(
      "graphviz".to_string(),
      "this is not dot source!!".to_string(),
    ) {
      assert!(
        svg.contains("syntax error"),
        "a broken diagram drew something: {svg}"
      );
    }
  }

  fn temp_diagram_dirs() -> usize {
    std::fs::read_dir(std::env::temp_dir())
      .map(|entries| {
        entries
          .filter_map(|e| e.ok())
          .filter(|e| {
            e.file_name()
              .to_string_lossy()
              .starts_with("wrolp-diagram-")
          })
          .count()
      })
      .unwrap_or(0)
  }
}
