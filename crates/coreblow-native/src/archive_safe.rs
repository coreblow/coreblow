use napi::{Error, Result, Status};
use napi_derive::napi;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

const DEFAULT_MAX_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES: u32 = 50_000;
const DEFAULT_MAX_EXTRACTED_BYTES: u64 = 512 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES: u64 = 256 * 1024 * 1024;
const COPY_BUF_SIZE: usize = 64 * 1024;

const ERROR_ARCHIVE_SIZE_EXCEEDS_LIMIT: &str = "archive size exceeds limit";
const ERROR_ARCHIVE_ENTRY_COUNT_EXCEEDS_LIMIT: &str = "archive entry count exceeds limit";
const ERROR_ARCHIVE_ENTRY_EXTRACTED_SIZE_EXCEEDS_LIMIT: &str =
  "archive entry extracted size exceeds limit";
const ERROR_ARCHIVE_EXTRACTED_SIZE_EXCEEDS_LIMIT: &str = "archive extracted size exceeds limit";

#[napi(object)]
pub struct NativeArchiveExtractOptions {
  pub archive_path: String,
  pub dest_dir: String,
  pub kind: String,
  pub strip_components: Option<u32>,
  pub max_archive_bytes: Option<f64>,
  pub max_entries: Option<u32>,
  pub max_extracted_bytes: Option<f64>,
  pub max_entry_bytes: Option<f64>,
}

#[derive(Debug)]
#[napi(object)]
pub struct NativeArchiveExtractResult {
  pub entries_extracted: u32,
  pub bytes_extracted: f64,
}

#[derive(Clone, Copy)]
struct ResolvedLimits {
  max_archive_bytes: u64,
  max_entries: u32,
  max_extracted_bytes: u64,
  max_entry_bytes: u64,
}

fn resolve_byte_limit(value: Option<f64>, default: u64) -> u64 {
  match value {
    Some(v) if v.is_finite() && v >= 1.0 => {
      let floored = v.floor();
      if floored >= u64::MAX as f64 {
        u64::MAX
      } else {
        floored as u64
      }
    }
    _ => default,
  }
}

fn resolve_entry_limit(value: Option<u32>, default: u32) -> u32 {
  match value {
    Some(v) if v > 0 => v,
    _ => default,
  }
}

fn resolve_limits(options: &NativeArchiveExtractOptions) -> ResolvedLimits {
  ResolvedLimits {
    max_archive_bytes: resolve_byte_limit(options.max_archive_bytes, DEFAULT_MAX_ARCHIVE_BYTES),
    max_entries: resolve_entry_limit(options.max_entries, DEFAULT_MAX_ENTRIES),
    max_extracted_bytes: resolve_byte_limit(
      options.max_extracted_bytes,
      DEFAULT_MAX_EXTRACTED_BYTES,
    ),
    max_entry_bytes: resolve_byte_limit(options.max_entry_bytes, DEFAULT_MAX_ENTRY_BYTES),
  }
}

