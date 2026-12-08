#!/usr/bin/env sh
set -eu

# CoreBlow Sovereign Agent-OS Installer
# 100% POSIX sh compatible (dash / sh / zsh / bash)
# Usage:
#   sh scripts/install.sh [options]
#   curl -fsSL https://coreblow.com/install.sh | sh -s -- [options]

COREBLOW_VERSION="${COREBLOW_VERSION:-2.6.1-beta.3}"
COREBLOW_REPO_URL="${COREBLOW_REPO_URL:-https://github.com/coreblow/coreblow.git}"
COREBLOW_STATE_DIR="${COREBLOW_STATE_DIR:-$HOME/.coreblow}"
COREBLOW_INSTALL_DIR="${COREBLOW_INSTALL_DIR:-}"
COREBLOW_CHANNEL="${COREBLOW_CHANNEL:-stable}"
COREBLOW_BRANCH="${COREBLOW_BRANCH:-main}"
COREBLOW_COMMIT="${COREBLOW_COMMIT:-}"
COREBLOW_NODE_DIST_URL="${COREBLOW_NODE_DIST_URL:-https://nodejs.org/dist/latest-v22.x}"
COREBLOW_INSTALL_SOURCE="${COREBLOW_INSTALL_SOURCE:-0}"
COREBLOW_NO_ONBOARD="${COREBLOW_NO_ONBOARD:-0}"
COREBLOW_NON_INTERACTIVE="${COREBLOW_NON_INTERACTIVE:-0}"
COREBLOW_SKIP_NODE_BOOTSTRAP="${COREBLOW_SKIP_NODE_BOOTSTRAP:-0}"

FROM_SOURCE="$COREBLOW_INSTALL_SOURCE"
CHANNEL="$COREBLOW_CHANNEL"
BRANCH="$COREBLOW_BRANCH"
BRANCH_EXPLICIT=0
COMMIT="$COREBLOW_COMMIT"
STATE_DIR="$COREBLOW_STATE_DIR"
CUSTOM_INSTALL_DIR="$COREBLOW_INSTALL_DIR"
DIR_EXPLICIT=0
MANIFEST_ONLY=0
STAGE_ONLY=""
JSON_OUTPUT=0
VERBOSE=0
DRY_RUN=0
SKIP_BUILD=0
SKIP_SHELL_RC=0
INCLUDE_DESKTOP=0
NON_INTERACTIVE=0
if [ "$COREBLOW_NON_INTERACTIVE" = "1" ] || [ "$COREBLOW_NO_ONBOARD" = "1" ]; then
  NON_INTERACTIVE=1
fi

STAGES_ORDERED="preflight runtime acquire install shell-setup finalize"

json_escape() {
  printf '%s' "${1:-}" | LC_ALL=C awk '
    BEGIN { ORS = "" }
    {
      if (NR > 1) printf "\\n"
      n = length($0)
      out = ""
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (c == "\\") out = out "\\\\"
        else if (c == "\"") out = out "\\\""
        else if (c == "\r") out = out "\\r"
        else if (c == "\t") out = out "\\t"
        else out = out c
      }
      printf "%s", out
    }
  '
}

json_bool() {
  if [ "${1:-0}" = "1" ]; then
    printf 'true'
  else
    printf 'false'
  fi
}

IS_TTY=0
C_ACCENT=""
C_GREEN=""
C_CYAN=""
C_YELLOW=""
C_RED=""
C_DIM=""
C_BOLD=""
C_RESET=""
ACTIVE_SPINNER_PID=""

init_ui() {
  if [ "$JSON_OUTPUT" != "1" ] && [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != "dumb" ]; then
    IS_TTY=1
    C_ACCENT=$(printf '\033[38;5;202m')
    C_GREEN=$(printf '\033[32m')
    C_CYAN=$(printf '\033[36m')
    C_YELLOW=$(printf '\033[33m')
    C_RED=$(printf '\033[31m')
    C_DIM=$(printf '\033[2m')
    C_BOLD=$(printf '\033[1m')
    C_RESET=$(printf '\033[0m')
  fi
}

cleanup_spinner_on_signal() {
  if [ -n "$ACTIVE_SPINNER_PID" ]; then
    kill "$ACTIVE_SPINNER_PID" 2>/dev/null || true
    ACTIVE_SPINNER_PID=""
  fi
  if [ "$IS_TTY" = "1" ]; then
    printf '\r\033[K\n'
  fi
  exit 130
}

trap cleanup_spinner_on_signal INT TERM

print_installer_banner() {
  if [ "$JSON_OUTPUT" = "1" ]; then
    return 0
  fi
  _pib_ascii="CoreBlow Installer  v${COREBLOW_VERSION}"
  _pib_title="◉ ${_pib_ascii}"
  # Count visual columns directly (◉ + space = 2 columns + ASCII tail) so BSD/GNU awk agree
  _pib_len=$(( ${#_pib_ascii} + 2 ))
  _pib_pad_l=$(( (60 - _pib_len) / 2 ))
  if [ "$_pib_pad_l" -lt 2 ]; then _pib_pad_l=2; fi
  _pib_pad_r=$(( 60 - _pib_pad_l - _pib_len ))
  if [ "$_pib_pad_r" -lt 1 ]; then _pib_pad_r=1; fi
  _pib_sp_l=$(awk -v n="$_pib_pad_l" 'BEGIN { for (i=0;i<n;i++) printf " " }')
  _pib_sp_r=$(awk -v n="$_pib_pad_r" 'BEGIN { for (i=0;i<n;i++) printf " " }')
  printf '\n'
  printf '%s┌────────────────────────────────────────────────────────────┐%s\n' "$C_ACCENT" "$C_RESET"
  printf '%s│%s%s%s%s%s%s│%s\n' "$C_ACCENT" "$_pib_sp_l" "$C_BOLD" "$_pib_title" "$C_RESET" "$C_ACCENT" "$_pib_sp_r" "$C_RESET"
  printf '%s├────────────────────────────────────────────────────────────┤%s\n' "$C_ACCENT" "$C_RESET"
  printf '%s│%s%s  Self-hosted AI Agent-OS & enterprise gateway.             %s%s│%s\n' "$C_ACCENT" "$C_RESET" "$C_DIM" "$C_RESET" "$C_ACCENT" "$C_RESET"
  printf '%s└────────────────────────────────────────────────────────────┘%s\n\n' "$C_ACCENT" "$C_RESET"
}

emit_stage() {
  _es_stage="$1"
  _es_status="$2"
  _es_detail="${3:-}"
  if [ "$JSON_OUTPUT" = "1" ]; then
    printf '{"type":"stage","stage":"%s","status":"%s","detail":"%s"}\n' \
      "$(json_escape "$_es_stage")" \
      "$(json_escape "$_es_status")" \
      "$(json_escape "$_es_detail")"
  else
    case "$_es_status" in
      start)
        printf '%s→%s %s\n' "$C_CYAN" "$C_RESET" "$_es_detail"
        ;;
      ok)
        printf '%s✓%s %s\n' "$C_GREEN" "$C_RESET" "$_es_detail"
        ;;
      skip)
        printf '%s· %s%s\n' "$C_DIM" "$_es_detail" "$C_RESET"
        ;;
      dry-run)
        printf '%s[dry-run]%s %s\n' "$C_YELLOW" "$C_RESET" "$_es_detail"
        ;;
      warn)
        printf '%s⚠%s %s\n' "$C_YELLOW" "$C_RESET" "$_es_detail" >&2
        ;;
    esac
  fi
}

