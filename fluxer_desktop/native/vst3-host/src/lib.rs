// SPDX-License-Identifier: AGPL-3.0-or-later
//
// VST3 host: enumerate Audio Module Classes (WaveShell shells expose each
// inner plugin as its own class once the host context is set), instantiate
// strictly by class ID, run the real initialize -> bus arrangement ->
// setupProcessing -> setActive -> process lifecycle, report latency, and
// attach the plugin editor to a native window. Failures are reported as
// errors; audio is never silently faked.

mod editor;
mod vst3;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CString};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use vst3::*;

// ---- module loading -------------------------------------------------------

struct LoadedModule {
    handle: usize,
}

#[cfg(windows)]
mod loader {
    use std::ffi::{c_char, c_void};
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LoadLibraryExW(name: *const u16, file: *mut c_void, flags: u32) -> *mut c_void;
        fn GetProcAddress(module: *mut c_void, name: *const c_char) -> *mut c_void;
        fn FreeLibrary(module: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }
    // Dependency DLLs beside the plugin (WaveShell helpers etc.) must be
    // found: search the DLL's own directory plus default directories.
    const LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR: u32 = 0x0000_0100;
    const LOAD_LIBRARY_SEARCH_DEFAULT_DIRS: u32 = 0x0000_1000;
    pub fn load(path: &std::path::Path) -> Result<usize, String> {
        let mut wide: Vec<u16> = path.to_string_lossy().encode_utf16().collect();
        wide.push(0);
        let handle = unsafe {
            LoadLibraryExW(
                wide.as_ptr(),
                std::ptr::null_mut(),
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
            )
        };
        if handle.is_null() {
            let code = unsafe { GetLastError() };
            let os = std::io::Error::from_raw_os_error(code as i32);
            Err(format!(
                "stage=load win32Error={code} ({os}) path={} guidance=依存DLL・配置を確認してください（認可とは判定していません）",
                path.display()
            ))
        } else {
            Ok(handle as usize)
        }
    }
    pub fn symbol(handle: usize, name: &str) -> *mut c_void {
        let cname = std::ffi::CString::new(name).unwrap();
        unsafe { GetProcAddress(handle as *mut c_void, cname.as_ptr()) }
    }
    pub fn unload(handle: usize) {
        unsafe { FreeLibrary(handle as *mut c_void) };
    }
}

#[cfg(not(windows))]
mod loader {
    use std::ffi::{c_char, c_void};
    unsafe extern "C" {
        fn dlopen(name: *const c_char, flags: i32) -> *mut c_void;
        fn dlsym(handle: *mut c_void, name: *const c_char) -> *mut c_void;
        fn dlclose(handle: *mut c_void) -> i32;
    }
    const RTLD_NOW: i32 = 2;
    const RTLD_LOCAL: i32 = 0;
    pub fn load(path: &std::path::Path) -> Result<usize, String> {
        let cpath = std::ffi::CString::new(path.to_string_lossy().as_bytes())
            .map_err(|_| "stage=load pathにNULが含まれます".to_string())?;
        let handle = unsafe { dlopen(cpath.as_ptr(), RTLD_NOW | RTLD_LOCAL) };
        if handle.is_null() {
            Err(format!(
                "stage=load last_os_error={:?} path={}",
                std::io::Error::last_os_error(),
                path.display()
            ))
        } else {
            Ok(handle as usize)
        }
    }
    pub fn symbol(handle: usize, name: &str) -> *mut c_void {
        let cname = std::ffi::CString::new(name).unwrap();
        unsafe { dlsym(handle as *mut c_void, cname.as_ptr()) }
    }
    pub fn unload(handle: usize) {
        unsafe { dlclose(handle as *mut c_void) };
    }
}

/// A .vst3 path may be the binary itself or a bundle directory:
/// Contents/x86_64-win/<name>.vst3, Contents/MacOS/<name>,
/// Contents/x86_64-linux/<name>.so.
fn resolve_module_binary(path: &Path) -> PathBuf {
    if path.is_file() {
        return path.to_path_buf();
    }
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let candidates = [
        path.join("Contents").join("x86_64-win").join(format!("{stem}.vst3")),
        path.join("Contents").join("arm64-win").join(format!("{stem}.vst3")),
        path.join("Contents").join("MacOS").join(&stem),
        path.join("Contents").join("x86_64-linux").join(format!("{stem}.so")),
        path.join("Contents").join("aarch64-linux").join(format!("{stem}.so")),
    ];
    for candidate in candidates {
        if candidate.is_file() {
            return candidate;
        }
    }
    path.to_path_buf()
}

struct Factory {
    module: LoadedModule,
    factory: ComPtr,
    host: *mut HostApplication,
}

// Factories are shared through FACTORY_CACHE and only ever entered under
// FACTORY_CALL_LOCK (enumerate / instantiate), so concurrent access to
// the plugin factory and host context is serialized by construction.
unsafe impl Send for Factory {}
unsafe impl Sync for Factory {}

// Loaded plugin modules stay loaded for the process lifetime, keyed by
// resolved binary path. The old cycle -- scan enumerates a shell, drops
// the factory (ExitDll + FreeLibrary), instantiate reloads it, every
// slot dispose unloads it again -- drops the licence session inside
// shells such as WaveShell/iLok: the plugin then loads but reports
// unauthorized even though the licence is valid. DAW hosts keep plugin
// modules loaded for exactly this reason; the cache holds the only
// strong reference and Factory::drop (ExitDll/unload) runs at process
// exit at the earliest.
static FACTORY_CACHE: OnceLock<Mutex<HashMap<String, Arc<Factory>>>> = OnceLock::new();
static FACTORY_CALL_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn factory_call_lock() -> std::sync::MutexGuard<'static, ()> {
    FACTORY_CALL_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap()
}

