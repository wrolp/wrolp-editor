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
#[cfg(windows)]
static CLICK_HOOKS: std::sync::LazyLock<
  std::sync::Mutex<std::collections::HashMap<isize, isize>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));
#[cfg(windows)]
static LAST_CLICKS: std::sync::LazyLock<
  std::sync::Mutex<
    std::collections::HashMap<isize, (std::time::Instant, i32, i32)>,
  >,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));
#[cfg(windows)]
static LAST_MOVE_EMIT: std::sync::LazyLock<
  std::sync::Mutex<std::time::Instant>,
> = std::sync::LazyLock::new(|| {
  std::sync::Mutex::new(
    std::time::Instant::now() - std::time::Duration::from_millis(200),
  )
});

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
    for &surface in hooks.keys() {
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

#[cfg(windows)]
unsafe extern "system" fn video_mouse_hook(
  code: i32,
  wparam: windows::Win32::Foundation::WPARAM,
  lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
  use std::ffi::c_void;
  use windows::Win32::Foundation::{HWND, POINT, RECT};
  use windows::Win32::Graphics::Gdi::ScreenToClient;
  use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetClientRect, GetSystemMetrics, MSLLHOOKSTRUCT,
    SM_CXDOUBLECLK, SM_CYDOUBLECLK, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE
  };

  if code >= 0
    && (wparam.0 == WM_MOUSEMOVE as usize
      || wparam.0 == WM_LBUTTONDOWN as usize
      || wparam.0 == WM_LBUTTONUP as usize)
  {
    LAST_MOUSE_MS.store(now_ms(), std::sync::atomic::Ordering::Relaxed);
  }

  // The native surface swallows mouse moves over the video; forward a throttled position so
  // moving over the picture wakes the controls and resting in the bottom band holds them up.
  if code >= 0 && wparam.0 == WM_MOUSEMOVE as usize {
    let now = std::time::Instant::now();
    let mut emit_move = false;
    if let Ok(mut last) = LAST_MOVE_EMIT.lock() {
      if now.duration_since(*last).as_millis() >= 80 {
        *last = now;
        emit_move = true;
      }
    }
    if emit_move {
      let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
      let point = POINT {
        x: info.pt.x,
        y: info.pt.y
      };
      if let Some(surface) = surface_at_point(point) {
        let hwnd = HWND(surface as *mut c_void);
        let mut client = point;
        let _ = unsafe { ScreenToClient(hwnd, &mut client) };
        let mut rect = RECT::default();
        let _ = unsafe { GetClientRect(hwnd, &mut rect) };
        if let Ok(app) = CLICK_APP.lock() {
          if let Some(app) = app.as_ref() {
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
          }
        }
      }
    }
  }

  if code >= 0 && wparam.0 == WM_LBUTTONUP as usize {
    let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
    let point = POINT {
      x: info.pt.x,
      y: info.pt.y
    };
    if let Some(surface) = surface_at_point(point) {
      // Low-level hooks see two button-ups rather than WM_LBUTTONDBLCLK; pair them here by
      // the system's double-click time and tolerance. The two clicks still report through
      // `video-surface-click` and cancel each other out, so double-click only toggles fullscreen.
      let now = std::time::Instant::now();
      // Windows' default double-click time; custom values only ever tighten or relax it slightly.
      const DOUBLE_CLICK_MS: u128 = 500;
      let tol_x = unsafe { GetSystemMetrics(SM_CXDOUBLECLK) }.max(4) / 2;
      let tol_y = unsafe { GetSystemMetrics(SM_CYDOUBLECLK) }.max(4) / 2;
      let mut is_double = false;
      if let Ok(mut last) = LAST_CLICKS.lock() {
        if let Some(&(when, x, y)) = last.get(&surface) {
          if now.duration_since(when).as_millis() <= DOUBLE_CLICK_MS
            && (point.x - x).abs() <= tol_x
            && (point.y - y).abs() <= tol_y
          {
            last.remove(&surface);
            is_double = true;
          }
        }
        if !is_double {
          last.insert(surface, (now, point.x, point.y));
        }
      }
      if let Ok(app) = CLICK_APP.lock() {
        if let Some(app) = app.as_ref() {
          let _ = app.emit(
            "video-surface-click",
            serde_json::json!({ "hwnd": surface })
          );
          if is_double {
            let _ = app.emit(
              "video-surface-dblclick",
              serde_json::json!({ "hwnd": surface })
            );
          }
        }
      }
    }
  }
  CallNextHookEx(None, code, wparam, lparam)
}

#[cfg(windows)]
fn install_click_hook(app: AppHandle, surface: isize) -> Result<(), String> {
  use windows::Win32::UI::WindowsAndMessaging::{SetWindowsHookExW, WH_MOUSE_LL};

  let (sender, receiver) = std::sync::mpsc::channel();
  let main_app = app.clone();
  main_app
    .run_on_main_thread(move || {
      let result = (|| -> Result<(), String> {
        if let Ok(mut app_slot) = CLICK_APP.lock() {
          *app_slot = Some(app);
        }
        if let Ok(mut hooks) = CLICK_HOOKS.lock() {
          if !hooks.contains_key(&surface) {
            let hook =
              unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(video_mouse_hook), None, 0) }
                .map_err(|e| format!("install_mouse_hook:{e}"))?;
            hooks.insert(surface, hook.0 as isize);
          }
          LAST_MOUSE_MS.store(now_ms(), std::sync::atomic::Ordering::Relaxed);
          ensure_cursor_watcher();
        }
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
  use windows::Win32::UI::WindowsAndMessaging::{HHOOK, UnhookWindowsHookEx};

  let (sender, receiver) = std::sync::mpsc::channel();
  app
    .run_on_main_thread(move || {
      let result = (|| -> Result<(), String> {
        if let Ok(mut hooks) = CLICK_HOOKS.lock() {
          if let Some(hook) = hooks.remove(&surface) {
            unsafe { UnhookWindowsHookEx(HHOOK(hook as *mut c_void)) }
              .map_err(|e| format!("uninstall_mouse_hook:{e}"))?;
          }
        }
        if let Ok(mut last) = LAST_CLICKS.lock() {
          last.remove(&surface);
        }
        if CLICK_HOOKS.lock().map(|h| h.is_empty()).unwrap_or(false) {
          if let Ok(mut app_slot) = CLICK_APP.lock() {
            *app_slot = None;
          }
          if CURSOR_HIDDEN.swap(false, std::sync::atomic::Ordering::Relaxed) {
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