die_with_error() {
  _dwe_stage="${1:-installer}"
  _dwe_msg="$2"
  if [ "$JSON_OUTPUT" = "1" ]; then
    printf '{"type":"error","stage":"%s","ok":false,"error":"%s"}\n' \
      "$(json_escape "$_dwe_stage")" \
      "$(json_escape "$_dwe_msg")"
  else
    printf '%s✖ Error [%s]:%s %s\n' "$C_RED" "$_dwe_stage" "$C_RESET" "$_dwe_msg" >&2
  fi
  exit 1
}

log_info() {
  if [ "$JSON_OUTPUT" = "1" ]; then
    return 0
  fi
  printf '%s  %s%s\n' "$C_DIM" "$1" "$C_RESET"
}

run_quiet_or_verbose() {
  if [ "$VERBOSE" = "1" ] && [ "$JSON_OUTPUT" != "1" ]; then
    "$@"
  else
    _rqv_log=$(mktemp "${TMPDIR:-/tmp}/coreblow-install-log.XXXXXX")
    if "$@" >"$_rqv_log" 2>&1; then
      rm -f "$_rqv_log"
      return 0
    else
      _rqv_rc=$?
      if [ "$JSON_OUTPUT" != "1" ]; then
        cat "$_rqv_log" >&2
      fi
      rm -f "$_rqv_log"
      return "$_rqv_rc"
    fi
  fi
}

run_with_spinner() {
  _rws_label="$1"
  _rws_done_label="$2"
  shift 2

  if [ "$IS_TTY" != "1" ] || [ "$VERBOSE" = "1" ] || [ "$JSON_OUTPUT" = "1" ]; then
    if run_quiet_or_verbose "$@"; then
      if [ "$JSON_OUTPUT" != "1" ] && [ -n "$_rws_done_label" ]; then
        printf '%s✓%s %s\n' "$C_GREEN" "$C_RESET" "$_rws_done_label"
      fi
      return 0
    fi
    return $?
  fi

  _rws_log=$(mktemp "${TMPDIR:-/tmp}/coreblow-install-log.XXXXXX")
  _rws_start=$(date +%s 2>/dev/null || printf '0')
  "$@" >"$_rws_log" 2>&1 &
  _rws_pid=$!
  ACTIVE_SPINNER_PID="$_rws_pid"
  _rws_idx=0

  while kill -0 "$_rws_pid" 2>/dev/null; do
    case "$_rws_idx" in
      0) _rws_ch="⠋" ;;
      1) _rws_ch="⠙" ;;
      2) _rws_ch="⠹" ;;
      3) _rws_ch="⠸" ;;
      4) _rws_ch="⠼" ;;
      5) _rws_ch="⠴" ;;
      6) _rws_ch="⠦" ;;
      7) _rws_ch="⠧" ;;
      8) _rws_ch="⠇" ;;
      *) _rws_ch="⠏" ;;
    esac
    _rws_now=$(date +%s 2>/dev/null || printf '0')
    _rws_elapsed=$(( _rws_now - _rws_start ))
    printf '\r\033[K  %s%s%s %s %s(%ss)%s' \
      "$C_ACCENT" "$_rws_ch" "$C_RESET" "$_rws_label" "$C_DIM" "$_rws_elapsed" "$C_RESET"
    _rws_idx=$(( (_rws_idx + 1) % 10 ))
    sleep 0.12 2>/dev/null || sleep 1
  done

  _rws_rc=0
  wait "$_rws_pid" || _rws_rc=$?
  ACTIVE_SPINNER_PID=""
  _rws_now=$(date +%s 2>/dev/null || printf '0')
  _rws_elapsed=$(( _rws_now - _rws_start ))
  printf '\r\033[K'

  if [ "$_rws_rc" -eq 0 ]; then
    rm -f "$_rws_log"
    if [ -n "$_rws_done_label" ]; then
      printf '%s✓%s %s %s(%ss)%s\n' "$C_GREEN" "$C_RESET" "$_rws_done_label" "$C_DIM" "$_rws_elapsed" "$C_RESET"
    fi
    return 0
  else
    printf '%s✖%s %s failed %s(%ss)%s\n' "$C_RED" "$C_RESET" "$_rws_label" "$C_DIM" "$_rws_elapsed" "$C_RESET" >&2
    cat "$_rws_log" >&2
    rm -f "$_rws_log"
    return "$_rws_rc"
  fi
}

print_help() {
  cat <<EOF
CoreBlow v${COREBLOW_VERSION} Installer

Usage:
  sh scripts/install.sh [options]

Options:
  --channel <name>      Release channel: stable, beta, next, dev, main (default: stable)
  --from-source         Install from local checkout or git clone
  --dir <path>          Source checkout directory (default: \$COREBLOW_STATE_DIR/src)
  --branch <name>       Git branch for --from-source (default: main)
  --commit <sha>        Git commit SHA for --from-source
  --state-dir <path>    Override COREBLOW_STATE_DIR (default: \$HOME/.coreblow)
  --manifest            Print installer stage manifest as JSON and exit
  --stage <name>        Execute a single stage (preflight|runtime|acquire|install|shell-setup|finalize)
  --json                Emit structured NDJSON progress and result lines
  --verbose             Stream full package manager and build output
  --non-interactive     Skip interactive prompts and onboarding
  --no-onboard          Alias for --non-interactive
  --skip-onboard        Alias for --non-interactive
  --skip-build          Skip build step in --from-source mode when dist exists
  --skip-shell-rc       Do not modify shell RC files during shell-setup
  --skip-node-bootstrap Fail instead of provisioning Node.js 22 LTS if missing
  --include-desktop     macOS: install CoreBlow Studio cask via Homebrew with DMG fallback hint
  --dry-run             Preview planned changes without writing to disk
  -h, --help            Show this help message
EOF
}