fn open_factory_cached(module_path: &str) -> std::result::Result<Arc<Factory>, String> {
    let key = resolve_module_binary(Path::new(module_path))
        .to_string_lossy()
        .into_owned();
    let cache = FACTORY_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(factory) = cache.lock().unwrap().get(&key) {
        return Ok(Arc::clone(factory));
    }
    let factory = Arc::new(open_factory(module_path)?);
    cache
        .lock()
        .unwrap()
        .insert(key, Arc::clone(&factory));
    Ok(factory)
}

impl Drop for Factory {
    fn drop(&mut self) {
        // Release factory before unloading the module; host context last.
        self.factory = ComPtr::null();
        if cfg!(windows) {
            let exit = loader::symbol(self.module.handle, "ExitDll");
            if !exit.is_null() {
                let exit_dll: unsafe extern "system" fn() -> bool =
                    unsafe { std::mem::transmute(exit) };
                unsafe { exit_dll() };
            }
        } else {
            let exit = loader::symbol(self.module.handle, "ModuleExit");
            if !exit.is_null() {
                let module_exit: unsafe extern "C" fn() -> bool =
                    unsafe { std::mem::transmute(exit) };
                unsafe { module_exit() };
            }
        }
        loader::unload(self.module.handle);
        if !self.host.is_null() {
            unsafe { release(self.host as *mut c_void) };
        }
    }
}

fn open_factory(module_path: &str) -> std::result::Result<Factory, String> {
    let binary = resolve_module_binary(Path::new(module_path));
    let handle = loader::load(&binary)
        .map_err(|detail| format!("VST3モジュールを読み込めません: {detail}"))?;
    if cfg!(windows) {
        let init = loader::symbol(handle, "InitDll");
        if !init.is_null() {
            let init_dll: unsafe extern "system" fn() -> bool =
                unsafe { std::mem::transmute(init) };
            if !unsafe { init_dll() } {
                loader::unload(handle);
                return Err("VST3モジュールの初期化に失敗しました (InitDll)".into());
            }
        }
    } else {
        let entry = loader::symbol(handle, "ModuleEntry");
        if !entry.is_null() {
            let module_entry: unsafe extern "C" fn(*mut c_void) -> bool =
                unsafe { std::mem::transmute(entry) };
            if !unsafe { module_entry(std::ptr::null_mut()) } {
                loader::unload(handle);
                return Err("VST3モジュールの初期化に失敗しました (ModuleEntry)".into());
            }
        }
    }
    let get_factory = loader::symbol(handle, "GetPluginFactory");
    if get_factory.is_null() {
        loader::unload(handle);
        return Err("GetPluginFactoryが見つかりません（VST3モジュールではありません）".into());
    }
    let get_plugin_factory: unsafe extern "system" fn() -> *mut c_void =
        unsafe { std::mem::transmute(get_factory) };
    let factory_ptr = unsafe { get_plugin_factory() };
    if factory_ptr.is_null() {
        loader::unload(handle);
        return Err("プラグインファクトリを取得できません".into());
    }
    let factory = ComPtr(factory_ptr);
    let host = new_host_application();
    // WaveShell: the host context must be set BEFORE enumerating or
    // resolving classes; edit-controller classes appear afterwards and
    // indices shift, so classes are only ever resolved by class ID.
    // setHostContext is an IPluginFactory3 slot: read it from the
    // Factory3 interface pointer's own vtable (never past the end of
    // the IPluginFactory vtable), check the result, and release the
    // queried reference so the factory can actually be destroyed
    // before ExitDll/FreeLibrary. Leaking that reference kept the
    // shell factory alive across unload/reload, after which rescans
    // could enumerate zero classes and licensed plugins were reported
    // as unauthorized.
    let factory3 = unsafe { factory.query(&IID_PLUGIN_FACTORY3) };
    if !factory3.is_null() {
        let vtable = unsafe { *(factory3.0 as *const *const PluginFactory3Vtable) };
        // Non-fatal on refusal (add44): until the TUID byte-order fix
        // this query never succeeded on Windows, so setHostContext was
        // dead code there. A plugin that declines the host context
        // (kNotImplemented / kResultFalse) must still enumerate and
        // instantiate; shells that need the context (WaveShell) accept
        // it, and if they do not, enumeration/instantiate staging
        // reports the real outcome instead of a load-time hard fail.
        let _result = unsafe { ((*vtable).set_host_context)(factory3.0, host as *mut c_void) };
        drop(factory3);
    }
    Ok(Factory {
        module: LoadedModule { handle },
        factory,
        host,
    })
}

#[napi(object)]
pub struct Vst3ClassInfo {
    pub name: String,
    #[napi(js_name = "classId")]
    pub class_id: String,
    pub category: String,
    #[napi(js_name = "subCategories")]
    pub sub_categories: String,
    pub vendor: String,
    pub version: String,
}

fn enumerate(factory: &Factory) -> Vec<Vst3ClassInfo> {
    // getClassInfo2 is an IPluginFactory2 slot: call it through the
    // Factory2 pointer's own vtable with that pointer as `this`, and
    // release the queried reference when done (see open_factory).
    let factory2 = unsafe { factory.factory.query(&IID_PLUGIN_FACTORY2) };
    let (count, vtable2) = if !factory2.is_null() {
        let vtable2 = unsafe { *(factory2.0 as *const *const PluginFactory2Vtable) };
        let count = unsafe { ((*vtable2).base.count_classes)(factory2.0) };
        (count, Some(vtable2))
    } else {
        let vtable = unsafe { *(factory.factory.0 as *const *const PluginFactoryVtable) };
        let count = unsafe { ((*vtable).count_classes)(factory.factory.0) };
        (count, None)
    };
    let vtable = unsafe { *(factory.factory.0 as *const *const PluginFactoryVtable) };
    let mut classes = Vec::new();
    for index in 0..count {
        if let Some(vtable2) = vtable2 {
            let mut info = PClassInfo2 {
                cid: [0; 16],
                cardinality: 0,
                category: [0; 32],
                name: [0; 64],
                class_flags: 0,
                sub_categories: [0; 128],
                vendor: [0; 64],
                version: [0; 64],
                sdk_version: [0; 64],
            };
            let result =
                unsafe { ((*vtable2).get_class_info2)(factory2.0, index, &mut info) };
            if result != K_RESULT_OK {
                continue;
            }
            let category = cstr_field(&info.category);
            if category != "Audio Module Class" {
                continue;
            }
            classes.push(Vst3ClassInfo {
                name: cstr_field(&info.name),
                class_id: tuid_to_hex(&info.cid),
                category,
                sub_categories: cstr_field(&info.sub_categories),
                vendor: cstr_field(&info.vendor),
                version: cstr_field(&info.version),
            });
        } else {
            let mut info = PClassInfo {
                cid: [0; 16],
                cardinality: 0,
                category: [0; 32],
                name: [0; 64],
            };
            let result = unsafe { ((*vtable).get_class_info)(factory.factory.0, index, &mut info) };
            if result != K_RESULT_OK {
                continue;
            }
            let category = cstr_field(&info.category);
            if category != "Audio Module Class" {
                continue;
            }
            classes.push(Vst3ClassInfo {
                name: cstr_field(&info.name),
                class_id: tuid_to_hex(&info.cid),
                category,
                sub_categories: String::new(),
                vendor: String::new(),
                version: String::new(),
            });
        }
    }
    drop(factory2);
    classes
}

