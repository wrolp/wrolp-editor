# WROLP Editor Release Notes

[中文说明](./RELEASE_NOTES.zh.md) · [English](#)

---

## v0.0.6 — 2026-12-19

The sixth release: LaTeX formulas render across every Markdown view and export to Word as native equations, the Word preview gains a contents column and remembers where it was left, Git grows multi-commit selection, patches and read-only version snapshots, and the stacked gallery's label, place and scrolling become configurable.

### Features

- **Formulas** — LaTeX formulas (`$...$`, `$$...$$`, `\(...\)` and `\[...\]`) render with KaTeX in the Markdown preview, print and PDF export, AI answers and sticky notes; a global default can be overridden per file from the preview's context menu and the choice is saved. Exporting to Word turns them into native equations through MathML and OMML instead of TeX source.
- **Word preview** — a contents column lists the document's headings read from the paginated pages, indented by level and clickable to jump, folding to two levels by default and opening from either side; the reading place is remembered by page and ratio; pagination follows Word's saved page breaks, line spacing, tables and paper size; heading numbers follow Word's own numbering.
- **Git** — several history rows can be selected and counted, then exported together as one `.patch` file or copied as full hashes; commit messages are selectable and can be copied whole from the row menu; a file under an expanded commit opens read-only as its own snapshot tab from either git surface; a commit's changed files can be opened from the file lists; branches can be created from the chosen commit; push opens a menu for the branch alone, with all tags, or forced through a confirmation that offers to force tags too; the Git page refreshes its history when refs move elsewhere.
- **Gallery** — the stacked view's picture label can be switched off or placed as a tooltip in any corner, or as a caption above or below the picture aligned to an edge, with the caption's colour continued from the picture's own edge; the status bar shows the stacked view's place and jumps to a chosen picture through the page box shared with the PDF reader; stacked scrolling wraps seamlessly under a loop setting; image preview and gallery view state are remembered per tab.
- **Editor and compare** — either side of a comparison opens as its own tab; open dialogs start at the current workspace folder; a save without permission offers reopening as administrator; fenced `svg` blocks render as images in the Markdown preview; a file's version from a commit opens read-only.
- **Smaller additions** — the Explorer hover hint shows a file's size; the sticky board's hover preview grows leftward at the right edge without moving the pill; SVG pictures stay on white paper in the dark preview; the Markdown diagram stages use the app's thin scrollbar.

### Fixes

- Comparisons ignore line-ending normalization.
- Dirty diff ranges mark their deletion seams, and diff lines split on all line endings so folded line maps stay aligned.
- The unified diff's two row numbers no longer read as one, and code fences paint for the theme they are shown in.
- A failed commit-message stream is reported as an event.
- The hidden editor is repointed to a surviving file tab when its tab closes.
- Git confirm bar buttons are right-aligned.
- ECDH is re-enabled in libssh2's Windows build.
- The updater's notes carry only the current release.
- Git, hook and diagram tools no longer open console windows on Windows.

### Internal

- Version bumped to 0.0.6
- KaTeX and MathML-to-OMML are new dependencies
- Remaining Rust warnings cleared

---

## v0.0.5 — 2026-12-05

The fifth release: AI moves into the editor itself, notes get sticky boards of their own, and Source Control grows a full page for history, branches, tags and hooks.

### Features

- **AI in the editor** — the right-click menu's selection actions now run in place: *Explain* streams its answer into a panel over the text without touching the document, the rewrite group (optimize, polish, expand, shorten, translate either way, comment) previews a replacement that `Enter` applies and `Esc` discards, and *Send to chat* hands the selection to the chat composer. The panel can be dragged bigger from its corner, the wheel over it no longer scrolls the document, and the menu itself is drawn as rows of icon buttons with hover labels.
- **AI chat, completion and edits** — a docked chat with sessions, attachable selection or file context and approval-gated file access; inline completion switched on per file from the status bar, with an endpoint of its own, a budget tuned for slow local models, and a choice between finishing the line and finishing the whole construct; `Ctrl+I` rewrites the selection with a preview before anything is written; a commit message can be written from the staged changes; several endpoints are kept side by side with their keys encrypted in settings. The master switch hides the dock and the completion, while the selection menu's actions run whenever an endpoint and key resolve — and say what is missing when they do not.
- **Markdown preview** — fenced code is highlighted for everything Monaco ships and 18 languages of its own (fish, makefile, cmake, diff, http, TeX, Zig, Nim, Crystal, Elm, CSV, log and more), with tabs kept at their proper width; the preview now actually serves the highlighted code back from its cache.
- **Notes and sticky boards** — notes live in a folder of their own with a small front-matter header, the sidebar lists them, and a note can open as a sticky board in its own frameless, always-on-top window with a draggable capsule, configurable fading and per-note colours.
- **Source control** — a full-width Git page with the history (filters, scope, paging, per-commit file stats), branches and tags (create, switch, delete, check out a commit), reset, hooks surfaced and runnable from the page, remotes and SSH hints, and partial clones fetching missing blobs on demand; the panel and the page share the same vocabulary and stay in step after fetch, pull and push.
- **Documents and viewers** — the PDF reader can hide a page's background and watermark; pdf.js now has its cmaps, standard fonts and wasm served locally, so CJK pages render their text; the spreadsheet's records view gets a draggable label column per title row and print-friendly dates; Graphviz DOT previews draw in a light or dark palette; a hex viewer reads a file's bytes, and a commit's added and deleted lines are counted.
- **Smaller additions** — screenshots paste into Markdown files and the Explorer; toasts are themed by outcome, selectable and copyable by double-click; the select menu keeps its place while being positioned and its scrollbar matches the app's; the status bar stays on one row; syntax highlighting widened across markup, config and build files.

### Fixes

- A pane that fails no longer takes the window down with it.
- The git page's toolbar stays on one line, its hash column keeps its width, and switching repositories never shows the previous repository's hooks.
- Fetch, pull and push reload the history without a reopen.
- Menu separators and the Explorer menu's grouped rows are drawn again.
- A comparison's split choice belongs to its commit tab and survives reopening.
- The read-only tooltip is gone from comparisons, and the unified view's two gutters are told apart.

### Internal

- Version bumped to 0.0.5
- TypeScript and JavaScript are formatted with Prettier: no semicolons unless ASI needs one, single quotes, no trailing commas
- `.editorconfig` and `npm run check:eof` keep every file ending in exactly one newline
- The editor's TypeScript checks became a setting, off by default: the worker sees one file and nothing it imports

---

## v0.0.4 — 2026-11-20

The fourth release: archives open inside the Explorer, Office documents get readers of their own, entries move through the tree by drag or cut and paste, and the PDF reader's pages can be selected and copied.

### Features

- **Archives** — zip, tar, tar.gz and 7z archives are browsed in the Explorer without unpacking first: the listing is read, then the archive is safely unpacked into a read-only cache root that behaves like any other folder, so every existing viewer works on the files inside. Pictures inside an archive open in the gallery straight from the archive; an encrypted archive is asked for a password in turn from the session, the rules matched on its name, the default password, and a prompt, with Chinese passwords tried as UTF-8 and then GBK. The cache is deleted on exit or kept for a set number of days, and *Close and clean* removes it at once.
- **Office documents** — Word, spreadsheet and slide files open in the app instead of the default program. The Word preview pages by the breaks the document saved and by measured page height, and offers zoom, fit width, hidden page gaps, a paper colour and a page indicator from a floating button in the corner.
- **PDF reader** — pages can be selected as text and copied, with a right-click menu for copy, the current page and select all; the bookmark column can be dragged to a width of its own, and its scrollbar matches the Markdown preview.
- **Pictures** — a folder's pictures open in a gallery tab that remembers its last mode: one by one, stacked (continuous scrolling like a PDF), slideshow or grid. Stacked pages scroll on their own at a speed set as a number, and a double-click or the wheel stops it.
- **Explorer** — entries move within the tree by dragging or by cut and paste; the tree sorts by name, date, type or size; a tab can be saved from its menu; hover hints are drawn once for the whole app; and the two paste rows were folded into one *Paste* entry.
- **Source control** — clone from the panel with areas that resize; long file and folder names are cut in the middle; the history refreshes on demand; a self-signed HTTPS certificate is accepted after a prompt.
- **AI** — a commit message is written from the staged changes, the key is kept encrypted in settings with the model list fetched from the endpoint, and several endpoints can be kept with one in use.
- **Smaller additions** — the titlebar drags from the whole bar, the editor language can be chosen, a cut tab names itself on hover, and the select list is drawn in the app's own theme.

### Fixes

- A file keeps the case its name was given when it is created, renamed or pasted.
- The open-files panel stays inside the window, and its next and previous arrows wrap around the list.
- A hover bubble sizes to its text and keeps clear of the arrow it sits beside.
- The PDF reader hides while a comparison owns the pane.
- The HTML preview no longer scrolls itself while the wheel turns.

### Internal

- Version bumped to 0.0.4
- Explorer labels are read and written in one batch, and the git walks run on the blocking pool

---

## v0.0.3 — 2026-11-07

The third release: PDFs get a reader of their own, the tab menu grows a flyout for the per-file settings, and files can be pasted or dropped into the Explorer from Windows.

### Features

- **PDF reader** — a PDF opens in its own tab drawn by a reader: pages are read by byte range and drawn on demand, the view scrolls on its own, and the page is remembered so a reopened document continues where it was left. The status bar names the file as a PDF, shows the page and seeks to it, bookmarks fold out as a scale tree with expand and collapse all, and the reader's tools sit behind a corner tab.
- **Markdown outline** — the contents column lives behind a corner tab and can open by default.
- **Tab strip** — the hover bubble names the file and the folder holding it; long tab names are cut with the same ellipsis setting as the tree; tabs close all at once or to one side; a tab moves to either end from its menu; and the strip's tabs size to their labels.
- **Tab menu: file settings** — *File settings* opens a flyout beside the row instead of a panel that replaces the menu: preview, minimap and the ten per-file overrides (visible whitespace, wrap, sticky scroll, indentation width, insert spaces, detect indentation, minimap, encoding, line ending, version history) are switched in place, each with its current value and a list of choices. The dialog stays, for the detected encoding and for resetting everything to the global defaults.
- **Explorer** — files pasted from Windows (Ctrl+V) or dropped from it land in the folder under the pointer, which lights up while dragging; a drop anywhere else opens the files as tabs. *Properties* shows a file's or folder's size, timestamps and attributes in the app's own dialog.
- **Source control** — clone a remote from the panel; manage staged and locally ignored paths; overflow the header actions into a menu as the panel narrows; fold unchanged regions and switch split or unified; edit remote addresses; open a changed file from a row's menu; group the change list by folder, remembered across restarts; and stop a push that is already running.
- **Settings** — the General page is grouped into cards, the status bar can be hidden, and the language and theme follow the system by default.
- **Updates** — a new release is looked for after startup and every six hours, and the updater reads every published release.

### Fixes

- A hover bubble shows its path whole rather than cutting it, and stays inside the window; the Source panel's bubble names the folder instead of repeating the file name.
- Tooltips stay clear of the pointer and of the row name they describe.
- Shortcuts stay behind dialogs, and parent paths can be copied from the tree.
- The Explorer tree and the Source panel stay responsive on large trees and long histories.
- A wide mermaid flowchart lays out correctly.
- A staged count truncates instead of wrapping.
- The native context menu is suppressed over the app's own menus.
- A picture keeps its own colours on a turned page.
- Saves stay durable and git secrets stay out of the configuration file.

### Internal

- Version bumped to 0.0.3
- The release build cleans `target/` and `dist/` before it starts

---

## v0.0.2 — 2026-10-31

The second release: source control arrives, comparison learns to fold and wrap, Markdown gains export, and the editor and preview get their own right-click menus.

### Features

- **Source control** — a fourth sidebar view for the real git repositories behind the group's folder: staged and unstaged changes, diffs, stage / unstage / discard, commits and amend, history with the commit graph, branches, and fetch / pull / push over HTTPS or SSH with progress, cancellation and a trusted-host check. A merge resolves conflict blocks one by one in a three-pane editor, and a folder can hold more than one repository.
- **Local-only git state** — ignore an untracked path through `.git/info/exclude`, or assume a tracked file unchanged in the index; both are reversible from *Local Git Settings*.
- **Commit diff tabs** — right-click a commit to open every file it changed in one read-only tab: files folded by name and expandable, with each diff foldable down to its changed lines.
- **Comparison** — one comparison tab is reused by default instead of stacking a new one (switchable in Settings), and the diff header carries *show only the changes* and *wrap lines* switches. Folding keeps the real line numbers.
- **Context menus** — the editor and the Markdown preview draw their own right-click menu: cut / copy / paste / select all in the editor, and copy / copy code / copy link / select all in the preview, in the interface language.
- **Markdown rendering** — a document's own HTML is rendered through a stricter sanitiser (inline and block tags, tables, media, `details`), inline SVG is drawn, and image names are decoded.
- **Export** — a Markdown document exports to PDF through the print dialog or to `.docx`; pictures are inlined (large ones re-encoded), a progress panel reports how far it got and can be dragged aside, and the printed PDF is named after the document.
- **Explorer** — batch rename, each tab group keeps its own folder, names sort naturally, and a folder's pictures open in a gallery tab. The Source Control panel can point the Explorer at a repository's folder, and a file the editor cannot read opens with the default app.
- **Smaller additions** — a colour behind transparent pictures, recent files can be cleared or removed in bulk, and the history is refreshed when HEAD or a remote ref moves.

### Fixes

- The printed PDF is named after the document instead of the app.
- A hovered toast waits a moment before it closes.
- A commit's file diff is read from the selected repository, not the folder above it.
- The history refreshes after a commit even when the log was empty, and after a fetch, pull or push.
- A refused SSH host key is kept so the panel can ask about it.
- A configuration restore is no longer undone by the reload that follows it.
- The backup folder opens through the backend, and a restore confirmation sits under the row it belongs to.
- The Explorer keeps its folders open when refreshing, and the recent-files list follows changes to it.
- The wheel scrolls the recent-folders menu.
- The updater reads every published release and ranks a prerelease below the release it previews.
- Saving a CRLF file tints its real changes, not its line endings.
- Version times show `yyyy-MM-dd HH:mm:ss`.
- A window is placed before it is shown, so a maximized start does not flash.
- Only the release script signs updater artifacts.
- An empty group no longer adopts the departing tabs.
- Asset paths are matched case-insensitively before the scope check.
- The Markdown outline stays in step with the preview, and the preview keeps its slot when the outline appears.

### Internal

- Version bumped to 0.0.2
- Git commit wrappers kept behind `cfg(test)`; the merge test call collapsed by rustfmt
- The release script gates a release on its own tag and on a version ahead of what is live

---

## v0.0.1 — 2026-10-21

The first release.

### What it is

A small local text editor for Windows, built on Tauri v2 + React + TypeScript, with Monaco as the editing surface.

### What it does

- **Tabs and editing** — one window, many files; highlighting by extension, minimap, per-tab cursor and dirty marker, tab dropdown and tab context menu
- **Saving** — `Ctrl+S`; an untitled tab goes through Save As. Two cleanups are optional and off by default: trimming trailing whitespace, and adding a final line break a file is missing
- **Unsaved changes** — lines that differ from the file on disk are tinted green where text was added and amber where saved text was replaced; the marks clear on save
- **Line endings** — read from the file and written back as they are, with a per-file override and the status bar showing what a save will write
- **Drafts** — kept while you type, flushed on tab switch, close and window blur, and restored on open, with a Restore / Discard dialog available
- **Auto-save** — off by default; on, the file on screen is written on a pause rather than mid-sentence
- **Sidebar** — Explorer tree with lazy folders, recently opened files, and a version history; resizable, with the width persisted
- **Version history** — off by default; any two versions, or either against what is open, can be compared side by side and folded down to the changes
- **Encrypted files** — a self-describing AES-256-GCM container keyed from a password, with an idle lock and opt-in password remembering in the Windows credential store
- **Single instance** — a second launch hands its path to the running window
- **Languages** — English and 简体中文, switchable in Settings
- **Updates** — Settings → About checks the GitHub release on request, then downloads the signed installer and hands it to the passive installer

Losing an encrypted file's password loses the file: there is no recovery code and no master password.
