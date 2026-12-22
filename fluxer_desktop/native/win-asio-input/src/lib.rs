// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ASIO input capture for Windows: enumerate drivers from
// HKLM\SOFTWARE\ASIO, load the chosen driver as a COM object, run its
// bufferSwitch realtime callback, convert the first two input channels
// (one channel duplicated to stereo) to interleaved Float32, and hand
// main a 48 kHz stereo stream via drainSamples(). No Steinberg SDK
// code or headers: asio.rs restates the factual driver ABI.
//
// One capture session at a time: ASIO drivers are exclusive devices,
// and the callback ABI carries no user-data pointer, so a second
// concurrent session could not be told apart in bufferSwitch anyway.
// Starting while a session runs is an explicit error, never a silent
// takeover. Non-Windows builds compile to an empty driver list and an
// explicit start error; index.js does not even load the binding there.

mod asio;
// Conversion is only called from the Windows callback; the pure
// functions still compile and unit-test on every platform.
#[cfg_attr(not(windows), allow(dead_code))]
mod convert;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

pub const OUTPUT_SAMPLE_RATE: u32 = 48000;
pub const OUTPUT_CHANNELS: u32 = 2;

// ---- ring + resampler (pure, unit-tested on every platform) -------------

#[cfg_attr(not(windows), allow(dead_code))]
struct RingState {
    /// Interleaved stereo Float32 at the driver's native rate.
    samples: VecDeque<f32>,
    capacity_frames: usize,
    dropped_frames: u64,
    /// Fractional native-frame position of the next 48 kHz output frame,
    /// relative to the ring front. Kept in [0, 1) by normalization.
    resample_pos: f64,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl RingState {
    fn new(native_rate: u32) -> Self {
        // Two seconds of native-rate stereo: far beyond the main-side
        // 10 ms drain cadence, bounded so a stalled consumer drops
        // oldest audio (counted) instead of growing without limit.
        let capacity_frames = (native_rate as usize).saturating_mul(2).max(4096);
        Self {
            samples: VecDeque::with_capacity(capacity_frames * 2),
            capacity_frames,
            dropped_frames: 0,
            resample_pos: 0.0,
        }
    }

    fn push_interleaved_stereo(&mut self, frames: &[(f32, f32)]) {
        for &(l, r) in frames {
            if self.samples.len() / 2 >= self.capacity_frames {
                self.samples.pop_front();
                self.samples.pop_front();
                self.dropped_frames += 1;
            }
            self.samples.push_back(l);
            self.samples.push_back(r);
        }
    }

    /// Drain up to `max_out_frames` of 48 kHz interleaved stereo.
    /// Linear interpolation from the native rate; identity at 48 kHz.
    /// The final native frame is held until a successor arrives so
    /// interpolation never extrapolates.
    fn drain_48k(&mut self, native_rate: u32, max_out_frames: usize) -> Vec<f32> {
        let mut out = Vec::with_capacity(max_out_frames * 2);
        if native_rate == OUTPUT_SAMPLE_RATE {
            let frames = (self.samples.len() / 2).min(max_out_frames);
            for _ in 0..frames {
                out.push(self.samples.pop_front().unwrap_or(0.0));
                out.push(self.samples.pop_front().unwrap_or(0.0));
            }
            return out;
        }
        let step = native_rate as f64 / OUTPUT_SAMPLE_RATE as f64;
        while out.len() / 2 < max_out_frames {
            while self.resample_pos >= 1.0 {
                if self.samples.len() < 2 {
                    break;
                }
                self.samples.pop_front();
                self.samples.pop_front();
                self.resample_pos -= 1.0;
            }
            if self.samples.len() < 4 {
                break;
            }
            let frac = self.resample_pos as f32;
            let (l0, r0) = (self.samples[0], self.samples[1]);
            let (l1, r1) = (self.samples[2], self.samples[3]);
            out.push(l0 + (l1 - l0) * frac);
            out.push(r0 + (r1 - r0) * frac);
            self.resample_pos += step;
        }
        out
    }
}

struct CaptureShared {
    ring: Mutex<RingState>,
    running: AtomicBool,
    cancelled: AtomicBool,
    reset_requested: AtomicBool,
    buffer_switch_count: AtomicU64,
    frames_received: AtomicU64,
    /// Native rate * 1000 (drivers report fractional rates like
    /// 47999.9); updated by sampleRateDidChange.
    native_rate_milli: AtomicU64,
    #[cfg(windows)]
    channels: Mutex<Option<WindowsChannels>>,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl CaptureShared {
    fn new(native_rate: u32) -> Self {
        Self {
            ring: Mutex::new(RingState::new(native_rate)),
            running: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            reset_requested: AtomicBool::new(false),
            buffer_switch_count: AtomicU64::new(0),
            frames_received: AtomicU64::new(0),
            native_rate_milli: AtomicU64::new(native_rate as u64 * 1000),
            #[cfg(windows)]
            channels: Mutex::new(None),
        }
    }
    fn native_rate(&self) -> u32 {
        ((self.native_rate_milli.load(Ordering::Relaxed) + 500) / 1000).max(1) as u32
    }
}

/// Buffer pointers captured at createBuffers time. Read by the realtime
/// callback; written once before start() and cleared after stop().
#[cfg(windows)]
struct WindowsChannels {
    inputs: Vec<ChannelBuffer>,
    outputs: Vec<ChannelBuffer>,
    buffer_size: usize,
    /// (driver object, outputReady fn) when the driver supports it.
    output_ready: Option<(usize, unsafe extern "system" fn(*mut std::ffi::c_void) -> i32)>,
}

#[cfg(windows)]
#[derive(Clone, Copy)]
struct ChannelBuffer {
    buffers: [usize; 2],
    sample_type: i32,
}

// ---- session registry ----------------------------------------------------

struct Session {
    id: u32,
    shared: Arc<CaptureShared>,
    #[cfg(windows)]
    stop_tx: Option<std::sync::mpsc::Sender<()>>,
    #[cfg(windows)]
    join: Option<std::thread::JoinHandle<()>>,
}

fn session_slot() -> &'static Mutex<Option<Session>> {
    static SLOT: OnceLock<Mutex<Option<Session>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn next_session_id() -> u32 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed) as u32
}