#[napi(js_name = "enumerateClasses")]
pub fn enumerate_classes(module_path: String) -> Result<Vec<Vst3ClassInfo>> {
    let _guard = factory_call_lock();
    // Cached: scanning must not unload the shell afterwards, or the
    // licence session established at load is lost before instantiate.
    let factory = open_factory_cached(&module_path).map_err(|e| Error::from_reason(e))?;
    Ok(enumerate(&factory))
}

// ---- instances ------------------------------------------------------------

struct Instance {
    // Shared cached factory: disposing an instance never unloads the
    // module or drops the shell licence session.
    factory: Arc<Factory>,
    component: ComPtr,
    processor: ComPtr,
    controller: ComPtr,
    controller_separate: bool,
    component_cp: ComPtr,
    controller_cp: ComPtr,
    handler: *mut ComponentHandler,
    frame: *mut PlugFrame,
    edits: Arc<Mutex<Vec<ParamEdit>>>,
    restart_flags: Arc<Mutex<i32>>,
    name: String,
    class_id: String,
    latency_samples: u32,
    input_channels: i32,
    output_channels: i32,
    input_buses: Vec<i32>,
    output_buses: Vec<i32>,
    sample_rate: f64,
    max_block: i32,
    editor_view: ComPtr,
    editor_window: usize,
    active: bool,
}

unsafe impl Send for Instance {}

fn registry() -> &'static Mutex<HashMap<u32, Instance>> {
    static REGISTRY: OnceLock<Mutex<HashMap<u32, Instance>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_id() -> u32 {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
}

#[napi(object)]
pub struct InstantiateArgs {
    #[napi(js_name = "modulePath")]
    pub module_path: String,
    #[napi(js_name = "classId")]
    pub class_id: String,
    pub channels: i32,
    #[napi(js_name = "sampleRate")]
    pub sample_rate: f64,
    #[napi(js_name = "maxBlockSize")]
    pub max_block_size: i32,
    // Either<String, Null>, not Option<String>: napi-rs converts a
    // present JS null through String and fails ("Failed to convert
    // JavaScript value `Null` into rust type `String`"), so every
    // insert without saved state died before plugin code ran and
    // surfaced as a host connection error (io build35). Missing,
    // undefined and null all mean "no saved state" here.
    #[napi(js_name = "componentState", ts_type = "string | null")]
    pub component_state: Option<Either<String, Null>>,
    #[napi(js_name = "controllerState", ts_type = "string | null")]
    pub controller_state: Option<Either<String, Null>>,
}

#[napi(object)]
pub struct Vst3InstanceInfo {
    #[napi(js_name = "instanceId")]
    pub instance_id: u32,
    pub name: String,
    #[napi(js_name = "classId")]
    pub class_id: String,
    #[napi(js_name = "latencySamples")]
    pub latency_samples: u32,
    #[napi(js_name = "inputChannels")]
    pub input_channels: i32,
    #[napi(js_name = "outputChannels")]
    pub output_channels: i32,
    #[napi(js_name = "hasEditor")]
    pub has_editor: bool,
}

fn base64_decode(text: &str) -> Vec<u8> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut values = [255u8; 256];
    for (i, b) in TABLE.iter().enumerate() {
        values[*b as usize] = i as u8;
    }
    let mut out = Vec::new();
    let mut acc = 0u32;
    let mut bits = 0;
    for byte in text.bytes() {
        if byte == b'=' {
            break;
        }
        let value = values[byte as usize];
        if value == 255 {
            continue;
        }
        acc = (acc << 6) | value as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}

fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { TABLE[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[n as usize & 63] as char } else { '=' });
    }
    out
}

unsafe fn component_vtable(component: &ComPtr) -> *const ComponentIface {
    unsafe { *(component.0 as *const *const ComponentIface) }
}
unsafe fn processor_vtable(processor: &ComPtr) -> *const AudioProcessorIface {
    unsafe { *(processor.0 as *const *const AudioProcessorIface) }
}
unsafe fn controller_vtable(controller: &ComPtr) -> *const EditControllerIface {
    unsafe { *(controller.0 as *const *const EditControllerIface) }
}

fn bus_channel_counts(component: &ComPtr, direction: i32) -> Vec<i32> {
    let vtable = unsafe { component_vtable(component) };
    let count = unsafe { ((*vtable).get_bus_count)(component.0, K_AUDIO, direction) };
    let mut buses = Vec::new();
    for index in 0..count {
        let mut info = BusInfo {
            media_type: 0,
            direction: 0,
            channel_count: 0,
            name: [0; 128],
            bus_type: 0,
            flags: 0,
        };
        let result =
            unsafe { ((*vtable).get_bus_info)(component.0, K_AUDIO, direction, index, &mut info) };
        buses.push(if result == K_RESULT_OK { info.channel_count } else { 0 });
    }
    buses
}