print_manifest() {
  printf '{\n'
  printf '  "name": "coreblow-installer",\n'
  printf '  "version": "%s",\n' "$(json_escape "$COREBLOW_VERSION")"
  printf '  "defaultChannel": "stable",\n'
  printf '  "channels": ["stable", "beta", "next", "dev", "main"],\n'
  printf '  "stages": [\n'
  printf '    {"order": 1, "id": "preflight", "description": "Verify OS, tools, git environment hygiene, and target path guards"},\n'
  printf '    {"order": 2, "id": "runtime", "description": "Verify Node.js >= 22.12.0 or provision Node.js 22 LTS with SHA-256 verification"},\n'
  printf '    {"order": 3, "id": "acquire", "description": "Resolve npm dist-tag or clone/recover git checkout"},\n'
  printf '    {"order": 4, "id": "install", "description": "Install CoreBlow CLI globally or build and link source checkout"},\n'
  printf '    {"order": 5, "id": "shell-setup", "description": "Atomically register # CoreBlow PATH entries in shell RC when needed"},\n'
  printf '    {"order": 6, "id": "finalize", "description": "Write completion stamp, install receipt, optional Desktop setup, and onboard"}\n'
  printf '  ]\n'
  printf '}\n'
}

require_opt_value() {
  if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
    die_with_error "preflight" "Option $1 requires a value."
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --channel)
      require_opt_value "$@"
      CHANNEL="$2"
      shift 2
      ;;
    --channel=*)
      CHANNEL="${1#*=}"
      shift 1
      ;;
    --from-source)
      FROM_SOURCE=1
      shift 1
      ;;
    --dir)
      require_opt_value "$@"
      CUSTOM_INSTALL_DIR="$2"
      DIR_EXPLICIT=1
      shift 2
      ;;
    --dir=*)
      CUSTOM_INSTALL_DIR="${1#*=}"
      DIR_EXPLICIT=1
      shift 1
      ;;
    --branch)
      require_opt_value "$@"
      BRANCH="$2"
      BRANCH_EXPLICIT=1
      shift 2
      ;;
    --branch=*)
      BRANCH="${1#*=}"
      BRANCH_EXPLICIT=1
      shift 1
      ;;
    --commit)
      require_opt_value "$@"
      COMMIT="$2"
      shift 2
      ;;
    --commit=*)
      COMMIT="${1#*=}"
      shift 1
      ;;
    --state-dir)
      require_opt_value "$@"
      STATE_DIR="$2"
      shift 2
      ;;
    --state-dir=*)
      STATE_DIR="${1#*=}"
      shift 1
      ;;
    --manifest)
      MANIFEST_ONLY=1
      shift 1
      ;;
    --stage)
      require_opt_value "$@"
      STAGE_ONLY="$2"
      shift 2
      ;;
    --stage=*)
      STAGE_ONLY="${1#*=}"
      shift 1
      ;;
    --json)
      JSON_OUTPUT=1
      shift 1
      ;;
    --verbose)
      VERBOSE=1
      shift 1
      ;;
    --non-interactive|--no-onboard|--skip-onboard)
      NON_INTERACTIVE=1
      shift 1
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift 1
      ;;
    --skip-shell-rc)
      SKIP_SHELL_RC=1
      shift 1
      ;;
    --skip-node-bootstrap)
      COREBLOW_SKIP_NODE_BOOTSTRAP=1
      shift 1
      ;;
    --include-desktop)
      INCLUDE_DESKTOP=1
      shift 1
      ;;
    --dry-run)
      DRY_RUN=1
      shift 1
      ;;
    -h|--help)
      print_help
      exit 0
      ;;
    *)
      die_with_error "preflight" "Unknown option: $1"
      ;;
  esac
done

if [ "$MANIFEST_ONLY" = "1" ]; then
  print_manifest
  exit 0
fi

# Validate stage selector early if provided.
if [ -n "$STAGE_ONLY" ]; then
  _stage_valid=0
  for _s in $STAGES_ORDERED; do
    if [ "$_s" = "$STAGE_ONLY" ]; then
      _stage_valid=1
      break
    fi
  done
  if [ "$_stage_valid" != "1" ]; then
    die_with_error "preflight" "Invalid stage '$STAGE_ONLY'. Expected one of: $STAGES_ORDERED"
  fi
fi

# Validate channel and resolve npm dist-tag vs source checkout fallback.
NPM_SPEC=""
case "$CHANNEL" in
  stable)
    NPM_SPEC="coreblow@${COREBLOW_VERSION}"
    ;;
  beta)
    NPM_SPEC="coreblow@beta"
    ;;
  next)
    NPM_SPEC="coreblow@next"
    ;;
  dev|main)
    FROM_SOURCE=1
    if [ "$BRANCH_EXPLICIT" != "1" ]; then
      BRANCH="main"
    fi
    ;;
  *)
    die_with_error "preflight" "Invalid channel '$CHANNEL'. Expected stable, beta, next, dev, or main."
    ;;
esac

if [ -n "$CUSTOM_INSTALL_DIR" ]; then
  INSTALL_DIR="$CUSTOM_INSTALL_DIR"
else
  INSTALL_DIR="$STATE_DIR/src"
fi
RUNTIME_ROOT="$STATE_DIR/runtime"
NODE_TARGET="$RUNTIME_ROOT/node"
RECEIPT_PATH="$STATE_DIR/install-receipt.json"
STAMP_PATH="$STATE_DIR/.coreblow-bootstrap-complete"

normalize_path() {
  _np_raw="${1:-}"
  if [ -z "$_np_raw" ]; then
    return 0
  fi
  _np_trimmed=$(printf '%s' "$_np_raw" | sed 's:/*$::')
  [ -n "$_np_trimmed" ] || {
    printf '/'
    return 0
  }
  printf '%s' "$_np_trimmed"
}

