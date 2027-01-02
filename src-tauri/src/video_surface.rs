//! A native child window that hosts libmpv's own output surface.
//!
//! mpv embeds into the handle named by its `wid` option. Parenting it to a dedicated child
//! window instead of the Tauri window lets the webview place the picture exactly over the
//! video stage and keep the controls, playlist and opaque margins clear.
//!
//! The native surface also owns mouse input, so a thread-level mouse hook reports clicks on
//! it back to the webview. The click is still passed through to mpv; only the report is added.

use tauri::{AppHandle, Emitter, WebviewWindow};

#[cfg(windows)]
static CLICK_APP: std::sync::Mutex<Option<AppHandle>> = std::sync::Mutex::new(None);
/// Live video surfaces (HWNDs) currently interested in mouse reports. The process installs
/// ONE `WH_MOUSE_LL` hook for the whole set, never one hook per surface.
#[cfg(windows)]
static CLICK_HOOKS: std::sync::LazyLock<
  std::sync::Mutex<std::collections::BTreeSet<isize>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::BTreeSet::new()));
#[cfg(windows)]
static HOOK_HANDLE: std::sync::atomic::AtomicIsize =
  std::sync::atomic::AtomicIsize::new(0);
/// Raw `(kind, screen_x, screen_y)` mouse reports queued by the hook for a worker thread:
/// kind 0 = move (throttled), kind 1 = left button up.
#[cfg(windows)]
static MOUSE_TX: std::sync::OnceLock<std::sync::mpsc::Sender<(u8, i32, i32)>> =
  std::sync::OnceLock::new();
#[cfg(windows)]
static MOUSE_DISPATCHER: std::sync::Once = std::sync::Once::new();
#[cfg(windows)]
static LAST_MOVE_QUEUED_MS: std::sync::atomic::AtomicU64 =
  std::sync::atomic::AtomicU64::new(0);
#[cfg(windows)]
static LAST_CLICKS: std::sync::LazyLock<
  std::sync::Mutex<
    std::collections::HashMap<isize, (std::time::Instant, i32, i32)>,
  >,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

#[cfg(windows)]
static CURSOR_WATCHER: std::sync::Once = std::sync::Once::new();
#[cfg(windows)]
static EPOCH: std::sync::LazyLock<std::time::Instant> =
  std::sync::LazyLock::new(std::time::Instant::now);
#[cfg(windows)]
static LAST_MOUSE_MS: std::sync::atomic::AtomicU64 =
  std::sync::atomic::AtomicU64::new(0);
#[cfg(windows)]
static CURSOR_HIDDEN: std::sync::atomic::AtomicBool =
  std::sync::atomic::AtomicBool::new(false);

#[cfg(windows)]
fn now_ms() -> u64 {
  std::time::Instant::now()
    .saturating_duration_since(*EPOCH)
    .as_millis() as u64
}

/// WindowFromPoint answers the window actually visible at that screen point (respecting
/// z-order, occlusion by other programs and the taskbar). A geometric parent lookup such as
/// ChildWindowFromPointEx also matches hidden-behind points, which used to turn clicks on
/// other programs into surface clicks and toggle a paused video back into playing.
#[cfg(windows)]
fn surface_at_point(
  pt: windows::Win32::Foundation::POINT,
) -> Option<isize> {
  use std::ffi::c_void;
  use windows::Win32::Foundation::{HWND, RECT};
  use windows::Win32::Graphics::Gdi::ScreenToClient;
  use windows::Win32::UI::WindowsAndMessaging::{
    GetClientRect, IsChild, WindowFromPoint
  };

  let under = unsafe { WindowFromPoint(pt) };
  if under.0.is_null() {
    return None;
  }
  if let Ok(hooks) = CLICK_HOOKS.lock() {
    for &surface in hooks.iter() {
      let hwnd = HWND(surface as *mut c_void);
      let owned =
        under.0 as isize == surface || unsafe { IsChild(hwnd, under) }.as_bool();
      if !owned {
        continue;
      }
      let mut client = pt;
      let _ = unsafe { ScreenToClient(hwnd, &mut client) };
      let mut rect = RECT::default();
      let _ = unsafe { GetClientRect(hwnd, &mut rect) };
      if client.x >= rect.left
        && client.x < rect.right
        && client.y >= rect.top
        && client.y < rect.bottom
      {
        return Some(surface);
      }
    }
  }
  None
}

#[cfg(windows)]
fn restore_cursor_shape() {
  use windows::Win32::UI::WindowsAndMessaging::{
    LoadCursorW, SetCursor, IDC_ARROW
  };
  if let Ok(arrow) = unsafe { LoadCursorW(None, IDC_ARROW) } {
    unsafe {
      SetCursor(Some(arrow));
    }
  }
}

