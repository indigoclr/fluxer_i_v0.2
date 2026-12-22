// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ASIO sample-format conversion, written from the ASIO sample-type
// numbering (a factual ABI constant table) without any Steinberg SDK
// header. Pure functions so they unit-test on every platform; the
// Windows driver path in asio.rs is the only caller in production.
//
// ASIOSampleType values:
//   0 Int16MSB    1 Int24MSB    2 Int32MSB    3 Float32MSB  4 Float64MSB
//   5 Int32MSB16  6 Int32MSB18  7 Int32MSB20  8 Int32MSB24
//   9 Int16LSB   10 Int24LSB   11 Int32LSB   12 Float32LSB 13 Float64LSB
//  14 Int32LSB16 15 Int32LSB18 16 Int32LSB20 17 Int32LSB24
//  18 DSDInt8LSB1 19 DSDInt8MSB1 20 DSDInt8NER8
// The Int32xNN forms carry NN significant bits left-justified in a
// 32-bit container, so they scale like Int32. DSD forms are rejected:
// silently misreading them as PCM would produce noise, not audio.

pub const TYPE_INT16_MSB: i32 = 0;
pub const TYPE_INT24_MSB: i32 = 1;
pub const TYPE_INT32_MSB: i32 = 2;
pub const TYPE_FLOAT32_MSB: i32 = 3;
pub const TYPE_FLOAT64_MSB: i32 = 4;
pub const TYPE_INT32_MSB16: i32 = 5;
pub const TYPE_INT32_MSB18: i32 = 6;
pub const TYPE_INT32_MSB20: i32 = 7;
pub const TYPE_INT32_MSB24: i32 = 8;
pub const TYPE_INT16_LSB: i32 = 9;
pub const TYPE_INT24_LSB: i32 = 10;
pub const TYPE_INT32_LSB: i32 = 11;
pub const TYPE_FLOAT32_LSB: i32 = 12;
pub const TYPE_FLOAT64_LSB: i32 = 13;
pub const TYPE_INT32_LSB16: i32 = 14;
pub const TYPE_INT32_LSB18: i32 = 15;
pub const TYPE_INT32_LSB20: i32 = 16;
pub const TYPE_INT32_LSB24: i32 = 17;

/// Bytes per sample for a supported type, None for DSD/unknown.
pub fn bytes_per_sample(sample_type: i32) -> Option<usize> {
    match sample_type {
        TYPE_INT16_MSB | TYPE_INT16_LSB => Some(2),
        TYPE_INT24_MSB | TYPE_INT24_LSB => Some(3),
        TYPE_INT32_MSB
        | TYPE_FLOAT32_MSB
        | TYPE_INT32_MSB16
        | TYPE_INT32_MSB18
        | TYPE_INT32_MSB20
        | TYPE_INT32_MSB24
        | TYPE_INT32_LSB
        | TYPE_FLOAT32_LSB
        | TYPE_INT32_LSB16
        | TYPE_INT32_LSB18
        | TYPE_INT32_LSB20
        | TYPE_INT32_LSB24 => Some(4),
        TYPE_FLOAT64_MSB | TYPE_FLOAT64_LSB => Some(8),
        _ => None,
    }
}

pub fn sample_type_name(sample_type: i32) -> &'static str {
    match sample_type {
        TYPE_INT16_MSB => "Int16MSB",
        TYPE_INT24_MSB => "Int24MSB",
        TYPE_INT32_MSB => "Int32MSB",
        TYPE_FLOAT32_MSB => "Float32MSB",
        TYPE_FLOAT64_MSB => "Float64MSB",
        TYPE_INT32_MSB16 => "Int32MSB16",
        TYPE_INT32_MSB18 => "Int32MSB18",
        TYPE_INT32_MSB20 => "Int32MSB20",
        TYPE_INT32_MSB24 => "Int32MSB24",
        TYPE_INT16_LSB => "Int16LSB",
        TYPE_INT24_LSB => "Int24LSB",
        TYPE_INT32_LSB => "Int32LSB",
        TYPE_FLOAT32_LSB => "Float32LSB",
        TYPE_FLOAT64_LSB => "Float64LSB",
        TYPE_INT32_LSB16 => "Int32LSB16",
        TYPE_INT32_LSB18 => "Int32LSB18",
        TYPE_INT32_LSB20 => "Int32LSB20",
        TYPE_INT32_LSB24 => "Int32LSB24",
        18 => "DSDInt8LSB1",
        19 => "DSDInt8MSB1",
        20 => "DSDInt8NER8",
        _ => "unknown",
    }
}

fn clamp_unit(value: f32) -> f32 {
    if value.is_nan() {
        0.0
    } else {
        value.clamp(-1.0, 1.0)
    }
}