if [ -n "$STATE_DIR" ]; then
  STATE_DIR=$(normalize_path "$STATE_DIR")
  if [ -z "$CUSTOM_INSTALL_DIR" ]; then
    INSTALL_DIR="$STATE_DIR/src"
  fi
  RUNTIME_ROOT="$STATE_DIR/runtime"
  NODE_TARGET="$RUNTIME_ROOT/node"
  RECEIPT_PATH="$STATE_DIR/install-receipt.json"
  STAMP_PATH="$STATE_DIR/.coreblow-bootstrap-complete"
fi

is_unsafe_dir() {
  _iud_target=$(normalize_path "${1:-}")
  _iud_home=$(normalize_path "${HOME:-}")
  case "$_iud_target" in
    ""|"/"|"/Users"|"/home"|"/Applications"|"/System"|"/usr"|"/bin"|"/sbin"|"/etc"|"/var"|"/opt"|"/Library")
      return 0
      ;;
  esac
  if [ -n "$_iud_home" ] && [ "$_iud_target" = "$_iud_home" ]; then
    return 0
  fi
  return 1
}

resolve_script_dir() {
  _rsd_p="${1:-}"
  if [ -z "$_rsd_p" ] || [ ! -f "$_rsd_p" ]; then
    return 0
  fi
  _rsd_d=$(dirname "$_rsd_p")
  (cd "$_rsd_d" 2>/dev/null && pwd -P) || true
}

SCRIPT_DIR=$(resolve_script_dir "${0:-}")
LOCAL_REPO_ROOT=""
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../coreblow.mjs" ]; then
  LOCAL_REPO_ROOT=$(cd "$SCRIPT_DIR/.." 2>/dev/null && pwd -P || true)
fi

INSTALL_MODE="npm"
EFFECTIVE_SOURCE_DIR="$INSTALL_DIR"
if [ "$CHANNEL" = "dev" ] || [ "$CHANNEL" = "main" ]; then
  if [ -n "$LOCAL_REPO_ROOT" ] && [ "$DIR_EXPLICIT" != "1" ]; then
    INSTALL_MODE="local-source"
    EFFECTIVE_SOURCE_DIR="$LOCAL_REPO_ROOT"
  else
    INSTALL_MODE="git-source"
  fi
elif [ "$FROM_SOURCE" = "1" ]; then
  if [ -n "$LOCAL_REPO_ROOT" ] && [ "$DIR_EXPLICIT" != "1" ] && [ "$BRANCH_EXPLICIT" != "1" ] && [ -z "$COMMIT" ]; then
    INSTALL_MODE="local-source"
    EFFECTIVE_SOURCE_DIR="$LOCAL_REPO_ROOT"
  else
    INSTALL_MODE="git-source"
  fi
elif [ -n "$LOCAL_REPO_ROOT" ] && [ "$CHANNEL" = "stable" ] && [ "$DIR_EXPLICIT" != "1" ]; then
  INSTALL_MODE="local-source"
  EFFECTIVE_SOURCE_DIR="$LOCAL_REPO_ROOT"
fi

OS_RAW=$(uname -s 2>/dev/null || printf 'unknown')
ARCH_RAW=$(uname -m 2>/dev/null || printf 'unknown')
DETECTED_NODE_VERSION=""
RESOLVED_BIN_PATH=""
RESOLVED_PREFIX_OR_DIR="$EFFECTIVE_SOURCE_DIR"
NEEDS_SHELL_PATH_ENTRY=""
PATH_APPEND_NEEDED=0

node_is_compatible() {
  if ! command -v node >/dev/null 2>&1; then
    return 1
  fi
  _nic_ver=$(node -v 2>/dev/null | sed 's/^v//' || true)
  _nic_maj=$(printf '%s' "$_nic_ver" | cut -d. -f1)
  _nic_min=$(printf '%s' "$_nic_ver" | cut -d. -f2)
  case "$_nic_maj" in
    ''|*[!0-9]*) return 1 ;;
  esac
  case "$_nic_min" in
    ''|*[!0-9]*) return 1 ;;
  esac
  if [ "$_nic_maj" -gt 22 ]; then
    return 0
  fi
  if [ "$_nic_maj" -eq 22 ] && [ "$_nic_min" -ge 12 ]; then
    return 0
  fi
  return 1
}

fetch_text() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- "$1"
  else
    return 1
  fi
}

download_file() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1"
  else
    return 1
  fi
}

compute_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{print tolower($NF)}'
  else
    return 1
  fi
}

bootstrap_node_tarball() {
  case "$OS_RAW" in
    Darwin) _bnt_os="darwin" ;;
    Linux) _bnt_os="linux" ;;
    *)
      die_with_error "runtime" "Unsupported OS '$OS_RAW' for automatic Node.js tarball bootstrap."
      ;;
  esac
  case "$ARCH_RAW" in
    x86_64|amd64) _bnt_arch="x64" ;;
    arm64|aarch64) _bnt_arch="arm64" ;;
    *)
      die_with_error "runtime" "Unsupported architecture '$ARCH_RAW' for automatic Node.js tarball bootstrap."
      ;;
  esac

  _bnt_pat="node-v22\\.[0-9]+\\.[0-9]+-${_bnt_os}-${_bnt_arch}\\.tar\\.gz$"
  _bnt_shasums=$(fetch_text "${COREBLOW_NODE_DIST_URL}/SHASUMS256.txt") || \
    die_with_error "runtime" "Failed to fetch Node.js SHASUMS256.txt from ${COREBLOW_NODE_DIST_URL}."

  _bnt_expected=$(printf '%s\n' "$_bnt_shasums" | awk -v pat="$_bnt_pat" '$2 ~ pat {print tolower($1); exit}')
  _bnt_tarball=$(printf '%s\n' "$_bnt_shasums" | awk -v pat="$_bnt_pat" '$2 ~ pat {print $2; exit}')
  if [ -z "$_bnt_expected" ] || [ -z "$_bnt_tarball" ]; then
    die_with_error "runtime" "Could not resolve Node.js 22 LTS tarball in SHASUMS256.txt for ${_bnt_os}-${_bnt_arch}."
  fi
  if ! printf '%s' "$_bnt_expected" | grep -Eq '^[0-9a-f]{64}$'; then
    die_with_error "runtime" "Invalid SHA-256 digest parsed from SHASUMS256.txt: $_bnt_expected"
  fi

  if [ "$DRY_RUN" = "1" ]; then
    emit_stage "runtime" "dry-run" "Would download & verify $_bnt_tarball (sha256:${_bnt_expected}) into $NODE_TARGET"
    return 0
  fi

  mkdir -p "$RUNTIME_ROOT"
  _bnt_tmp_tgz="$RUNTIME_ROOT/$_bnt_tarball"
  _bnt_extract_dir="$RUNTIME_ROOT/$(printf '%s' "$_bnt_tarball" | sed 's/\.tar\.gz$//')"
  download_file "${COREBLOW_NODE_DIST_URL}/$_bnt_tarball" "$_bnt_tmp_tgz" || \
    die_with_error "runtime" "Failed to download $_bnt_tarball."

  _bnt_actual=$(compute_sha256 "$_bnt_tmp_tgz") || {
    rm -f "$_bnt_tmp_tgz"
    die_with_error "runtime" "No SHA-256 verification tool (sha256sum, shasum, or openssl) available."
  }
  if [ "$_bnt_actual" != "$_bnt_expected" ]; then
    rm -f "$_bnt_tmp_tgz"
    die_with_error "runtime" "SHA-256 mismatch for $_bnt_tarball (expected $_bnt_expected, got $_bnt_actual)."
  fi

  rm -rf "$_bnt_extract_dir"
  tar -xzf "$_bnt_tmp_tgz" -C "$RUNTIME_ROOT"
  rm -f "$_bnt_tmp_tgz"
  rm -rf "$NODE_TARGET"
  mv "$_bnt_extract_dir" "$NODE_TARGET"

  export PATH="$NODE_TARGET/bin:$PATH"
  NEEDS_SHELL_PATH_ENTRY="$NODE_TARGET/bin"
  PATH_APPEND_NEEDED=1
}