// ---- napi surface --------------------------------------------------------

#[napi(object)]
pub struct AsioDriverInfo {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
}

#[napi(object)]
pub struct AsioStartResult {
    #[napi(js_name = "sessionId")]
    pub session_id: u32,
    #[napi(js_name = "driverName")]
    pub driver_name: String,
    #[napi(js_name = "inputChannels")]
    pub input_channels: u32,
    #[napi(js_name = "inputChannelNames")]
    pub input_channel_names: Vec<String>,
    #[napi(js_name = "bufferSize")]
    pub buffer_size: u32,
    /// Always 48000: drainSamples resamples from the native rate.
    #[napi(js_name = "sampleRate")]
    pub sample_rate: u32,
    #[napi(js_name = "nativeSampleRate")]
    pub native_sample_rate: u32,
}

#[napi(object)]
pub struct AsioStats {
    #[napi(js_name = "sessionId")]
    pub session_id: u32,
    pub running: bool,
    #[napi(js_name = "bufferSwitchCount")]
    pub buffer_switch_count: f64,
    #[napi(js_name = "framesReceived")]
    pub frames_received: f64,
    #[napi(js_name = "droppedFrames")]
    pub dropped_frames: f64,
    #[napi(js_name = "nativeSampleRate")]
    pub native_sample_rate: u32,
    #[napi(js_name = "resetRequested")]
    pub reset_requested: bool,
}

#[napi(js_name = "isSupported")]
pub fn is_supported() -> bool {
    cfg!(windows)
}