/// Read one sample from `bytes` (at least bytes_per_sample long) as
/// Float32 in [-1, 1]. Returns None for unsupported types.
pub fn read_sample(sample_type: i32, bytes: &[u8]) -> Option<f32> {
    let needed = bytes_per_sample(sample_type)?;
    if bytes.len() < needed {
        return None;
    }
    let b = bytes;
    let value = match sample_type {
        TYPE_INT16_LSB => i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0,
        TYPE_INT16_MSB => i16::from_be_bytes([b[0], b[1]]) as f32 / 32768.0,
        TYPE_INT24_LSB => {
            let raw = (b[0] as i32) | ((b[1] as i32) << 8) | ((b[2] as i32) << 16);
            let signed = (raw << 8) >> 8;
            signed as f32 / 8388608.0
        }
        TYPE_INT24_MSB => {
            let raw = ((b[0] as i32) << 16) | ((b[1] as i32) << 8) | (b[2] as i32);
            let signed = (raw << 8) >> 8;
            signed as f32 / 8388608.0
        }
        TYPE_FLOAT32_LSB => f32::from_le_bytes([b[0], b[1], b[2], b[3]]),
        TYPE_FLOAT32_MSB => f32::from_be_bytes([b[0], b[1], b[2], b[3]]),
        TYPE_FLOAT64_LSB => {
            f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) as f32
        }
        TYPE_FLOAT64_MSB => {
            f64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) as f32
        }
        // Int32 and the left-justified Int32xNN container forms.
        TYPE_INT32_LSB
        | TYPE_INT32_LSB16
        | TYPE_INT32_LSB18
        | TYPE_INT32_LSB20
        | TYPE_INT32_LSB24 => {
            i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32 / 2147483648.0
        }
        TYPE_INT32_MSB
        | TYPE_INT32_MSB16
        | TYPE_INT32_MSB18
        | TYPE_INT32_MSB20
        | TYPE_INT32_MSB24 => {
            i32::from_be_bytes([b[0], b[1], b[2], b[3]]) as f32 / 2147483648.0
        }
        _ => return None,
    };
    Some(clamp_unit(value))
}

/// Convert one planar ASIO channel buffer into `out` (same frame count).
/// Unsupported types fill silence and return false; callers validate the
/// type at start() so this never silently fakes audio in production.
pub fn convert_channel(sample_type: i32, src: &[u8], out: &mut [f32]) -> bool {
    let Some(stride) = bytes_per_sample(sample_type) else {
        out.fill(0.0);
        return false;
    };
    for (i, slot) in out.iter_mut().enumerate() {
        let start = i * stride;
        *slot = if start + stride <= src.len() {
            read_sample(sample_type, &src[start..start + stride]).unwrap_or(0.0)
        } else {
            0.0
        };
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn int16_lsb_full_scale_and_zero() {
        assert_eq!(read_sample(TYPE_INT16_LSB, &0i16.to_le_bytes()), Some(0.0));
        assert_eq!(
            read_sample(TYPE_INT16_LSB, &i16::MAX.to_le_bytes()),
            Some(32767.0 / 32768.0)
        );
        assert_eq!(
            read_sample(TYPE_INT16_LSB, &i16::MIN.to_le_bytes()),
            Some(-1.0)
        );
    }

    #[test]
    fn int24_lsb_packed_sign_extends() {
        // 0x7FFFFF -> just under +1, 0x800000 -> -1, 0xFFFFFF -> -1 LSB.
        assert_eq!(
            read_sample(TYPE_INT24_LSB, &[0xFF, 0xFF, 0x7F]),
            Some(8388607.0 / 8388608.0)
        );
        assert_eq!(read_sample(TYPE_INT24_LSB, &[0x00, 0x00, 0x80]), Some(-1.0));
        assert_eq!(
            read_sample(TYPE_INT24_LSB, &[0xFF, 0xFF, 0xFF]),
            Some(-1.0 / 8388608.0)
        );
    }

    #[test]
    fn int24_msb_and_float_forms() {
        assert_eq!(read_sample(TYPE_INT24_MSB, &[0x80, 0x00, 0x00]), Some(-1.0));
        assert_eq!(
            read_sample(TYPE_FLOAT32_LSB, &0.5f32.to_le_bytes()),
            Some(0.5)
        );
        assert_eq!(
            read_sample(TYPE_FLOAT32_MSB, &(-0.25f32).to_be_bytes()),
            Some(-0.25)
        );
        assert_eq!(
            read_sample(TYPE_FLOAT64_LSB, &0.125f64.to_le_bytes()),
            Some(0.125)
        );
    }

    #[test]
    fn int32_container_forms_scale_like_int32() {
        // 24 significant bits left-justified: 0x7FFFFF00 ~ +1.
        let bytes = 0x7FFFFF00i32.to_le_bytes();
        let v = read_sample(TYPE_INT32_LSB24, &bytes).unwrap();
        assert!(v > 0.999999 && v <= 1.0, "v={v}");
        assert_eq!(
            read_sample(TYPE_INT32_LSB, &i32::MIN.to_le_bytes()),
            Some(-1.0)
        );
    }

    #[test]
    fn dsd_and_unknown_are_rejected_not_faked() {
        for t in [18, 19, 20, 21, -1] {
            assert_eq!(bytes_per_sample(t), None, "type {t}");
            assert_eq!(read_sample(t, &[0u8; 8]), None, "type {t}");
        }
        let mut out = [1.0f32; 4];
        assert!(!convert_channel(18, &[0xFF; 16], &mut out));
        assert_eq!(out, [0.0; 4]);
    }

    #[test]
    fn nan_float_becomes_silence_and_overrange_clamps() {
        assert_eq!(
            read_sample(TYPE_FLOAT32_LSB, &f32::NAN.to_le_bytes()),
            Some(0.0)
        );
        assert_eq!(
            read_sample(TYPE_FLOAT32_LSB, &2.5f32.to_le_bytes()),
            Some(1.0)
        );
    }
}
