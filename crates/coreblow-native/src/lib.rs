#![deny(clippy::all)]

mod audio_dsp;
mod fs_pinned;

use napi_derive::napi;

pub use audio_dsp::{mulaw_to_pcm, pcm_to_mulaw, resample_pcm};
pub use fs_pinned::{pinned_write_file, PinnedWriteIdentity, PinnedWriteOptions};

#[napi]
pub fn native_version() -> String {
  env!("CARGO_PKG_VERSION").to_string()
}
