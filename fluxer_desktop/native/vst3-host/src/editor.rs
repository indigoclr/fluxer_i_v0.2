// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Native editor window. On Windows the plugin view attaches to an HWND we
// own; closing the window hides it (the view stays attached until the
// host closes the editor explicitly) so authorization popups and plugin
// state are never torn down by a stray close.

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    use std::sync::{mpsc, Once, OnceLock};

    type Hwnd = *mut c_void;
    type Hinstance = *mut c_void;
    type Hmenu = *mut c_void;
    type WndProc = unsafe extern "system" fn(Hwnd, u32, usize, isize) -> isize;

    #[repr(C)]
    struct WndClassExW {
        cb_size: u32,
        style: u32,
        wnd_proc: Option<WndProc>,
        cls_extra: i32,
        wnd_extra: i32,
        instance: Hinstance,
        icon: *mut c_void,
        cursor: *mut c_void,
        background: *mut c_void,
        menu_name: *const u16,
        class_name: *const u16,
        icon_sm: *mut c_void,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn RegisterClassExW(class: *const WndClassExW) -> u16;
        fn CreateWindowExW(
            ex_style: u32,
            class_name: *const u16,
            window_name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            parent: Hwnd,
            menu: Hmenu,
            instance: Hinstance,
            param: *mut c_void,
        ) -> Hwnd;
        fn DefWindowProcW(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn ShowWindow(hwnd: Hwnd, cmd: i32) -> i32;
        fn DestroyWindow(hwnd: Hwnd) -> i32;
        fn SetWindowPos(
            hwnd: Hwnd,
            insert_after: Hwnd,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
        fn AdjustWindowRect(rect: *mut Rect, style: u32, menu: i32) -> i32;
        fn LoadCursorW(instance: Hinstance, name: *const u16) -> *mut c_void;
        fn GetModuleHandleW(name: *const u16) -> Hinstance;
        fn SetForegroundWindow(hwnd: Hwnd) -> i32;
        fn GetMessageW(msg: *mut Msg, hwnd: Hwnd, min: u32, max: u32) -> i32;
        fn TranslateMessage(msg: *const Msg) -> i32;
        fn DispatchMessageW(msg: *const Msg) -> isize;
        fn PeekMessageW(msg: *mut Msg, hwnd: Hwnd, min: u32, max: u32, remove: u32) -> i32;
        fn PostThreadMessageW(thread_id: u32, msg: u32, wparam: usize, lparam: isize) -> i32;
        fn GetCurrentThreadId() -> u32;
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Msg {
        hwnd: Hwnd,
        message: u32,
        wparam: usize,
        lparam: isize,
        time: u32,
        pt: Point,
        private: u32,
    }

    // Dedicated editor UI thread: editor windows are created, shown,
    // resized and destroyed there and its message loop keeps them (and
    // plugin authorization popups parented to them) responsive even
    // when the host process has no other pumping loop, e.g. after the
    // host moves out of the Electron main process.
    const WM_FLUXER_EDITOR_COMMAND: u32 = 0x8000 + 1; // WM_APP + 1

    enum EditorCommand {
        Create {
            title: String,
            client_width: i32,
            client_height: i32,
            reply: mpsc::Sender<usize>,
        },
        Show {
            window: usize,
        },
        Destroy {
            window: usize,
        },
        Resize {
            window: usize,
            client_width: i32,
            client_height: i32,
        },
    }

    fn ui_thread_id() -> Option<u32> {
        static UI_THREAD: OnceLock<Option<u32>> = OnceLock::new();
        *UI_THREAD.get_or_init(|| {
            let (ready_tx, ready_rx) = mpsc::channel::<u32>();
            let spawned = std::thread::Builder::new()
                .name("fluxer-vst3-editor-ui".to_string())
                .spawn(move || {
                    // Force the message queue into existence before
                    // reporting readiness, so PostThreadMessage cannot
                    // race queue creation.
                    let mut msg = Msg::default();
                    unsafe { PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, 0) };
                    let _ = ready_tx.send(unsafe { GetCurrentThreadId() });
                    loop {
                        let got = unsafe {
                            GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0)
                        };
                        if got <= 0 {
                            break;
                        }
                        if msg.message == WM_FLUXER_EDITOR_COMMAND {
                            let command = unsafe {
                                Box::from_raw(msg.lparam as *mut EditorCommand)
                            };
                            run_editor_command(*command);
                            continue;
                        }
                        unsafe {
                            TranslateMessage(&msg);
                            DispatchMessageW(&msg);
                        }
                    }
                });
            match spawned {
                Ok(_) => ready_rx.recv().ok(),
                Err(_) => None,
            }
        })
    }

    fn post_command(command: EditorCommand) -> bool {
        let Some(thread_id) = ui_thread_id() else {
            return false;
        };
        let boxed = Box::into_raw(Box::new(command));
        let posted = unsafe {
            PostThreadMessageW(thread_id, WM_FLUXER_EDITOR_COMMAND, 0, boxed as isize)
        };
        if posted == 0 {
            drop(unsafe { Box::from_raw(boxed) });
            return false;
        }
        true
    }

    fn run_editor_command(command: EditorCommand) {
        match command {
            EditorCommand::Create {
                title,
                client_width,
                client_height,
                reply,
            } => {
                let window = create_editor_window_on_ui_thread(&title, client_width, client_height);
                let _ = reply.send(window);
            }
            EditorCommand::Show { window } => show_editor_window_on_ui_thread(window),
            EditorCommand::Destroy { window } => {
                if window != 0 {
                    unsafe { DestroyWindow(window as Hwnd) };
                }
            }
            EditorCommand::Resize {
                window,
                client_width,
                client_height,
            } => resize_host_window_on_ui_thread(window, client_width, client_height),
        }
    }

    const WS_OVERLAPPEDWINDOW: u32 = 0x00CF0000;
    const WS_VISIBLE: u32 = 0x10000000;
    const CW_USEDEFAULT: i32 = -2147483648;
    const SW_SHOW: i32 = 5;
    const SW_HIDE: i32 = 0;
    const WM_CLOSE: u32 = 0x0010;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const IDC_ARROW: usize = 32512;

    static REGISTER: Once = Once::new();
    static CLASS_NAME: &[u16] = &[
        'F' as u16, 'l' as u16, 'u' as u16, 'x' as u16, 'e' as u16, 'r' as u16, 'V' as u16,
        's' as u16, 't' as u16, '3' as u16, 'E' as u16, 'd' as u16, 'i' as u16, 't' as u16,
        'o' as u16, 'r' as u16, 0,
    ];

    unsafe extern "system" fn wnd_proc(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> isize {
        if msg == WM_CLOSE {
            // Hide instead of destroy: the plugin view remains attached
            // and reopening shows the same editor. Explicit close from
            // the mixer popup performs removed() + destroy.
            unsafe { ShowWindow(hwnd, SW_HIDE) };
            return 0;
        }
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }

    fn ensure_class() {
        REGISTER.call_once(|| unsafe {
            let class = WndClassExW {
                cb_size: std::mem::size_of::<WndClassExW>() as u32,
                style: 0,
                wnd_proc: Some(wnd_proc),
                cls_extra: 0,
                wnd_extra: 0,
                instance: GetModuleHandleW(std::ptr::null()),
                icon: std::ptr::null_mut(),
                cursor: LoadCursorW(std::ptr::null_mut(), IDC_ARROW as *const u16),
                background: std::ptr::null_mut(),
                menu_name: std::ptr::null(),
                class_name: CLASS_NAME.as_ptr(),
                icon_sm: std::ptr::null_mut(),
            };
            RegisterClassExW(&class);
        });
    }

    fn frame_size(client_width: i32, client_height: i32) -> (i32, i32) {
        let mut rect = Rect {
            left: 0,
            top: 0,
            right: client_width.max(50),
            bottom: client_height.max(50),
        };
        unsafe { AdjustWindowRect(&mut rect, WS_OVERLAPPEDWINDOW, 0) };
        (rect.right - rect.left, rect.bottom - rect.top)
    }

    fn create_editor_window_on_ui_thread(title: &str, client_width: i32, client_height: i32) -> usize {
        ensure_class();
        let (width, height) = frame_size(client_width, client_height);
        let mut title_w: Vec<u16> = title.encode_utf16().collect();
        title_w.push(0);
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                CLASS_NAME.as_ptr(),
                title_w.as_ptr(),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                CW_USEDEFAULT,
                CW_USEDEFAULT,
                width,
                height,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                GetModuleHandleW(std::ptr::null()),
                std::ptr::null_mut(),
            )
        };
        hwnd as usize
    }

    fn show_editor_window_on_ui_thread(window: usize) {
        if window != 0 {
            unsafe {
                ShowWindow(window as Hwnd, SW_SHOW);
                SetForegroundWindow(window as Hwnd);
            }
        }
    }

    fn resize_host_window_on_ui_thread(window: usize, client_width: i32, client_height: i32) {
        if window == 0 {
            return;
        }
        let (width, height) = frame_size(client_width, client_height);
        unsafe {
            SetWindowPos(
                window as Hwnd,
                std::ptr::null_mut(),
                0,
                0,
                width,
                height,
                SWP_NOMOVE | SWP_NOZORDER,
            )
        };
    }

    pub fn create_editor_window(title: &str, client_width: i32, client_height: i32) -> usize {
        let (reply_tx, reply_rx) = mpsc::channel::<usize>();
        let command = EditorCommand::Create {
            title: title.to_string(),
            client_width,
            client_height,
            reply: reply_tx,
        };
        if !post_command(command) {
            return 0;
        }
        // Synchronous HWND hand-back: the caller attaches the plugin
        // view to this handle immediately.
        reply_rx.recv().unwrap_or(0)
    }

    pub fn show_editor_window(window: usize) {
        if window != 0 {
            post_command(EditorCommand::Show { window });
        }
    }

    pub fn destroy_editor_window(window: usize) {
        if window != 0 {
            post_command(EditorCommand::Destroy { window });
        }
    }

    pub fn resize_host_window(window: usize, client_width: i32, client_height: i32) {
        if window != 0 {
            post_command(EditorCommand::Resize {
                window,
                client_width,
                client_height,
            });
        }
    }
}

#[cfg(windows)]
pub use win::{create_editor_window, destroy_editor_window, resize_host_window, show_editor_window};

#[cfg(not(windows))]
pub fn create_editor_window(_title: &str, _width: i32, _height: i32) -> usize {
    0
}
#[cfg(not(windows))]
pub fn show_editor_window(_window: usize) {}
#[cfg(not(windows))]
pub fn destroy_editor_window(_window: usize) {}
#[cfg(not(windows))]
pub fn resize_host_window(_window: usize, _width: i32, _height: i32) {}

pub fn platform_view_type() -> &'static str {
    if cfg!(windows) {
        "HWND"
    } else if cfg!(target_os = "macos") {
        "NSView"
    } else {
        "X11EmbedWindowID"
    }
}