/// createInstance with kNoInterface fallbacks: some factories refuse to
/// create directly as the requested interface but vend FUnknown (or, for
/// components, IAudioProcessor) and answer queryInterface afterwards.
/// On total failure the original result code is returned for staging.
unsafe fn create_instance_with_fallback(
    factory: *mut c_void,
    factory_vtable: *const PluginFactoryVtable,
    cid: &Tuid,
    iid: &Tuid,
    extra_fallback_iid: Option<&Tuid>,
) -> std::result::Result<ComPtr, Tresult> {
    let mut ptr: *mut c_void = std::ptr::null_mut();
    let result = unsafe { ((*factory_vtable).create_instance)(factory, cid, iid, &mut ptr) };
    if result == K_RESULT_OK && !ptr.is_null() {
        return Ok(ComPtr(ptr));
    }
    if !ptr.is_null() {
        unsafe { release(ptr) };
    }
    if result != K_NO_INTERFACE {
        return Err(result);
    }
    let mut fallbacks: Vec<&Tuid> = vec![&IID_FUNKNOWN];
    if let Some(extra) = extra_fallback_iid {
        fallbacks.push(extra);
    }
    for fallback_iid in fallbacks {
        let mut fallback_ptr: *mut c_void = std::ptr::null_mut();
        let created = unsafe {
            ((*factory_vtable).create_instance)(factory, cid, fallback_iid, &mut fallback_ptr)
        };
        if created == K_RESULT_OK && !fallback_ptr.is_null() {
            let base = ComPtr(fallback_ptr);
            let queried = unsafe { base.query(iid) };
            if !queried.is_null() {
                return Ok(queried);
            }
        } else if !fallback_ptr.is_null() {
            unsafe { release(fallback_ptr) };
        }
    }
    Err(result)
}

/// initialize(host) with a null-context retry on kNoInterface: a plugin
/// that queries an unimplemented host interface during initialize and
/// propagates kNoInterface often initializes fine with no context.
/// terminate() runs between attempts; the original code is reported.
unsafe fn initialize_with_fallback(
    initialize: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    terminate: unsafe extern "system" fn(*mut c_void) -> Tresult,
    this: *mut c_void,
    host: *mut c_void,
) -> Tresult {
    let result = unsafe { initialize(this, host) };
    if result == K_RESULT_OK {
        return result;
    }
    if result != K_NO_INTERFACE {
        return result;
    }
    unsafe { terminate(this) };
    let retry = unsafe { initialize(this, std::ptr::null_mut()) };
    if retry == K_RESULT_OK {
        K_RESULT_OK
    } else {
        unsafe { terminate(this) };
        result
    }
}