#[napi(js_name = "listDrivers")]
pub fn list_drivers() -> Vec<AsioDriverInfo> {
    #[cfg(windows)]
    {
        asio::enumerate_registry_drivers()
            .into_iter()
            .map(|d| AsioDriverInfo {
                id: d.clsid,
                name: d.name,
                description: d.description,
            })
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[napi(js_name = "startCapture")]
pub fn start_capture(clsid: String) -> Result<AsioStartResult> {
    #[cfg(not(windows))]
    {
        let _ = clsid;
        Err(Error::from_reason(
            "ASIO入力はWindows専用です（このOSでは利用できません）".to_string(),
        ))
    }
    #[cfg(windows)]
    {
        windows_impl::start_capture(clsid)
    }
}

/// Interleaved stereo Float32LE at 48 kHz, up to maxFrames frames.
/// Empty buffer when no audio has arrived yet; throws for an unknown
/// session so a stale consumer cannot mistake silence for a live path.
#[napi(js_name = "drainSamples")]
pub fn drain_samples(session_id: u32, max_frames: u32) -> Result<Buffer> {
    let slot = session_slot().lock().unwrap();
    let Some(session) = slot.as_ref().filter(|s| s.id == session_id) else {
        return Err(Error::from_reason(format!(
            "ASIOセッション {session_id} は存在しません（停止済みか未開始です）"
        )));
    };
    let native_rate = session.shared.native_rate();
    let capped = (max_frames as usize).min(OUTPUT_SAMPLE_RATE as usize);
    let samples = session
        .shared
        .ring
        .lock()
        .unwrap()
        .drain_48k(native_rate, capped);
    let mut bytes = Vec::with_capacity(samples.len() * 4);
    for s in samples {
        bytes.extend_from_slice(&s.to_le_bytes());
    }
    Ok(Buffer::from(bytes))
}

#[napi(js_name = "getStats")]
pub fn get_stats(session_id: u32) -> Result<AsioStats> {
    let slot = session_slot().lock().unwrap();
    let Some(session) = slot.as_ref().filter(|s| s.id == session_id) else {
        return Err(Error::from_reason(format!(
            "ASIOセッション {session_id} は存在しません（停止済みか未開始です）"
        )));
    };
    let dropped = session.shared.ring.lock().unwrap().dropped_frames;
    Ok(AsioStats {
        session_id,
        running: session.shared.running.load(Ordering::Relaxed),
        buffer_switch_count: session.shared.buffer_switch_count.load(Ordering::Relaxed) as f64,
        frames_received: session.shared.frames_received.load(Ordering::Relaxed) as f64,
        dropped_frames: dropped as f64,
        native_sample_rate: session.shared.native_rate(),
        reset_requested: session.shared.reset_requested.load(Ordering::Relaxed),
    })
}

#[napi(js_name = "stopCapture")]
pub fn stop_capture(session_id: u32) -> bool {
    let session = {
        let mut slot = session_slot().lock().unwrap();
        match slot.as_ref() {
            Some(s) if s.id == session_id => slot.take(),
            _ => None,
        }
    };
    #[cfg_attr(not(windows), allow(unused_mut))]
    let Some(mut session) = session else {
        return false;
    };
    session.shared.cancelled.store(true, Ordering::Relaxed);
    session.shared.running.store(false, Ordering::Relaxed);
    #[cfg(windows)]
    {
        if let Some(tx) = session.stop_tx.take() {
            let _ = tx.send(());
        }
        if let Some(join) = session.join.take() {
            let _ = join.join();
        }
    }
    true
}

// ---- Windows driver thread + realtime callback ---------------------------

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use crate::asio::{
        AsioBufferInfo, AsioCallbacks, AsioDriver, ComApartment, ASE_OK, ASE_SUCCESS,
    };
    use std::ffi::c_void;
    use std::sync::mpsc;

    /// The one active capture, reachable from bufferSwitch (the ASIO
    /// callback ABI has no user-data pointer).
    fn active() -> &'static Mutex<Option<Arc<CaptureShared>>> {
        static ACTIVE: OnceLock<Mutex<Option<Arc<CaptureShared>>>> = OnceLock::new();
        ACTIVE.get_or_init(|| Mutex::new(None))
    }

    unsafe extern "C" fn buffer_switch(double_buffer_index: i32, _direct_process: i32) {
        handle_buffer_switch(double_buffer_index);
    }

    unsafe extern "C" fn buffer_switch_time_info(
        params: *mut c_void,
        double_buffer_index: i32,
        _direct_process: i32,
    ) -> *mut c_void {
        handle_buffer_switch(double_buffer_index);
        params
    }

    unsafe extern "C" fn sample_rate_did_change(sample_rate: f64) {
        if let Some(shared) = active().lock().unwrap().as_ref() {
            if sample_rate > 0.0 {
                shared
                    .native_rate_milli
                    .store((sample_rate * 1000.0) as u64, Ordering::Relaxed);
            }
        }
    }

    unsafe extern "C" fn asio_message(
        selector: i32,
        value: i32,
        _message: *mut c_void,
        _opt: *mut f64,
    ) -> i32 {
        // Selector numbers from the ASIO host ABI.
        const K_SELECTOR_SUPPORTED: i32 = 1;
        const K_ENGINE_VERSION: i32 = 2;
        const K_RESET_REQUEST: i32 = 3;
        const K_BUFFER_SIZE_CHANGE: i32 = 4;
        const K_RESYNC_REQUEST: i32 = 5;
        const K_LATENCIES_CHANGED: i32 = 6;
        // 7 kAsioSupportsTimeInfo / 8 kAsioSupportsTimeCode: not
        // supported, so drivers use plain bufferSwitch.
        match selector {
            K_SELECTOR_SUPPORTED => match value {
                K_ENGINE_VERSION
                | K_RESET_REQUEST
                | K_BUFFER_SIZE_CHANGE
                | K_RESYNC_REQUEST
                | K_LATENCIES_CHANGED => 1,
                _ => 0,
            },
            K_ENGINE_VERSION => 2,
            K_RESET_REQUEST | K_BUFFER_SIZE_CHANGE | K_RESYNC_REQUEST => {
                if let Some(shared) = active().lock().unwrap().as_ref() {
                    shared.reset_requested.store(true, Ordering::Relaxed);
                }
                1
            }
            K_LATENCIES_CHANGED => 1,
            _ => 0,
        }
    }

    fn handle_buffer_switch(double_buffer_index: i32) {
        let shared = {
            let guard = active().lock().unwrap();
            match guard.as_ref() {
                Some(s) if s.running.load(Ordering::Relaxed) => Arc::clone(s),
                _ => return,
            }
        };
        shared.buffer_switch_count.fetch_add(1, Ordering::Relaxed);
        let index = if double_buffer_index == 0 { 0 } else { 1 };
        // Snapshot channel pointers; the lock is released before any
        // conversion so stop() is never blocked behind realtime work.
        let (inputs, outputs, buffer_size, output_ready) = {
            let guard = shared.channels.lock().unwrap();
            match guard.as_ref() {
                Some(ch) => (ch.inputs.clone(), ch.outputs.clone(), ch.buffer_size, ch.output_ready),
                None => return,
            }
        };
        if inputs.is_empty() || buffer_size == 0 {
            return;
        }
        // Zero the output buffers we created: this is an input-only
        // capture, and stale output samples would be audible noise on
        // the interface's outputs.
        for out in &outputs {
            if let Some(stride) = convert::bytes_per_sample(out.sample_type) {
                let ptr = out.buffers[index] as *mut u8;
                if !ptr.is_null() {
                    unsafe { std::ptr::write_bytes(ptr, 0, stride * buffer_size) };
                }
            }
        }
        let mut left = vec![0.0f32; buffer_size];
        let mut right = vec![0.0f32; buffer_size];
        for (channel, slot) in [&mut left, &mut right].into_iter().enumerate() {
            let src_channel = &inputs[channel.min(inputs.len() - 1)];
            let stride = convert::bytes_per_sample(src_channel.sample_type).unwrap_or(0);
            let ptr = src_channel.buffers[index] as *const u8;
            if stride == 0 || ptr.is_null() {
                slot.fill(0.0);
                continue;
            }
            let bytes = unsafe { std::slice::from_raw_parts(ptr, stride * buffer_size) };
            convert::convert_channel(src_channel.sample_type, bytes, slot);
        }
        let frames: Vec<(f32, f32)> = left.into_iter().zip(right).collect();
        shared
            .frames_received
            .fetch_add(frames.len() as u64, Ordering::Relaxed);
        shared.ring.lock().unwrap().push_interleaved_stereo(&frames);
        if let Some((driver_ptr, output_ready_fn)) = output_ready {
            unsafe { output_ready_fn(driver_ptr as *mut c_void) };
        }
    }

    struct ReadyInfo {
        driver_name: String,
        input_channels: u32,
        input_channel_names: Vec<String>,
        buffer_size: u32,
        native_sample_rate: u32,
    }

    pub fn start_capture(clsid: String) -> Result<AsioStartResult> {
        {
            let slot = session_slot().lock().unwrap();
            if slot.is_some() {
                return Err(Error::from_reason(
                    "ASIO入力は既に開始されています（同時セッションは1つまでです）".to_string(),
                ));
            }
        }
        if crate::asio::parse_clsid(&clsid).is_none() {
            return Err(Error::from_reason(format!(
                "stage=clsid-parse clsid={clsid} guidance=ドライバ一覧のID（CLSID）を指定してください"
            )));
        }
        let session_id = next_session_id();
        // Native rate is unknown until the driver answers; the ring is
        // sized for 48 kHz and re-created by the driver thread before
        // start() once the real rate is known.
        let shared = Arc::new(CaptureShared::new(OUTPUT_SAMPLE_RATE));
        let (ready_tx, ready_rx) = mpsc::channel::<std::result::Result<ReadyInfo, String>>();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let thread_shared = Arc::clone(&shared);
        let join = std::thread::Builder::new()
            .name("fluxer-asio-input".to_string())
            .spawn(move || driver_thread(clsid, thread_shared, ready_tx, stop_rx))
            .map_err(|e| Error::from_reason(format!("stage=thread-spawn {e}")))?;
        // A hung driver must not freeze the Electron main process:
        // after the timeout the session is cancelled and the thread
        // tears the driver down whenever it eventually answers.
        let ready = match ready_rx.recv_timeout(std::time::Duration::from_secs(10)) {
            Ok(Ok(info)) => info,
            Ok(Err(message)) => {
                let _ = join.join();
                return Err(Error::from_reason(message));
            }
            Err(_) => {
                shared.cancelled.store(true, Ordering::Relaxed);
                let _ = stop_tx.send(());
                // Detach: joining here would reintroduce the freeze.
                drop(join);
                return Err(Error::from_reason(
                    "stage=driver-start-timeout guidance=ドライバが10秒以内に応答しませんでした（機器の接続・他アプリの占有を確認してください）"
                        .to_string(),
                ));
            }
        };
        let mut slot = session_slot().lock().unwrap();
        *slot = Some(Session {
            id: session_id,
            shared,
            stop_tx: Some(stop_tx),
            join: Some(join),
        });
        Ok(AsioStartResult {
            session_id,
            driver_name: ready.driver_name,
            input_channels: ready.input_channels,
            input_channel_names: ready.input_channel_names,
            buffer_size: ready.buffer_size,
            sample_rate: OUTPUT_SAMPLE_RATE,
            native_sample_rate: ready.native_sample_rate,
        })
    }

    fn driver_thread(
        clsid: String,
        shared: Arc<CaptureShared>,
        ready_tx: mpsc::Sender<std::result::Result<ReadyInfo, String>>,
        stop_rx: mpsc::Receiver<()>,
    ) {
        let fail = |ready_tx: &mpsc::Sender<std::result::Result<ReadyInfo, String>>, message: String| {
            let _ = ready_tx.send(Err(message));
        };
        let _com = match ComApartment::new() {
            Ok(com) => com,
            Err(e) => return fail(&ready_tx, e),
        };
        let driver = match AsioDriver::create(&clsid) {
            Ok(d) => d,
            Err(e) => return fail(&ready_tx, e),
        };
        if !driver.init() {
            return fail(
                &ready_tx,
                format!(
                    "stage=init clsid={clsid} driverError={} guidance=機器が他アプリに占有されていないか確認してください",
                    driver.error_message()
                ),
            );
        }
        let driver_name = {
            let name = driver.driver_name();
            if name.is_empty() { clsid.clone() } else { name }
        };
        // Prefer running the device itself at 48 kHz (no resampling);
        // otherwise keep its rate and resample on drain.
        if driver.can_sample_rate(OUTPUT_SAMPLE_RATE as f64) {
            let _ = driver.set_sample_rate(OUTPUT_SAMPLE_RATE as f64);
        }
        let native_rate = match driver.sample_rate() {
            Ok(rate) if rate >= 8000.0 && rate <= 768000.0 => rate,
            Ok(rate) => {
                return fail(
                    &ready_tx,
                    format!("stage=sample-rate rate={rate} guidance=ドライバのサンプルレートが異常です"),
                )
            }
            Err(rc) => {
                return fail(
                    &ready_tx,
                    format!("stage=get-sample-rate asioError={rc} driverError={}", driver.error_message()),
                )
            }
        };
        let (input_count, output_count) = match driver.channels() {
            Ok(pair) => pair,
            Err(rc) => {
                return fail(
                    &ready_tx,
                    format!("stage=get-channels asioError={rc} driverError={}", driver.error_message()),
                )
            }
        };
        if input_count < 1 {
            return fail(
                &ready_tx,
                format!("stage=no-input-channels driver={driver_name} guidance=入力チャンネルのないドライバです"),
            );
        }
        let captured_inputs = input_count.min(2);
        let mut input_names = Vec::new();
        let mut buffer_infos: Vec<AsioBufferInfo> = Vec::new();
        let mut input_types: Vec<i32> = Vec::new();
        for channel in 0..captured_inputs {
            let info = match driver.channel_info(channel, true) {
                Ok(info) => info,
                Err(rc) => {
                    return fail(
                        &ready_tx,
                        format!("stage=get-channel-info channel={channel} asioError={rc}"),
                    )
                }
            };
            if convert::bytes_per_sample(info.sample_type).is_none() {
                return fail(
                    &ready_tx,
                    format!(
                        "stage=unsupported-sample-type channel={channel} type={} ({}) guidance=DSD等の形式はPCM入力として扱えません",
                        info.sample_type,
                        convert::sample_type_name(info.sample_type)
                    ),
                );
            }
            input_names.push(info.name_string());
            input_types.push(info.sample_type);
            buffer_infos.push(AsioBufferInfo {
                is_input: 1,
                channel_num: channel,
                buffers: [std::ptr::null_mut(); 2],
            });
        }
        // Up to two output buffers, zeroed in the callback. Some
        // drivers refuse input-only createBuffers; outputs with an
        // unknown sample type are skipped rather than guessed.
        let mut output_types: Vec<i32> = Vec::new();
        for channel in 0..output_count.min(2) {
            if let Ok(info) = driver.channel_info(channel, false) {
                if convert::bytes_per_sample(info.sample_type).is_some() {
                    output_types.push(info.sample_type);
                    buffer_infos.push(AsioBufferInfo {
                        is_input: 0,
                        channel_num: channel,
                        buffers: [std::ptr::null_mut(); 2],
                    });
                }
            }
        }
        let (min_size, max_size, preferred, _granularity) = match driver.buffer_size() {
            Ok(sizes) => sizes,
            Err(rc) => {
                return fail(
                    &ready_tx,
                    format!("stage=get-buffer-size asioError={rc} driverError={}", driver.error_message()),
                )
            }
        };
        let mut buffer_size = if preferred > 0 { preferred } else { 512 };
        if min_size > 0 {
            buffer_size = buffer_size.max(min_size);
        }
        if max_size > 0 {
            buffer_size = buffer_size.min(max_size);
        }
        buffer_size = buffer_size.clamp(32, 8192);
        let mut callbacks = AsioCallbacks {
            buffer_switch,
            sample_rate_did_change,
            asio_message,
            buffer_switch_time_info,
        };
        let rc = driver.create_buffers(&mut buffer_infos, buffer_size, &mut callbacks);
        if rc != ASE_OK {
            return fail(
                &ready_tx,
                format!(
                    "stage=create-buffers asioError={rc} bufferSize={buffer_size} driverError={}",
                    driver.error_message()
                ),
            );
        }
        // outputReady probe: ASE_OK means the driver wants it called
        // after each bufferSwitch; ASE_NotPresent means never call it.
        let output_ready_supported = driver.output_ready() == ASE_OK;
        let inputs: Vec<ChannelBuffer> = buffer_infos[..captured_inputs as usize]
            .iter()
            .zip(&input_types)
            .map(|(info, &sample_type)| ChannelBuffer {
                buffers: [info.buffers[0] as usize, info.buffers[1] as usize],
                sample_type,
            })
            .collect();
        let outputs: Vec<ChannelBuffer> = buffer_infos[captured_inputs as usize..]
            .iter()
            .zip(&output_types)
            .map(|(info, &sample_type)| ChannelBuffer {
                buffers: [info.buffers[0] as usize, info.buffers[1] as usize],
                sample_type,
            })
            .collect();
        let native_rate_u32 = native_rate.round() as u32;
        {
            let mut ring = shared.ring.lock().unwrap();
            *ring = RingState::new(native_rate_u32);
        }
        shared
            .native_rate_milli
            .store((native_rate * 1000.0) as u64, Ordering::Relaxed);
        {
            let mut channels = shared.channels.lock().unwrap();
            *channels = Some(WindowsChannels {
                inputs,
                outputs,
                buffer_size: buffer_size as usize,
                output_ready: if output_ready_supported {
                    // The vtable fn pointer is captured via a probe
                    // call above; store the raw entry for the callback.
                    Some(driver.output_ready_entry())
                } else {
                    None
                },
            });
        }
        {
            let mut guard = active().lock().unwrap();
            *guard = Some(Arc::clone(&shared));
        }
        shared.running.store(true, Ordering::Relaxed);
        let rc = driver.start();
        if rc != ASE_OK && rc != ASE_SUCCESS {
            shared.running.store(false, Ordering::Relaxed);
            *active().lock().unwrap() = None;
            *shared.channels.lock().unwrap() = None;
            driver.dispose_buffers();
            return fail(
                &ready_tx,
                format!("stage=start asioError={rc} driverError={}", driver.error_message()),
            );
        }
        let _ = ready_tx.send(Ok(ReadyInfo {
            driver_name,
            input_channels: input_count as u32,
            input_channel_names: input_names,
            buffer_size: buffer_size as u32,
            native_sample_rate: native_rate_u32,
        }));
        // Wait for stop (or cancellation from a start timeout).
        loop {
            match stop_rx.recv_timeout(std::time::Duration::from_millis(200)) {
                Ok(()) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if shared.cancelled.load(Ordering::Relaxed) {
                        break;
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        shared.running.store(false, Ordering::Relaxed);
        driver.stop();
        *active().lock().unwrap() = None;
        *shared.channels.lock().unwrap() = None;
        driver.dispose_buffers();
        // driver Drop releases the COM object; _com Drop uninitializes.
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_ramp(ring: &mut RingState, start: i32, frames: i32) {
        let data: Vec<(f32, f32)> = (start..start + frames)
            .map(|i| (i as f32, -(i as f32)))
            .collect();
        ring.push_interleaved_stereo(&data);
    }

    #[test]
    fn drain_48k_is_identity() {
        let mut ring = RingState::new(48000);
        push_ramp(&mut ring, 0, 4);
        assert_eq!(
            ring.drain_48k(48000, 3),
            vec![0.0, 0.0, 1.0, -1.0, 2.0, -2.0]
        );
        assert_eq!(ring.drain_48k(48000, 10), vec![3.0, -3.0]);
        assert!(ring.drain_48k(48000, 10).is_empty());
    }

    #[test]
    fn drain_96k_downsamples_by_two() {
        let mut ring = RingState::new(96000);
        push_ramp(&mut ring, 0, 8);
        // Output frames land exactly on native frames 0, 2, 4, 6
        // (integer positions need no interpolation); frame 7 remains
        // as the interpolation successor for the next drain.
        assert_eq!(
            ring.drain_48k(96000, 10),
            vec![0.0, 0.0, 2.0, -2.0, 4.0, -4.0, 6.0, -6.0]
        );
    }

    #[test]
    fn drain_44100_upsamples_with_interpolation() {
        let mut ring = RingState::new(44100);
        push_ramp(&mut ring, 0, 4);
        let out = ring.drain_48k(44100, 3);
        assert_eq!(out.len(), 6);
        assert_eq!(out[0], 0.0);
        // step = 44100/48000 = 0.91875 native frames per output frame.
        assert!((out[2] - 0.91875).abs() < 1e-6, "out={out:?}");
        assert!((out[4] - 1.8375).abs() < 1e-6, "out={out:?}");
    }

    #[test]
    fn ring_overflow_drops_oldest_and_counts() {
        let mut ring = RingState::new(48000);
        ring.capacity_frames = 2;
        push_ramp(&mut ring, 0, 4);
        assert_eq!(ring.dropped_frames, 2);
        assert_eq!(ring.drain_48k(48000, 10), vec![2.0, -2.0, 3.0, -3.0]);
    }

    #[test]
    fn non_windows_surface_is_empty_and_explicit() {
        #[cfg(not(windows))]
        {
            assert!(!is_supported());
            assert!(list_drivers().is_empty());
            assert!(start_capture("{00000000-0000-0000-0000-000000000000}".to_string()).is_err());
        }
        #[cfg(windows)]
        {
            assert!(is_supported());
        }
    }
}