/// A native mpv child window sets its own cursor, ignoring CSS `cursor: none`. After two idle
/// seconds over a visible surface, hide the OS cursor; restore it as soon as the mouse moves
/// or leaves the video picture.
#[cfg(windows)]
fn ensure_cursor_watcher() {
  CURSOR_WATCHER.call_once(|| {
    std::thread::spawn(|| {
      const IDLE_MS: u64 = 2000;
      loop {
        std::thread::sleep(std::time::Duration::from_millis(150));
        use windows::Win32::Foundation::POINT;
        use windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, SetCursor};
        let mut pt = POINT::default();
        let over_surface = unsafe { GetCursorPos(&mut pt) }.is_ok()
          && surface_at_point(pt).is_some();
        let idle_ms = now_ms().saturating_sub(LAST_MOUSE_MS.load(std::sync::atomic::Ordering::Relaxed));
        if over_surface && idle_ms >= IDLE_MS {
          if !CURSOR_HIDDEN.swap(true, std::sync::atomic::Ordering::Relaxed) {
            unsafe {
              SetCursor(None);
            }
          }
        } else if CURSOR_HIDDEN.swap(false, std::sync::atomic::Ordering::Relaxed) {
          restore_cursor_shape();
        }
      }
    });
  });
}

/// Background consumer for raw mouse events. All hit-testing, double-click pairing and
/// Tauri `emit` calls run here, NEVER inside the `WH_MOUSE_LL` callback. Windows silently
/// removes low-level hooks whose callbacks exceed `LowLevelHooksTimeout` (a few hundred ms),
/// and doing IPC/window work inside the hook is what used to get our hook unhooked silently.
#[cfg(windows)]
fn ensure_mouse_dispatcher() {
  MOUSE_DISPATCHER.call_once(move || {
    let (tx, rx) = std::sync::mpsc::channel::<(u8, i32, i32)>();
    let _ = MOUSE_TX.set(tx);
    std::thread::spawn(move || {
      use windows::Win32::Foundation::{HWND, POINT, RECT};
      use windows::Win32::Graphics::Gdi::ScreenToClient;
      use windows::Win32::UI::WindowsAndMessaging::{GetClientRect, GetSystemMetrics, SM_CXDOUBLECLK, SM_CYDOUBLECLK};

      for (kind, x, y) in rx {
        let point = POINT { x, y };
        let Some(surface) = surface_at_point(point) else {
          continue;
        };
        let app = match CLICK_APP.lock() {
          Ok(slot) => match slot.as_ref() {
            Some(app) => app.clone(),
            None => continue
          },
          Err(_) => continue
        };
        if kind == 0 {
          let hwnd = HWND(surface as *mut std::ffi::c_void);
          let mut client = point;
          let _ = unsafe { ScreenToClient(hwnd, &mut client) };
          let mut rect = RECT::default();
          let _ = unsafe { GetClientRect(hwnd, &mut rect) };
          let _ = app.emit(
            "video-surface-move",
            serde_json::json!({
              "hwnd": surface,
              "x": client.x,
              "y": client.y,
              "width": rect.right - rect.left,
              "height": rect.bottom - rect.top
            }),
          );
          continue;
        }

        // Low-level hooks see two button-ups rather than WM_LBUTTONDBLCLK; pair them by time
        // and tolerance. The two clicks still toggle play/pause twice (net unchanged), and
        // the second also emits `video-surface-dblclick` to toggle fullscreen.
        let now = std::time::Instant::now();
        const DOUBLE_CLICK_MS: u128 = 500;
        let tol_x = unsafe { GetSystemMetrics(SM_CXDOUBLECLK) }.max(4) / 2;
        let tol_y = unsafe { GetSystemMetrics(SM_CYDOUBLECLK) }.max(4) / 2;
        let mut is_double = false;
        if let Ok(mut last) = LAST_CLICKS.lock() {
          if let Some(&(when, lx, ly)) = last.get(&surface) {
            if now.duration_since(when).as_millis() <= DOUBLE_CLICK_MS
              && (x - lx).abs() <= tol_x
              && (y - ly).abs() <= tol_y
            {
              last.remove(&surface);
              is_double = true;
            }
          }
          if !is_double {
            last.insert(surface, (now, x, y));
          }
        }
        let _ = app.emit("video-surface-click", serde_json::json!({ "hwnd": surface }));
        if is_double {
          let _ = app.emit("video-surface-dblclick", serde_json::json!({ "hwnd": surface }));
        }
      }
    });
  });
}

