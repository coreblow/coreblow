#![deny(clippy::all)]

mod archive_safe;
mod audio_dsp;
mod fs_pinned;
mod memory_engine;
mod security_scan;

use napi_derive::napi;

pub use archive_safe::{
  extract_archive_safe, NativeArchiveExtractOptions, NativeArchiveExtractResult,
};
pub use audio_dsp::{mulaw_to_pcm, pcm_to_mulaw, resample_pcm};
pub use fs_pinned::{pinned_write_file, PinnedWriteIdentity, PinnedWriteOptions};
pub use memory_engine::{
  batch_cosine_top_k, cosine_similarity_f32, decode_f32_vectors_binary, encode_f32_vectors_binary,
  VectorMatch,
};
pub use security_scan::{redact_dynamic_secrets_fast, redact_secrets_fast, NativeRedactionResult};

#[napi]
pub fn native_version() -> String {
  env!("CARGO_PKG_VERSION").to_string()
}
