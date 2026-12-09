use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use std::f64::consts::PI;
use std::sync::OnceLock;

const RESAMPLE_FILTER_TAPS: usize = 31;
const RESAMPLE_CUTOFF_GUARD: f64 = 0.94;
const MULAW_BIAS: i32 = 132;
const MULAW_CLIP: i32 = 32_635;

static MULAW_ENCODE_LUT: OnceLock<Box<[u8; 65_536]>> = OnceLock::new();
static HANN_WINDOW: OnceLock<[f64; RESAMPLE_FILTER_TAPS]> = OnceLock::new();

const fn build_mulaw_decode_lut() -> [i16; 256] {
  let mut table = [0i16; 256];
  let mut i = 0usize;
  while i < 256 {
    let mu_law = !(i as u8);
    let sign = (mu_law & 0x80) != 0;
    let exponent = ((mu_law >> 4) & 0x07) as i32;
    let mantissa = (mu_law & 0x0f) as i32;
    let mut sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
    sample -= MULAW_BIAS;
    let signed = if sign { -sample } else { sample };
    let clamped = if signed < -32_768 {
      -32_768
    } else if signed > 32_767 {
      32_767
    } else {
      signed
    };
    table[i] = clamped as i16;
    i += 1;
  }
  table
}

const MULAW_DECODE_LUT: [i16; 256] = build_mulaw_decode_lut();

#[inline]
fn linear_to_mulaw_scalar(mut sample: i32) -> u8 {
  let sign: i32 = if sample < 0 { 0x80 } else { 0 };
  if sample < 0 {
    sample = -sample;
  }
  if sample > MULAW_CLIP {
    sample = MULAW_CLIP;
  }
  sample += MULAW_BIAS;

  let mut exponent: i32 = 7;
  let mut exp_mask: i32 = 0x4000;
  while (sample & exp_mask) == 0 && exponent > 0 {
    exponent -= 1;
    exp_mask >>= 1;
  }

  let mantissa = (sample >> (exponent + 3)) & 0x0f;
  (!(sign | (exponent << 4) | mantissa) & 0xff) as u8
}

fn mulaw_encode_lut() -> &'static [u8; 65_536] {
  MULAW_ENCODE_LUT.get_or_init(|| {
    let mut lut = Box::new([0u8; 65_536]);
    for bits in 0u32..65_536u32 {
      let sample = (bits as u16) as i16;
      lut[bits as usize] = linear_to_mulaw_scalar(i32::from(sample));
    }
    lut
  })
}

fn hann_window() -> &'static [f64; RESAMPLE_FILTER_TAPS] {
  HANN_WINDOW.get_or_init(|| {
    let mut window = [0.0f64; RESAMPLE_FILTER_TAPS];
    let denom = (RESAMPLE_FILTER_TAPS - 1) as f64;
    for (idx, slot) in window.iter_mut().enumerate() {
      *slot = 0.5 - 0.5 * ((2.0 * PI * (idx as f64)) / denom).cos();
    }
    window
  })
}

#[inline]
fn read_i16_le(bytes: &[u8], sample_index: usize) -> f64 {
  let offset = sample_index * 2;
  let sample = i16::from_le_bytes([bytes[offset], bytes[offset + 1]]);
  f64::from(sample)
}

#[inline]
fn sinc(x: f64) -> f64 {
  if x == 0.0 {
    1.0
  } else {
    let px = PI * x;
    px.sin() / px
  }
}

#[inline]
fn clamp_i16(value: f64) -> i16 {
  let rounded = value.round();
  if rounded <= f64::from(i16::MIN) {
    i16::MIN
  } else if rounded >= f64::from(i16::MAX) {
    i16::MAX
  } else {
    rounded as i16
  }
}

fn sample_bandlimited(
  bytes: &[u8],
  input_samples: usize,
  src_pos: f64,
  cutoff_cycles_per_sample: f64,
  window: &[f64; RESAMPLE_FILTER_TAPS],
) -> f64 {
  let half = (RESAMPLE_FILTER_TAPS / 2) as isize;
  let center = src_pos.floor() as isize;
  let input_len = input_samples as isize;
  let two_cutoff = 2.0 * cutoff_cycles_per_sample;
  let mut weighted = 0.0f64;
  let mut weight_sum = 0.0f64;

  for tap in -half..=half {
    let sample_index = center + tap;
    if sample_index < 0 || sample_index >= input_len {
      continue;
    }

    let distance = (sample_index as f64) - src_pos;
    let low_pass = two_cutoff * sinc(two_cutoff * distance);
    let tap_index = (tap + half) as usize;
    let coeff = low_pass * window[tap_index];
    weighted += read_i16_le(bytes, sample_index as usize) * coeff;
    weight_sum += coeff;
  }

  if weight_sum == 0.0 {
    let nearest = (src_pos.round() as isize).clamp(0, input_len - 1) as usize;
    return read_i16_le(bytes, nearest);
  }

  weighted / weight_sum
}