#[napi(js_name = "instantiate")]
pub fn instantiate(args: InstantiateArgs) -> Result<Vst3InstanceInfo> {
    // Serialize factory entry: licence engines inside shells are not
    // safe to enter concurrently from scan and instantiate.
    let _guard = factory_call_lock();
    let cid = hex_to_tuid(&args.class_id)
        .ok_or_else(|| Error::from_reason("クラスIDが不正です".to_string()))?;
    let factory = open_factory_cached(&args.module_path).map_err(|e| Error::from_reason(e))?;
    // Resolve by class ID against a fresh enumeration (never a cached
    // index): WaveShell indices shift after setHostContext.
    let classes = enumerate(&factory);
    let enumerated = classes.len();
    let class = classes
        .iter()
        .find(|c| c.class_id.eq_ignore_ascii_case(&args.class_id))
        .ok_or_else(|| {
            // Neutral staging, never an authorization verdict: zero /
            // mismatched classes also happen when the shell was scanned
            // under a different bundle version or the saved class ID is
            // stale. The renderer phrases licence checks as a possibility.
            Error::from_reason(format!(
                "stage=classNotFound クラスIDに一致するプラグインがありません（列挙 {enumerated} クラス、要求 {}）",
                args.class_id.to_uppercase()
            ))
        })?;
    let name = class.name.clone();
    let factory_vtable = unsafe { *(factory.factory.0 as *const *const PluginFactoryVtable) };
    let component = unsafe {
        create_instance_with_fallback(
            factory.factory.0,
            factory_vtable,
            &cid,
            &IID_COMPONENT,
            Some(&IID_AUDIO_PROCESSOR),
        )
    }
    .map_err(|result| {
        Error::from_reason(format!(
            "stage=createInstance プラグインを起動できません（結果 {}）",
            tresult_decode(result)
        ))
    })?;
    let comp_vt = unsafe { component_vtable(&component) };
    // Documented order: createInstance -> setIoMode -> initialize.
    // kAdvanced (1) is the DAW mode; without it some shells initialize
    // in a restricted mode where licence/editor behaviour differs.
    // A refusal is not fatal by itself: initialize decides.
    unsafe { ((*comp_vt).set_io_mode)(component.0, 1) };
    let result = unsafe {
        initialize_with_fallback(
            (*comp_vt).initialize,
            (*comp_vt).terminate,
            component.0,
            factory.host as *mut c_void,
        )
    };
    if result != K_RESULT_OK {
        // Cleanup: initialize_with_fallback already terminated after a
        // failed null-context retry; for other codes terminate here so
        // no half-initialized component (or its licence session) leaks.
        if result != K_NO_INTERFACE {
            unsafe { ((*comp_vt).terminate)(component.0) };
        }
        drop(component);
        return Err(Error::from_reason(format!(
            "stage=initialize プラグイン初期化に失敗しました（結果 {}）",
            tresult_decode(result)
        )));
    }
    let processor = unsafe { component.query(&IID_AUDIO_PROCESSOR) };
    if processor.is_null() {
        unsafe { ((*comp_vt).terminate)(component.0) };
        return Err(Error::from_reason(
            "stage=processor IAudioProcessorを取得できません".to_string(),
        ));
    }
    // Edit controller: combined (same object) or separated (own class).
    let mut controller = unsafe { component.query(&IID_EDIT_CONTROLLER) };
    let mut controller_separate = false;
    if controller.is_null() {
        let mut controller_cid: Tuid = [0; 16];
        let result =
            unsafe { ((*comp_vt).get_controller_class_id)(component.0, &mut controller_cid) };
        if result == K_RESULT_OK {
            let created = unsafe {
                create_instance_with_fallback(
                    factory.factory.0,
                    factory_vtable,
                    &controller_cid,
                    &IID_EDIT_CONTROLLER,
                    None,
                )
            };
            if let Ok(created_controller) = created {
                controller = created_controller;
                controller_separate = true;
                let ctrl_vt = unsafe { controller_vtable(&controller) };
                let initialized = unsafe {
                    initialize_with_fallback(
                        (*ctrl_vt).initialize,
                        (*ctrl_vt).terminate,
                        controller.0,
                        factory.host as *mut c_void,
                    )
                };
                if initialized != K_RESULT_OK {
                    // A controller that failed to initialize must not be
                    // presented as a working editor (hasEditor) or receive
                    // state; audio processing continues without it.
                    controller = ComPtr::null();
                    controller_separate = false;
                }
            }
        }
    }
    // Documented order (08資料): controller initialize ->
    // setComponentHandler -> IConnectionPoint connect both ways. The
    // handler must be in place before connect so a restartComponent
    // raised during connection (authorization state change) is not lost.
    let edits = Arc::new(Mutex::new(Vec::new()));
    let restart_flags = Arc::new(Mutex::new(0i32));
    let handler = new_component_handler(edits.clone(), restart_flags.clone());
    if !controller.is_null() {
        let ctrl_vt = unsafe { controller_vtable(&controller) };
        unsafe { ((*ctrl_vt).set_component_handler)(controller.0, handler as *mut c_void) };
    }
    // Connect the two halves both ways when separated.
    let mut component_cp = ComPtr::null();
    let mut controller_cp = ComPtr::null();
    if controller_separate && !controller.is_null() {
        component_cp = unsafe { component.query(&IID_CONNECTION_POINT) };
        controller_cp = unsafe { controller.query(&IID_CONNECTION_POINT) };
        if !component_cp.is_null() && !controller_cp.is_null() {
            let cp_vt = unsafe { *(component_cp.0 as *const *const ConnectionPointIface) };
            unsafe { ((*cp_vt).connect)(component_cp.0, controller_cp.0) };
            let cp_vt2 = unsafe { *(controller_cp.0 as *const *const ConnectionPointIface) };
            unsafe { ((*cp_vt2).connect)(controller_cp.0, component_cp.0) };
        }
    }
    // Bus arrangement negotiation: propose the strip layout for main buses,
    // keep aux/event buses at their declared layout; on refusal read the
    // plugin's actual arrangements back and retry with those.
    let desired = if args.channels >= 2 { ARR_STEREO } else { ARR_MONO };
    let input_buses_declared = bus_channel_counts(&component, K_INPUT);
    let output_buses_declared = bus_channel_counts(&component, K_OUTPUT);
    let proc_vt = unsafe { processor_vtable(&processor) };
    let mut in_arrangements: Vec<u64> = input_buses_declared
        .iter()
        .enumerate()
        .map(|(i, ch)| {
            if i == 0 {
                desired
            } else if *ch >= 2 {
                ARR_STEREO
            } else {
                ARR_MONO
            }
        })
        .collect();
    let mut out_arrangements: Vec<u64> = output_buses_declared
        .iter()
        .enumerate()
        .map(|(i, ch)| {
            if i == 0 {
                desired
            } else if *ch >= 2 {
                ARR_STEREO
            } else {
                ARR_MONO
            }
        })
        .collect();
    if in_arrangements.is_empty() {
        in_arrangements.push(desired);
    }
    if out_arrangements.is_empty() {
        out_arrangements.push(desired);
    }
    let mut arranged = unsafe {
        ((*proc_vt).set_bus_arrangements)(
            processor.0,
            in_arrangements.as_mut_ptr(),
            in_arrangements.len() as i32,
            out_arrangements.as_mut_ptr(),
            out_arrangements.len() as i32,
        )
    };
    if arranged != K_RESULT_OK {
        for (index, slot) in in_arrangements.iter_mut().enumerate() {
            unsafe { ((*proc_vt).get_bus_arrangement)(processor.0, K_INPUT, index as i32, slot) };
        }
        for (index, slot) in out_arrangements.iter_mut().enumerate() {
            unsafe { ((*proc_vt).get_bus_arrangement)(processor.0, K_OUTPUT, index as i32, slot) };
        }
        arranged = unsafe {
            ((*proc_vt).set_bus_arrangements)(
                processor.0,
                in_arrangements.as_mut_ptr(),
                in_arrangements.len() as i32,
                out_arrangements.as_mut_ptr(),
                out_arrangements.len() as i32,
            )
        };
    }
    let input_buses: Vec<i32> = in_arrangements.iter().map(|a| arrangement_channels(*a)).collect();
    let output_buses: Vec<i32> =
        out_arrangements.iter().map(|a| arrangement_channels(*a)).collect();
    // Activate main audio buses; deactivate aux and event buses we do not
    // feed (sidechain stays silent rather than reading garbage).
    for (direction, buses) in [(K_INPUT, &input_buses), (K_OUTPUT, &output_buses)] {
        for index in 0..buses.len() {
            unsafe {
                ((*comp_vt).activate_bus)(
                    component.0,
                    K_AUDIO,
                    direction,
                    index as i32,
                    if index == 0 { 1 } else { 0 },
                )
            };
        }
    }
    for direction in [K_INPUT, K_OUTPUT] {
        let count = unsafe { ((*comp_vt).get_bus_count)(component.0, K_EVENT, direction) };
        for index in 0..count {
            unsafe { ((*comp_vt).activate_bus)(component.0, K_EVENT, direction, index, 0) };
        }
    }
    let sample_rate = if args.sample_rate > 0.0 { args.sample_rate } else { 48000.0 };
    let max_block = args.max_block_size.clamp(64, 16384);
    let mut setup = ProcessSetup {
        process_mode: 0, // kRealtime
        symbolic_sample_size: 0, // kSample32
        max_samples_per_block: max_block,
        sample_rate,
    };
    let result = unsafe { ((*proc_vt).setup_processing)(processor.0, &mut setup) };
    if result != K_RESULT_OK {
        if controller_separate && !controller.is_null() {
            let ctrl_vt = unsafe { controller_vtable(&controller) };
            unsafe { ((*ctrl_vt).terminate)(controller.0) };
        }
        unsafe { ((*comp_vt).terminate)(component.0) };
        unsafe { release(handler as *mut c_void) };
        return Err(Error::from_reason(format!(
            "stage=setupProcessing setupProcessingに失敗しました（結果 {}）",
            tresult_decode(result)
        )));
    }
    // Restore state after bus negotiation and setupProcessing, before
    // activation: restoring earlier lets arrangement negotiation discard
    // the state (including licence-related state), so the plugin came up
    // with defaults / unauthorized despite a saved authorized state.
    // Push component state to the controller as well.
    if let Some(Either::A(state)) = &args.component_state {
        if !state.is_empty() {
            let stream = new_memory_stream(base64_decode(state));
            unsafe { ((*comp_vt).set_state)(component.0, stream as *mut c_void) };
            if !controller.is_null() {
                let stream2 = new_memory_stream(base64_decode(state));
                let ctrl_vt = unsafe { controller_vtable(&controller) };
                unsafe { ((*ctrl_vt).set_component_state)(controller.0, stream2 as *mut c_void) };
                unsafe { release(stream2 as *mut c_void) };
            }
            unsafe { release(stream as *mut c_void) };
        }
    }
    if let Some(Either::A(state)) = &args.controller_state {
        if !state.is_empty() && !controller.is_null() {
            let stream = new_memory_stream(base64_decode(state));
            let ctrl_vt = unsafe { controller_vtable(&controller) };
            unsafe { ((*ctrl_vt).set_state)(controller.0, stream as *mut c_void) };
            unsafe { release(stream as *mut c_void) };
        }
    }
    let latency_samples = unsafe { ((*proc_vt).get_latency_samples)(processor.0) };
    unsafe { ((*comp_vt).set_active)(component.0, 1) };
    unsafe { ((*proc_vt).set_processing)(processor.0, 1) };
    let info = Vst3InstanceInfo {
        instance_id: 0,
        name: name.clone(),
        class_id: args.class_id.to_uppercase(),
        latency_samples,
        input_channels: *input_buses.first().unwrap_or(&0),
        output_channels: *output_buses.first().unwrap_or(&0),
        // No createView probe: unauthorized plugins return null and
        // the editor button vanished, deadlocking authorization.
        // Controller presence = editor may exist; open_editor reports
        // the real result.
        has_editor: !controller.is_null(),
    };
    let instance = Instance {
        factory,
        component,
        processor,
        controller,
        controller_separate,
        component_cp,
        controller_cp,
        handler,
        frame: new_plug_frame(),
        edits,
        restart_flags,
        name,
        class_id: args.class_id.to_uppercase(),
        latency_samples,
        input_channels: info.input_channels,
        output_channels: info.output_channels,
        input_buses,
        output_buses,
        sample_rate,
        max_block,
        editor_view: ComPtr::null(),
        editor_window: 0,
        active: true,
    };
    let id = next_id();
    registry().lock().unwrap().insert(id, instance);
    Ok(Vst3InstanceInfo {
        instance_id: id,
        ..info
    })
}