/// The `WH_MOUSE_LL` callback itself: microseconds only, lock-free queueing, then next hook.
/// No Win32 window queries, no mutexes, no `app.emit` in here.
#[cfg(windows)]
unsafe extern "system" fn video_mouse_hook(
  code: i32,
  wparam: windows::Win32::Foundation::WPARAM,
  lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
  use std::sync::atomic::Ordering;
  use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, MSLLHOOKSTRUCT, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE
  };

  if code >= 0 {
    let msg = wparam.0;
    if msg == WM_MOUSEMOVE as usize || msg == WM_LBUTTONDOWN as usize || msg == WM_LBUTTONUP as usize {
      LAST_MOUSE_MS.store(now_ms(), Ordering::Relaxed);
    }
    if let Some(tx) = MOUSE_TX.get() {
      let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
      if msg == WM_MOUSEMOVE as usize {
        // Lock-free 80ms throttle on raw moves.
        let now = now_ms();
        let prev = LAST_MOVE_QUEUED_MS.load(Ordering::Relaxed);
        if now.saturating_sub(prev) >= 80
          && LAST_MOVE_QUEUED_MS
            .compare_exchange(prev, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
          let _ = tx.send((0, info.pt.x, info.pt.y));
        }
      } else if msg == WM_LBUTTONUP as usize {
        let _ = tx.send((1, info.pt.x, info.pt.y));
      }
    }
  }
  unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

#[cfg(windows)]
fn install_click_hook(app: AppHandle, surface: isize) -> Result<(), String> {
  use windows::Win32::UI::WindowsAndMessaging::{SetWindowsHookExW, WH_MOUSE_LL};
  use std::sync::atomic::Ordering;

  ensure_mouse_dispatcher();
  let (sender, receiver) = std::sync::mpsc::channel();
  let main_app = app.clone();
  main_app
    .run_on_main_thread(move || {
      let result = (|| -> Result<(), String> {
        if let Ok(mut app_slot) = CLICK_APP.lock() {
          *app_slot = Some(app);
        }
        let mut first_install = false;
        if let Ok(mut hooks) = CLICK_HOOKS.lock() {
          hooks.insert(surface);
          first_install = hooks.len() == 1 && HOOK_HANDLE.load(Ordering::Relaxed) == 0;
        }
        if first_install {
          let hook = unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(video_mouse_hook), None, 0) }
            .map_err(|e| format!("install_mouse_hook:{e}"))?;
          HOOK_HANDLE.store(hook.0 as isize, Ordering::Relaxed);
        }
        LAST_MOUSE_MS.store(now_ms(), Ordering::Relaxed);
        ensure_cursor_watcher();
        Ok(())
      })();
      let _ = sender.send(result);
    })
    .map_err(|e| format!("main_thread:{e}"))?;
  receiver.recv().map_err(|e| format!("hook_result:{e}"))?
}

#[cfg(windows)]
fn uninstall_click_hook(app: AppHandle, surface: isize) -> Result<(), String> {
  use std::ffi::c_void;
  use std::sync::atomic::Ordering;
  use windows::Win32::UI::WindowsAndMessaging::{HHOOK, UnhookWindowsHookEx};

  let (sender, receiver) = std::sync::mpsc::channel();
  app
    .run_on_main_thread(move || {
      let result = (|| -> Result<(), String> {
        let now_empty = match CLICK_HOOKS.lock() {
          Ok(mut hooks) => {
            hooks.remove(&surface);
            hooks.is_empty()
          }
          Err(_) => false
        };
        if let Ok(mut last) = LAST_CLICKS.lock() {
          last.remove(&surface);
        }
        // Only drop the process-wide hook once NO surface is left. A stale cleanup for a
        // recycled HWND can therefore never unhook another player's live hook.
        if now_empty {
          let raw = HOOK_HANDLE.swap(0, Ordering::Relaxed);
          if raw != 0 {
            unsafe { UnhookWindowsHookEx(HHOOK(raw as *mut c_void)) }
              .map_err(|e| format!("uninstall_mouse_hook:{e}"))?;
          }
          if let Ok(mut app_slot) = CLICK_APP.lock() {
            *app_slot = None;
          }
          if CURSOR_HIDDEN.swap(false, Ordering::Relaxed) {
            restore_cursor_shape();
          }
        }
        Ok(())
      })();
      let _ = sender.send(result);
    })
    .map_err(|e| format!("main_thread:{e}"))?;
  receiver.recv().map_err(|e| format!("hook_result:{e}"))?
}