fn is_windows_drive_path(value: &str) -> bool {
  let bytes = value.as_bytes();
  bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn validate_and_strip_entry_path(
  raw_path: &str,
  strip_components: u32,
) -> Result<Option<Vec<String>>> {
  if raw_path.contains('\0') {
    return Err(Error::new(
      Status::InvalidArg,
      format!("archive entry escapes destination: {raw_path}"),
    ));
  }
  if raw_path.is_empty() || raw_path == "." || raw_path == "./" {
    return Ok(None);
  }
  if is_windows_drive_path(raw_path) {
    return Err(Error::new(
      Status::InvalidArg,
      format!("archive entry uses a drive path: {raw_path}"),
    ));
  }

  let slash_path = raw_path.replace('\\', "/");
  if slash_path.starts_with('/') {
    return Err(Error::new(
      Status::InvalidArg,
      format!("archive entry is absolute: {raw_path}"),
    ));
  }

  let parts: Vec<&str> = slash_path
    .split('/')
    .filter(|part| !part.is_empty() && *part != ".")
    .collect();

  for part in &parts {
    if *part == ".." {
      return Err(Error::new(
        Status::InvalidArg,
        format!("archive entry escapes destination: {raw_path}"),
      ));
    }
  }

  let strip = strip_components as usize;
  if parts.len() <= strip {
    return Ok(None);
  }

  let remaining: Vec<String> = parts[strip..].iter().map(|s| (*s).to_string()).collect();
  let joined = remaining.join("/");
  if is_windows_drive_path(&joined) {
    return Err(Error::new(
      Status::InvalidArg,
      format!("archive entry uses a drive path: {raw_path}"),
    ));
  }
  if joined.starts_with('/') {
    return Err(Error::new(
      Status::InvalidArg,
      format!("archive entry is absolute: {raw_path}"),
    ));
  }

  Ok(Some(remaining))
}

fn prepare_dest_dir(dest_dir: &str) -> Result<PathBuf> {
  let dest_path = Path::new(dest_dir);
  let meta = fs::symlink_metadata(dest_path).map_err(|err| {
    Error::new(
      Status::GenericFailure,
      format!("failed to stat archive destination '{dest_dir}': {err}"),
    )
  })?;
  if meta.file_type().is_symlink() {
    return Err(Error::new(
      Status::GenericFailure,
      "archive destination is a symlink",
    ));
  }
  if !meta.is_dir() {
    return Err(Error::new(
      Status::GenericFailure,
      "archive destination is not a directory",
    ));
  }
  fs::canonicalize(dest_path).map_err(|err| {
    Error::new(
      Status::GenericFailure,
      format!("failed to canonicalize archive destination '{dest_dir}': {err}"),
    )
  })
}

fn ensure_safe_dir(
  dest_real: &Path,
  components: &[String],
  original_path: &str,
) -> Result<PathBuf> {
  let mut current = dest_real.to_path_buf();
  for comp in components {
    current.push(comp);
    match fs::symlink_metadata(&current) {
      Ok(meta) => {
        if meta.file_type().is_symlink() {
          return Err(Error::new(
            Status::GenericFailure,
            format!("archive entry traverses symlink in destination: {original_path}"),
          ));
        }
        if !meta.is_dir() {
          return Err(Error::new(
            Status::GenericFailure,
            format!("archive entry collides with non-directory: {original_path}"),
          ));
        }
      }
      Err(err) if err.kind() == io::ErrorKind::NotFound => {
        fs::create_dir(&current).map_err(|create_err| {
          Error::new(
            Status::GenericFailure,
            format!("failed to create directory for '{original_path}': {create_err}"),
          )
        })?;
      }
      Err(err) => {
        return Err(Error::new(
          Status::GenericFailure,
          format!("failed to inspect destination directory for '{original_path}': {err}"),
        ));
      }
    }
  }

  let canonical = fs::canonicalize(&current).map_err(|err| {
    Error::new(
      Status::GenericFailure,
      format!("failed to canonicalize destination directory for '{original_path}': {err}"),
    )
  })?;
  if !canonical.starts_with(dest_real) {
    return Err(Error::new(
      Status::GenericFailure,
      format!("archive entry traverses symlink in destination: {original_path}"),
    ));
  }
  Ok(canonical)
}

fn create_safe_output_file(
  dest_real: &Path,
  components: &[String],
  original_path: &str,
) -> Result<(File, PathBuf)> {
  let (file_name, parent_components) = components.split_last().ok_or_else(|| {
    Error::new(
      Status::InvalidArg,
      format!("archive entry escapes destination: {original_path}"),
    )
  })?;
  let parent_real = ensure_safe_dir(dest_real, parent_components, original_path)?;
  let out_path = parent_real.join(file_name);

  match fs::symlink_metadata(&out_path) {
    Ok(meta) => {
      if meta.file_type().is_symlink() {
        return Err(Error::new(
          Status::GenericFailure,
          format!("archive entry traverses symlink in destination: {original_path}"),
        ));
      }
      if meta.is_dir() {
        return Err(Error::new(
          Status::GenericFailure,
          format!("archive entry collides with directory: {original_path}"),
        ));
      }
      fs::remove_file(&out_path).map_err(|err| {
        Error::new(
          Status::GenericFailure,
          format!("failed to replace existing file '{original_path}': {err}"),
        )
      })?;
    }
    Err(err) if err.kind() == io::ErrorKind::NotFound => {}
    Err(err) => {
      return Err(Error::new(
        Status::GenericFailure,
        format!("failed to inspect output file '{original_path}': {err}"),
      ));
    }
  }

  let mut opts = OpenOptions::new();
  opts.write(true).create_new(true);
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt;
    opts.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
  }

  let file = opts.open(&out_path).map_err(|err| {
    #[cfg(unix)]
    {
      if err.raw_os_error() == Some(rustix::io::Errno::LOOP.raw_os_error()) {
        return Error::new(
          Status::GenericFailure,
          format!("archive entry traverses symlink in destination: {original_path}"),
        );
      }
    }
    Error::new(
      Status::GenericFailure,
      format!("failed to create output file '{original_path}': {err}"),
    )
  })?;

  Ok((file, out_path))
}

#[cfg(unix)]
fn apply_file_permissions(path: &Path, unix_mode: Option<u32>) {
  use std::os::unix::fs::PermissionsExt;
  if let Some(mode) = unix_mode {
    let perm = mode & 0o777;
    if perm != 0 {
      let _ = fs::set_permissions(path, fs::Permissions::from_mode(perm));
    }
  }
}

