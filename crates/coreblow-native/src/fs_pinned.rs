use napi::bindgen_prelude::Buffer;
use napi::{Error, Result, Status};
use napi_derive::napi;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[napi(object)]
pub struct PinnedWriteOptions {
  pub root_path: String,
  pub relative_parent_path: String,
  pub basename: String,
  pub mkdir: bool,
  pub mode: u32,
}

#[napi(object)]
pub struct PinnedWriteIdentity {
  pub dev: f64,
  pub ino: f64,
}

fn validate_basename(basename: &str) -> Result<()> {
  if basename.is_empty()
    || basename == "."
    || basename == ".."
    || basename.contains('/')
    || basename.contains('\\')
    || basename.contains('\0')
  {
    return Err(Error::new(
      Status::InvalidArg,
      format!("invalid pinned write basename: {basename}"),
    ));
  }
  Ok(())
}

fn next_temp_suffix() -> u64 {
  let nanos = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_nanos() as u64)
    .unwrap_or(0);
  let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
  let pid = u64::from(std::process::id());
  nanos.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ seq.wrapping_shl(16) ^ pid
}

#[napi]
pub fn pinned_write_file(
  options: PinnedWriteOptions,
  data: Buffer,
) -> Result<PinnedWriteIdentity> {
  validate_basename(&options.basename)?;
  let mode = if options.mode == 0 {
    0o600
  } else {
    options.mode
  };
  pinned_write_impl(
    &options.root_path,
    &options.relative_parent_path,
    &options.basename,
    options.mkdir,
    mode,
    data.as_ref(),
  )
}

#[cfg(unix)]
fn pinned_write_impl(
  root_path: &str,
  relative_parent_path: &str,
  basename: &str,
  mkdir: bool,
  mode: u32,
  bytes: &[u8],
) -> Result<PinnedWriteIdentity> {
  use rustix::fs::{
    fsync, mkdirat, openat, renameat, statat, unlinkat, AtFlags, Mode, OFlags, RawMode, CWD,
  };
  use rustix::io::Errno;
  use std::fs::File;
  use std::io::Write;
  use std::os::fd::OwnedFd;

  let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
  let write_flags =
    OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;

  let mut current_fd: OwnedFd = openat(CWD, root_path, dir_flags, Mode::empty()).map_err(|err| {
    Error::new(
      Status::GenericFailure,
      format!("failed to open pinned root directory '{root_path}': {err}"),
    )
  })?;

  for segment in relative_parent_path.split('/') {
    if segment.is_empty() || segment == "." {
      continue;
    }
    if segment == ".." || segment.contains('\0') {
      return Err(Error::new(
        Status::InvalidArg,
        format!("path traversal is not allowed: {segment}"),
      ));
    }

    let next_fd = match openat(&current_fd, segment, dir_flags, Mode::empty()) {
      Ok(fd) => fd,
      Err(Errno::NOENT) if mkdir => {
        let dir_mode = Mode::from_bits_truncate(0o777 as RawMode);
        match mkdirat(&current_fd, segment, dir_mode) {
          Ok(()) | Err(Errno::EXIST) => {}
          Err(err) => {
            return Err(Error::new(
              Status::GenericFailure,
              format!("failed to create pinned directory segment '{segment}': {err}"),
            ));
          }
        }
        openat(&current_fd, segment, dir_flags, Mode::empty()).map_err(|err| {
          Error::new(
            Status::GenericFailure,
            format!("failed to open created directory segment '{segment}': {err}"),
          )
        })?
      }
      Err(err) => {
        return Err(Error::new(
          Status::GenericFailure,
          format!("failed to open pinned directory segment '{segment}': {err}"),
        ));
      }
    };
    current_fd = next_fd;
  }

  let file_mode = Mode::from_bits_truncate(mode as RawMode);
  let mut allocated: Option<(String, OwnedFd)> = None;
  for _ in 0..128 {
    let candidate = format!(".{basename}.{:012x}.tmp", next_temp_suffix() & 0xFFFF_FFFF_FFFF);
    match openat(&current_fd, candidate.as_str(), write_flags, file_mode) {
      Ok(fd) => {
        allocated = Some((candidate, fd));
        break;
      }
      Err(Errno::EXIST) => continue,
      Err(err) => {
        return Err(Error::new(
          Status::GenericFailure,
          format!("failed to create pinned temp file '{candidate}': {err}"),
        ));
      }
    }
  }

  let (temp_name, temp_fd) = allocated.ok_or_else(|| {
    Error::new(
      Status::GenericFailure,
      "failed to allocate unique pinned temp file after 128 attempts",
    )
  })?;

  struct TempCleanupGuard<'a> {
    parent_fd: &'a OwnedFd,
    temp_name: Option<String>,
  }

  impl Drop for TempCleanupGuard<'_> {
    fn drop(&mut self) {
      if let Some(name) = self.temp_name.take() {
        let _ = unlinkat(self.parent_fd, name.as_str(), AtFlags::empty());
      }
    }
  }

  let mut guard = TempCleanupGuard {
    parent_fd: &current_fd,
    temp_name: Some(temp_name.clone()),
  };

  {
    let mut temp_file = File::from(temp_fd);
    temp_file.write_all(bytes).map_err(|err| {
      Error::new(
        Status::GenericFailure,
        format!("failed to write pinned temp file: {err}"),
      )
    })?;
    temp_file.sync_all().map_err(|err| {
      Error::new(
        Status::GenericFailure,
        format!("failed to fsync pinned temp file: {err}"),
      )
    })?;
  }

  renameat(&current_fd, temp_name.as_str(), &current_fd, basename).map_err(|err| {
    Error::new(
      Status::GenericFailure,
      format!("failed to atomically replace '{basename}': {err}"),
    )
  })?;
  guard.temp_name = None;

  fsync(&current_fd).map_err(|err| {
    Error::new(
      Status::GenericFailure,
      format!("failed to fsync pinned parent directory: {err}"),
    )
  })?;

  let st = statat(&current_fd, basename, AtFlags::SYMLINK_NOFOLLOW).map_err(|err| {
    Error::new(
      Status::GenericFailure,
      format!("failed to stat pinned target '{basename}': {err}"),
    )
  })?;

  Ok(PinnedWriteIdentity {
    dev: st.st_dev as f64,
    ino: st.st_ino as f64,
  })
}