scrub_git_env() {
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES 2>/dev/null || true
}

run_stage_preflight() {
  emit_stage "preflight" "start" "Validating target paths, OS, and environment hygiene"
  if is_unsafe_dir "$STATE_DIR"; then
    die_with_error "preflight" "Refusing unsafe state directory: $STATE_DIR"
  fi
  if [ "$INSTALL_MODE" != "npm" ] && is_unsafe_dir "$EFFECTIVE_SOURCE_DIR"; then
    die_with_error "preflight" "Refusing unsafe install directory: $EFFECTIVE_SOURCE_DIR"
  fi
  scrub_git_env
  if [ "$INSTALL_MODE" = "git-source" ] && ! command -v git >/dev/null 2>&1; then
    die_with_error "preflight" "git is required for source checkout installs."
  fi
  emit_stage "preflight" "ok" "OS=${OS_RAW}/${ARCH_RAW}, mode=${INSTALL_MODE}, channel=${CHANNEL}"
}

run_stage_runtime() {
  emit_stage "runtime" "start" "Checking Node.js >= 22.12.0"
  if [ -d "$NODE_TARGET/bin" ]; then
    case ":$PATH:" in
      *":$NODE_TARGET/bin:"*) ;;
      *) export PATH="$NODE_TARGET/bin:$PATH" ;;
    esac
  fi

  if ! node_is_compatible; then
    if [ "$COREBLOW_SKIP_NODE_BOOTSTRAP" = "1" ]; then
      die_with_error "runtime" "Node.js >= 22.12.0 is required and --skip-node-bootstrap is active."
    fi
    if [ "$DRY_RUN" = "1" ]; then
      bootstrap_node_tarball
      return 0
    fi
    if [ "$OS_RAW" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
      if run_quiet_or_verbose brew install node@22; then
        _brew_node=$(brew --prefix node@22 2>/dev/null || true)
        if [ -n "$_brew_node" ] && [ -d "$_brew_node/bin" ]; then
          export PATH="$_brew_node/bin:$PATH"
        fi
      fi
    fi
    if ! node_is_compatible; then
      bootstrap_node_tarball
    fi
    if ! node_is_compatible; then
      die_with_error "runtime" "Failed to provision Node.js >= 22.12.0."
    fi
  fi

  DETECTED_NODE_VERSION=$(node -v 2>/dev/null | sed 's/^v//' || printf 'unknown')
  emit_stage "runtime" "ok" "Node.js v${DETECTED_NODE_VERSION} ready"
}