/// Resample 16-bit little-endian mono PCM using a 31-tap Hann-windowed sinc FIR filter.
#[napi]
pub fn resample_pcm(
  input: Buffer,
  input_sample_rate: u32,
  output_sample_rate: u32,
) -> Buffer {
  let bytes = input.as_ref();
  if input_sample_rate == output_sample_rate {
    return Buffer::from(bytes);
  }
  if input_sample_rate == 0 || output_sample_rate == 0 {
    return Buffer::from(Vec::new());
  }

  let input_samples = bytes.len() / 2;
  if input_samples == 0 {
    return Buffer::from(Vec::new());
  }

  let ratio = f64::from(input_sample_rate) / f64::from(output_sample_rate);
  let output_samples = ((input_samples as f64) / ratio).floor() as usize;
  let max_cutoff = 0.5f64;
  let downsample_cutoff = if ratio > 1.0 {
    max_cutoff / ratio
  } else {
    max_cutoff
  };
  let cutoff_cycles_per_sample = (downsample_cutoff * RESAMPLE_CUTOFF_GUARD).max(0.01);
  let window = hann_window();

  let mut output = vec![0u8; output_samples * 2];
  for i in 0..output_samples {
    let src_pos = (i as f64) * ratio;
    let sample = clamp_i16(sample_bandlimited(
      bytes,
      input_samples,
      src_pos,
      cutoff_cycles_per_sample,
      window,
    ));
    let le = sample.to_le_bytes();
    output[i * 2] = le[0];
    output[i * 2 + 1] = le[1];
  }

  Buffer::from(output)
}

/// Encode 16-bit little-endian mono PCM to 8-bit G.711 mu-law using a 64 KiB lookup table.
#[napi]
pub fn pcm_to_mulaw(pcm: Buffer) -> Buffer {
  let bytes = pcm.as_ref();
  let samples = bytes.len() / 2;
  let lut = mulaw_encode_lut();
  let mut mulaw = vec![0u8; samples];

  for (idx, dst) in mulaw.iter_mut().enumerate() {
    let bits = u16::from_le_bytes([bytes[idx * 2], bytes[idx * 2 + 1]]);
    *dst = lut[bits as usize];
  }

  Buffer::from(mulaw)
}

/// Decode 8-bit G.711 mu-law to 16-bit little-endian mono PCM using a compile-time lookup table.
#[napi]
pub fn mulaw_to_pcm(mulaw: Buffer) -> Buffer {
  let bytes = mulaw.as_ref();
  let mut pcm = vec![0u8; bytes.len() * 2];

  for (idx, &code) in bytes.iter().enumerate() {
    let sample = MULAW_DECODE_LUT[code as usize].to_le_bytes();
    pcm[idx * 2] = sample[0];
    pcm[idx * 2 + 1] = sample[1];
  }

  Buffer::from(pcm)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn mulaw_lut_matches_scalar_encoder() {
    let lut = mulaw_encode_lut();
    for sample in [i16::MIN, -16_384, -1_000, -1, 0, 1, 1_000, 16_384, i16::MAX] {
      let bits = sample as u16;
      assert_eq!(lut[bits as usize], linear_to_mulaw_scalar(i32::from(sample)));
    }
  }

  #[test]
  fn mulaw_decode_lut_round_trip_monotonic() {
    let zero_code = linear_to_mulaw_scalar(0);
    assert_eq!(MULAW_DECODE_LUT[zero_code as usize], 0);
    let pos_code = linear_to_mulaw_scalar(8_000);
    let neg_code = linear_to_mulaw_scalar(-8_000);
    assert!(MULAW_DECODE_LUT[pos_code as usize] > 7_500);
    assert!(MULAW_DECODE_LUT[neg_code as usize] < -7_500);
  }
}