#[cfg(not(unix))]
fn apply_file_permissions(_path: &Path, _unix_mode: Option<u32>) {}

#[cfg(unix)]
fn apply_dir_permissions(dirs: &[(PathBuf, u32)]) {
  use std::os::unix::fs::PermissionsExt;
  for (dir_path, mode) in dirs.iter().rev() {
    let perm = (mode & 0o777) | 0o700;
    let _ = fs::set_permissions(dir_path, fs::Permissions::from_mode(perm));
  }
}

#[cfg(not(unix))]
fn apply_dir_permissions(_dirs: &[(PathBuf, u32)]) {}

struct ByteBudget {
  max_entry_bytes: u64,
  max_extracted_bytes: u64,
  total_extracted_bytes: u64,
}

impl ByteBudget {
  fn new(limits: ResolvedLimits) -> Self {
    Self {
      max_entry_bytes: limits.max_entry_bytes,
      max_extracted_bytes: limits.max_extracted_bytes,
      total_extracted_bytes: 0,
    }
  }

  fn copy_entry<R: Read>(
    &mut self,
    reader: &mut R,
    writer: &mut File,
    declared_size: Option<u64>,
  ) -> Result<()> {
    if let Some(size) = declared_size {
      if size > self.max_entry_bytes {
        return Err(Error::new(
          Status::GenericFailure,
          ERROR_ARCHIVE_ENTRY_EXTRACTED_SIZE_EXCEEDS_LIMIT,
        ));
      }
      if self.total_extracted_bytes.saturating_add(size) > self.max_extracted_bytes {
        return Err(Error::new(
          Status::GenericFailure,
          ERROR_ARCHIVE_EXTRACTED_SIZE_EXCEEDS_LIMIT,
        ));
      }
    }

    let mut buf = [0u8; COPY_BUF_SIZE];
    let mut entry_bytes: u64 = 0;

    loop {
      let n = reader.read(&mut buf).map_err(|err| {
        Error::new(
          Status::GenericFailure,
          format!("failed to read archive entry data: {err}"),
        )
      })?;
      if n == 0 {
        break;
      }
      let chunk_len = n as u64;
      entry_bytes = entry_bytes.saturating_add(chunk_len);
      if entry_bytes > self.max_entry_bytes {
        return Err(Error::new(
          Status::GenericFailure,
          ERROR_ARCHIVE_ENTRY_EXTRACTED_SIZE_EXCEEDS_LIMIT,
        ));
      }
      self.total_extracted_bytes = self.total_extracted_bytes.saturating_add(chunk_len);
      if self.total_extracted_bytes > self.max_extracted_bytes {
        return Err(Error::new(
          Status::GenericFailure,
          ERROR_ARCHIVE_EXTRACTED_SIZE_EXCEEDS_LIMIT,
        ));
      }
      writer.write_all(&buf[..n]).map_err(|err| {
        Error::new(
          Status::GenericFailure,
          format!("failed to write extracted file: {err}"),
        )
      })?;
    }

    Ok(())
  }
}

fn check_archive_file_size(archive_path: &str, max_archive_bytes: u64) -> Result<File> {
  let file = File::open(archive_path).map_err(|err| {
    Error::new(
      Status::GenericFailure,
      format!("failed to open archive '{archive_path}': {err}"),
    )
  })?;
  let meta = file.metadata().map_err(|err| {
    Error::new(
      Status::GenericFailure,
      format!("failed to stat archive '{archive_path}': {err}"),
    )
  })?;
  if meta.len() > max_archive_bytes {
    return Err(Error::new(
      Status::GenericFailure,
      ERROR_ARCHIVE_SIZE_EXCEEDS_LIMIT,
    ));
  }
  Ok(file)
}

fn is_blocked_zip_unix_mode(unix_mode: Option<u32>) -> bool {
  match unix_mode {
    Some(mode) => {
      let file_type = mode & 0o170_000;
      matches!(
        file_type,
        0o120_000 | 0o010_000 | 0o020_000 | 0o060_000 | 0o140_000
      )
    }
    None => false,
  }
}