run_stage_acquire() {
  emit_stage "acquire" "start" "Preparing CoreBlow payload ($INSTALL_MODE)"
  scrub_git_env

  if [ "$INSTALL_MODE" = "npm" ]; then
    RESOLVED_PREFIX_OR_DIR="$NPM_SPEC"
    if [ "$DRY_RUN" = "1" ]; then
      emit_stage "acquire" "dry-run" "Would resolve npm package $NPM_SPEC"
    else
      if ! command -v npm >/dev/null 2>&1; then
        die_with_error "acquire" "npm is required for package installation but was not found in PATH."
      fi
      emit_stage "acquire" "ok" "Resolved npm target $NPM_SPEC"
    fi
    return 0
  fi

  if [ "$INSTALL_MODE" = "local-source" ]; then
    RESOLVED_PREFIX_OR_DIR="$EFFECTIVE_SOURCE_DIR"
    if [ ! -f "$EFFECTIVE_SOURCE_DIR/coreblow.mjs" ]; then
      die_with_error "acquire" "Local source directory missing coreblow.mjs: $EFFECTIVE_SOURCE_DIR"
    fi
    if [ "$DRY_RUN" = "1" ]; then
      emit_stage "acquire" "dry-run" "Would use local source checkout at $EFFECTIVE_SOURCE_DIR"
    else
      emit_stage "acquire" "ok" "Using local checkout at $EFFECTIVE_SOURCE_DIR"
    fi
    return 0
  fi

  # git-source mode with broken-checkout recovery and dirty autostash
  RESOLVED_PREFIX_OR_DIR="$EFFECTIVE_SOURCE_DIR"
  _rsa_parent=$(dirname "$EFFECTIVE_SOURCE_DIR")
  if [ "$DRY_RUN" = "1" ]; then
    emit_stage "acquire" "dry-run" "Would clone/update $COREBLOW_REPO_URL ($BRANCH${COMMIT:+@$COMMIT}) into $EFFECTIVE_SOURCE_DIR"
    return 0
  fi

  mkdir -p "$_rsa_parent"
  export GIT_CEILING_DIRECTORIES="$_rsa_parent"

  if [ -e "$EFFECTIVE_SOURCE_DIR" ]; then
    if git -C "$EFFECTIVE_SOURCE_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      if [ -n "$(git -C "$EFFECTIVE_SOURCE_DIR" status --porcelain 2>/dev/null || true)" ]; then
        log_info "Stashing local modifications before updating $EFFECTIVE_SOURCE_DIR..."
        git -C "$EFFECTIVE_SOURCE_DIR" stash push -u -m "coreblow-installer-autostash" >/dev/null 2>&1 || true
      fi
      run_with_spinner "Fetching latest CoreBlow ($BRANCH)..." "Fetched branch $BRANCH" \
        git -C "$EFFECTIVE_SOURCE_DIR" fetch --depth 1 origin "$BRANCH" || \
        die_with_error "acquire" "Failed to fetch branch '$BRANCH' in $EFFECTIVE_SOURCE_DIR."
      if [ -n "$COMMIT" ]; then
        run_quiet_or_verbose git -C "$EFFECTIVE_SOURCE_DIR" fetch --depth 1 origin "$COMMIT" || true
        run_quiet_or_verbose git -C "$EFFECTIVE_SOURCE_DIR" checkout "$COMMIT" || \
          die_with_error "acquire" "Failed to checkout commit '$COMMIT'."
      else
        run_quiet_or_verbose git -C "$EFFECTIVE_SOURCE_DIR" checkout -B "$BRANCH" "origin/$BRANCH" || \
          die_with_error "acquire" "Failed to update checkout to origin/$BRANCH."
      fi
    else
      _rsa_quarantine="${EFFECTIVE_SOURCE_DIR}.broken.$(date +%s)"
      log_info "Quarantining broken directory to $_rsa_quarantine..."
      mv "$EFFECTIVE_SOURCE_DIR" "$_rsa_quarantine"
      run_with_spinner "Cloning CoreBlow repository ($BRANCH)..." "CoreBlow repository cloned" \
        git clone --depth 1 --branch "$BRANCH" "$COREBLOW_REPO_URL" "$EFFECTIVE_SOURCE_DIR" || \
        die_with_error "acquire" "Failed to clone $COREBLOW_REPO_URL."
      if [ -n "$COMMIT" ]; then
        run_quiet_or_verbose git -C "$EFFECTIVE_SOURCE_DIR" fetch --depth 1 origin "$COMMIT" || true
        run_quiet_or_verbose git -C "$EFFECTIVE_SOURCE_DIR" checkout "$COMMIT" || \
          die_with_error "acquire" "Failed to checkout commit '$COMMIT'."
      fi
    fi
  else
    run_with_spinner "Cloning CoreBlow repository ($BRANCH)..." "CoreBlow repository cloned" \
      git clone --depth 1 --branch "$BRANCH" "$COREBLOW_REPO_URL" "$EFFECTIVE_SOURCE_DIR" || \
      die_with_error "acquire" "Failed to clone $COREBLOW_REPO_URL."
    if [ -n "$COMMIT" ]; then
      run_quiet_or_verbose git -C "$EFFECTIVE_SOURCE_DIR" fetch --depth 1 origin "$COMMIT" || true
      run_quiet_or_verbose git -C "$EFFECTIVE_SOURCE_DIR" checkout "$COMMIT" || \
        die_with_error "acquire" "Failed to checkout commit '$COMMIT'."
    fi
  fi

  unset GIT_CEILING_DIRECTORIES 2>/dev/null || true
  emit_stage "acquire" "ok" "Source checkout ready at $EFFECTIVE_SOURCE_DIR"
}

run_stage_install() {
  emit_stage "install" "start" "Installing CoreBlow CLI ($INSTALL_MODE)"

  if [ "$INSTALL_MODE" = "npm" ]; then
    if [ "$DRY_RUN" = "1" ]; then
      emit_stage "install" "dry-run" "Would run npm install -g $NPM_SPEC (with \$HOME/.local fallback if unwritable)"
      return 0
    fi
    if run_with_spinner "Installing $NPM_SPEC via npm..." "" npm install -g "$NPM_SPEC"; then
      RESOLVED_BIN_PATH=$(command -v coreblow 2>/dev/null || true)
    else
      log_info "Global npm prefix not writable; falling back to \$HOME/.local prefix..."
      mkdir -p "$HOME/.local/bin"
      run_with_spinner "Installing $NPM_SPEC into \$HOME/.local..." "" npm install -g --prefix "$HOME/.local" "$NPM_SPEC" || \
        die_with_error "install" "Failed to install $NPM_SPEC into \$HOME/.local."
      RESOLVED_BIN_PATH="$HOME/.local/bin/coreblow"
      case ":$PATH:" in
        *":$HOME/.local/bin:"*) ;;
        *)
          export PATH="$HOME/.local/bin:$PATH"
          NEEDS_SHELL_PATH_ENTRY="$HOME/.local/bin"
          PATH_APPEND_NEEDED=1
          ;;
      esac
    fi
    emit_stage "install" "ok" "Installed $NPM_SPEC"
    return 0
  fi

  # local-source or git-source build & link
  if [ "$DRY_RUN" = "1" ]; then
    emit_stage "install" "dry-run" "Would install deps, build (skip=$SKIP_BUILD), and link coreblow.mjs from $EFFECTIVE_SOURCE_DIR"
    return 0
  fi

  _rsi_need_build=0
  if [ "$SKIP_BUILD" != "1" ]; then
    if [ "$INSTALL_MODE" = "git-source" ] || [ ! -f "$EFFECTIVE_SOURCE_DIR/dist/entry.js" ]; then
      _rsi_need_build=1
    fi
  fi

  if command -v pnpm >/dev/null 2>&1; then
    (cd "$EFFECTIVE_SOURCE_DIR" && run_with_spinner "Installing dependencies (pnpm)..." "Dependencies installed" pnpm install) || \
      die_with_error "install" "pnpm install failed in $EFFECTIVE_SOURCE_DIR."
    if [ "$_rsi_need_build" = "1" ]; then
      (cd "$EFFECTIVE_SOURCE_DIR" && run_with_spinner "Building CoreBlow runtime & Control UI..." "CoreBlow build ready" pnpm build) || \
        die_with_error "install" "pnpm build failed in $EFFECTIVE_SOURCE_DIR."
    fi
  elif command -v corepack >/dev/null 2>&1; then
    (cd "$EFFECTIVE_SOURCE_DIR" && run_with_spinner "Installing dependencies (corepack pnpm)..." "Dependencies installed" corepack pnpm install) || \
      die_with_error "install" "corepack pnpm install failed in $EFFECTIVE_SOURCE_DIR."
    if [ "$_rsi_need_build" = "1" ]; then
      (cd "$EFFECTIVE_SOURCE_DIR" && run_with_spinner "Building CoreBlow runtime & Control UI..." "CoreBlow build ready" corepack pnpm build) || \
        die_with_error "install" "corepack pnpm build failed in $EFFECTIVE_SOURCE_DIR."
    fi
  else
    (cd "$EFFECTIVE_SOURCE_DIR" && run_with_spinner "Installing dependencies (npm)..." "Dependencies installed" npm install) || \
      die_with_error "install" "npm install failed in $EFFECTIVE_SOURCE_DIR."
    if [ "$_rsi_need_build" = "1" ]; then
      (cd "$EFFECTIVE_SOURCE_DIR" && run_with_spinner "Building CoreBlow runtime & Control UI..." "CoreBlow build ready" npm run build) || \
        die_with_error "install" "npm run build failed in $EFFECTIVE_SOURCE_DIR."
    fi
  fi

  chmod +x "$EFFECTIVE_SOURCE_DIR/coreblow.mjs"
  _rsi_bin_dir=""
  if [ -d "/opt/homebrew/bin" ] && [ -w "/opt/homebrew/bin" ]; then
    _rsi_bin_dir="/opt/homebrew/bin"
  elif [ -d "/usr/local/bin" ] && [ -w "/usr/local/bin" ]; then
    _rsi_bin_dir="/usr/local/bin"
  else
    _rsi_bin_dir="$HOME/.local/bin"
    mkdir -p "$_rsi_bin_dir"
  fi
  ln -sf "$EFFECTIVE_SOURCE_DIR/coreblow.mjs" "$_rsi_bin_dir/coreblow"
  RESOLVED_BIN_PATH="$_rsi_bin_dir/coreblow"

  case ":$PATH:" in
    *":$_rsi_bin_dir:"*) ;;
    *)
      export PATH="$_rsi_bin_dir:$PATH"
      NEEDS_SHELL_PATH_ENTRY="$_rsi_bin_dir"
      PATH_APPEND_NEEDED=1
      ;;
  esac
  emit_stage "install" "ok" "Linked $RESOLVED_BIN_PATH -> $EFFECTIVE_SOURCE_DIR/coreblow.mjs"
}