#[napi(js_name = "processBlock")]
pub fn process_block(instance_id: u32, channels: i32, interleaved: Buffer) -> Result<Buffer> {
    let mut guard = registry().lock().unwrap();
    let instance = guard
        .get_mut(&instance_id)
        .ok_or_else(|| Error::from_reason("VSTインスタンスがありません".to_string()))?;
    let channels = channels.clamp(1, 2) as usize;
    let frames = interleaved.len() / (4 * channels);
    if frames == 0 {
        return Ok(interleaved);
    }
    let input: Vec<f32> = interleaved
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect();
    // Deinterleave into main bus channel buffers sized to the negotiated
    // layout; aux buses get silent buffers of their declared size.
    let make_bus = |buses: &[i32]| -> (Vec<Vec<f32>>, Vec<AudioBusBuffers>, Vec<Vec<*mut f32>>) {
        let mut storage: Vec<Vec<f32>> = Vec::new();
        let mut pointers: Vec<Vec<*mut f32>> = Vec::new();
        for bus_channels in buses {
            let mut bus_pointers = Vec::new();
            for _ in 0..(*bus_channels).max(0) {
                storage.push(vec![0f32; frames]);
                bus_pointers.push(storage.last_mut().unwrap().as_mut_ptr());
            }
            pointers.push(bus_pointers);
        }
        let buffers = pointers
            .iter_mut()
            .map(|bus| AudioBusBuffers {
                num_channels: bus.len() as i32,
                silence_flags: 0,
                channel_buffers: bus.as_mut_ptr(),
            })
            .collect();
        (storage, buffers, pointers)
    };
    let (mut in_storage, mut in_buffers, _in_pointers) = make_bus(&instance.input_buses);
    let (out_storage, mut out_buffers, _out_pointers) = make_bus(&instance.output_buses);
    {
        let mut offset = 0usize;
        for bus_channels in &instance.input_buses {
            for _ in 0..(*bus_channels).max(0) {
                offset += 1;
            }
        }
        let _ = offset;
        // Fill main input bus from the strip signal (mono duplicates,
        // stereo maps L/R; extra plugin channels stay silent).
        let main_channels = instance.input_channels.max(0) as usize;
        for ch in 0..main_channels.min(in_storage.len()) {
            let source_channel = ch.min(channels - 1);
            for frame in 0..frames {
                in_storage[ch][frame] = input[frame * channels + source_channel];
            }
        }
    }
    let edits: Vec<ParamEdit> = instance.edits.lock().unwrap().drain(..).collect();
    let param_changes = new_param_changes(&edits);
    // Never hand the plugin null event/parameter lists: some processors
    // dereference them unconditionally. Empty lists decline cleanly.
    let output_param_changes = new_param_changes(&[]);
    let input_events = new_empty_event_list();
    let output_events = new_empty_event_list();
    // ProcessContext: playing, sample rate set; rest zeroed.
    let mut context = [0u8; 256];
    context[0..4].copy_from_slice(&2u32.to_le_bytes()); // kPlaying
    context[8..16].copy_from_slice(&instance.sample_rate.to_le_bytes());
    let mut data = ProcessData {
        process_mode: 0,
        symbolic_sample_size: 0,
        num_samples: frames as i32,
        num_inputs: in_buffers.len() as i32,
        num_outputs: out_buffers.len() as i32,
        inputs: in_buffers.as_mut_ptr(),
        outputs: out_buffers.as_mut_ptr(),
        input_parameter_changes: param_changes as *mut c_void,
        output_parameter_changes: output_param_changes as *mut c_void,
        input_events: input_events as *mut c_void,
        output_events: output_events as *mut c_void,
        process_context: context.as_mut_ptr() as *mut c_void,
    };
    let proc_vt = unsafe { processor_vtable(&instance.processor) };
    let result = unsafe { ((*proc_vt).process)(instance.processor.0, &mut data) };
    unsafe { release(param_changes as *mut c_void) };
    unsafe { release(output_param_changes as *mut c_void) };
    unsafe { release(input_events as *mut c_void) };
    unsafe { release(output_events as *mut c_void) };
    if result != K_RESULT_OK {
        return Err(Error::from_reason(format!(
            "stage=process プラグイン処理に失敗しました（process結果 {}）",
            tresult_decode(result)
        )));
    }
    // Latency may change via restartComponent(kLatencyChanged=1<<3).
    // Clear only the bit handled here: wiping all flags discarded a
    // pending kReloadComponent/kIoChanged request (the plugin asking to
    // be re-instantiated after authorization completes in its editor),
    // leaving it in the unauthorized state until manual reassignment.
    let restart = *instance.restart_flags.lock().unwrap();
    if restart & (1 << 3) != 0 {
        instance.latency_samples = unsafe { ((*proc_vt).get_latency_samples)(instance.processor.0) };
        *instance.restart_flags.lock().unwrap() &= !(1 << 3);
    }
    let mut output = vec![0f32; frames * channels];
    let main_out = instance.output_channels.max(0) as usize;
    for ch in 0..channels {
        let source = if main_out == 0 {
            None
        } else {
            Some(ch.min(main_out - 1))
        };
        if let Some(source) = source {
            if source < out_storage.len() {
                for frame in 0..frames {
                    output[frame * channels + ch] = out_storage[source][frame];
                }
            }
        }
    }
    let mut bytes = Vec::with_capacity(output.len() * 4);
    for sample in output {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    Ok(Buffer::from(bytes))
}

#[napi(js_name = "openEditor")]
pub fn open_editor(instance_id: u32, title: String) -> Result<bool> {
    let mut guard = registry().lock().unwrap();
    let instance = guard
        .get_mut(&instance_id)
        .ok_or_else(|| Error::from_reason("VSTインスタンスがありません".to_string()))?;
    if instance.controller.is_null() {
        return Err(Error::from_reason(
            "このプラグインにはエディタがありません".to_string(),
        ));
    }
    if !instance.editor_view.is_null() && instance.editor_window != 0 {
        editor::show_editor_window(instance.editor_window);
        return Ok(true);
    }
    let ctrl_vt = unsafe { controller_vtable(&instance.controller) };
    let editor_name = CString::new("editor").unwrap();
    let view_ptr = unsafe { ((*ctrl_vt).create_view)(instance.controller.0, editor_name.as_ptr()) };
    if view_ptr.is_null() {
        return Err(Error::from_reason(
            "プラグインエディタを作成できません".to_string(),
        ));
    }
    let view = ComPtr(view_ptr);
    let view_vt = unsafe { *(view.0 as *const *const PlugViewIface) };
    let platform = CString::new(editor::platform_view_type()).unwrap();
    let supported =
        unsafe { ((*view_vt).is_platform_type_supported)(view.0, platform.as_ptr()) };
    if supported != K_RESULT_OK {
        return Err(Error::from_reason(format!(
            "stage=isPlatformTypeSupported このOSのエディタ形式（{}）に対応していません（結果 {}）",
            editor::platform_view_type(),
            tresult_decode(supported)
        )));
    }
    let mut rect = ViewRect { left: 0, top: 0, right: 800, bottom: 600 };
    unsafe { ((*view_vt).get_size)(view.0, &mut rect) };
    let width = (rect.right - rect.left).clamp(200, 4000);
    let height = (rect.bottom - rect.top).clamp(150, 3000);
    let window = editor::create_editor_window(&title, width, height);
    if window == 0 {
        return Err(Error::from_reason(
            "エディタウィンドウを作成できません（このOSでは未対応）".to_string(),
        ));
    }
    *instance.frame_window() = window;
    unsafe { ((*view_vt).set_frame)(view.0, instance.frame as *mut c_void) };
    let attached =
        unsafe { ((*view_vt).attached)(view.0, window as *mut c_void, platform.as_ptr()) };
    if attached != K_RESULT_OK {
        editor::destroy_editor_window(window);
        return Err(Error::from_reason(format!(
            "stage=attached エディタをウィンドウへ接続できません（attached結果 {}）",
            tresult_decode(attached)
        )));
    }
    let mut size = ViewRect { left: 0, top: 0, right: width, bottom: height };
    unsafe { ((*view_vt).on_size)(view.0, &mut size) };
    instance.editor_view = view;
    instance.editor_window = window;
    editor::show_editor_window(window);
    Ok(true)
}

impl Instance {
    fn frame_window(&mut self) -> std::sync::MutexGuard<'_, usize> {
        unsafe { (*self.frame).window.lock().unwrap() }
    }
}