fn extract_zip_safe(
  archive_path: &str,
  dest_real: &Path,
  strip_components: u32,
  limits: ResolvedLimits,
) -> Result<NativeArchiveExtractResult> {
  let file = check_archive_file_size(archive_path, limits.max_archive_bytes)?;
  let mut archive = zip::ZipArchive::new(file).map_err(|err| {
    Error::new(
      Status::GenericFailure,
      format!("failed to open zip archive '{archive_path}': {err}"),
    )
  })?;

  if archive.len() > limits.max_entries as usize {
    return Err(Error::new(
      Status::GenericFailure,
      ERROR_ARCHIVE_ENTRY_COUNT_EXCEEDS_LIMIT,
    ));
  }

  let mut budget = ByteBudget::new(limits);
  let mut entries_extracted: u32 = 0;
  let mut dir_modes: Vec<(PathBuf, u32)> = Vec::new();

  for idx in 0..archive.len() {
    let mut entry = archive.by_index(idx).map_err(|err| {
      Error::new(
        Status::GenericFailure,
        format!("failed to read zip entry #{idx}: {err}"),
      )
    })?;

    let raw_name = entry.name().to_string();
    let unix_mode = entry.unix_mode();

    let Some(components) = validate_and_strip_entry_path(&raw_name, strip_components)? else {
      continue;
    };

    if entry.is_symlink() || is_blocked_zip_unix_mode(unix_mode) {
      return Err(Error::new(
        Status::GenericFailure,
        format!("zip entry is a link: {raw_name}"),
      ));
    }

    entries_extracted = entries_extracted.saturating_add(1);
    if entries_extracted > limits.max_entries {
      return Err(Error::new(
        Status::GenericFailure,
        ERROR_ARCHIVE_ENTRY_COUNT_EXCEEDS_LIMIT,
      ));
    }

    if entry.is_dir() {
      let dir_path = ensure_safe_dir(dest_real, &components, &raw_name)?;
      if let Some(mode) = unix_mode {
        if (mode & 0o777) != 0 {
          dir_modes.push((dir_path, mode));
        }
      }
      continue;
    }

    let declared_size = Some(entry.size());
    let (mut out_file, out_path) = create_safe_output_file(dest_real, &components, &raw_name)?;
    if let Err(err) = budget.copy_entry(&mut entry, &mut out_file, declared_size) {
      drop(out_file);
      let _ = fs::remove_file(&out_path);
      return Err(err);
    }
    drop(out_file);
    apply_file_permissions(&out_path, unix_mode);
  }

  apply_dir_permissions(&dir_modes);

  Ok(NativeArchiveExtractResult {
    entries_extracted,
    bytes_extracted: budget.total_extracted_bytes as f64,
  })
}

struct BoundedStreamReader<R> {
  inner: R,
  remaining: u64,
}

impl<R: Read> Read for BoundedStreamReader<R> {
  fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
    if self.remaining == 0 {
      let mut probe = [0u8; 1];
      let n = self.inner.read(&mut probe)?;
      if n > 0 {
        return Err(io::Error::new(
          io::ErrorKind::InvalidData,
          ERROR_ARCHIVE_EXTRACTED_SIZE_EXCEEDS_LIMIT,
        ));
      }
      return Ok(0);
    }
    let cap = (buf.len() as u64).min(self.remaining) as usize;
    let n = self.inner.read(&mut buf[..cap])?;
    self.remaining = self.remaining.saturating_sub(n as u64);
    Ok(n)
  }
}

