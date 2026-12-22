// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Minimal ASIO host ABI, declared from scratch. No Steinberg ASIO SDK
// header or code is bundled or copied: the IASIO vtable order, the
// buffer/channel info layouts and the callback signatures below are the
// factual binary interface every ASIO driver exposes, restated in Rust
// so the driver COM object can be called. ASIO is a Steinberg trademark;
// this module only interoperates with drivers the user installed.
//
// Driver discovery follows the documented Windows convention: one
// subkey per driver under HKLM\SOFTWARE\ASIO, holding a "CLSID" string
// value and an optional "Description". The driver is created with
// CoCreateInstance using the CLSID as the interface id, which is how
// ASIO drivers expect to be instantiated (they expose no separate
// published IID).

#![cfg(windows)]

use std::ffi::c_void;

pub type AsioBool = i32;
pub type AsioError = i32;
pub const ASE_OK: AsioError = 0;
pub const ASE_SUCCESS: AsioError = 0x3f4847a0u32 as i32;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Guid {
    pub data1: u32,
    pub data2: u16,
    pub data3: u16,
    pub data4: [u8; 8],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct AsioBufferInfo {
    pub is_input: i32,
    pub channel_num: i32,
    pub buffers: [*mut c_void; 2],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct AsioChannelInfo {
    pub channel: i32,
    pub is_input: i32,
    pub is_active: i32,
    pub channel_group: i32,
    pub sample_type: i32,
    pub name: [u8; 32],
}

impl AsioChannelInfo {
    pub fn new(channel: i32, is_input: bool) -> Self {
        Self {
            channel,
            is_input: if is_input { 1 } else { 0 },
            is_active: 0,
            channel_group: 0,
            sample_type: -1,
            name: [0; 32],
        }
    }
    pub fn name_string(&self) -> String {
        let end = self.name.iter().position(|&c| c == 0).unwrap_or(32);
        String::from_utf8_lossy(&self.name[..end]).into_owned()
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct AsioClockSource {
    pub index: i32,
    pub associated_channel: i32,
    pub associated_group: i32,
    pub is_current_source: i32,
    pub name: [u8; 32],
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct AsioSamples {
    pub hi: u32,
    pub lo: u32,
}

pub type BufferSwitchFn = unsafe extern "C" fn(double_buffer_index: i32, direct_process: AsioBool);
pub type SampleRateDidChangeFn = unsafe extern "C" fn(sample_rate: f64);
pub type AsioMessageFn =
    unsafe extern "C" fn(selector: i32, value: i32, message: *mut c_void, opt: *mut f64) -> i32;
pub type BufferSwitchTimeInfoFn = unsafe extern "C" fn(
    params: *mut c_void,
    double_buffer_index: i32,
    direct_process: AsioBool,
) -> *mut c_void;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct AsioCallbacks {
    pub buffer_switch: BufferSwitchFn,
    pub sample_rate_did_change: SampleRateDidChangeFn,
    pub asio_message: AsioMessageFn,
    pub buffer_switch_time_info: BufferSwitchTimeInfoFn,
}

/// IASIO vtable in driver order, after the three IUnknown entries.
#[repr(C)]
pub struct IAsioVtbl {
    pub query_interface:
        unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32,
    pub add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    pub release: unsafe extern "system" fn(*mut c_void) -> u32,
    pub init: unsafe extern "system" fn(*mut c_void, *mut c_void) -> AsioBool,
    pub get_driver_name: unsafe extern "system" fn(*mut c_void, *mut u8),
    pub get_driver_version: unsafe extern "system" fn(*mut c_void) -> i32,
    pub get_error_message: unsafe extern "system" fn(*mut c_void, *mut u8),
    pub start: unsafe extern "system" fn(*mut c_void) -> AsioError,
    pub stop: unsafe extern "system" fn(*mut c_void) -> AsioError,
    pub get_channels: unsafe extern "system" fn(*mut c_void, *mut i32, *mut i32) -> AsioError,
    pub get_latencies: unsafe extern "system" fn(*mut c_void, *mut i32, *mut i32) -> AsioError,
    pub get_buffer_size:
        unsafe extern "system" fn(*mut c_void, *mut i32, *mut i32, *mut i32, *mut i32) -> AsioError,
    pub can_sample_rate: unsafe extern "system" fn(*mut c_void, f64) -> AsioError,
    pub get_sample_rate: unsafe extern "system" fn(*mut c_void, *mut f64) -> AsioError,
    pub set_sample_rate: unsafe extern "system" fn(*mut c_void, f64) -> AsioError,
    pub get_clock_sources:
        unsafe extern "system" fn(*mut c_void, *mut AsioClockSource, *mut i32) -> AsioError,
    pub set_clock_source: unsafe extern "system" fn(*mut c_void, i32) -> AsioError,
    pub get_sample_position:
        unsafe extern "system" fn(*mut c_void, *mut AsioSamples, *mut AsioSamples) -> AsioError,
    pub get_channel_info:
        unsafe extern "system" fn(*mut c_void, *mut AsioChannelInfo) -> AsioError,
    pub create_buffers: unsafe extern "system" fn(
        *mut c_void,
        *mut AsioBufferInfo,
        i32,
        i32,
        *mut AsioCallbacks,
    ) -> AsioError,
    pub dispose_buffers: unsafe extern "system" fn(*mut c_void) -> AsioError,
    pub control_panel: unsafe extern "system" fn(*mut c_void) -> AsioError,
    pub future: unsafe extern "system" fn(*mut c_void, i32, *mut c_void) -> AsioError,
    pub output_ready: unsafe extern "system" fn(*mut c_void) -> AsioError,
}

#[link(name = "ole32")]
unsafe extern "system" {
    fn CoInitializeEx(reserved: *mut c_void, co_init: u32) -> i32;
    fn CoUninitialize();
    fn CoCreateInstance(
        clsid: *const Guid,
        outer: *mut c_void,
        cls_context: u32,
        iid: *const Guid,
        out: *mut *mut c_void,
    ) -> i32;
    fn CLSIDFromString(lpsz: *const u16, clsid: *mut Guid) -> i32;
}

const COINIT_APARTMENTTHREADED: u32 = 0x2;
const CLSCTX_INPROC_SERVER: u32 = 0x1;
const S_FALSE: i32 = 1;
const RPC_E_CHANGED_MODE: i32 = 0x80010106u32 as i32;

#[link(name = "advapi32")]
unsafe extern "system" {
    fn RegOpenKeyExW(
        key: *mut c_void,
        sub_key: *const u16,
        options: u32,
        desired: u32,
        out: *mut *mut c_void,
    ) -> i32;
    fn RegEnumKeyExW(
        key: *mut c_void,
        index: u32,
        name: *mut u16,
        name_len: *mut u32,
        reserved: *mut u32,
        class: *mut u16,
        class_len: *mut u32,
        last_write: *mut u64,
    ) -> i32;
    fn RegQueryValueExW(
        key: *mut c_void,
        value_name: *const u16,
        reserved: *mut u32,
        value_type: *mut u32,
        data: *mut u8,
        data_len: *mut u32,
    ) -> i32;
    fn RegCloseKey(key: *mut c_void) -> i32;
}

const HKEY_LOCAL_MACHINE: *mut c_void = 0x80000002usize as *mut c_void;
const KEY_READ: u32 = 0x20019;
const KEY_WOW64_64KEY: u32 = 0x0100;
const REG_SZ: u32 = 1;
const ERROR_SUCCESS: i32 = 0;
const ERROR_NO_MORE_ITEMS: i32 = 259;

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn read_reg_string(key: *mut c_void, value_name: &str) -> Option<String> {
    let name = wide(value_name);
    let mut value_type: u32 = 0;
    let mut data_len: u32 = 0;
    let rc = unsafe {
        RegQueryValueExW(
            key,
            name.as_ptr(),
            std::ptr::null_mut(),
            &mut value_type,
            std::ptr::null_mut(),
            &mut data_len,
        )
    };
    if rc != ERROR_SUCCESS || value_type != REG_SZ || data_len < 2 || data_len > 8192 {
        return None;
    }
    let mut buf = vec![0u16; (data_len as usize).div_ceil(2)];
    let rc = unsafe {
        RegQueryValueExW(
            key,
            name.as_ptr(),
            std::ptr::null_mut(),
            &mut value_type,
            buf.as_mut_ptr() as *mut u8,
            &mut data_len,
        )
    };
    if rc != ERROR_SUCCESS {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let text = String::from_utf16_lossy(&buf[..end]).trim().to_string();
    if text.is_empty() { None } else { Some(text) }
}

pub struct RegistryDriver {
    pub clsid: String,
    pub name: String,
    pub description: Option<String>,
}

/// Enumerate HKLM\SOFTWARE\ASIO (64-bit view; a 64-bit process cannot
/// load a 32-bit in-process driver, so 32-bit registrations are not
/// offered as selectable). Missing key = no drivers, not an error.
pub fn enumerate_registry_drivers() -> Vec<RegistryDriver> {
    let mut out = Vec::new();
    let path = wide("SOFTWARE\\ASIO");
    let mut root: *mut c_void = std::ptr::null_mut();
    let rc = unsafe {
        RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            path.as_ptr(),
            0,
            KEY_READ | KEY_WOW64_64KEY,
            &mut root,
        )
    };
    if rc != ERROR_SUCCESS {
        return out;
    }
    let mut index: u32 = 0;
    loop {
        let mut name_buf = [0u16; 256];
        let mut name_len: u32 = name_buf.len() as u32;
        let rc = unsafe {
            RegEnumKeyExW(
                root,
                index,
                name_buf.as_mut_ptr(),
                &mut name_len,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if rc == ERROR_NO_MORE_ITEMS {
            break;
        }
        index += 1;
        if rc != ERROR_SUCCESS {
            continue;
        }
        let sub_name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
        let sub_path = wide(&sub_name);
        let mut sub: *mut c_void = std::ptr::null_mut();
        let rc = unsafe {
            RegOpenKeyExW(root, sub_path.as_ptr(), 0, KEY_READ | KEY_WOW64_64KEY, &mut sub)
        };
        if rc != ERROR_SUCCESS {
            continue;
        }
        let clsid = read_reg_string(sub, "CLSID");
        let description = read_reg_string(sub, "Description");
        unsafe { RegCloseKey(sub) };
        if let Some(clsid) = clsid {
            if parse_clsid(&clsid).is_some() {
                out.push(RegistryDriver {
                    clsid,
                    name: sub_name,
                    description,
                });
            }
        }
    }
    unsafe { RegCloseKey(root) };
    out
}

pub fn parse_clsid(text: &str) -> Option<Guid> {
    let w = wide(text.trim());
    let mut guid = Guid {
        data1: 0,
        data2: 0,
        data3: 0,
        data4: [0; 8],
    };
    let rc = unsafe { CLSIDFromString(w.as_ptr(), &mut guid) };
    if rc == 0 { Some(guid) } else { None }
}

/// RAII COM apartment for the dedicated driver thread. ASIO drivers are
/// apartment-threaded in practice; init/start/stop/dispose all happen on
/// the thread that created the object, while bufferSwitch arrives on
/// the driver's own realtime thread.
pub struct ComApartment {
    initialized: bool,
}

impl ComApartment {
    pub fn new() -> Result<Self, String> {
        let hr = unsafe { CoInitializeEx(std::ptr::null_mut(), COINIT_APARTMENTTHREADED) };
        if hr == 0 || hr == S_FALSE {
            Ok(Self { initialized: true })
        } else if hr == RPC_E_CHANGED_MODE {
            // Thread already in another apartment; driver creation can
            // still be attempted, we just must not uninitialize.
            Ok(Self { initialized: false })
        } else {
            Err(format!("stage=com-init hresult=0x{:08X}", hr as u32))
        }
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        if self.initialized {
            unsafe { CoUninitialize() };
        }
    }
}

/// Owning wrapper around the driver COM object. Only touched from the
/// driver thread (creation, init, start, stop, dispose, release); the
/// realtime callback reads the buffer pointers captured at
/// createBuffers time, never this object.
pub struct AsioDriver {
    ptr: *mut c_void,
}

impl AsioDriver {
    pub fn create(clsid_text: &str) -> Result<Self, String> {
        let clsid = parse_clsid(clsid_text)
            .ok_or_else(|| format!("stage=clsid-parse clsid={clsid_text}"))?;
        let mut ptr: *mut c_void = std::ptr::null_mut();
        // riid == clsid: the instantiation form ASIO drivers implement.
        let hr = unsafe {
            CoCreateInstance(
                &clsid,
                std::ptr::null_mut(),
                CLSCTX_INPROC_SERVER,
                &clsid,
                &mut ptr,
            )
        };
        if hr != 0 || ptr.is_null() {
            return Err(format!(
                "stage=create-instance hresult=0x{:08X} clsid={clsid_text} guidance=ドライバDLLの登録・ビット数（64bit）を確認してください",
                hr as u32
            ));
        }
        Ok(Self { ptr })
    }

    fn vtbl(&self) -> &IAsioVtbl {
        unsafe { &**(self.ptr as *const *const IAsioVtbl) }
    }

    pub fn init(&self) -> bool {
        // sysRef is the host window handle on Windows; null is accepted
        // by drivers that do not need a parent window for init.
        unsafe { (self.vtbl().init)(self.ptr, std::ptr::null_mut()) != 0 }
    }

    pub fn driver_name(&self) -> String {
        let mut buf = [0u8; 64];
        unsafe { (self.vtbl().get_driver_name)(self.ptr, buf.as_mut_ptr()) };
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf8_lossy(&buf[..end]).into_owned()
    }

    pub fn error_message(&self) -> String {
        let mut buf = [0u8; 256];
        unsafe { (self.vtbl().get_error_message)(self.ptr, buf.as_mut_ptr()) };
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf8_lossy(&buf[..end]).into_owned()
    }

    pub fn channels(&self) -> Result<(i32, i32), AsioError> {
        let (mut inputs, mut outputs) = (0i32, 0i32);
        let rc = unsafe { (self.vtbl().get_channels)(self.ptr, &mut inputs, &mut outputs) };
        if rc == ASE_OK {
            Ok((inputs, outputs))
        } else {
            Err(rc)
        }
    }

    pub fn buffer_size(&self) -> Result<(i32, i32, i32, i32), AsioError> {
        let (mut min, mut max, mut preferred, mut granularity) = (0, 0, 0, 0);
        let rc = unsafe {
            (self.vtbl().get_buffer_size)(
                self.ptr,
                &mut min,
                &mut max,
                &mut preferred,
                &mut granularity,
            )
        };
        if rc == ASE_OK {
            Ok((min, max, preferred, granularity))
        } else {
            Err(rc)
        }
    }

    pub fn can_sample_rate(&self, rate: f64) -> bool {
        unsafe { (self.vtbl().can_sample_rate)(self.ptr, rate) == ASE_OK }
    }

    pub fn sample_rate(&self) -> Result<f64, AsioError> {
        let mut rate = 0.0f64;
        let rc = unsafe { (self.vtbl().get_sample_rate)(self.ptr, &mut rate) };
        if rc == ASE_OK { Ok(rate) } else { Err(rc) }
    }

    pub fn set_sample_rate(&self, rate: f64) -> AsioError {
        unsafe { (self.vtbl().set_sample_rate)(self.ptr, rate) }
    }

    pub fn channel_info(&self, channel: i32, is_input: bool) -> Result<AsioChannelInfo, AsioError> {
        let mut info = AsioChannelInfo::new(channel, is_input);
        let rc = unsafe { (self.vtbl().get_channel_info)(self.ptr, &mut info) };
        if rc == ASE_OK { Ok(info) } else { Err(rc) }
    }

    pub fn create_buffers(
        &self,
        infos: &mut [AsioBufferInfo],
        buffer_size: i32,
        callbacks: &mut AsioCallbacks,
    ) -> AsioError {
        unsafe {
            (self.vtbl().create_buffers)(
                self.ptr,
                infos.as_mut_ptr(),
                infos.len() as i32,
                buffer_size,
                callbacks,
            )
        }
    }

    pub fn start(&self) -> AsioError {
        unsafe { (self.vtbl().start)(self.ptr) }
    }

    pub fn stop(&self) -> AsioError {
        unsafe { (self.vtbl().stop)(self.ptr) }
    }

    pub fn dispose_buffers(&self) -> AsioError {
        unsafe { (self.vtbl().dispose_buffers)(self.ptr) }
    }

    pub fn output_ready(&self) -> AsioError {
        unsafe { (self.vtbl().output_ready)(self.ptr) }
    }

    /// Raw (object, outputReady) pair for the realtime callback, which
    /// must call outputReady after writing output buffers when the
    /// probe in the driver thread returned ASE_OK. Valid only while
    /// this driver object is alive (between createBuffers and
    /// disposeBuffers), which the session lifecycle guarantees.
    pub fn output_ready_entry(
        &self,
    ) -> (usize, unsafe extern "system" fn(*mut c_void) -> AsioError) {
        (self.ptr as usize, self.vtbl().output_ready)
    }
}

impl Drop for AsioDriver {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe { (self.vtbl().release)(self.ptr) };
            self.ptr = std::ptr::null_mut();
        }
    }
}
