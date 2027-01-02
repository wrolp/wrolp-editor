mod ai;
mod android_cast;
mod archive;
mod archive_passwords;
mod backup;
mod commands;
mod context_menu;
mod crypto;
mod draft;
mod encoding;
mod entry;
mod file_settings;
mod gallery;
mod git;
mod group;
mod name_order;
mod notes;
mod ocr;
mod office_state;
mod pdf_position;
mod rename;
mod unlock;
mod versioning;
mod video_state;
mod video_surface;
mod window;

use tauri::{DragDropEvent, Emitter, Manager, WindowEvent};

/// A child process that cannot show a console window.
///
/// Release builds are GUI-subsystem executables with no console of their own, so Windows gives
/// every console-subsystem child (`git`, Graphviz, PlantUML) a fresh console — and shows its
/// window. `CREATE_NO_WINDOW` still allocates that console, so the child and its own children
/// (hooks, ssh, askpass) run normally, but no window ever appears.
pub(crate) fn hidden_command(program: &str) -> std::process::Command {
  let command = std::process::Command::new(program);
  #[cfg(windows)]
  let command = {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = command;
    command.creation_flags(CREATE_NO_WINDOW);
    command
  };
  command
}

/// What the window saw when files were dropped on it, handed to the page under our own name.
///
/// The JS `onDragDropEvent` listens on the window's event target; announcing the same drop
/// here as well means one path that cannot be lost to event-target routing, with the page
/// ignoring whichever of the two arrives second.
#[derive(serde::Serialize, Clone)]
struct FileDropPayload {
  paths: Vec<String>,
  x: f64,
  y: f64,
}

/// One step of a drag still in the air, so the page can light up the folder under the pointer.
#[derive(serde::Serialize, Clone)]
struct FileDragPayload {
  phase: String,
  x: f64,
  y: f64,
}

fn drag_phase(phase: &str, position: &tauri::PhysicalPosition<f64>) -> FileDragPayload {
  FileDragPayload {
    phase: phase.to_string(),
    x: position.x,
    y: position.y,
  }
}