fn extract_tar_reader<R: Read>(
  reader: R,
  dest_real: &Path,
  strip_components: u32,
  limits: ResolvedLimits,
) -> Result<NativeArchiveExtractResult> {
  let max_stream_bytes = limits
    .max_extracted_bytes
    .saturating_add(u64::from(limits.max_entries).saturating_mul(8192))
    .saturating_add(4 * 1024 * 1024);
  let bounded = BoundedStreamReader {
    inner: reader,
    remaining: max_stream_bytes,
  };
  let mut archive = tar::Archive::new(bounded);
  let entries = archive.entries().map_err(|err| {
    Error::new(
      Status::GenericFailure,
      format!("failed to read tar archive entries: {err}"),
    )
  })?;

  let mut budget = ByteBudget::new(limits);
  let mut entries_extracted: u32 = 0;
  let mut headers_seen: u64 = 0;
  let max_headers_seen = u64::from(limits.max_entries).saturating_mul(4).max(10_000);
  let mut dir_modes: Vec<(PathBuf, u32)> = Vec::new();

  for entry_res in entries {
    let mut entry = entry_res.map_err(|err| {
      let msg = err.to_string();
      if msg.contains(ERROR_ARCHIVE_EXTRACTED_SIZE_EXCEEDS_LIMIT) {
        return Error::new(
          Status::GenericFailure,
          ERROR_ARCHIVE_EXTRACTED_SIZE_EXCEEDS_LIMIT,
        );
      }
      Error::new(
        Status::GenericFailure,
        format!("failed to read tar entry: {err}"),
      )
    })?;

    headers_seen = headers_seen.saturating_add(1);
    if headers_seen > max_headers_seen {
      return Err(Error::new(
        Status::GenericFailure,
        ERROR_ARCHIVE_ENTRY_COUNT_EXCEEDS_LIMIT,
      ));
    }

    let entry_type = entry.header().entry_type();
    if entry_type.is_pax_global_extensions()
      || entry_type.is_pax_local_extensions()
      || entry_type.is_gnu_longname()
      || entry_type.is_gnu_longlink()
    {
      continue;
    }

    let raw_bytes = entry.path_bytes();
    let raw_path = String::from_utf8_lossy(&raw_bytes).into_owned();

    let Some(components) = validate_and_strip_entry_path(&raw_path, strip_components)? else {
      continue;
    };

    if entry_type.is_symlink()
      || entry_type.is_hard_link()
      || entry_type.is_block_special()
      || entry_type.is_character_special()
      || entry_type.is_fifo()
      || (!entry_type.is_file() && !entry_type.is_dir())
    {
      return Err(Error::new(
        Status::GenericFailure,
        format!("tar entry is a link: {raw_path}"),
      ));
    }

    entries_extracted = entries_extracted.saturating_add(1);
    if entries_extracted > limits.max_entries {
      return Err(Error::new(
        Status::GenericFailure,
        ERROR_ARCHIVE_ENTRY_COUNT_EXCEEDS_LIMIT,
      ));
    }

    let unix_mode = entry.header().mode().ok();

    if entry_type.is_dir() {
      let dir_path = ensure_safe_dir(dest_real, &components, &raw_path)?;
      if let Some(mode) = unix_mode {
        if (mode & 0o777) != 0 {
          dir_modes.push((dir_path, mode));
        }
      }
      continue;
    }

    let declared_size = entry.header().size().ok();
    let (mut out_file, out_path) = create_safe_output_file(dest_real, &components, &raw_path)?;
    if let Err(err) = budget.copy_entry(&mut entry, &mut out_file, declared_size) {
      drop(out_file);
      let _ = fs::remove_file(&out_path);
      return Err(err);
    }
    drop(out_file);
    apply_file_permissions(&out_path, unix_mode);
  }

  apply_dir_permissions(&dir_modes);

  Ok(NativeArchiveExtractResult {
    entries_extracted,
    bytes_extracted: budget.total_extracted_bytes as f64,
  })
}

fn extract_tar_safe(
  archive_path: &str,
  dest_real: &Path,
  strip_components: u32,
  limits: ResolvedLimits,
) -> Result<NativeArchiveExtractResult> {
  let mut file = check_archive_file_size(archive_path, limits.max_archive_bytes)?;

  let mut magic = [0u8; 2];
  let is_gzip = match file.read(&mut magic) {
    Ok(2) => magic == [0x1f, 0x8b],
    Ok(_) => false,
    Err(err) => {
      return Err(Error::new(
        Status::GenericFailure,
        format!("failed to inspect tar archive header '{archive_path}': {err}"),
      ));
    }
  };
  file.seek(SeekFrom::Start(0)).map_err(|err| {
    Error::new(
      Status::GenericFailure,
      format!("failed to rewind tar archive '{archive_path}': {err}"),
    )
  })?;

  let buffered = BufReader::new(file);
  if is_gzip {
    let decoder = flate2::read::GzDecoder::new(buffered);
    extract_tar_reader(decoder, dest_real, strip_components, limits)
  } else {
    extract_tar_reader(buffered, dest_real, strip_components, limits)
  }
}