detect_shell_rc() {
  _dsr_shell="${SHELL:-}"
  case "$_dsr_shell" in
    */zsh)
      printf '%s/.zshrc' "$HOME"
      return 0
      ;;
    */bash)
      if [ -f "$HOME/.bashrc" ]; then
        printf '%s/.bashrc' "$HOME"
      elif [ -f "$HOME/.bash_profile" ]; then
        printf '%s/.bash_profile' "$HOME"
      else
        printf '%s/.bashrc' "$HOME"
      fi
      return 0
      ;;
  esac
  if [ -f "$HOME/.zshrc" ]; then
    printf '%s/.zshrc' "$HOME"
  elif [ -f "$HOME/.bashrc" ]; then
    printf '%s/.bashrc' "$HOME"
  else
    printf '%s/.profile' "$HOME"
  fi
}

get_file_mode() {
  if [ "$OS_RAW" = "Darwin" ]; then
    stat -f '%OLp' "$1" 2>/dev/null || printf '644'
  else
    stat -c '%a' "$1" 2>/dev/null || printf '644'
  fi
}

atomic_append_rc_block() {
  _aarb_rc="$1"
  _aarb_path_dir="$2"
  _aarb_line="export PATH=\"${_aarb_path_dir}:\$PATH\""

  if [ -f "$_aarb_rc" ] && grep -Fq "$_aarb_path_dir" "$_aarb_rc" 2>/dev/null; then
    emit_stage "shell-setup" "skip" "PATH entry for $_aarb_path_dir already present in $_aarb_rc"
    return 0
  fi

  if [ "$DRY_RUN" = "1" ]; then
    emit_stage "shell-setup" "dry-run" "Would append # CoreBlow PATH block ($_aarb_path_dir) to $_aarb_rc"
    return 0
  fi

  mkdir -p "$(dirname "$_aarb_rc")"
  _aarb_tmp=$(mktemp "$(dirname "$_aarb_rc")/.coreblow-rc.XXXXXX")
  if [ -f "$_aarb_rc" ]; then
    _aarb_mode=$(get_file_mode "$_aarb_rc")
    cat "$_aarb_rc" > "$_aarb_tmp"
  else
    _aarb_mode="644"
  fi

  if [ -s "$_aarb_tmp" ]; then
    printf '\n' >> "$_aarb_tmp"
  fi
  printf '# CoreBlow\n%s\n' "$_aarb_line" >> "$_aarb_tmp"
  chmod "$_aarb_mode" "$_aarb_tmp" 2>/dev/null || true
  mv "$_aarb_tmp" "$_aarb_rc"
  emit_stage "shell-setup" "ok" "Updated $_aarb_rc with # CoreBlow PATH entry"
}

run_stage_shell_setup() {
  emit_stage "shell-setup" "start" "Evaluating shell PATH persistence"
  if [ "$SKIP_SHELL_RC" = "1" ]; then
    emit_stage "shell-setup" "skip" "--skip-shell-rc active"
    return 0
  fi
  if [ "$PATH_APPEND_NEEDED" != "1" ] || [ -z "$NEEDS_SHELL_PATH_ENTRY" ]; then
    emit_stage "shell-setup" "ok" "Active PATH already covers CoreBlow binaries"
    return 0
  fi
  _rss_rc=$(detect_shell_rc)
  atomic_append_rc_block "$_rss_rc" "$NEEDS_SHELL_PATH_ENTRY"
}

write_atomic_file() {
  _waf_target="$1"
  _waf_content="$2"
  mkdir -p "$(dirname "$_waf_target")"
  _waf_tmp=$(mktemp "$(dirname "$_waf_target")/.coreblow-tmp.XXXXXX")
  printf '%s' "$_waf_content" > "$_waf_tmp"
  chmod 644 "$_waf_tmp" 2>/dev/null || true
  mv "$_waf_tmp" "$_waf_target"
}

handle_desktop_companion() {
  if [ "$INCLUDE_DESKTOP" != "1" ]; then
    return 0
  fi
  if [ "$OS_RAW" = "Darwin" ]; then
    if [ "$DRY_RUN" = "1" ]; then
      emit_stage "finalize" "dry-run" "Would install CoreBlow Studio cask via brew install --cask coreblow/tap/coreblow"
      return 0
    fi
    if command -v brew >/dev/null 2>&1; then
      if run_quiet_or_verbose brew install --cask coreblow/tap/coreblow; then
        log_info "Installed CoreBlow Studio Desktop via Homebrew Cask."
        return 0
      fi
    fi
    log_info "CoreBlow Studio DMG: https://github.com/coreblow/coreblow/releases/download/v${COREBLOW_VERSION}/CoreBlow-${COREBLOW_VERSION}-darwin-arm64.dmg"
  else
    log_info "CoreBlow Studio Desktop bundles: https://github.com/coreblow/coreblow/releases/tag/v${COREBLOW_VERSION}"
  fi
}