#[cfg(not(unix))]
fn pinned_write_impl(
  root_path: &str,
  relative_parent_path: &str,
  basename: &str,
  mkdir: bool,
  _mode: u32,
  bytes: &[u8],
) -> Result<PinnedWriteIdentity> {
  use std::fs::{self, OpenOptions};
  use std::io::Write;
  use std::path::PathBuf;

  let mut parent = PathBuf::from(root_path);
  for segment in relative_parent_path.split('/') {
    if segment.is_empty() || segment == "." {
      continue;
    }
    if segment == ".." || segment.contains('\\') || segment.contains('\0') {
      return Err(Error::new(
        Status::InvalidArg,
        format!("path traversal is not allowed: {segment}"),
      ));
    }
    parent.push(segment);
  }

  if mkdir {
    fs::create_dir_all(&parent).map_err(|err| {
      Error::new(
        Status::GenericFailure,
        format!("failed to create parent directory: {err}"),
      )
    })?;
  }

  let mut temp_path: Option<PathBuf> = None;
  let mut temp_file = None;
  for _ in 0..128 {
    let candidate = parent.join(format!(
      ".{basename}.{:012x}.tmp",
      next_temp_suffix() & 0xFFFF_FFFF_FFFF
    ));
    match OpenOptions::new().write(true).create_new(true).open(&candidate) {
      Ok(file) => {
        temp_path = Some(candidate);
        temp_file = Some(file);
        break;
      }
      Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
      Err(err) => {
        return Err(Error::new(
          Status::GenericFailure,
          format!("failed to create temp file: {err}"),
        ));
      }
    }
  }

  let temp_path = temp_path.ok_or_else(|| {
    Error::new(
      Status::GenericFailure,
      "failed to allocate unique temp file after 128 attempts",
    )
  })?;
  let mut temp_file = temp_file.expect("temp_file must be Some when temp_path is Some");

  if let Err(err) = temp_file.write_all(bytes).and_then(|()| temp_file.sync_all()) {
    drop(temp_file);
    let _ = fs::remove_file(&temp_path);
    return Err(Error::new(
      Status::GenericFailure,
      format!("failed to write temp file: {err}"),
    ));
  }
  drop(temp_file);

  let target_path = parent.join(basename);
  if target_path.exists() {
    let _ = fs::remove_file(&target_path);
  }
  if let Err(err) = fs::rename(&temp_path, &target_path) {
    let _ = fs::remove_file(&temp_path);
    return Err(Error::new(
      Status::GenericFailure,
      format!("failed to replace target file: {err}"),
    ));
  }

  Ok(PinnedWriteIdentity { dev: 0.0, ino: 0.0 })
}

#[cfg(all(test, unix))]
mod tests {
  use super::*;
  use std::fs;
  use std::os::unix::fs::symlink;

  #[test]
  fn writes_pinned_file_and_rejects_symlink_parent() {
    let base = std::env::temp_dir().join(format!("coreblow-native-test-{}", next_temp_suffix()));
    let root = base.join("root");
    let outside = base.join("outside");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&outside).unwrap();

    let identity = pinned_write_impl(
      root.to_str().unwrap(),
      "nested/deeper",
      "note.txt",
      true,
      0o600,
      b"hello",
    )
    .unwrap();
    assert!(identity.ino > 0.0);
    assert_eq!(
      fs::read_to_string(root.join("nested").join("deeper").join("note.txt")).unwrap(),
      "hello"
    );

    symlink(&outside, root.join("alias")).unwrap();
    let escape = pinned_write_impl(
      root.to_str().unwrap(),
      "alias",
      "escape.txt",
      false,
      0o600,
      b"owned",
    );
    assert!(escape.is_err());
    assert!(!outside.join("escape.txt").exists());

    let _ = fs::remove_dir_all(&base);
  }
}

#[cfg(all(test, not(unix)))]
mod non_unix_tests {
  use super::*;
  use std::fs;

  #[test]
  fn writes_nested_file_and_rejects_traversal() {
    let base = std::env::temp_dir().join(format!("coreblow-native-test-{}", next_temp_suffix()));
    let root = base.join("root");
    fs::create_dir_all(&root).unwrap();

    pinned_write_impl(
      root.to_str().unwrap(),
      "nested/deeper",
      "note.txt",
      true,
      0o600,
      b"hello",
    )
    .unwrap();
    assert_eq!(
      fs::read_to_string(root.join("nested").join("deeper").join("note.txt")).unwrap(),
      "hello"
    );

    pinned_write_impl(
      root.to_str().unwrap(),
      "nested/deeper",
      "note.txt",
      false,
      0o600,
      b"updated",
    )
    .unwrap();
    assert_eq!(
      fs::read_to_string(root.join("nested").join("deeper").join("note.txt")).unwrap(),
      "updated"
    );

    let traversal = pinned_write_impl(
      root.to_str().unwrap(),
      "../escape",
      "evil.txt",
      true,
      0o600,
      b"owned",
    );
    assert!(traversal.is_err());

    let _ = fs::remove_dir_all(&base);
  }
}