/// Wait for the window that relaunched this copy elevated to finish closing.
///
/// "Reopen as administrator" starts this process while the old one is still shutting down.
/// The single-instance plugin below claims its mutex at startup, so without this wait the new
/// copy would find the old one still holding it, hand the file back and exit instead of
/// becoming the window. The pid arrives as one `--wait-pid=` argument, which
/// `paths_from_args` already ignores.
#[cfg(windows)]
fn wait_for_previous_instance() {
  use windows::Win32::Foundation::CloseHandle;
  use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
  let Some(pid) = std::env::args().find_map(|arg| {
    arg
      .strip_prefix("--wait-pid=")
      .and_then(|value| value.parse::<u32>().ok())
  }) else {
    return;
  };
  unsafe {
    if let Ok(handle) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
      let _ = WaitForSingleObject(handle, 10_000);
      let _ = CloseHandle(handle);
    }
  }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  #[cfg(windows)]
  wait_for_previous_instance();
  let mut builder = tauri::Builder::default()
    .plugin(tauri_plugin_libmpv::init())
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_opener::init())
    // Only read by the editor's own paste, which cannot reach the web clipboard here.
    .plugin(tauri_plugin_clipboard_manager::init())
    // Signs nothing itself: it reads the endpoint and public key from tauri.conf.json and
    // verifies every downloaded installer against that key.
    .plugin(tauri_plugin_updater::Builder::new().build())
    // The pictures inside an archive have no filesystem path, so the asset protocol cannot
    // serve them. This one does, with a list of archives the user actually opened — see
    // `archive::ArchiveScope`. Async because decoding a picture must not block the webview.
    .register_asynchronous_uri_scheme_protocol("wrolp-archive", |context, request, responder| {
      let app = context.app_handle().clone();
      std::thread::spawn(move || {
        responder.respond(archive::serve_archive_image(&app, &request));
      });
    })
    .manage(commands::PendingFiles::default())
    .manage(archive::ArchiveScope::default())
    .manage(unlock::UnlockStore::default())
    .manage(archive_passwords::ArchivePasswords::default())
    .manage(git::GitLocks::default())
    .manage(git::GitOps::default())
    .manage(ai::AiState::default())
    .setup(|app| {
      // "Open with WROLP" hands the file path over as argv[1..].
      for path in commands::paths_from_args(std::env::args()) {
        commands::enqueue_path(app.handle(), &path);
      }
      // The main window is configured hidden: place it first so the first frame it paints is
      // already at the saved size (and maximized, if that is how it was left), then show it.
      if let Some(window) = app.get_webview_window("main") {
        commands::restore_window(app.handle(), &window);
        let _ = window.show();
      }
      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      commands::take_startup_files,
      commands::open_file,
      commands::read_file_range,
      commands::open_in_system,
      commands::open_sound_settings,
      commands::file_properties,
      commands::dir_counts,
      commands::read_export_asset,
      commands::write_export,
      commands::stat_file,
      commands::stat_files,
      commands::save_file,
      commands::reopen_as_admin,
      rename::rename_path,
      rename::rename_entries,
      entry::create_file_command,
      entry::create_dir_command,
      entry::copy_entry_command,
      entry::move_entry,
      entry::paste_clipboard_files_command,
      entry::paste_clipboard_image_command,
      entry::save_pasted_image_command,
      entry::pasted_image_name_command,
      entry::clipboard_paste_kind,
      entry::copy_dropped_files_command,
      entry::keep_file,
      entry::remove_entry,
      commands::get_draft,
      commands::save_draft,
      commands::clear_draft,
      commands::list_dir,
      commands::dir_stamps,
      gallery::list_images,
      archive::archive_detect,
      archive::list_archive,
      archive::extract_archive,
      archive::export_from_archive,
      archive::archive_list_images,
      archive::archive_export_image,
      archive::clear_archive_cache,
      archive_passwords::archive_password_state,
      archive_passwords::archive_set_default_password,
      archive_passwords::archive_clear_default_password,
      archive_passwords::archive_save_password_rule,
      archive_passwords::archive_delete_password_rule,
      archive_passwords::archive_move_password_rule,
      archive_passwords::archive_test_password_rule,
      commands::allow_asset_dir,
      video_surface::video_surface_create,
      video_surface::video_surface_set_rect,
      video_surface::video_surface_set_visible,
      video_surface::video_surface_install_click,
      video_surface::video_surface_uninstall_click,
      video_surface::video_surface_destroy,
      commands::render_diagram,
      commands::get_file_settings,
      commands::save_file_settings,
      commands::clear_file_settings,
      file_settings::file_settings_view,
      unlock::unlock_file,
      unlock::lock_file,
      unlock::lock_all,
      unlock::change_password,
      unlock::remove_encryption,
      unlock::save_file_as_encrypted,
      unlock::create_encrypted,
      unlock::remember_password,
      unlock::forget_password,
      unlock::recall_password,
      unlock::remembered_password_count,
      unlock::clear_remembered_passwords,
      commands::get_history,
      commands::remove_history,
      commands::remove_history_many,
      commands::clear_history,
      commands::get_folder_history,
      commands::record_folder_history,
      commands::remove_folder_history,
      commands::get_settings,
      commands::save_settings,
      commands::get_store_dirs,
      backup::create_config_backup,
      backup::list_config_backups,
      backup::open_backup_folder,
      backup::restore_config_backup,
      backup::maybe_auto_backup,
      versioning::versioning_state,
      versioning::set_version_override,
      versioning::add_version,
      versioning::get_versions,
      versioning::get_version_content,
      versioning::list_versions,
      versioning::clear_versions,
      commands::get_groups,
      commands::save_groups,
      commands::transfer_tabs,
      office_state::get_office_state,
      office_state::save_office_state,
      pdf_position::get_pdf_position,
      pdf_position::save_pdf_position,
      video_state::video_state_get,
      video_state::video_progress_save,
      video_state::video_order_save,
      video_state::video_prefs_save,
      video_state::video_playlist_add,
      video_state::video_playlist_remove,
      video_state::video_playlist_forget,
      video_state::video_named_list_create,
      video_state::video_named_list_rename,
      video_state::video_named_list_delete,
      video_state::video_named_list_items,
      video_state::video_playlist_add_to,
      video_state::video_playlist_remove_from,
      commands::get_window_state,
      commands::save_window_state,
      commands::plan_window_placement,
      commands::context_menu_target,
      commands::install_context_menu,
      commands::uninstall_context_menu,
      git::git_repo_info,
      git::git_init,
      git::status::git_status,
      git::status::git_repo_summary,
      git::repos::git_scan_repos,
      git::diff::git_diff,
      git::diff::git_file_at,
      git::diff::git_commit_patch,
      git::index::git_stage,
      git::index::git_unstage,
      git::index::git_discard,
      git::auth::git_default_ssh_key,
      git::hooks::git_hooks,
      git::refs::git_reset,
      git::refs::git_checkout_commit,
      git::refs::git_create_tag,
      git::refs::git_delete_tag,
      git::index::git_commit,
      git::history::git_log,
      git::history::git_log_page,
      git::history::git_commit_files,
      git::history::git_commit_stats,
      git::history::git_head_commit,
      git::branch::git_branches,
      git::branch::git_create_branch,
      git::branch::git_switch_branch,
      git::branch::git_delete_branch,
      git::git_cancel,
      git::auth::git_auth_view,
      git::auth::git_save_https,
      git::auth::git_save_ssh,
      git::auth::git_forget_credential,
      git::auth::git_save_identity,
      git::auth::git_clear_identity,
      git::auth::git_trust_host,
      git::auth::git_forget_host,
      git::auth::git_trust_cert,
      git::auth::git_forget_cert,
      git::remote::git_remotes,
      git::remote::git_clone,
      git::remote::git_remote_save,
      git::remote::git_remote_rename,
      git::remote::git_remote_set_default,
      git::remote::git_remote_remove,
      git::remote::git_fetch,
      git::remote::git_pull,
      git::remote::git_push,
      git::remote::git_conflict_sides,
      git::remote::git_resolve_conflict,
      git::remote::git_write_resolution,
      git::remote::git_delete_resolution,
      git::remote::git_merge_abort,
      git::local::git_local_ignore,
      git::local::git_repo_ignore,
      git::local::git_local_add_ignore,
      git::local::git_local_unignore,
      git::local::git_assume_unchanged,
      git::local::git_local_view,
      git::local::git_local_state,
      git::local::git_exclude_open,
      ai::ai_key,
      ai::ai_set_key,
      ai::ai_clear_key,
      ai::ai_models,
      ai::ai_cancel,
      ai::ai_commit_message,
      ai::ai_chat,
      ai::ai_complete,
      ai::ai_edit,
      ai::ai_files_turn,
      ocr::ocr_languages,
      ocr::ocr_image,
      notes::notes_dir,
      notes::list_notes,
      notes::create_note,
      notes::set_note_meta,
      notes::delete_note,
      commands::set_window_frame,
      commands::remove_window_border,
      commands::sticky_backdrop,
      ai::ai_sessions,
      ai::ai_save_sessions,
      android_cast::android_cast_start,
      android_cast::android_cast_command,
      android_cast::android_cast_playlist,
      android_cast::android_cast_prepare,
      android_cast::android_cast_config,
      android_cast::android_cast_state,
      android_cast::android_cast_stop
    ]);

  #[cfg(windows)]
  {
    builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
      for path in commands::paths_from_args(argv) {
        commands::enqueue_path(app, &path);
      }
      if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
      }
    }));
  }

  let app = builder
    .on_window_event(|window, event| {
      let WindowEvent::DragDrop(drag) = event else {
        return;
      };
      match drag {
        DragDropEvent::Enter { position, .. } => {
          let _ = window.emit("wrolp:file-drag", drag_phase("enter", position));
        }
        DragDropEvent::Over { position } => {
          let _ = window.emit("wrolp:file-drag", drag_phase("over", position));
        }
        DragDropEvent::Leave => {
          let _ = window.emit("wrolp:file-drag", drag_phase("leave", &(0.0, 0.0).into()));
        }
        DragDropEvent::Drop { paths, position } => {
          let payload = FileDropPayload {
            paths: paths
              .iter()
              .map(|p| p.to_string_lossy().into_owned())
              .collect(),
            x: position.x,
            y: position.y,
          };
          let _ = window.emit("wrolp:file-drop", payload);
          let _ = window.emit("wrolp:file-drag", drag_phase("leave", position));
        }
        _ => {}
      }
    })
    .build(tauri::generate_context!())
    .expect("error while building tauri application");
  app.run(|app, event| {
    // A keep window of 0 means "clear on exit", which is the default: the unpacked copies are
    // the only plaintext a password-protected archive leaves on this machine.
    if let tauri::RunEvent::Exit = event {
      archive::clear_cache_on_exit(app);
    }
  });
}