run_stage_finalize() {
  emit_stage "finalize" "start" "Recording bootstrap stamp, install receipt, and verifying CLI"
  _rf_timestamp=$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || printf 'unknown')
  _rf_cli_ver="$COREBLOW_VERSION"
  _rf_bin=""
  if [ -n "$RESOLVED_BIN_PATH" ] && [ -x "$RESOLVED_BIN_PATH" ]; then
    _rf_bin="$RESOLVED_BIN_PATH"
  elif command -v coreblow >/dev/null 2>&1; then
    _rf_bin=$(command -v coreblow 2>/dev/null || true)
    RESOLVED_BIN_PATH="$_rf_bin"
  fi
  if [ "$DRY_RUN" != "1" ] && [ -n "$_rf_bin" ]; then
    _rf_cli_ver=$("$_rf_bin" --version 2>/dev/null | head -n 1 || printf '%s' "$COREBLOW_VERSION")
  fi
  if [ "$DRY_RUN" != "1" ] && [ -n "$_rf_bin" ] && command -v coreblow >/dev/null 2>&1; then
    _rf_path_bin=$(command -v coreblow 2>/dev/null || true)
    if [ -n "$_rf_path_bin" ] && [ "$_rf_path_bin" != "$_rf_bin" ]; then
      emit_stage "finalize" "warn" "Another 'coreblow' earlier in PATH ($_rf_path_bin) shadows $_rf_bin. Remove stale install with: rm -f $_rf_path_bin"
    fi
  fi
  if [ -z "$DETECTED_NODE_VERSION" ] && command -v node >/dev/null 2>&1; then
    DETECTED_NODE_VERSION=$(node -v 2>/dev/null | sed 's/^v//' || true)
  fi

  _rf_receipt=$(printf '{\n  "version": "%s",\n  "cliVersion": "%s",\n  "channel": "%s",\n  "mode": "%s",\n  "npmSpec": "%s",\n  "branch": "%s",\n  "commit": "%s",\n  "stateDir": "%s",\n  "installDir": "%s",\n  "binPath": "%s",\n  "nodeVersion": "%s",\n  "installedAt": "%s"\n}\n' \
    "$(json_escape "$COREBLOW_VERSION")" \
    "$(json_escape "$_rf_cli_ver")" \
    "$(json_escape "$CHANNEL")" \
    "$(json_escape "$INSTALL_MODE")" \
    "$(json_escape "$NPM_SPEC")" \
    "$(json_escape "$BRANCH")" \
    "$(json_escape "$COMMIT")" \
    "$(json_escape "$STATE_DIR")" \
    "$(json_escape "$RESOLVED_PREFIX_OR_DIR")" \
    "$(json_escape "$RESOLVED_BIN_PATH")" \
    "$(json_escape "$DETECTED_NODE_VERSION")" \
    "$(json_escape "$_rf_timestamp")")

  if [ "$DRY_RUN" = "1" ]; then
    emit_stage "finalize" "dry-run" "Would write $STAMP_PATH and $RECEIPT_PATH"
  else
    write_atomic_file "$STAMP_PATH" "version=${COREBLOW_VERSION}
channel=${CHANNEL}
completedAt=${_rf_timestamp}
"
    write_atomic_file "$RECEIPT_PATH" "$_rf_receipt"
    emit_stage "finalize" "ok" "Wrote install receipt to $RECEIPT_PATH"
  fi

  handle_desktop_companion

  if [ "$DRY_RUN" != "1" ] && [ "$NON_INTERACTIVE" != "1" ] && [ "${CI:-false}" != "true" ] && [ -r /dev/tty ] && [ -n "$_rf_bin" ]; then
    if [ "$JSON_OUTPUT" != "1" ]; then
      printf '\n'
      "$_rf_bin" setup </dev/tty || true
    fi
  fi
}

dispatch_stage() {
  case "$1" in
    preflight) run_stage_preflight ;;
    runtime) run_stage_runtime ;;
    acquire) run_stage_acquire ;;
    install) run_stage_install ;;
    shell-setup) run_stage_shell_setup ;;
    finalize) run_stage_finalize ;;
  esac
}

enforce_stage_safety() {
  if is_unsafe_dir "$STATE_DIR"; then
    die_with_error "preflight" "Refusing unsafe state directory: $STATE_DIR"
  fi
  if [ "$INSTALL_MODE" != "npm" ] && is_unsafe_dir "$EFFECTIVE_SOURCE_DIR"; then
    die_with_error "preflight" "Refusing unsafe install directory: $EFFECTIVE_SOURCE_DIR"
  fi
  scrub_git_env
}

init_ui
enforce_stage_safety
print_installer_banner

if [ -n "$STAGE_ONLY" ]; then
  dispatch_stage "$STAGE_ONLY"
else
  for _s in $STAGES_ORDERED; do
    dispatch_stage "$_s"
  done
fi

if [ "$JSON_OUTPUT" = "1" ]; then
  printf '{"type":"result","ok":true,"version":"%s","channel":"%s","mode":"%s","stateDir":"%s","installDir":"%s","binPath":"%s","receiptPath":"%s","dryRun":%s}\n' \
    "$(json_escape "$COREBLOW_VERSION")" \
    "$(json_escape "$CHANNEL")" \
    "$(json_escape "$INSTALL_MODE")" \
    "$(json_escape "$STATE_DIR")" \
    "$(json_escape "$RESOLVED_PREFIX_OR_DIR")" \
    "$(json_escape "$RESOLVED_BIN_PATH")" \
    "$(json_escape "$RECEIPT_PATH")" \
    "$(json_bool "$DRY_RUN")"
else
  printf '\n  CoreBlow is ready! Quick commands:\n'
  printf '    coreblow                  Launch interactive TUI\n'
  printf '    coreblow setup            Run interactive Setup Wizard\n'
  printf '    coreblow -p "review"      Headless query with stdin pipe & JSON/NDJSON support\n'
  printf '    coreblow doctor           Run system health diagnostics\n'
  printf '    coreblow uninstall        Clean removal with safety guards\n\n'
fi
