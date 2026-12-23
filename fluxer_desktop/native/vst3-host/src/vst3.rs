// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Minimal VST3 host ABI, hand-written from the interface contracts.
// VST3 interfaces are COM-style: every object starts with a vtable pointer,
// the first three slots are queryInterface/addRef/release, and identity is
// the 16-byte TUID. Nothing here links or copies the Steinberg SDK.

#![allow(dead_code)]

use std::ffi::{c_char, c_void};
use std::sync::atomic::{AtomicU32, Ordering};

pub type Tuid = [u8; 16];
pub type Tresult = i32;

pub const K_RESULT_OK: Tresult = 0;
pub const K_RESULT_FALSE: Tresult = 1;
pub const K_NO_INTERFACE: Tresult = -2147467262; // 0x80004002
pub const K_NOT_IMPLEMENTED: Tresult = -2147467263; // 0x80004001
pub const K_INVALID_ARGUMENT: Tresult = -2147024809; // 0x80070057
pub const K_INTERNAL_ERROR: Tresult = -2147467259; // 0x80004005
pub const K_NOT_INITIALIZED: Tresult = -2147418113; // 0x8000FFFF
pub const K_OUT_OF_MEMORY: Tresult = -2147024882; // 0x8007000E

/// Human-readable tresult: symbolic name + hex + signed decimal, e.g.
/// `kNoInterface (0x80004002 / -2147467262)`. kNoInterface is what
/// queryInterface returns for an unimplemented interface; surfacing the
/// name keeps stage errors from being misread as an authorization
/// verdict (authorization state stays unknown from the code alone).
pub fn tresult_decode(result: Tresult) -> String {
    let name = match result {
        K_RESULT_OK => "kResultOk",
        K_RESULT_FALSE => "kResultFalse",
        K_NO_INTERFACE => "kNoInterface",
        K_NOT_IMPLEMENTED => "kNotImplemented",
        K_INVALID_ARGUMENT => "kInvalidArgument",
        K_INTERNAL_ERROR => "kInternalError",
        K_NOT_INITIALIZED => "kNotInitialized",
        K_OUT_OF_MEMORY => "kOutOfMemory",
        _ => "unknownTresult",
    };
    format!("{name} (0x{:08X} / {result})", result as u32)
}

/// Private restart_flags bit: IComponentHandler2::requestOpenEditor.
/// Not a Steinberg RestartFlags value; the renderer polls restartFlags
/// and opens the editor when this bit is set.
pub const RESTART_REQUEST_OPEN_EDITOR: i32 = 1 << 16;

/// DECLARE_UID(l1,l2,l3,l4) byte order (add44, io build37: the
/// -2147467262 kNoInterface error persisted for every non-Waves maker).
///
/// The SDK's INLINE_UID is platform-dependent: COM_COMPATIBLE is 1 on
/// Windows, where a TUID is a COM GUID in memory -- l1 little-endian,
/// l2 as two little-endian 16-bit halves (high half first), l3/l4
/// big-endian. Elsewhere every word is big-endian. This host used the
/// flat big-endian form on Windows too, so every IID it handed a plugin
/// (IComponent in createInstance, IPluginFactory2/3 in queryInterface,
/// IAudioProcessor, IEditController, and every host-side interface the
/// plugin queries back) mismatched the plugin's own IID bytes and was
/// answered kNoInterface (0x80004002 / -2147467262) before any plugin
/// code ran. Enumeration still worked because countClasses/getClassInfo
/// need no IID (the Factory2 query silently failed and fell back), and
/// class IDs round-trip as raw bytes, which masked the defect through
/// scan. Authorization state was never observable through this error.
pub const fn tuid(l1: u32, l2: u32, l3: u32, l4: u32) -> Tuid {
    if cfg!(windows) {
        tuid_com(l1, l2, l3, l4)
    } else {
        tuid_flat(l1, l2, l3, l4)
    }
}

/// COM GUID memory layout (Windows INLINE_UID).
pub const fn tuid_com(l1: u32, l2: u32, l3: u32, l4: u32) -> Tuid {
    let a = l1.to_le_bytes();
    let b = ((l2 >> 16) as u16).to_le_bytes();
    let c = (l2 as u16).to_le_bytes();
    let d = l3.to_be_bytes();
    let e = l4.to_be_bytes();
    [
        a[0], a[1], a[2], a[3], b[0], b[1], c[0], c[1], d[0], d[1], d[2], d[3], e[0], e[1], e[2],
        e[3],
    ]
}

/// Flat layout (non-Windows INLINE_UID): each word big-endian.
pub const fn tuid_flat(l1: u32, l2: u32, l3: u32, l4: u32) -> Tuid {
    let mut out = [0u8; 16];
    let words = [l1, l2, l3, l4];
    let mut i = 0;
    while i < 4 {
        let w = words[i].to_be_bytes();
        out[i * 4] = w[0];
        out[i * 4 + 1] = w[1];
        out[i * 4 + 2] = w[2];
        out[i * 4 + 3] = w[3];
        i += 1;
    }
    out
}

pub const IID_FUNKNOWN: Tuid = tuid(0x00000000, 0x00000000, 0xC0000000, 0x00000046);
pub const IID_PLUGIN_FACTORY: Tuid = tuid(0x7A4D811C, 0x52114A1F, 0xAED9D2EE, 0x0B43BF9F);
pub const IID_PLUGIN_FACTORY2: Tuid = tuid(0x0007B650, 0xF24B4C0B, 0xA464EDB9, 0xF00B2ABB);
pub const IID_PLUGIN_FACTORY3: Tuid = tuid(0x4555A2AB, 0xC1234E57, 0x9B122910, 0x36878931);
pub const IID_COMPONENT: Tuid = tuid(0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802);
pub const IID_AUDIO_PROCESSOR: Tuid = tuid(0x42043F99, 0xB7DA453C, 0xA569E79D, 0x9AAEC33D);
pub const IID_EDIT_CONTROLLER: Tuid = tuid(0xDCD7BBE3, 0x7742448D, 0xA874AACC, 0x979C759E);
pub const IID_CONNECTION_POINT: Tuid = tuid(0x70A4156F, 0x6E6E4026, 0x989148BF, 0xA63EB8D5);
pub const IID_PLUG_VIEW: Tuid = tuid(0x5BC32507, 0xD06049EA, 0xA6151B52, 0x2B755B29);
pub const IID_HOST_APPLICATION: Tuid = tuid(0x58E595CC, 0xDB2D4969, 0x8B6AAF8C, 0x36A664E5);
pub const IID_PLUG_INTERFACE_SUPPORT: Tuid = tuid(0x4FB58A5E, 0xDE5A4E2B, 0xB36B51D2, 0x6A2F2C2A);
pub const IID_COMPONENT_HANDLER: Tuid = tuid(0x93A0BEA3, 0x0BD045DB, 0x8E890B0C, 0xC1E46AC6);
pub const IID_PLUG_FRAME: Tuid = tuid(0x367FAF01, 0xAFA9461D, 0x8D4DA2A0, 0xED0882A3);
pub const IID_MESSAGE: Tuid = tuid(0x8235B9E7, 0x752F4AC7, 0x9FE21B76, 0xE8A0A0B6);
pub const IID_ATTRIBUTE_LIST: Tuid = tuid(0x1E5FCF7C, 0xBA81458C, 0xA7B48C85, 0x4A2F3E1D);
pub const IID_BSTREAM: Tuid = tuid(0xC3BF6EA2, 0x30994752, 0x9B6BF990, 0x1EE33E9B);
pub const IID_COMPONENT_HANDLER2: Tuid = tuid(0xF040B4B3, 0xA36045EC, 0xABCDC045, 0xB4D5A2CC);
pub const IID_COMPONENT_HANDLER3: Tuid = tuid(0x69F11617, 0xD26B400D, 0xA4B6B964, 0x7B6EBBAB);
pub const IID_EVENT_LIST: Tuid = tuid(0x3A2C4214, 0x346349FE, 0xB2C4F397, 0xB9695A44);

pub fn tuid_to_hex(id: &Tuid) -> String {
    id.iter().map(|b| format!("{b:02X}")).collect()
}