#[napi(js_name = "closeEditor")]
pub fn close_editor(instance_id: u32) -> Result<bool> {
    let mut guard = registry().lock().unwrap();
    let instance = match guard.get_mut(&instance_id) {
        Some(instance) => instance,
        None => return Ok(false),
    };
    close_editor_locked(instance);
    Ok(true)
}

fn close_editor_locked(instance: &mut Instance) {
    if !instance.editor_view.is_null() {
        let view_vt = unsafe { *(instance.editor_view.0 as *const *const PlugViewIface) };
        unsafe { ((*view_vt).removed)(instance.editor_view.0) };
        instance.editor_view = ComPtr::null();
    }
    if instance.editor_window != 0 {
        editor::destroy_editor_window(instance.editor_window);
        instance.editor_window = 0;
        *instance.frame_window() = 0;
    }
}

#[napi(object)]
pub struct Vst3State {
    #[napi(js_name = "componentState")]
    pub component_state: Option<String>,
    #[napi(js_name = "controllerState")]
    pub controller_state: Option<String>,
}

#[napi(js_name = "getState")]
pub fn get_state(instance_id: u32) -> Result<Vst3State> {
    let guard = registry().lock().unwrap();
    let instance = guard
        .get(&instance_id)
        .ok_or_else(|| Error::from_reason("VSTインスタンスがありません".to_string()))?;
    let component_state = {
        let stream = new_memory_stream(Vec::new());
        let comp_vt = unsafe { component_vtable(&instance.component) };
        let result = unsafe { ((*comp_vt).get_state)(instance.component.0, stream as *mut c_void) };
        let data = unsafe { (*stream).data.lock().unwrap().0.clone() };
        unsafe { release(stream as *mut c_void) };
        if result == K_RESULT_OK && !data.is_empty() {
            Some(base64_encode(&data))
        } else {
            None
        }
    };
    let controller_state = if instance.controller.is_null() {
        None
    } else {
        let stream = new_memory_stream(Vec::new());
        let ctrl_vt = unsafe { controller_vtable(&instance.controller) };
        let result =
            unsafe { ((*ctrl_vt).get_state)(instance.controller.0, stream as *mut c_void) };
        let data = unsafe { (*stream).data.lock().unwrap().0.clone() };
        unsafe { release(stream as *mut c_void) };
        if result == K_RESULT_OK && !data.is_empty() {
            Some(base64_encode(&data))
        } else {
            None
        }
    };
    Ok(Vst3State {
        component_state,
        controller_state,
    })
}