#[cfg(windows)]
fn create_window(window: &WebviewWindow) -> Result<isize, String> {
  use raw_window_handle::{HasWindowHandle, RawWindowHandle};
  use std::ffi::c_void;
  use windows::core::w;
  use windows::Win32::Foundation::HWND;
  use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, SetWindowPos, HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    WINDOW_EX_STYLE, WINDOW_STYLE, WS_CHILD, WS_CLIPCHILDREN, WS_CLIPSIBLINGS, WS_VISIBLE
  };

  const SS_BLACKRECT: WINDOW_STYLE = WINDOW_STYLE(0x0000_0004);

  let handle = window
    .window_handle()
    .map_err(|e| format!("window_handle:{e}"))?;
  let parent = match handle.as_raw() {
    RawWindowHandle::Win32(raw) => HWND(raw.hwnd.get() as *mut c_void),
    _ => return Err("unsupported_window_platform".into()),
  };
  let hwnd = unsafe {
    CreateWindowExW(
      WINDOW_EX_STYLE(0),
      w!("STATIC"),
      None,
      WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN | WS_CLIPSIBLINGS | SS_BLACKRECT,
      0,
      0,
      1,
      1,
      Some(parent),
      None,
      None,
      None
    )
  }
  .map_err(|e| format!("create_window:{e}"))?;
  // The WebView is a sibling child window. Put the video host above it; transparent WebView
  // pixels then compose over mpv, while controls drawn outside the host remain clickable.
  unsafe {
    SetWindowPos(
      hwnd,
      Some(HWND_TOP),
      0,
      0,
      0,
      0,
      SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
    )
  }
  .map_err(|e| format!("raise_window:{e}"))?;
  Ok(hwnd.0 as isize)
}

#[cfg(windows)]
fn set_rect(hwnd: isize, x: i32, y: i32, width: i32, height: i32) -> Result<(), String> {
  use windows::Win32::Foundation::HWND;
  use windows::Win32::UI::WindowsAndMessaging::{
    SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER
  };

  unsafe {
    SetWindowPos(
      HWND(hwnd as *mut std::ffi::c_void),
      None,
      x,
      y,
      width.max(1),
      height.max(1),
      SWP_NOACTIVATE | SWP_NOZORDER
    )
  }
  .map_err(|e| format!("set_rect:{e}"))
}

/// DWM composites a child window above the whole webview, so a webview layer that has to
/// sit over the picture — a sidebar menu, a dialog — can only win by the surface stepping
/// out of the way. Hiding is the one move that works from any geometry; the caller brings
/// the window back once the layer closes, and the rect it had before still stands.
#[cfg(windows)]
fn set_visible(hwnd: isize, visible: bool) -> Result<(), String> {
  use windows::Win32::Foundation::HWND;
  use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE, SW_SHOW};

  unsafe {
    let _ = ShowWindow(
      HWND(hwnd as *mut std::ffi::c_void),
      if visible { SW_SHOW } else { SW_HIDE }
    );
  }
  Ok(())
}

#[cfg(windows)]
fn destroy_window(hwnd: isize) -> Result<(), String> {
  use windows::Win32::Foundation::HWND;
  use windows::Win32::UI::WindowsAndMessaging::DestroyWindow;

  unsafe { DestroyWindow(HWND(hwnd as *mut std::ffi::c_void)) }
    .map_err(|e| format!("destroy_window:{e}"))
}

#[tauri::command]
pub fn video_surface_create(window: WebviewWindow) -> Result<isize, String> {
  #[cfg(windows)]
  {
    create_window(&window)
  }
  #[cfg(not(windows))]
  {
    let _ = window;
    Err("video_surface_windows_only".into())
  }
}

#[tauri::command]
pub fn video_surface_set_rect(
  hwnd: isize,
  x: i32,
  y: i32,
  width: i32,
  height: i32
) -> Result<(), String> {
  #[cfg(windows)]
  {
    set_rect(hwnd, x, y, width, height)
  }
  #[cfg(not(windows))]
  {
    let _ = (hwnd, x, y, width, height);
    Err("video_surface_windows_only".into())
  }
}

#[tauri::command]
pub fn video_surface_set_visible(hwnd: isize, visible: bool) -> Result<(), String> {
  #[cfg(windows)]
  {
    set_visible(hwnd, visible)
  }
  #[cfg(not(windows))]
  {
    let _ = (hwnd, visible);
    Err("video_surface_windows_only".into())
  }
}

#[tauri::command]
pub fn video_surface_install_click(app: AppHandle, hwnd: isize) -> Result<(), String> {
  #[cfg(windows)]
  {
    install_click_hook(app, hwnd)
  }
  #[cfg(not(windows))]
  {
    let _ = (app, hwnd);
    Err("video_surface_windows_only".into())
  }
}

#[tauri::command]
pub fn video_surface_uninstall_click(app: AppHandle, hwnd: isize) -> Result<(), String> {
  #[cfg(windows)]
  {
    uninstall_click_hook(app, hwnd)
  }
  #[cfg(not(windows))]
  {
    let _ = hwnd;
    Err("video_surface_windows_only".into())
  }
}

#[tauri::command]
pub fn video_surface_destroy(hwnd: isize) -> Result<(), String> {
  #[cfg(windows)]
  {
    destroy_window(hwnd)
  }
  #[cfg(not(windows))]
  {
    let _ = hwnd;
    Err("video_surface_windows_only".into())
  }
}