pub fn hex_to_tuid(hex: &str) -> Option<Tuid> {
    let clean: String = hex.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    if clean.len() != 32 {
        return None;
    }
    let mut out = [0u8; 16];
    for i in 0..16 {
        out[i] = u8::from_str_radix(&clean[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

#[repr(C)]
pub struct FUnknownVtable {
    pub query_interface:
        unsafe extern "system" fn(*mut c_void, *const Tuid, *mut *mut c_void) -> Tresult,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
}

pub unsafe fn query_interface(obj: *mut c_void, iid: &Tuid) -> *mut c_void {
    if obj.is_null() {
        return std::ptr::null_mut();
    }
    let vtable = unsafe { *(obj as *const *const FUnknownVtable) };
    let mut out: *mut c_void = std::ptr::null_mut();
    let result = unsafe { ((*vtable).query_interface)(obj, iid, &mut out) };
    if result == K_RESULT_OK {
        out
    } else {
        std::ptr::null_mut()
    }
}

pub unsafe fn add_ref(obj: *mut c_void) -> u32 {
    if obj.is_null() {
        return 0;
    }
    let vtable = unsafe { *(obj as *const *const FUnknownVtable) };
    unsafe { ((*vtable).add_ref)(obj) }
}

pub unsafe fn release(obj: *mut c_void) -> u32 {
    if obj.is_null() {
        return 0;
    }
    let vtable = unsafe { *(obj as *const *const FUnknownVtable) };
    unsafe { ((*vtable).release)(obj) }
}

/// RAII holder for a plugin-side interface pointer.
pub struct ComPtr(pub *mut c_void);
impl ComPtr {
    pub fn null() -> Self {
        ComPtr(std::ptr::null_mut())
    }
    pub fn is_null(&self) -> bool {
        self.0.is_null()
    }
    pub unsafe fn query(&self, iid: &Tuid) -> ComPtr {
        ComPtr(unsafe { query_interface(self.0, iid) })
    }
}
impl Drop for ComPtr {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { release(self.0) };
            self.0 = std::ptr::null_mut();
        }
    }
}
unsafe impl Send for ComPtr {}

// ---- Factory -------------------------------------------------------------

#[repr(C)]
pub struct PFactoryInfo {
    pub vendor: [c_char; 64],
    pub url: [c_char; 256],
    pub email: [c_char; 128],
    pub flags: i32,
}

#[repr(C)]
pub struct PClassInfo {
    pub cid: Tuid,
    pub cardinality: i32,
    pub category: [c_char; 32],
    pub name: [c_char; 64],
}

#[repr(C)]
pub struct PClassInfo2 {
    pub cid: Tuid,
    pub cardinality: i32,
    pub category: [c_char; 32],
    pub name: [c_char; 64],
    pub class_flags: u32,
    pub sub_categories: [c_char; 128],
    pub vendor: [c_char; 64],
    pub version: [c_char; 64],
    pub sdk_version: [c_char; 64],
}

// IPluginFactory / 2 / 3 are separate COM interfaces. Each interface
// pointer's vtable is only guaranteed to hold that interface's slots, so
// getClassInfo2 must be read from an IPluginFactory2 pointer and
// setHostContext from an IPluginFactory3 pointer. Reading them past the
// end of the IPluginFactory vtable (the old single-struct layout) is
// undefined for shells such as WaveShell that vend distinct interface
// pointers: the host context then never reaches the shell, it enumerates
// zero / wrong classes, and a licensed plugin looks unauthorized.
#[repr(C)]
pub struct PluginFactoryVtable {
    pub base: FUnknownVtable,
    pub get_factory_info: unsafe extern "system" fn(*mut c_void, *mut PFactoryInfo) -> Tresult,
    pub count_classes: unsafe extern "system" fn(*mut c_void) -> i32,
    pub get_class_info: unsafe extern "system" fn(*mut c_void, i32, *mut PClassInfo) -> Tresult,
    pub create_instance:
        unsafe extern "system" fn(*mut c_void, *const Tuid, *const Tuid, *mut *mut c_void) -> Tresult,
}

#[repr(C)]
pub struct PluginFactory2Vtable {
    pub base: PluginFactoryVtable,
    pub get_class_info2: unsafe extern "system" fn(*mut c_void, i32, *mut PClassInfo2) -> Tresult,
}

#[repr(C)]
pub struct PluginFactory3Vtable {
    pub base: PluginFactory2Vtable,
    pub get_class_info_unicode: unsafe extern "system" fn(*mut c_void, i32, *mut c_void) -> Tresult,
    pub set_host_context: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
}

pub fn cstr_field(bytes: &[c_char]) -> String {
    let raw: Vec<u8> = bytes
        .iter()
        .take_while(|b| **b != 0)
        .map(|b| *b as u8)
        .collect();
    String::from_utf8_lossy(&raw).into_owned()
}

// ---- Component / processor ----------------------------------------------

pub const K_AUDIO: i32 = 0;
pub const K_EVENT: i32 = 1;
pub const K_INPUT: i32 = 0;
pub const K_OUTPUT: i32 = 1;
pub const K_MAIN: i32 = 0;
pub const K_AUX: i32 = 1;

#[repr(C)]
pub struct BusInfo {
    pub media_type: i32,
    pub direction: i32,
    pub channel_count: i32,
    pub name: [u16; 128],
    pub bus_type: i32,
    pub flags: u32,
}

/// IComponent inherits IPluginBase: FUnknown, initialize, terminate, then
/// the component methods. This is the layout actually called.
#[repr(C)]
pub struct ComponentIface {
    pub base: FUnknownVtable,
    pub initialize: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub terminate: unsafe extern "system" fn(*mut c_void) -> Tresult,
    pub get_controller_class_id: unsafe extern "system" fn(*mut c_void, *mut Tuid) -> Tresult,
    pub set_io_mode: unsafe extern "system" fn(*mut c_void, i32) -> Tresult,
    pub get_bus_count: unsafe extern "system" fn(*mut c_void, i32, i32) -> i32,
    pub get_bus_info: unsafe extern "system" fn(*mut c_void, i32, i32, i32, *mut BusInfo) -> Tresult,
    pub get_routing_info:
        unsafe extern "system" fn(*mut c_void, *mut c_void, *mut c_void) -> Tresult,
    pub activate_bus: unsafe extern "system" fn(*mut c_void, i32, i32, i32, u8) -> Tresult,
    pub set_active: unsafe extern "system" fn(*mut c_void, u8) -> Tresult,
    pub set_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub get_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
}

#[repr(C)]
pub struct ProcessSetup {
    pub process_mode: i32,
    pub symbolic_sample_size: i32,
    pub max_samples_per_block: i32,
    pub sample_rate: f64,
}

#[repr(C)]
pub struct AudioBusBuffers {
    pub num_channels: i32,
    pub silence_flags: u64,
    pub channel_buffers: *mut *mut f32,
}

#[repr(C)]
pub struct ProcessData {
    pub process_mode: i32,
    pub symbolic_sample_size: i32,
    pub num_samples: i32,
    pub num_inputs: i32,
    pub num_outputs: i32,
    pub inputs: *mut AudioBusBuffers,
    pub outputs: *mut AudioBusBuffers,
    pub input_parameter_changes: *mut c_void,
    pub output_parameter_changes: *mut c_void,
    pub input_events: *mut c_void,
    pub output_events: *mut c_void,
    pub process_context: *mut c_void,
}

#[repr(C)]
pub struct AudioProcessorIface {
    pub base: FUnknownVtable,
    pub set_bus_arrangements:
        unsafe extern "system" fn(*mut c_void, *mut u64, i32, *mut u64, i32) -> Tresult,
    pub get_bus_arrangement: unsafe extern "system" fn(*mut c_void, i32, i32, *mut u64) -> Tresult,
    pub can_process_sample_size: unsafe extern "system" fn(*mut c_void, i32) -> Tresult,
    pub get_latency_samples: unsafe extern "system" fn(*mut c_void) -> u32,
    pub setup_processing: unsafe extern "system" fn(*mut c_void, *mut ProcessSetup) -> Tresult,
    pub set_processing: unsafe extern "system" fn(*mut c_void, u8) -> Tresult,
    pub process: unsafe extern "system" fn(*mut c_void, *mut ProcessData) -> Tresult,
    pub get_tail_samples: unsafe extern "system" fn(*mut c_void) -> u32,
}

pub const ARR_MONO: u64 = 1 << 19; // kSpeakerM
pub const ARR_STEREO: u64 = (1 << 0) | (1 << 1); // L | R

pub fn arrangement_channels(arr: u64) -> i32 {
    arr.count_ones() as i32
}

// ---- Edit controller / view ----------------------------------------------

#[repr(C)]
pub struct EditControllerIface {
    pub base: FUnknownVtable,
    // IPluginBase
    pub initialize: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub terminate: unsafe extern "system" fn(*mut c_void) -> Tresult,
    pub set_component_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub set_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub get_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub get_parameter_count: unsafe extern "system" fn(*mut c_void) -> i32,
    pub get_parameter_info: unsafe extern "system" fn(*mut c_void, i32, *mut c_void) -> Tresult,
    pub get_param_string_by_value:
        unsafe extern "system" fn(*mut c_void, u32, f64, *mut u16) -> Tresult,
    pub get_param_value_by_string:
        unsafe extern "system" fn(*mut c_void, u32, *mut u16, *mut f64) -> Tresult,
    pub normalized_param_to_plain: unsafe extern "system" fn(*mut c_void, u32, f64) -> f64,
    pub plain_param_to_normalized: unsafe extern "system" fn(*mut c_void, u32, f64) -> f64,
    pub get_param_normalized: unsafe extern "system" fn(*mut c_void, u32) -> f64,
    pub set_param_normalized: unsafe extern "system" fn(*mut c_void, u32, f64) -> Tresult,
    pub set_component_handler: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub create_view: unsafe extern "system" fn(*mut c_void, *const c_char) -> *mut c_void,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ViewRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[repr(C)]
pub struct PlugViewIface {
    pub base: FUnknownVtable,
    pub is_platform_type_supported: unsafe extern "system" fn(*mut c_void, *const c_char) -> Tresult,
    pub attached: unsafe extern "system" fn(*mut c_void, *mut c_void, *const c_char) -> Tresult,
    pub removed: unsafe extern "system" fn(*mut c_void) -> Tresult,
    pub on_wheel: unsafe extern "system" fn(*mut c_void, f32) -> Tresult,
    pub on_key_down: unsafe extern "system" fn(*mut c_void, u16, i16, i16) -> Tresult,
    pub on_key_up: unsafe extern "system" fn(*mut c_void, u16, i16, i16) -> Tresult,
    pub get_size: unsafe extern "system" fn(*mut c_void, *mut ViewRect) -> Tresult,
    pub on_size: unsafe extern "system" fn(*mut c_void, *mut ViewRect) -> Tresult,
    pub on_focus: unsafe extern "system" fn(*mut c_void, u8) -> Tresult,
    pub set_frame: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub can_resize: unsafe extern "system" fn(*mut c_void) -> Tresult,
    pub check_size_constraint: unsafe extern "system" fn(*mut c_void, *mut ViewRect) -> Tresult,
}

#[repr(C)]
pub struct ConnectionPointIface {
    pub base: FUnknownVtable,
    pub connect: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub disconnect: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    pub notify: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
}

// ---- Host-side objects ----------------------------------------------------
// Each host object is a boxed struct whose first field is the vtable
// pointer. Refcounts are atomic; the last release drops the box.

pub struct RefCount(pub AtomicU32);
impl RefCount {
    pub fn new() -> Self {
        RefCount(AtomicU32::new(1))
    }
    pub fn add(&self) -> u32 {
        self.0.fetch_add(1, Ordering::SeqCst) + 1
    }
    pub fn sub(&self) -> u32 {
        self.0.fetch_sub(1, Ordering::SeqCst) - 1
    }
}

/// IHostApplication + IPlugInterfaceSupport (second vtable pointer).
#[repr(C)]
pub struct HostApplication {
    pub vtable: *const HostApplicationVtable,
    pub support_vtable: *const PlugInterfaceSupportVtable,
    pub refs: RefCount,
}

#[repr(C)]
pub struct HostApplicationVtable {
    pub base: FUnknownVtable,
    pub get_name: unsafe extern "system" fn(*mut c_void, *mut u16) -> Tresult,
    pub create_instance:
        unsafe extern "system" fn(*mut c_void, *const Tuid, *const Tuid, *mut *mut c_void) -> Tresult,
}

#[repr(C)]
pub struct PlugInterfaceSupportVtable {
    pub base: FUnknownVtable,
    pub is_interface_supported: unsafe extern "system" fn(*mut c_void, *const Tuid) -> Tresult,
}

static HOST_VTABLE: HostApplicationVtable = HostApplicationVtable {
    base: FUnknownVtable {
        query_interface: host_query_interface,
        add_ref: host_add_ref,
        release: host_release,
    },
    get_name: host_get_name,
    create_instance: host_create_instance,
};

static SUPPORT_VTABLE: PlugInterfaceSupportVtable = PlugInterfaceSupportVtable {
    base: FUnknownVtable {
        query_interface: support_query_interface,
        add_ref: support_add_ref,
        release: support_release,
    },
    is_interface_supported: support_is_supported,
};

pub fn new_host_application() -> *mut HostApplication {
    Box::into_raw(Box::new(HostApplication {
        vtable: &HOST_VTABLE,
        support_vtable: &SUPPORT_VTABLE,
        refs: RefCount::new(),
    }))
}

unsafe fn host_from_support(this: *mut c_void) -> *mut HostApplication {
    // support_vtable is the second field.
    unsafe { (this as *mut *const PlugInterfaceSupportVtable).sub(1) as *mut HostApplication }
}

unsafe extern "system" fn host_query_interface(
    this: *mut c_void,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let iid = unsafe { *iid };
    let host = this as *mut HostApplication;
    if iid == IID_FUNKNOWN || iid == IID_HOST_APPLICATION {
        unsafe { (*host).refs.add() };
        unsafe { *obj = this };
        K_RESULT_OK
    } else if iid == IID_PLUG_INTERFACE_SUPPORT {
        unsafe { (*host).refs.add() };
        unsafe { *obj = &mut (*host).support_vtable as *mut _ as *mut c_void };
        K_RESULT_OK
    } else {
        unsafe { *obj = std::ptr::null_mut() };
        K_NO_INTERFACE
    }
}

unsafe extern "system" fn host_add_ref(this: *mut c_void) -> u32 {
    unsafe { (*(this as *mut HostApplication)).refs.add() }
}

unsafe extern "system" fn host_release(this: *mut c_void) -> u32 {
    let host = this as *mut HostApplication;
    let remaining = unsafe { (*host).refs.sub() };
    if remaining == 0 {
        drop(unsafe { Box::from_raw(host) });
    }
    remaining
}

unsafe extern "system" fn support_query_interface(
    this: *mut c_void,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    let host = unsafe { host_from_support(this) };
    unsafe { host_query_interface(host as *mut c_void, iid, obj) }
}
unsafe extern "system" fn support_add_ref(this: *mut c_void) -> u32 {
    unsafe { host_add_ref(host_from_support(this) as *mut c_void) }
}
unsafe extern "system" fn support_release(this: *mut c_void) -> u32 {
    unsafe { host_release(host_from_support(this) as *mut c_void) }
}
unsafe extern "system" fn support_is_supported(_this: *mut c_void, iid: *const Tuid) -> Tresult {
    if iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let iid = unsafe { *iid };
    // Interfaces this host genuinely implements for plugins.
    const SUPPORTED: &[Tuid] = &[
        IID_HOST_APPLICATION,
        IID_COMPONENT_HANDLER,
        IID_COMPONENT_HANDLER2,
        IID_COMPONENT_HANDLER3,
        IID_PLUG_FRAME,
        IID_MESSAGE,
        IID_ATTRIBUTE_LIST,
        IID_BSTREAM,
    ];
    if SUPPORTED.contains(&iid) {
        K_RESULT_OK
    } else {
        K_RESULT_FALSE
    }
}

unsafe extern "system" fn host_get_name(_this: *mut c_void, name: *mut u16) -> Tresult {
    if name.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let text: Vec<u16> = "Fluxer".encode_utf16().collect();
    for i in 0..128 {
        unsafe { *name.add(i) = if i < text.len() { text[i] } else { 0 } };
    }
    K_RESULT_OK
}

unsafe extern "system" fn host_create_instance(
    _this: *mut c_void,
    cid: *const Tuid,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() || cid.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let cid = unsafe { *cid };
    let iid = unsafe { *iid };
    // IBStream: isInterfaceSupported claims it, so createInstance must
    // vend it. Refusing it broke plugins that exchange state/licence
    // data through host streams (they loaded, then reported
    // unauthorized / lost state).
    if cid == IID_BSTREAM || iid == IID_BSTREAM {
        let stream = new_memory_stream(Vec::new());
        let result = unsafe { stream_query_interface(stream as *mut c_void, &iid, obj) };
        if result != K_RESULT_OK {
            unsafe { stream_release(stream as *mut c_void) };
            unsafe { *obj = std::ptr::null_mut() };
            return K_NO_INTERFACE;
        }
        unsafe { stream_release(stream as *mut c_void) };
        return K_RESULT_OK;
    }
    // Per spec the host vends IMessage and IAttributeList. Some plugins
    // pass the interface id as both cid and iid; accept either match and
    // vend a combined object answering both interfaces.
    if cid == IID_MESSAGE || cid == IID_ATTRIBUTE_LIST {
        // Vend the exact interface requested: returning the IMessage
        // vtable for an IAttributeList request makes the plugin call
        // setInt through the wrong slot (crash/corruption).
        let msg = new_message();
        let result = unsafe { message_query_interface(msg as *mut c_void, &iid, obj) };
        if result != K_RESULT_OK {
            unsafe { message_release(msg as *mut c_void) };
            unsafe { *obj = std::ptr::null_mut() };
            return K_NO_INTERFACE;
        }
        // QI added a reference for the caller; drop the creation reference.
        unsafe { message_release(msg as *mut c_void) };
        return K_RESULT_OK;
    }
    // Unknown class: SDK HostApplication returns kResultFalse with a null
    // object. Returning kNoInterface here propagated into some plugins'
    // initialize(), failing instantiation for a class the host simply
    // does not vend.
    unsafe { *obj = std::ptr::null_mut() };
    K_RESULT_FALSE
}

// IMessage + IAttributeList combined object.
#[repr(C)]
pub struct Message {
    pub vtable: *const MessageVtable,
    pub attr_vtable: *const AttributeListVtable,
    pub refs: RefCount,
    pub id: std::sync::Mutex<Vec<u8>>,
    pub ints: std::sync::Mutex<std::collections::HashMap<Vec<u8>, i64>>,
    pub floats: std::sync::Mutex<std::collections::HashMap<Vec<u8>, f64>>,
    pub strings: std::sync::Mutex<std::collections::HashMap<Vec<u8>, Vec<u16>>>,
    pub binaries: std::sync::Mutex<std::collections::HashMap<Vec<u8>, Vec<u8>>>,
}

#[repr(C)]
pub struct MessageVtable {
    pub base: FUnknownVtable,
    pub get_message_id: unsafe extern "system" fn(*mut c_void) -> *const c_char,
    pub set_message_id: unsafe extern "system" fn(*mut c_void, *const c_char),
    pub get_attributes: unsafe extern "system" fn(*mut c_void) -> *mut c_void,
}

#[repr(C)]
pub struct AttributeListVtable {
    pub base: FUnknownVtable,
    pub set_int: unsafe extern "system" fn(*mut c_void, *const c_char, i64) -> Tresult,
    pub get_int: unsafe extern "system" fn(*mut c_void, *const c_char, *mut i64) -> Tresult,
    pub set_float: unsafe extern "system" fn(*mut c_void, *const c_char, f64) -> Tresult,
    pub get_float: unsafe extern "system" fn(*mut c_void, *const c_char, *mut f64) -> Tresult,
    pub set_string: unsafe extern "system" fn(*mut c_void, *const c_char, *const u16) -> Tresult,
    pub get_string:
        unsafe extern "system" fn(*mut c_void, *const c_char, *mut u16, u32) -> Tresult,
    pub set_binary:
        unsafe extern "system" fn(*mut c_void, *const c_char, *const c_void, u32) -> Tresult,
    pub get_binary:
        unsafe extern "system" fn(*mut c_void, *const c_char, *mut *const c_void, *mut u32) -> Tresult,
}

static MESSAGE_VTABLE: MessageVtable = MessageVtable {
    base: FUnknownVtable {
        query_interface: message_query_interface,
        add_ref: message_add_ref,
        release: message_release,
    },
    get_message_id: message_get_id,
    set_message_id: message_set_id,
    get_attributes: message_get_attributes,
};

static ATTRIBUTE_VTABLE: AttributeListVtable = AttributeListVtable {
    base: FUnknownVtable {
        query_interface: attr_query_interface,
        add_ref: attr_add_ref,
        release: attr_release,
    },
    set_int: attr_set_int,
    get_int: attr_get_int,
    set_float: attr_set_float,
    get_float: attr_get_float,
    set_string: attr_set_string,
    get_string: attr_get_string,
    set_binary: attr_set_binary,
    get_binary: attr_get_binary,
};

pub fn new_message() -> *mut Message {
    Box::into_raw(Box::new(Message {
        vtable: &MESSAGE_VTABLE,
        attr_vtable: &ATTRIBUTE_VTABLE,
        refs: RefCount::new(),
        id: std::sync::Mutex::new(vec![0]),
        ints: Default::default(),
        floats: Default::default(),
        strings: Default::default(),
        binaries: Default::default(),
    }))
}

unsafe fn message_from_attr(this: *mut c_void) -> *mut Message {
    unsafe { (this as *mut *const AttributeListVtable).sub(1) as *mut Message }
}

fn attr_key(id: *const c_char) -> Vec<u8> {
    if id.is_null() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut i = 0;
    loop {
        let b = unsafe { *id.add(i) };
        if b == 0 {
            break;
        }
        out.push(b as u8);
        i += 1;
    }
    out
}

unsafe extern "system" fn message_query_interface(
    this: *mut c_void,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let iid = unsafe { *iid };
    let msg = this as *mut Message;
    if iid == IID_FUNKNOWN || iid == IID_MESSAGE {
        unsafe { (*msg).refs.add() };
        unsafe { *obj = this };
        K_RESULT_OK
    } else if iid == IID_ATTRIBUTE_LIST {
        unsafe { (*msg).refs.add() };
        unsafe { *obj = &mut (*msg).attr_vtable as *mut _ as *mut c_void };
        K_RESULT_OK
    } else {
        unsafe { *obj = std::ptr::null_mut() };
        K_NO_INTERFACE
    }
}
unsafe extern "system" fn message_add_ref(this: *mut c_void) -> u32 {
    unsafe { (*(this as *mut Message)).refs.add() }
}
unsafe extern "system" fn message_release(this: *mut c_void) -> u32 {
    let msg = this as *mut Message;
    let remaining = unsafe { (*msg).refs.sub() };
    if remaining == 0 {
        drop(unsafe { Box::from_raw(msg) });
    }
    remaining
}
unsafe extern "system" fn attr_query_interface(
    this: *mut c_void,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    let msg = unsafe { message_from_attr(this) };
    unsafe { message_query_interface(msg as *mut c_void, iid, obj) }
}
unsafe extern "system" fn attr_add_ref(this: *mut c_void) -> u32 {
    unsafe { message_add_ref(message_from_attr(this) as *mut c_void) }
}
unsafe extern "system" fn attr_release(this: *mut c_void) -> u32 {
    unsafe { message_release(message_from_attr(this) as *mut c_void) }
}
unsafe extern "system" fn message_get_id(this: *mut c_void) -> *const c_char {
    let msg = this as *mut Message;
    // Pointer stays valid while the message lives; id is only replaced via
    // setMessageID which plugins call before filling attributes.
    let guard = unsafe { (*msg).id.lock().unwrap() };
    guard.as_ptr() as *const c_char
}
unsafe extern "system" fn message_set_id(this: *mut c_void, id: *const c_char) {
    let msg = this as *mut Message;
    let mut key = attr_key(id);
    key.push(0);
    *unsafe { (*msg).id.lock().unwrap() } = key;
}
unsafe extern "system" fn message_get_attributes(this: *mut c_void) -> *mut c_void {
    let msg = this as *mut Message;
    unsafe { (*msg).refs.add() };
    unsafe { &mut (*msg).attr_vtable as *mut _ as *mut c_void }
}
unsafe extern "system" fn attr_set_int(this: *mut c_void, id: *const c_char, v: i64) -> Tresult {
    let msg = unsafe { message_from_attr(this) };
    unsafe { (*msg).ints.lock().unwrap() }.insert(attr_key(id), v);
    K_RESULT_OK
}
unsafe extern "system" fn attr_get_int(this: *mut c_void, id: *const c_char, v: *mut i64) -> Tresult {
    let msg = unsafe { message_from_attr(this) };
    match unsafe { (*msg).ints.lock().unwrap() }.get(&attr_key(id)) {
        Some(found) => {
            unsafe { *v = *found };
            K_RESULT_OK
        }
        None => K_RESULT_FALSE,
    }
}
unsafe extern "system" fn attr_set_float(this: *mut c_void, id: *const c_char, v: f64) -> Tresult {
    let msg = unsafe { message_from_attr(this) };
    unsafe { (*msg).floats.lock().unwrap() }.insert(attr_key(id), v);
    K_RESULT_OK
}
unsafe extern "system" fn attr_get_float(
    this: *mut c_void,
    id: *const c_char,
    v: *mut f64,
) -> Tresult {
    let msg = unsafe { message_from_attr(this) };
    match unsafe { (*msg).floats.lock().unwrap() }.get(&attr_key(id)) {
        Some(found) => {
            unsafe { *v = *found };
            K_RESULT_OK
        }
        None => K_RESULT_FALSE,
    }
}
unsafe extern "system" fn attr_set_string(
    this: *mut c_void,
    id: *const c_char,
    v: *const u16,
) -> Tresult {
    let msg = unsafe { message_from_attr(this) };
    let mut text = Vec::new();
    if !v.is_null() {
        let mut i = 0;
        loop {
            let c = unsafe { *v.add(i) };
            if c == 0 {
                break;
            }
            text.push(c);
            i += 1;
        }
    }
    unsafe { (*msg).strings.lock().unwrap() }.insert(attr_key(id), text);
    K_RESULT_OK
}
unsafe extern "system" fn attr_get_string(
    this: *mut c_void,
    id: *const c_char,
    v: *mut u16,
    size: u32,
) -> Tresult {
    let msg = unsafe { message_from_attr(this) };
    let guard = unsafe { (*msg).strings.lock().unwrap() };
    match guard.get(&attr_key(id)) {
        Some(found) => {
            let capacity = (size as usize) / 2;
            if capacity == 0 {
                return K_INVALID_ARGUMENT;
            }
            let count = found.len().min(capacity - 1);
            for i in 0..count {
                unsafe { *v.add(i) = found[i] };
            }
            unsafe { *v.add(count) = 0 };
            K_RESULT_OK
        }
        None => K_RESULT_FALSE,
    }
}
unsafe extern "system" fn attr_set_binary(
    this: *mut c_void,
    id: *const c_char,
    data: *const c_void,
    size: u32,
) -> Tresult {
    let msg = unsafe { message_from_attr(this) };
    let bytes = if data.is_null() || size == 0 {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(data as *const u8, size as usize) }.to_vec()
    };
    unsafe { (*msg).binaries.lock().unwrap() }.insert(attr_key(id), bytes);
    K_RESULT_OK
}
unsafe extern "system" fn attr_get_binary(
    this: *mut c_void,
    id: *const c_char,
    data: *mut *const c_void,
    size: *mut u32,
) -> Tresult {
    let msg = unsafe { message_from_attr(this) };
    let guard = unsafe { (*msg).binaries.lock().unwrap() };
    match guard.get(&attr_key(id)) {
        Some(found) => {
            unsafe { *data = found.as_ptr() as *const c_void };
            unsafe { *size = found.len() as u32 };
            K_RESULT_OK
        }
        None => K_RESULT_FALSE,
    }
}

// IBStream over memory (plugin state save/restore).
#[repr(C)]
pub struct MemoryStream {
    pub vtable: *const StreamVtable,
    pub refs: RefCount,
    pub data: std::sync::Mutex<(Vec<u8>, usize)>,
}

#[repr(C)]
pub struct StreamVtable {
    pub base: FUnknownVtable,
    pub read: unsafe extern "system" fn(*mut c_void, *mut c_void, i32, *mut i32) -> Tresult,
    pub write: unsafe extern "system" fn(*mut c_void, *mut c_void, i32, *mut i32) -> Tresult,
    pub seek: unsafe extern "system" fn(*mut c_void, i64, i32, *mut i64) -> Tresult,
    pub tell: unsafe extern "system" fn(*mut c_void, *mut i64) -> Tresult,
}

static STREAM_VTABLE: StreamVtable = StreamVtable {
    base: FUnknownVtable {
        query_interface: stream_query_interface,
        add_ref: stream_add_ref,
        release: stream_release,
    },
    read: stream_read,
    write: stream_write,
    seek: stream_seek,
    tell: stream_tell,
};

pub fn new_memory_stream(initial: Vec<u8>) -> *mut MemoryStream {
    Box::into_raw(Box::new(MemoryStream {
        vtable: &STREAM_VTABLE,
        refs: RefCount::new(),
        data: std::sync::Mutex::new((initial, 0)),
    }))
}

unsafe extern "system" fn stream_query_interface(
    this: *mut c_void,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let iid = unsafe { *iid };
    if iid == IID_FUNKNOWN || iid == IID_BSTREAM {
        unsafe { (*(this as *mut MemoryStream)).refs.add() };
        unsafe { *obj = this };
        K_RESULT_OK
    } else {
        unsafe { *obj = std::ptr::null_mut() };
        K_NO_INTERFACE
    }
}
unsafe extern "system" fn stream_add_ref(this: *mut c_void) -> u32 {
    unsafe { (*(this as *mut MemoryStream)).refs.add() }
}
unsafe extern "system" fn stream_release(this: *mut c_void) -> u32 {
    let stream = this as *mut MemoryStream;
    let remaining = unsafe { (*stream).refs.sub() };
    if remaining == 0 {
        drop(unsafe { Box::from_raw(stream) });
    }
    remaining
}
unsafe extern "system" fn stream_read(
    this: *mut c_void,
    buffer: *mut c_void,
    num_bytes: i32,
    num_bytes_read: *mut i32,
) -> Tresult {
    let stream = this as *mut MemoryStream;
    let mut guard = unsafe { (*stream).data.lock().unwrap() };
    let (data, pos) = &mut *guard;
    let available = data.len().saturating_sub(*pos);
    let count = available.min(num_bytes.max(0) as usize);
    if count > 0 {
        unsafe {
            std::ptr::copy_nonoverlapping(data.as_ptr().add(*pos), buffer as *mut u8, count)
        };
        *pos += count;
    }
    if !num_bytes_read.is_null() {
        unsafe { *num_bytes_read = count as i32 };
    }
    K_RESULT_OK
}
unsafe extern "system" fn stream_write(
    this: *mut c_void,
    buffer: *mut c_void,
    num_bytes: i32,
    num_bytes_written: *mut i32,
) -> Tresult {
    let stream = this as *mut MemoryStream;
    let mut guard = unsafe { (*stream).data.lock().unwrap() };
    let (data, pos) = &mut *guard;
    let count = num_bytes.max(0) as usize;
    if *pos + count > data.len() {
        data.resize(*pos + count, 0);
    }
    if count > 0 {
        unsafe {
            std::ptr::copy_nonoverlapping(buffer as *const u8, data.as_mut_ptr().add(*pos), count)
        };
        *pos += count;
    }
    if !num_bytes_written.is_null() {
        unsafe { *num_bytes_written = count as i32 };
    }
    K_RESULT_OK
}
unsafe extern "system" fn stream_seek(
    this: *mut c_void,
    pos: i64,
    mode: i32,
    result: *mut i64,
) -> Tresult {
    let stream = this as *mut MemoryStream;
    let mut guard = unsafe { (*stream).data.lock().unwrap() };
    let (data, cursor) = &mut *guard;
    let base = match mode {
        0 => 0i64,                    // kIBSeekSet
        1 => *cursor as i64,          // kIBSeekCur
        2 => data.len() as i64,       // kIBSeekEnd
        _ => return K_INVALID_ARGUMENT,
    };
    let next = (base + pos).max(0) as usize;
    *cursor = next;
    if !result.is_null() {
        unsafe { *result = next as i64 };
    }
    K_RESULT_OK
}
unsafe extern "system" fn stream_tell(this: *mut c_void, pos: *mut i64) -> Tresult {
    let stream = this as *mut MemoryStream;
    let guard = unsafe { (*stream).data.lock().unwrap() };
    if !pos.is_null() {
        unsafe { *pos = guard.1 as i64 };
    }
    K_RESULT_OK
}

// IComponentHandler: editor edits queue parameter changes for process().
pub struct ParamEdit {
    pub id: u32,
    pub value: f64,
}

#[repr(C)]
pub struct ComponentHandler {
    pub vtable: *const ComponentHandlerVtable,
    pub handler2_vtable: *const ComponentHandler2Vtable,
    pub handler3_vtable: *const ComponentHandler3Vtable,
    pub refs: RefCount,
    pub edits: std::sync::Arc<std::sync::Mutex<Vec<ParamEdit>>>,
    pub restart_flags: std::sync::Arc<std::sync::Mutex<i32>>,
}

#[repr(C)]
pub struct ComponentHandlerVtable {
    pub base: FUnknownVtable,
    pub begin_edit: unsafe extern "system" fn(*mut c_void, u32) -> Tresult,
    pub perform_edit: unsafe extern "system" fn(*mut c_void, u32, f64) -> Tresult,
    pub end_edit: unsafe extern "system" fn(*mut c_void, u32) -> Tresult,
    pub restart_component: unsafe extern "system" fn(*mut c_void, i32) -> Tresult,
}

/// IComponentHandler2: setDirty / requestOpenEditor / group edits.
/// Plugins that query this during initialize and get kNoInterface may
/// abort; answering it (and honouring requestOpenEditor via a private
/// restart bit) keeps them loading.
#[repr(C)]
pub struct ComponentHandler2Vtable {
    pub base: FUnknownVtable,
    pub set_dirty: unsafe extern "system" fn(*mut c_void, u8) -> Tresult,
    pub request_open_editor: unsafe extern "system" fn(*mut c_void, *const c_char) -> Tresult,
    pub start_group_edit: unsafe extern "system" fn(*mut c_void) -> Tresult,
    pub finish_group_edit: unsafe extern "system" fn(*mut c_void) -> Tresult,
}

/// IComponentHandler3: context menus. Returning null declines the menu.
#[repr(C)]
pub struct ComponentHandler3Vtable {
    pub base: FUnknownVtable,
    pub create_context_menu:
        unsafe extern "system" fn(*mut c_void, *mut c_void, u32) -> *mut c_void,
}

static HANDLER2_VTABLE: ComponentHandler2Vtable = ComponentHandler2Vtable {
    base: FUnknownVtable {
        query_interface: handler2_query_interface,
        add_ref: handler2_add_ref,
        release: handler2_release,
    },
    set_dirty: handler2_set_dirty,
    request_open_editor: handler2_request_open_editor,
    start_group_edit: handler2_start_group_edit,
    finish_group_edit: handler2_finish_group_edit,
};

static HANDLER3_VTABLE: ComponentHandler3Vtable = ComponentHandler3Vtable {
    base: FUnknownVtable {
        query_interface: handler3_query_interface,
        add_ref: handler3_add_ref,
        release: handler3_release,
    },
    create_context_menu: handler3_create_context_menu,
};

static HANDLER_VTABLE: ComponentHandlerVtable = ComponentHandlerVtable {
    base: FUnknownVtable {
        query_interface: handler_query_interface,
        add_ref: handler_add_ref,
        release: handler_release,
    },
    begin_edit: handler_begin_edit,
    perform_edit: handler_perform_edit,
    end_edit: handler_end_edit,
    restart_component: handler_restart,
};

pub fn new_component_handler(
    edits: std::sync::Arc<std::sync::Mutex<Vec<ParamEdit>>>,
    restart_flags: std::sync::Arc<std::sync::Mutex<i32>>,
) -> *mut ComponentHandler {
    Box::into_raw(Box::new(ComponentHandler {
        vtable: &HANDLER_VTABLE,
        handler2_vtable: &HANDLER2_VTABLE,
        handler3_vtable: &HANDLER3_VTABLE,
        refs: RefCount::new(),
        edits,
        restart_flags,
    }))
}

unsafe extern "system" fn handler_query_interface(
    this: *mut c_void,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let iid = unsafe { *iid };
    let handler = this as *mut ComponentHandler;
    if iid == IID_FUNKNOWN || iid == IID_COMPONENT_HANDLER {
        unsafe { (*handler).refs.add() };
        unsafe { *obj = this };
        K_RESULT_OK
    } else if iid == IID_COMPONENT_HANDLER2 {
        unsafe { (*handler).refs.add() };
        unsafe { *obj = &mut (*handler).handler2_vtable as *mut _ as *mut c_void };
        K_RESULT_OK
    } else if iid == IID_COMPONENT_HANDLER3 {
        unsafe { (*handler).refs.add() };
        unsafe { *obj = &mut (*handler).handler3_vtable as *mut _ as *mut c_void };
        K_RESULT_OK
    } else {
        unsafe { *obj = std::ptr::null_mut() };
        K_NO_INTERFACE
    }
}
unsafe fn handler_from2(this: *mut c_void) -> *mut ComponentHandler {
    unsafe { (this as *mut *const ComponentHandler2Vtable).sub(1) as *mut ComponentHandler }
}
unsafe fn handler_from3(this: *mut c_void) -> *mut ComponentHandler {
    unsafe { (this as *mut *const ComponentHandler3Vtable).sub(2) as *mut ComponentHandler }
}
unsafe extern "system" fn handler2_query_interface(
    this: *mut c_void,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    let handler = unsafe { handler_from2(this) };
    unsafe { handler_query_interface(handler as *mut c_void, iid, obj) }
}
unsafe extern "system" fn handler2_add_ref(this: *mut c_void) -> u32 {
    unsafe { handler_add_ref(handler_from2(this) as *mut c_void) }
}
unsafe extern "system" fn handler2_release(this: *mut c_void) -> u32 {
    unsafe { handler_release(handler_from2(this) as *mut c_void) }
}
unsafe extern "system" fn handler2_set_dirty(_this: *mut c_void, _state: u8) -> Tresult {
    K_RESULT_OK
}
unsafe extern "system" fn handler2_request_open_editor(
    this: *mut c_void,
    _name: *const c_char,
) -> Tresult {
    let handler = unsafe { handler_from2(this) };
    *unsafe { (*handler).restart_flags.lock().unwrap() } |= RESTART_REQUEST_OPEN_EDITOR;
    K_RESULT_OK
}
unsafe extern "system" fn handler2_start_group_edit(_this: *mut c_void) -> Tresult {
    K_RESULT_OK
}
unsafe extern "system" fn handler2_finish_group_edit(_this: *mut c_void) -> Tresult {
    K_RESULT_OK
}
unsafe extern "system" fn handler3_query_interface(
    this: *mut c_void,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    let handler = unsafe { handler_from3(this) };
    unsafe { handler_query_interface(handler as *mut c_void, iid, obj) }
}
unsafe extern "system" fn handler3_add_ref(this: *mut c_void) -> u32 {
    unsafe { handler_add_ref(handler_from3(this) as *mut c_void) }
}
unsafe extern "system" fn handler3_release(this: *mut c_void) -> u32 {
    unsafe { handler_release(handler_from3(this) as *mut c_void) }
}
unsafe extern "system" fn handler3_create_context_menu(
    _this: *mut c_void,
    _controller: *mut c_void,
    _param_id: u32,
) -> *mut c_void {
    // Decline: no host context menu.
    std::ptr::null_mut()
}
unsafe extern "system" fn handler_add_ref(this: *mut c_void) -> u32 {
    unsafe { (*(this as *mut ComponentHandler)).refs.add() }
}
unsafe extern "system" fn handler_release(this: *mut c_void) -> u32 {
    let handler = this as *mut ComponentHandler;
    let remaining = unsafe { (*handler).refs.sub() };
    if remaining == 0 {
        drop(unsafe { Box::from_raw(handler) });
    }
    remaining
}
unsafe extern "system" fn handler_begin_edit(_this: *mut c_void, _id: u32) -> Tresult {
    K_RESULT_OK
}
unsafe extern "system" fn handler_perform_edit(this: *mut c_void, id: u32, value: f64) -> Tresult {
    let handler = this as *mut ComponentHandler;
    unsafe { (*handler).edits.lock().unwrap() }.push(ParamEdit { id, value });
    K_RESULT_OK
}
unsafe extern "system" fn handler_end_edit(_this: *mut c_void, _id: u32) -> Tresult {
    K_RESULT_OK
}
unsafe extern "system" fn handler_restart(this: *mut c_void, flags: i32) -> Tresult {
    let handler = this as *mut ComponentHandler;
    *unsafe { (*handler).restart_flags.lock().unwrap() } |= flags;
    K_RESULT_OK
}

// IPlugFrame: editor resize requests resize the host window (Windows).
#[repr(C)]
pub struct PlugFrame {
    pub vtable: *const PlugFrameVtable,
    pub refs: RefCount,
    pub window: std::sync::Mutex<usize>,
}

#[repr(C)]
pub struct PlugFrameVtable {
    pub base: FUnknownVtable,
    pub resize_view: unsafe extern "system" fn(*mut c_void, *mut c_void, *mut ViewRect) -> Tresult,
}

static FRAME_VTABLE: PlugFrameVtable = PlugFrameVtable {
    base: FUnknownVtable {
        query_interface: frame_query_interface,
        add_ref: frame_add_ref,
        release: frame_release,
    },
    resize_view: frame_resize_view,
};

pub fn new_plug_frame() -> *mut PlugFrame {
    Box::into_raw(Box::new(PlugFrame {
        vtable: &FRAME_VTABLE,
        refs: RefCount::new(),
        window: std::sync::Mutex::new(0),
    }))
}

unsafe extern "system" fn frame_query_interface(
    this: *mut c_void,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let iid = unsafe { *iid };
    if iid == IID_FUNKNOWN || iid == IID_PLUG_FRAME {
        unsafe { (*(this as *mut PlugFrame)).refs.add() };
        unsafe { *obj = this };
        K_RESULT_OK
    } else {
        unsafe { *obj = std::ptr::null_mut() };
        K_NO_INTERFACE
    }
}
unsafe extern "system" fn frame_add_ref(this: *mut c_void) -> u32 {
    unsafe { (*(this as *mut PlugFrame)).refs.add() }
}
unsafe extern "system" fn frame_release(this: *mut c_void) -> u32 {
    let frame = this as *mut PlugFrame;
    let remaining = unsafe { (*frame).refs.sub() };
    if remaining == 0 {
        drop(unsafe { Box::from_raw(frame) });
    }
    remaining
}
unsafe extern "system" fn frame_resize_view(
    this: *mut c_void,
    view: *mut c_void,
    rect: *mut ViewRect,
) -> Tresult {
    if rect.is_null() || view.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let frame = this as *mut PlugFrame;
    let window = *unsafe { (*frame).window.lock().unwrap() };
    let rect = unsafe { *rect };
    // Same call stack: resize host window, then notify the view.
    crate::editor::resize_host_window(window, rect.right - rect.left, rect.bottom - rect.top);
    let vtable = unsafe { *(view as *const *const PlugViewIface) };
    let mut new_rect = ViewRect {
        left: 0,
        top: 0,
        right: rect.right - rect.left,
        bottom: rect.bottom - rect.top,
    };
    unsafe { ((*vtable).on_size)(view, &mut new_rect) }
}

// IParameterChanges / IParamValueQueue for one process() call.
#[repr(C)]
pub struct ParamChanges {
    pub vtable: *const ParamChangesVtable,
    pub refs: RefCount,
    pub queues: Vec<*mut ParamQueue>,
}

#[repr(C)]
pub struct ParamChangesVtable {
    pub base: FUnknownVtable,
    pub get_parameter_count: unsafe extern "system" fn(*mut c_void) -> i32,
    pub get_parameter_data: unsafe extern "system" fn(*mut c_void, i32) -> *mut c_void,
    pub add_parameter_data:
        unsafe extern "system" fn(*mut c_void, *const u32, *mut i32) -> *mut c_void,
}

#[repr(C)]
pub struct ParamQueue {
    pub vtable: *const ParamQueueVtable,
    pub refs: RefCount,
    pub id: u32,
    pub points: Vec<(i32, f64)>,
}

#[repr(C)]
pub struct ParamQueueVtable {
    pub base: FUnknownVtable,
    pub get_parameter_id: unsafe extern "system" fn(*mut c_void) -> u32,
    pub get_point_count: unsafe extern "system" fn(*mut c_void) -> i32,
    pub get_point: unsafe extern "system" fn(*mut c_void, i32, *mut i32, *mut f64) -> Tresult,
    pub add_point: unsafe extern "system" fn(*mut c_void, i32, f64, *mut i32) -> Tresult,
}

static PARAM_CHANGES_VTABLE: ParamChangesVtable = ParamChangesVtable {
    base: FUnknownVtable {
        query_interface: param_changes_query_interface,
        add_ref: param_changes_add_ref,
        release: param_changes_release,
    },
    get_parameter_count: param_changes_count,
    get_parameter_data: param_changes_data,
    add_parameter_data: param_changes_add,
};

static PARAM_QUEUE_VTABLE: ParamQueueVtable = ParamQueueVtable {
    base: FUnknownVtable {
        query_interface: param_queue_query_interface,
        add_ref: param_queue_add_ref,
        release: param_queue_release,
    },
    get_parameter_id: param_queue_id,
    get_point_count: param_queue_point_count,
    get_point: param_queue_get_point,
    add_point: param_queue_add_point,
};

pub fn new_param_changes(edits: &[ParamEdit]) -> *mut ParamChanges {
    let mut queues: Vec<*mut ParamQueue> = Vec::new();
    for edit in edits {
        if let Some(queue) = queues.iter().find(|q| unsafe { (***q).id } == edit.id) {
            unsafe { (**queue).points.push((0, edit.value)) };
        } else {
            queues.push(Box::into_raw(Box::new(ParamQueue {
                vtable: &PARAM_QUEUE_VTABLE,
                refs: RefCount::new(),
                id: edit.id,
                points: vec![(0, edit.value)],
            })));
        }
    }
    Box::into_raw(Box::new(ParamChanges {
        vtable: &PARAM_CHANGES_VTABLE,
        refs: RefCount::new(),
        queues,
    }))
}

unsafe extern "system" fn param_changes_query_interface(
    this: *mut c_void,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    // IParameterChanges identity is not negotiated by plugins in practice;
    // answer FUnknown and the interface itself.
    unsafe { (*(this as *mut ParamChanges)).refs.add() };
    unsafe { *obj = this };
    K_RESULT_OK
}
unsafe extern "system" fn param_changes_add_ref(this: *mut c_void) -> u32 {
    unsafe { (*(this as *mut ParamChanges)).refs.add() }
}
unsafe extern "system" fn param_changes_release(this: *mut c_void) -> u32 {
    let changes = this as *mut ParamChanges;
    let remaining = unsafe { (*changes).refs.sub() };
    if remaining == 0 {
        let boxed = unsafe { Box::from_raw(changes) };
        for queue in &boxed.queues {
            unsafe { release(*queue as *mut c_void) };
        }
        drop(boxed);
    }
    remaining
}
unsafe extern "system" fn param_changes_count(this: *mut c_void) -> i32 {
    unsafe { (*(this as *mut ParamChanges)).queues.len() as i32 }
}
unsafe extern "system" fn param_changes_data(this: *mut c_void, index: i32) -> *mut c_void {
    let changes = this as *mut ParamChanges;
    match unsafe { (&(*changes).queues).get(index as usize) } {
        Some(queue) => *queue as *mut c_void,
        None => std::ptr::null_mut(),
    }
}
unsafe extern "system" fn param_changes_add(
    this: *mut c_void,
    id: *const u32,
    index: *mut i32,
) -> *mut c_void {
    let changes = this as *mut ParamChanges;
    let id = unsafe { *id };
    if let Some((pos, queue)) = unsafe { (*changes).queues.iter().enumerate() }
        .find(|(_, q)| unsafe { (***q).id } == id)
    {
        if !index.is_null() {
            unsafe { *index = pos as i32 };
        }
        return *queue as *mut c_void;
    }
    let queue = Box::into_raw(Box::new(ParamQueue {
        vtable: &PARAM_QUEUE_VTABLE,
        refs: RefCount::new(),
        id,
        points: Vec::new(),
    }));
    unsafe { (*changes).queues.push(queue) };
    if !index.is_null() {
        unsafe { *index = (unsafe { (*changes).queues.len() } - 1) as i32 };
    }
    queue as *mut c_void
}
unsafe extern "system" fn param_queue_query_interface(
    this: *mut c_void,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    unsafe { (*(this as *mut ParamQueue)).refs.add() };
    unsafe { *obj = this };
    K_RESULT_OK
}
unsafe extern "system" fn param_queue_add_ref(this: *mut c_void) -> u32 {
    unsafe { (*(this as *mut ParamQueue)).refs.add() }
}
unsafe extern "system" fn param_queue_release(this: *mut c_void) -> u32 {
    let queue = this as *mut ParamQueue;
    let remaining = unsafe { (*queue).refs.sub() };
    if remaining == 0 {
        drop(unsafe { Box::from_raw(queue) });
    }
    remaining
}
unsafe extern "system" fn param_queue_id(this: *mut c_void) -> u32 {
    unsafe { (*(this as *mut ParamQueue)).id }
}
unsafe extern "system" fn param_queue_point_count(this: *mut c_void) -> i32 {
    unsafe { (*(this as *mut ParamQueue)).points.len() as i32 }
}
unsafe extern "system" fn param_queue_get_point(
    this: *mut c_void,
    index: i32,
    sample_offset: *mut i32,
    value: *mut f64,
) -> Tresult {
    let queue = this as *mut ParamQueue;
    match unsafe { (&(*queue).points).get(index as usize) } {
        Some((offset, v)) => {
            if !sample_offset.is_null() {
                unsafe { *sample_offset = *offset };
            }
            if !value.is_null() {
                unsafe { *value = *v };
            }
            K_RESULT_OK
        }
        None => K_INVALID_ARGUMENT,
    }
}
unsafe extern "system" fn param_queue_add_point(
    this: *mut c_void,
    sample_offset: i32,
    value: f64,
    index: *mut i32,
) -> Tresult {
    let queue = this as *mut ParamQueue;
    unsafe { (*queue).points.push((sample_offset, value)) };
    if !index.is_null() {
        unsafe { *index = (unsafe { (*queue).points.len() } - 1) as i32 };
    }
    K_RESULT_OK
}

// Empty IEventList for ProcessData: plugins must never receive null
// input/output event lists (some dereference them unconditionally and
// fail process() with kNoInterface-style errors).
#[repr(C)]
pub struct EmptyEventList {
    pub vtable: *const EventListVtable,
    pub refs: RefCount,
}

#[repr(C)]
pub struct EventListVtable {
    pub base: FUnknownVtable,
    pub get_event_count: unsafe extern "system" fn(*mut c_void) -> i32,
    pub get_event: unsafe extern "system" fn(*mut c_void, i32, *mut c_void) -> Tresult,
    pub add_event: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
}

static EVENT_LIST_VTABLE: EventListVtable = EventListVtable {
    base: FUnknownVtable {
        query_interface: event_list_query_interface,
        add_ref: event_list_add_ref,
        release: event_list_release,
    },
    get_event_count: event_list_count,
    get_event: event_list_get,
    add_event: event_list_add,
};

pub fn new_empty_event_list() -> *mut EmptyEventList {
    Box::into_raw(Box::new(EmptyEventList {
        vtable: &EVENT_LIST_VTABLE,
        refs: RefCount::new(),
    }))
}

unsafe extern "system" fn event_list_query_interface(
    this: *mut c_void,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let iid = unsafe { *iid };
    if iid == IID_FUNKNOWN || iid == IID_EVENT_LIST {
        unsafe { (*(this as *mut EmptyEventList)).refs.add() };
        unsafe { *obj = this };
        K_RESULT_OK
    } else {
        unsafe { *obj = std::ptr::null_mut() };
        K_NO_INTERFACE
    }
}
unsafe extern "system" fn event_list_add_ref(this: *mut c_void) -> u32 {
    unsafe { (*(this as *mut EmptyEventList)).refs.add() }
}
unsafe extern "system" fn event_list_release(this: *mut c_void) -> u32 {
    let list = this as *mut EmptyEventList;
    let remaining = unsafe { (*list).refs.sub() };
    if remaining == 0 {
        drop(unsafe { Box::from_raw(list) });
    }
    remaining
}
unsafe extern "system" fn event_list_count(_this: *mut c_void) -> i32 {
    0
}
unsafe extern "system" fn event_list_get(
    _this: *mut c_void,
    _index: i32,
    _event: *mut c_void,
) -> Tresult {
    K_RESULT_FALSE
}
unsafe extern "system" fn event_list_add(_this: *mut c_void, _event: *mut c_void) -> Tresult {
    K_RESULT_FALSE
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tresult_decode_names_codes() {
        assert_eq!(tresult_decode(K_RESULT_OK), "kResultOk (0x00000000 / 0)");
        assert_eq!(tresult_decode(K_RESULT_FALSE), "kResultFalse (0x00000001 / 1)");
        assert_eq!(
            tresult_decode(K_NO_INTERFACE),
            "kNoInterface (0x80004002 / -2147467262)"
        );
        assert_eq!(
            tresult_decode(K_NOT_IMPLEMENTED),
            "kNotImplemented (0x80004001 / -2147467263)"
        );
        assert_eq!(
            tresult_decode(K_INVALID_ARGUMENT),
            "kInvalidArgument (0x80070057 / -2147024809)"
        );
        assert!(tresult_decode(12345).starts_with("unknownTresult (0x00003039 / 12345)"));
    }

    #[test]
    fn tuid_windows_com_layout_matches_guid_bytes() {
        // add44: FUnknown must equal the COM IUnknown GUID
        // {00000000-0000-0000-C000-000000000046} in memory on Windows.
        assert_eq!(
            tuid_com(0x00000000, 0x00000000, 0xC0000000, 0x00000046),
            [
                0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x46
            ]
        );
        // IComponent {E831FF31-F2D5-4301-928E-BBEE25697802} in memory.
        assert_eq!(
            tuid_com(0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802),
            [
                0x31, 0xFF, 0x31, 0xE8, 0xD5, 0xF2, 0x01, 0x43, 0x92, 0x8E, 0xBB, 0xEE, 0x25,
                0x69, 0x78, 0x02
            ]
        );
        // The flat form is a different byte string: using it on Windows
        // is exactly the kNoInterface defect.
        assert_ne!(
            tuid_com(0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802),
            tuid_flat(0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802)
        );
        // tuid() selects the platform layout.
        if cfg!(windows) {
            assert_eq!(IID_COMPONENT, tuid_com(0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802));
        } else {
            assert_eq!(IID_COMPONENT, tuid_flat(0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802));
        }
    }

    #[test]
    fn handler2_and_3_query_interface() {
        let edits = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let flags = std::sync::Arc::new(std::sync::Mutex::new(0i32));
        let handler = new_component_handler(edits, flags.clone());
        unsafe {
            let h2 = query_interface(handler as *mut c_void, &IID_COMPONENT_HANDLER2);
            assert!(!h2.is_null());
            let vt2 = *(h2 as *const *const ComponentHandler2Vtable);
            assert_eq!(((*vt2).set_dirty)(h2, 1), K_RESULT_OK);
            assert_eq!(((*vt2).start_group_edit)(h2), K_RESULT_OK);
            assert_eq!(((*vt2).finish_group_edit)(h2), K_RESULT_OK);
            assert_eq!(
                ((*vt2).request_open_editor)(h2, std::ptr::null()),
                K_RESULT_OK
            );
            assert_eq!(*flags.lock().unwrap(), RESTART_REQUEST_OPEN_EDITOR);
            // Cross-query back to handler / handler3 from handler2 pointer.
            let back = query_interface(h2, &IID_COMPONENT_HANDLER);
            assert_eq!(back, handler as *mut c_void);
            release(back);
            let h3 = query_interface(h2, &IID_COMPONENT_HANDLER3);
            assert!(!h3.is_null());
            let vt3 = *(h3 as *const *const ComponentHandler3Vtable);
            assert!(((*vt3).create_context_menu)(h3, std::ptr::null_mut(), 0).is_null());
            release(h3);
            release(h2);
            release(handler as *mut c_void);
        }
    }

    #[test]
    fn host_create_instance_unknown_is_result_false() {
        let host = new_host_application();
        unsafe {
            let unknown = tuid(1, 2, 3, 4);
            let mut obj: *mut c_void = 0x1 as *mut c_void;
            let result = host_create_instance(host as *mut c_void, &unknown, &unknown, &mut obj);
            assert_eq!(result, K_RESULT_FALSE);
            assert!(obj.is_null());
            // isPlugInterfaceSupported covers handler2/3.
            let support = query_interface(host as *mut c_void, &IID_PLUG_INTERFACE_SUPPORT);
            assert!(!support.is_null());
            let svt = *(support as *const *const PlugInterfaceSupportVtable);
            assert_eq!(
                ((*svt).is_interface_supported)(support, &IID_COMPONENT_HANDLER2),
                K_RESULT_OK
            );
            assert_eq!(
                ((*svt).is_interface_supported)(support, &IID_COMPONENT_HANDLER3),
                K_RESULT_OK
            );
            release(support);
            release(host as *mut c_void);
        }
    }

    #[test]
    fn empty_event_list_behaviour() {
        let list = new_empty_event_list();
        unsafe {
            let vt = *(list as *const *const EventListVtable);
            assert_eq!(((*vt).get_event_count)(list as *mut c_void), 0);
            assert_eq!(
                ((*vt).get_event)(list as *mut c_void, 0, std::ptr::null_mut()),
                K_RESULT_FALSE
            );
            assert_eq!(
                ((*vt).add_event)(list as *mut c_void, std::ptr::null_mut()),
                K_RESULT_FALSE
            );
            let q = query_interface(list as *mut c_void, &IID_EVENT_LIST);
            assert_eq!(q, list as *mut c_void);
            release(q);
            let f = query_interface(list as *mut c_void, &IID_FUNKNOWN);
            assert_eq!(f, list as *mut c_void);
            release(f);
            release(list as *mut c_void);
        }
    }
}