#[napi]
pub fn extract_archive_safe(
  options: NativeArchiveExtractOptions,
) -> Result<NativeArchiveExtractResult> {
  let limits = resolve_limits(&options);
  let strip_components = options.strip_components.unwrap_or(0);
  let dest_real = prepare_dest_dir(&options.dest_dir)?;

  match options.kind.as_str() {
    "zip" => extract_zip_safe(&options.archive_path, &dest_real, strip_components, limits),
    "tar" => extract_tar_safe(&options.archive_path, &dest_real, strip_components, limits),
    other => Err(Error::new(
      Status::InvalidArg,
      format!("unsupported archive kind: {other}"),
    )),
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use flate2::write::GzEncoder;
  use flate2::Compression;
  use std::sync::atomic::{AtomicU64, Ordering};
  use zip::write::SimpleFileOptions;
  use zip::CompressionMethod;

  static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

  fn make_temp_dir(label: &str) -> PathBuf {
    let id = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
      "coreblow-archive-safe-{label}-{}-{id}",
      std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
  }

  fn write_zip(path: &Path, entries: &[(&str, &[u8], Option<u32>)]) {
    let file = File::create(path).unwrap();
    let mut writer = zip::ZipWriter::new(file);
    for (name, data, mode) in entries {
      let mut opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
      if let Some(m) = mode {
        opts = opts.unix_permissions(*m);
      }
      writer.start_file(*name, opts).unwrap();
      writer.write_all(data).unwrap();
    }
    writer.finish().unwrap();
  }

  fn build_raw_tar_bytes(entries: &[(&str, tar::EntryType, &[u8], Option<&str>)]) -> Vec<u8> {
    let mut out = Vec::new();
    for (name, entry_type, data, link_target) in entries {
      let mut header = tar::Header::new_gnu();
      header.set_entry_type(*entry_type);
      header.set_size(data.len() as u64);
      header.set_mode(0o644);
      let raw_bytes = header.as_mut_bytes();
      let name_bytes = name.as_bytes();
      assert!(name_bytes.len() < 100, "test path too long for raw header");
      raw_bytes[..name_bytes.len()].copy_from_slice(name_bytes);
      if let Some(target) = link_target {
        let target_bytes = target.as_bytes();
        assert!(target_bytes.len() < 100, "test link target too long");
        raw_bytes[157..157 + target_bytes.len()].copy_from_slice(target_bytes);
      }
      header.set_cksum();
      out.extend_from_slice(header.as_bytes());
      out.extend_from_slice(data);
      let rem = data.len() % 512;
      if rem != 0 {
        out.resize(out.len() + (512 - rem), 0);
      }
    }
    out.resize(out.len() + 1024, 0);
    out
  }

  fn write_tar_gz(path: &Path, tar_bytes: &[u8]) {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(tar_bytes).unwrap();
    let gz = encoder.finish().unwrap();
    fs::write(path, gz).unwrap();
  }

  fn base_options(archive_path: &Path, dest_dir: &Path, kind: &str) -> NativeArchiveExtractOptions {
    NativeArchiveExtractOptions {
      archive_path: archive_path.to_str().unwrap().to_string(),
      dest_dir: dest_dir.to_str().unwrap().to_string(),
      kind: kind.to_string(),
      strip_components: None,
      max_archive_bytes: None,
      max_entries: None,
      max_extracted_bytes: None,
      max_entry_bytes: None,
    }
  }

  #[test]
  fn extracts_valid_zip_and_strip_components() {
    let base = make_temp_dir("zip-valid");
    let archive_path = base.join("bundle.zip");
    let dest_plain = base.join("dest-plain");
    let dest_stripped = base.join("dest-stripped");
    fs::create_dir_all(&dest_plain).unwrap();
    fs::create_dir_all(&dest_stripped).unwrap();

    write_zip(
      &archive_path,
      &[
        ("package/hello.txt", b"hello zip", Some(0o644)),
        ("package/sub/data.txt", b"nested", Some(0o644)),
      ],
    );

    let res = extract_archive_safe(base_options(&archive_path, &dest_plain, "zip")).unwrap();
    assert_eq!(res.entries_extracted, 2);
    assert_eq!(res.bytes_extracted, 15.0);
    assert_eq!(
      fs::read_to_string(dest_plain.join("package/hello.txt")).unwrap(),
      "hello zip"
    );
    assert_eq!(
      fs::read_to_string(dest_plain.join("package/sub/data.txt")).unwrap(),
      "nested"
    );

    let mut stripped_opts = base_options(&archive_path, &dest_stripped, "zip");
    stripped_opts.strip_components = Some(1);
    let stripped_res = extract_archive_safe(stripped_opts).unwrap();
    assert_eq!(stripped_res.entries_extracted, 2);
    assert_eq!(
      fs::read_to_string(dest_stripped.join("hello.txt")).unwrap(),
      "hello zip"
    );
    assert_eq!(
      fs::read_to_string(dest_stripped.join("sub/data.txt")).unwrap(),
      "nested"
    );

    let _ = fs::remove_dir_all(&base);
  }

  #[test]
  fn extracts_valid_tar_and_tar_gz_with_strip_components() {
    let base = make_temp_dir("tar-valid");
    let tar_path = base.join("bundle.tar");
    let tgz_path = base.join("bundle.tar.gz");
    let dest_tar = base.join("dest-tar");
    let dest_tgz = base.join("dest-tgz");
    fs::create_dir_all(&dest_tar).unwrap();
    fs::create_dir_all(&dest_tgz).unwrap();

    let tar_bytes = build_raw_tar_bytes(&[
      ("package/", tar::EntryType::Directory, b"", None),
      ("package/hello.txt", tar::EntryType::Regular, b"hello tar", None),
      ("package/sub/info.txt", tar::EntryType::Regular, b"info", None),
    ]);
    fs::write(&tar_path, &tar_bytes).unwrap();
    write_tar_gz(&tgz_path, &tar_bytes);

    let tar_res = extract_archive_safe(base_options(&tar_path, &dest_tar, "tar")).unwrap();
    assert_eq!(tar_res.entries_extracted, 3);
    assert_eq!(tar_res.bytes_extracted, 13.0);
    assert_eq!(
      fs::read_to_string(dest_tar.join("package/hello.txt")).unwrap(),
      "hello tar"
    );

    let mut tgz_opts = base_options(&tgz_path, &dest_tgz, "tar");
    tgz_opts.strip_components = Some(1);
    let tgz_res = extract_archive_safe(tgz_opts).unwrap();
    assert_eq!(tgz_res.entries_extracted, 2);
    assert_eq!(tgz_res.bytes_extracted, 13.0);
    assert_eq!(
      fs::read_to_string(dest_tgz.join("hello.txt")).unwrap(),
      "hello tar"
    );
    assert_eq!(
      fs::read_to_string(dest_tgz.join("sub/info.txt")).unwrap(),
      "info"
    );

    let _ = fs::remove_dir_all(&base);
  }

  #[test]
  fn rejects_zip_slip_absolute_and_drive_paths() {
    let base = make_temp_dir("traversal");
    let dest = base.join("dest");
    fs::create_dir_all(&dest).unwrap();

    let zip_slip = base.join("slip.zip");
    write_zip(&zip_slip, &[("../evil.txt", b"pwnd", None)]);
    let err = extract_archive_safe(base_options(&zip_slip, &dest, "zip")).unwrap_err();
    assert!(
      err.reason.contains("escapes destination"),
      "unexpected zip slip error: {}",
      err.reason
    );

    let zip_abs = base.join("abs.zip");
    write_zip(&zip_abs, &[("/etc/evil.txt", b"pwnd", None)]);
    let err = extract_archive_safe(base_options(&zip_abs, &dest, "zip")).unwrap_err();
    assert!(
      err.reason.contains("archive entry is absolute"),
      "unexpected zip abs error: {}",
      err.reason
    );

    let zip_drive = base.join("drive.zip");
    write_zip(&zip_drive, &[("C:\\Windows\\evil.txt", b"pwnd", None)]);
    let err = extract_archive_safe(base_options(&zip_drive, &dest, "zip")).unwrap_err();
    assert!(
      err.reason.contains("archive entry uses a drive path"),
      "unexpected zip drive error: {}",
      err.reason
    );

    let tar_slip = base.join("slip.tar.gz");
    write_tar_gz(
      &tar_slip,
      &build_raw_tar_bytes(&[("../outside.txt", tar::EntryType::Regular, b"pwnd", None)]),
    );
    let err = extract_archive_safe(base_options(&tar_slip, &dest, "tar")).unwrap_err();
    assert!(
      err.reason.contains("escapes destination"),
      "unexpected tar slip error: {}",
      err.reason
    );

    let _ = fs::remove_dir_all(&base);
  }

  #[test]
  fn rejects_symlinks_and_hardlinks() {
    let base = make_temp_dir("links");
    let dest = base.join("dest");
    fs::create_dir_all(&dest).unwrap();

    let zip_symlink = base.join("symlink.zip");
    {
      let file = File::create(&zip_symlink).unwrap();
      let mut writer = zip::ZipWriter::new(file);
      writer
        .add_symlink("link", "/etc/passwd", SimpleFileOptions::default())
        .unwrap();
      writer.finish().unwrap();
    }
    let err = extract_archive_safe(base_options(&zip_symlink, &dest, "zip")).unwrap_err();
    assert!(
      err.reason.contains("is a link"),
      "unexpected zip symlink error: {}",
      err.reason
    );

    let tar_symlink = base.join("symlink.tar");
    fs::write(
      &tar_symlink,
      build_raw_tar_bytes(&[("package/link", tar::EntryType::Symlink, b"", Some("/etc/passwd"))]),
    )
    .unwrap();
    let err = extract_archive_safe(base_options(&tar_symlink, &dest, "tar")).unwrap_err();
    assert!(
      err.reason.contains("tar entry is a link"),
      "unexpected tar symlink error: {}",
      err.reason
    );

    let tar_hardlink = base.join("hardlink.tar");
    fs::write(
      &tar_hardlink,
      build_raw_tar_bytes(&[("package/hlink", tar::EntryType::Link, b"", Some("other.txt"))]),
    )
    .unwrap();
    let err = extract_archive_safe(base_options(&tar_hardlink, &dest, "tar")).unwrap_err();
    assert!(
      err.reason.contains("tar entry is a link"),
      "unexpected tar hardlink error: {}",
      err.reason
    );

    #[cfg(unix)]
    {
      use std::os::unix::fs::symlink;
      let outside = base.join("outside");
      fs::create_dir_all(&outside).unwrap();
      let dest_symlink = base.join("dest-link");
      symlink(&outside, &dest_symlink).unwrap();

      let valid_zip = base.join("valid.zip");
      write_zip(&valid_zip, &[("escape/pwn.txt", b"owned", Some(0o644))]);
      let err = extract_archive_safe(base_options(&valid_zip, &dest_symlink, "zip")).unwrap_err();
      assert_eq!(err.reason, "archive destination is a symlink");

      symlink(&outside, dest.join("escape")).unwrap();
      let err = extract_archive_safe(base_options(&valid_zip, &dest, "zip")).unwrap_err();
      assert!(
        err.reason
          .contains("archive entry traverses symlink in destination"),
        "unexpected symlink traversal error: {}",
        err.reason
      );
      assert!(!outside.join("pwn.txt").exists());
    }

    let _ = fs::remove_dir_all(&base);
  }

  #[test]
  fn rejects_zip_bomb_and_budget_limits() {
    let base = make_temp_dir("bomb");
    let dest = base.join("dest");
    fs::create_dir_all(&dest).unwrap();

    // 256 KiB of zeros compresses down to < 1 KiB (zip bomb / gzip bomb).
    let payload = vec![0u8; 256 * 1024];

    let zip_bomb = base.join("bomb.zip");
    write_zip(&zip_bomb, &[("bomb.bin", &payload, Some(0o644))]);
    let mut zip_opts = base_options(&zip_bomb, &dest, "zip");
    zip_opts.max_extracted_bytes = Some(4096.0);
    let err = extract_archive_safe(zip_opts).unwrap_err();
    assert_eq!(err.reason, ERROR_ARCHIVE_EXTRACTED_SIZE_EXCEEDS_LIMIT);
    assert!(!dest.join("bomb.bin").exists());

    let mut entry_opts = base_options(&zip_bomb, &dest, "zip");
    entry_opts.max_entry_bytes = Some(1024.0);
    let err = extract_archive_safe(entry_opts).unwrap_err();
    assert_eq!(err.reason, ERROR_ARCHIVE_ENTRY_EXTRACTED_SIZE_EXCEEDS_LIMIT);

    let mut archive_size_opts = base_options(&zip_bomb, &dest, "zip");
    archive_size_opts.max_archive_bytes = Some(16.0);
    let err = extract_archive_safe(archive_size_opts).unwrap_err();
    assert_eq!(err.reason, ERROR_ARCHIVE_SIZE_EXCEEDS_LIMIT);

    let multi_zip = base.join("multi.zip");
    write_zip(
      &multi_zip,
      &[("a.txt", b"a", None), ("b.txt", b"b", None)],
    );
    let mut max_entries_opts = base_options(&multi_zip, &dest, "zip");
    max_entries_opts.max_entries = Some(1);
    let err = extract_archive_safe(max_entries_opts).unwrap_err();
    assert_eq!(err.reason, ERROR_ARCHIVE_ENTRY_COUNT_EXCEEDS_LIMIT);

    let tgz_bomb = base.join("bomb.tar.gz");
    write_tar_gz(
      &tgz_bomb,
      &build_raw_tar_bytes(&[("bomb.bin", tar::EntryType::Regular, &payload, None)]),
    );
    let mut tgz_opts = base_options(&tgz_bomb, &dest, "tar");
    tgz_opts.max_extracted_bytes = Some(4096.0);
    let err = extract_archive_safe(tgz_opts).unwrap_err();
    assert_eq!(err.reason, ERROR_ARCHIVE_EXTRACTED_SIZE_EXCEEDS_LIMIT);
    assert!(!dest.join("bomb.bin").exists());

    // Verify streaming enforcement when header size is omitted/untrusted.
    let stream_out = base.join("stream-test.bin");
    let mut out_file = File::create(&stream_out).unwrap();
    let mut cursor = io::Cursor::new(&payload);
    let mut budget = ByteBudget::new(ResolvedLimits {
      max_archive_bytes: DEFAULT_MAX_ARCHIVE_BYTES,
      max_entries: DEFAULT_MAX_ENTRIES,
      max_extracted_bytes: 4096,
      max_entry_bytes: DEFAULT_MAX_ENTRY_BYTES,
    });
    let err = budget.copy_entry(&mut cursor, &mut out_file, None).unwrap_err();
    assert_eq!(err.reason, ERROR_ARCHIVE_EXTRACTED_SIZE_EXCEEDS_LIMIT);
    drop(out_file);

    let _ = fs::remove_dir_all(&base);
  }
}