/// Pending restartComponent flags, read-and-clear. kReloadComponent
/// (1<<0) / kIoChanged (1<<1) mean the plugin must be re-instantiated —
/// this is how a plugin reports that authorization completed in its
/// editor. The renderer polls this and retries the insert (dispose saves
/// state first, rebuild re-instantiates) instead of leaving the plugin
/// unauthorized until the slot is reassigned by hand.
#[napi(js_name = "restartFlags")]
pub fn restart_flags(instance_id: u32) -> Result<i32> {
    let guard = registry().lock().unwrap();
    let instance = guard
        .get(&instance_id)
        .ok_or_else(|| Error::from_reason("VSTインスタンスがありません".to_string()))?;
    let mut flags = instance.restart_flags.lock().unwrap();
    let pending = *flags;
    *flags = 0;
    Ok(pending)
}

#[napi(js_name = "dispose")]
pub fn dispose(instance_id: u32) -> Result<bool> {
    let mut instance = match registry().lock().unwrap().remove(&instance_id) {
        Some(instance) => instance,
        None => return Ok(false),
    };
    close_editor_locked(&mut instance);
    let proc_vt = unsafe { processor_vtable(&instance.processor) };
    let comp_vt = unsafe { component_vtable(&instance.component) };
    if instance.active {
        unsafe { ((*proc_vt).set_processing)(instance.processor.0, 0) };
        unsafe { ((*comp_vt).set_active)(instance.component.0, 0) };
        instance.active = false;
    }
    if !instance.component_cp.is_null() && !instance.controller_cp.is_null() {
        let cp_vt = unsafe { *(instance.component_cp.0 as *const *const ConnectionPointIface) };
        unsafe { ((*cp_vt).disconnect)(instance.component_cp.0, instance.controller_cp.0) };
        let cp_vt2 = unsafe { *(instance.controller_cp.0 as *const *const ConnectionPointIface) };
        unsafe { ((*cp_vt2).disconnect)(instance.controller_cp.0, instance.component_cp.0) };
    }
    if instance.controller_separate && !instance.controller.is_null() {
        let ctrl_vt = unsafe { controller_vtable(&instance.controller) };
        unsafe { ((*ctrl_vt).terminate)(instance.controller.0) };
    }
    unsafe { ((*comp_vt).terminate)(instance.component.0) };
    // Drop order: controller/processor/component pointers, host objects,
    // then factory (module unload) via Instance drop.
    instance.controller_cp = ComPtr::null();
    instance.component_cp = ComPtr::null();
    instance.controller = ComPtr::null();
    instance.processor = ComPtr::null();
    instance.component = ComPtr::null();
    if !instance.handler.is_null() {
        unsafe { release(instance.handler as *mut c_void) };
        instance.handler = std::ptr::null_mut();
    }
    if !instance.frame.is_null() {
        unsafe { release(instance.frame as *mut c_void) };
        instance.frame = std::ptr::null_mut();
    }
    drop(instance);
    Ok(true)
}

// Keep c_char referenced for platform FFI signatures.
#[allow(dead_code)]
fn _unused(_: *const c_char) {}
