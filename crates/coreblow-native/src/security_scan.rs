use aho_corasick::{AhoCorasick, MatchKind};
use napi_derive::napi;
use regex::{Captures, Regex, RegexSet};
use std::borrow::Cow;
use std::sync::OnceLock;

const VAULT_SECRET_REPLACEMENT: &str = "[REDACTED_VAULT_SECRET]";
const VAULT_SECRET_TYPE: &str = "vault_secret";
const MIN_DYNAMIC_SECRET_CHARS: usize = 4;

#[napi(object)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeRedactionResult {
  pub redacted: String,
  pub findings_count: u32,
  pub types: Vec<String>,
}

#[derive(Clone, Copy)]
enum ReplacementKind {
  Literal(&'static str),
  /// Preserves capture groups 1 (prefix) and 2 (suffix) around the replacement token.
  PrefixSuffix2(&'static str),
  /// Preserves capture groups 1 (prefix) and 3 (suffix) around the replacement token.
  PrefixSuffix3(&'static str),
}

struct PatternSpec {
  kind: &'static str,
  pattern: &'static str,
  replacement: ReplacementKind,
}

/// Ordered 1-to-1 with `SECRET_PATTERNS` in `src/security/secret-redactor.ts`.
const PATTERN_SPECS: [PatternSpec; 13] = [
  // 1. Private key blocks (PEM format)
  PatternSpec {
    kind: "private_key",
    pattern: r"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----(?s:.*?)-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----",
    replacement: ReplacementKind::Literal("[REDACTED_PRIVATE_KEY_BLOCK]"),
  },
  // 2. Anthropic API keys (sk-ant-...)
  PatternSpec {
    kind: "anthropic_api_key",
    pattern: r"\bsk-ant-(?:api[0-9]{2}-)?[A-Za-z0-9_-]{20,}\b",
    replacement: ReplacementKind::Literal("[REDACTED_ANTHROPIC_KEY]"),
  },
  // 3. OpenAI API keys (sk-..., sk-proj-..., sk-svcacct-...)
  PatternSpec {
    kind: "openai_api_key",
    pattern: r"\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b",
    replacement: ReplacementKind::Literal("[REDACTED_OPENAI_KEY]"),
  },
  // 4. Google API keys (AIza...)
  PatternSpec {
    kind: "google_api_key",
    pattern: r"\bAIza[0-9A-Za-z_-]{30,40}\b",
    replacement: ReplacementKind::Literal("[REDACTED_GOOGLE_KEY]"),
  },
  // 5. Groq API keys (gsk_...)
  PatternSpec {
    kind: "groq_api_key",
    pattern: r"\bgsk_[A-Za-z0-9_-]{20,}\b",
    replacement: ReplacementKind::Literal("[REDACTED_GROQ_KEY]"),
  },
  // 6. GitHub personal & fine-grained tokens (ghp_..., github_pat_...)
  PatternSpec {
    kind: "github_token",
    pattern: r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,40}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b",
    replacement: ReplacementKind::Literal("[REDACTED_GITHUB_TOKEN]"),
  },
  // 7. AWS Access Key IDs (AKIA...)
  PatternSpec {
    kind: "aws_access_key",
    pattern: r"\bAKIA[0-9A-Z]{16}\b",
    replacement: ReplacementKind::Literal("[REDACTED_AWS_KEY]"),
  },
  // 8. Slack bot / user tokens (xoxb-..., xapp-...)
  PatternSpec {
    kind: "slack_token",
    pattern: r"\bxox[baprs]-[0-9]{10,13}-[0-9]{10,13}-[A-Za-z0-9]{24,}\b|\bxapp-[0-9]-[A-Za-z0-9]{10,}-[0-9]{10,}-[A-Za-z0-9]{32}\b",
    replacement: ReplacementKind::Literal("[REDACTED_SLACK_TOKEN]"),
  },
  // 9. Telegram bot tokens (123456789:ABCdef...)
  PatternSpec {
    kind: "telegram_bot_token",
    pattern: r"\b[0-9]{8,10}:[A-Za-z0-9_-]{35}\b",
    replacement: ReplacementKind::Literal("[REDACTED_TELEGRAM_BOT_TOKEN]"),
  },
  // 10. HTTP Authorization: Bearer <token>
  PatternSpec {
    kind: "bearer_token",
    pattern: r#"(?i)((?:Authorization\s*:\s*|["']Authorization["']\s*:\s*["'])Bearer\s+)[A-Za-z0-9_.-]{16,}(["']?)"#,
    replacement: ReplacementKind::PrefixSuffix2("[REDACTED_BEARER_TOKEN]"),
  },
  // 11. Database URLs with embedded user credentials (postgres, mysql, mongodb, redis, amqp)
  PatternSpec {
    kind: "database_password",
    pattern: r"(?i)((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp)://[^:\s/]+:)([^@\s/]+)(@)",
    replacement: ReplacementKind::PrefixSuffix3("[REDACTED_DB_PASSWORD]"),
  },
  // 12. Payment card numbers & CVV/CVC credential assignments (env / JSON / query pairs)
  PatternSpec {
    kind: "payment_card_field",
    pattern: r#"(?i)((?:["']?(?:card_?number|credit_?card|card_?cvv|card_?cvc|cardNumber|cvv|cvc)["']?)\s*(?:=|:)\s*["']?)([0-9][0-9\s-]{1,22}[0-9])(["']?)"#,
    replacement: ReplacementKind::PrefixSuffix3("[REDACTED_CARD_DATA]"),
  },
  // 13. Generic env / CLI credential assignments (API_KEY=..., SECRET_KEY=..., ACCESS_TOKEN=...)
  PatternSpec {
    kind: "env_secret_assignment",
    pattern: r#"(\b[A-Z0-9_]*?(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET)\s*(?:=|:)\s*["']?)([A-Za-z0-9_./+=-]{12,})(["']?)"#,
    replacement: ReplacementKind::PrefixSuffix3("[REDACTED_SECRET]"),
  },
];

struct CompiledSecretPatterns {
  set: RegexSet,
  regexes: Vec<Regex>,
}

static COMPILED_PATTERNS: OnceLock<CompiledSecretPatterns> = OnceLock::new();

fn compiled_patterns() -> &'static CompiledSecretPatterns {
  COMPILED_PATTERNS.get_or_init(|| {
    let patterns: Vec<&str> = PATTERN_SPECS.iter().map(|spec| spec.pattern).collect();
    let set = RegexSet::new(&patterns).expect("built-in secret RegexSet must compile");
    let regexes = patterns
      .iter()
      .map(|pat| Regex::new(pat).expect("built-in secret Regex must compile"))
      .collect();
    CompiledSecretPatterns { set, regexes }
  })
}

fn scrub_dynamic_secrets_str(
  input: &str,
  dynamic_secrets: &[String],
  min_chars: usize,
  replacement: &str,
) -> Option<(String, u32)> {
  if input.is_empty() || dynamic_secrets.is_empty() {
    return None;
  }

  let filtered: Vec<&str> = dynamic_secrets
    .iter()
    .map(String::as_str)
    .filter(|secret| !secret.is_empty() && (min_chars == 0 || secret.chars().count() >= min_chars))
    .collect();
  if filtered.is_empty() {
    return None;
  }

  let ac = AhoCorasick::builder()
    .match_kind(MatchKind::LeftmostLongest)
    .build(&filtered)
    .ok()?;

  let mut iter = ac.find_iter(input);
  let first = iter.next()?;

  let mut out = String::with_capacity(input.len());
  let mut last_end = 0usize;
  let mut count: u32 = 0;

  for matched in std::iter::once(first).chain(iter) {
    out.push_str(&input[last_end..matched.start()]);
    out.push_str(replacement);
    last_end = matched.end();
    count = count.saturating_add(1);
  }
  out.push_str(&input[last_end..]);

  Some((out, count))
}

fn scrub_dynamic_secrets(
  input: String,
  dynamic_secrets: &[String],
  min_chars: usize,
  replacement: &str,
) -> (String, u32) {
  match scrub_dynamic_secrets_str(&input, dynamic_secrets, min_chars, replacement) {
    Some((replaced, count)) => (replaced, count),
    None => (input, 0),
  }
}

fn apply_pattern(input: &str, regex: &Regex, replacement: ReplacementKind) -> (Option<String>, u32) {
  let mut count: u32 = 0;
  let replaced = regex.replace_all(input, |caps: &Captures<'_>| -> Cow<'static, str> {
    count = count.saturating_add(1);
    match replacement {
      ReplacementKind::Literal(token) => Cow::Borrowed(token),
      ReplacementKind::PrefixSuffix2(token) => {
        let prefix = caps.get(1).map_or("", |m| m.as_str());
        let suffix = caps.get(2).map_or("", |m| m.as_str());
        let mut out = String::with_capacity(prefix.len() + token.len() + suffix.len());
        out.push_str(prefix);
        out.push_str(token);
        out.push_str(suffix);
        Cow::Owned(out)
      }
      ReplacementKind::PrefixSuffix3(token) => {
        let prefix = caps.get(1).map_or("", |m| m.as_str());
        let suffix = caps.get(3).map_or("", |m| m.as_str());
        let mut out = String::with_capacity(prefix.len() + token.len() + suffix.len());
        out.push_str(prefix);
        out.push_str(token);
        out.push_str(suffix);
        Cow::Owned(out)
      }
    }
  });

  if count == 0 {
    (None, 0)
  } else {
    (Some(replaced.into_owned()), count)
  }
}

/// Guaranteed O(n) ReDoS-free redaction of dynamic vault secrets and built-in
/// secret patterns with exact parity to `src/security/secret-redactor.ts`.
#[napi]
pub fn redact_secrets_fast(input: String, dynamic_secrets: Vec<String>) -> NativeRedactionResult {
  if input.is_empty() {
    return NativeRedactionResult {
      redacted: input,
      findings_count: 0,
      types: Vec::new(),
    };
  }

  let (mut redacted, vault_count) = scrub_dynamic_secrets(
    input,
    &dynamic_secrets,
    MIN_DYNAMIC_SECRET_CHARS,
    VAULT_SECRET_REPLACEMENT,
  );

  let mut findings_count = vault_count;
  let mut types = Vec::new();
  if vault_count > 0 {
    types.push(VAULT_SECRET_TYPE.to_owned());
  }

  let compiled = compiled_patterns();
  let initial_matches = compiled.set.matches(&redacted);
  if initial_matches.matched_any() {
    let mut private_key_matched = false;
    if initial_matches.matched(0) {
      let (updated, count) =
        apply_pattern(&redacted, &compiled.regexes[0], PATTERN_SPECS[0].replacement);
      if let Some(next) = updated {
        redacted = next;
        findings_count = findings_count.saturating_add(count);
        types.push(PATTERN_SPECS[0].kind.to_owned());
        private_key_matched = true;
      }
    }

    // Re-evaluate the RegexSet only if PEM block replacement collapsed multiline
    // content that could expose a surrounding single-line credential pattern.
    let rescanned_matches = if private_key_matched {
      Some(compiled.set.matches(&redacted))
    } else {
      None
    };
    let active_matches = rescanned_matches.as_ref().unwrap_or(&initial_matches);

    for idx in active_matches.iter() {
      if idx == 0 {
        continue;
      }
      let spec = &PATTERN_SPECS[idx];
      let (updated, count) = apply_pattern(&redacted, &compiled.regexes[idx], spec.replacement);
      if let Some(next) = updated {
        redacted = next;
        findings_count = findings_count.saturating_add(count);
        types.push(spec.kind.to_owned());
      }
    }
  }

  NativeRedactionResult {
    redacted,
    findings_count,
    types,
  }
}

/// Single-pass O(n) Aho-Corasick (`LeftmostLongest`) replacement for dynamic
/// vault secrets in log redaction.
#[napi]
pub fn redact_dynamic_secrets_fast(
  input: String,
  dynamic_secrets: Vec<String>,
  replacement: String,
) -> String {
  scrub_dynamic_secrets(input, &dynamic_secrets, 0, &replacement).0
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::time::Instant;

  #[test]
  fn clean_and_empty_inputs_are_noop() {
    let empty = redact_secrets_fast(String::new(), Vec::new());
    assert_eq!(empty.redacted, "");
    assert_eq!(empty.findings_count, 0);
    assert!(empty.types.is_empty());

    let raw = "CoreBlow ReAct Engine executed git status successfully on branch main.".to_owned();
    let res = redact_secrets_fast(raw.clone(), Vec::new());
    assert_eq!(res.redacted, raw);
    assert_eq!(res.findings_count, 0);
    assert!(res.types.is_empty());
  }

  #[test]
  fn masks_all_13_builtin_secret_patterns() {
    // 1. PEM private key block
    let pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Y1+abcdefghijklmnopqrstuvwxyz\n-----END RSA PRIVATE KEY-----";
    let r1 = redact_secrets_fast(pem.to_owned(), Vec::new());
    assert_eq!(r1.redacted, "[REDACTED_PRIVATE_KEY_BLOCK]");
    assert_eq!(r1.findings_count, 1);
    assert_eq!(r1.types, vec!["private_key"]);

    // 2. Anthropic API key (must not double-match OpenAI pattern)
    let r2 = redact_secrets_fast(
      "Using sk-ant-api03-abcdef1234567890abcdef1234567890 for inference.".to_owned(),
      Vec::new(),
    );
    assert_eq!(r2.redacted, "Using [REDACTED_ANTHROPIC_KEY] for inference.");
    assert_eq!(r2.findings_count, 1);
    assert_eq!(r2.types, vec!["anthropic_api_key"]);

    // 3. OpenAI API key
    let r3 = redact_secrets_fast(
      "OpenAI: sk-proj-1234567890abcdefghijklmnop and sk-svcacct-1234567890abcdefghijklmnop"
        .to_owned(),
      Vec::new(),
    );
    assert_eq!(
      r3.redacted,
      "OpenAI: [REDACTED_OPENAI_KEY] and [REDACTED_OPENAI_KEY]"
    );
    assert_eq!(r3.findings_count, 2);
    assert_eq!(r3.types, vec!["openai_api_key"]);

    // 4. Google API key
    let r4 = redact_secrets_fast(
      "Google AIzaSyD1234567890abcdef1234567890abcde key".to_owned(),
      Vec::new(),
    );
    assert_eq!(r4.redacted, "Google [REDACTED_GOOGLE_KEY] key");
    assert_eq!(r4.findings_count, 1);
    assert_eq!(r4.types, vec!["google_api_key"]);

    // 5. Groq API key
    let r5 = redact_secrets_fast(
      "Groq: gsk_abcdef1234567890abcdef".to_owned(),
      Vec::new(),
    );
    assert_eq!(r5.redacted, "Groq: [REDACTED_GROQ_KEY]");
    assert_eq!(r5.findings_count, 1);
    assert_eq!(r5.types, vec!["groq_api_key"]);

    // 6. GitHub personal & fine-grained tokens
    let r6 = redact_secrets_fast(
      "ghp_1234567890abcdefghijklmnopqrstuvwx and github_pat_1234567890abcdefghijklmnopqrstuvwxyzABCD"
        .to_owned(),
      Vec::new(),
    );
    assert_eq!(
      r6.redacted,
      "[REDACTED_GITHUB_TOKEN] and [REDACTED_GITHUB_TOKEN]"
    );
    assert_eq!(r6.findings_count, 2);
    assert_eq!(r6.types, vec!["github_token"]);

    // 7. AWS Access Key ID
    let r7 = redact_secrets_fast("AWS: AKIAIOSFODNN7EXAMPLE".to_owned(), Vec::new());
    assert_eq!(r7.redacted, "AWS: [REDACTED_AWS_KEY]");
    assert_eq!(r7.findings_count, 1);
    assert_eq!(r7.types, vec!["aws_access_key"]);

    // 8. Slack tokens (xoxb and xapp)
    let r8 = redact_secrets_fast(
      "xoxb-12345678901-12345678901-abcdefghijklmnopqrstuvwx xapp-1-A0123456789-1234567890-0123456789abcdef0123456789abcdef"
        .to_owned(),
      Vec::new(),
    );
    assert_eq!(r8.redacted, "[REDACTED_SLACK_TOKEN] [REDACTED_SLACK_TOKEN]");
    assert_eq!(r8.findings_count, 2);
    assert_eq!(r8.types, vec!["slack_token"]);

    // 9. Telegram bot token
    let r9 = redact_secrets_fast(
      "Telegram 123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_12345678 ok".to_owned(),
      Vec::new(),
    );
    assert_eq!(r9.redacted, "Telegram [REDACTED_TELEGRAM_BOT_TOKEN] ok");
    assert_eq!(r9.findings_count, 1);
    assert_eq!(r9.types, vec!["telegram_bot_token"]);

    // 10. HTTP Authorization: Bearer (header and JSON forms, case-insensitive)
    let r10 = redact_secrets_fast(
      r#"Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.xyz {"authorization": "bearer abcdef0123456789.token"}"#
        .to_owned(),
      Vec::new(),
    );
    assert_eq!(
      r10.redacted,
      r#"Authorization: Bearer [REDACTED_BEARER_TOKEN] {"authorization": "bearer [REDACTED_BEARER_TOKEN]"}"#
    );
    assert_eq!(r10.findings_count, 2);
    assert_eq!(r10.types, vec!["bearer_token"]);

    // 11. Database URLs with embedded passwords
    let r11 = redact_secrets_fast(
      "Connect to postgres://app_user:super_secret_p4ssword@db.internal:5432/coreblow and mongodb+srv://admin:m0ng0_s3cr3t@cluster0.net/prod"
        .to_owned(),
      Vec::new(),
    );
    assert_eq!(
      r11.redacted,
      "Connect to postgres://app_user:[REDACTED_DB_PASSWORD]@db.internal:5432/coreblow and mongodb+srv://admin:[REDACTED_DB_PASSWORD]@cluster0.net/prod"
    );
    assert_eq!(r11.findings_count, 2);
    assert_eq!(r11.types, vec!["database_password"]);

    // 12. Payment card fields
    let r12 = redact_secrets_fast(
      r#"CARD_NUMBER=4111-1111-1111-1111 CVV=999 "cardNumber": "4242 4242 4242 4242""#.to_owned(),
      Vec::new(),
    );
    assert_eq!(
      r12.redacted,
      r#"CARD_NUMBER=[REDACTED_CARD_DATA] CVV=[REDACTED_CARD_DATA] "cardNumber": "[REDACTED_CARD_DATA]""#
    );
    assert_eq!(r12.findings_count, 3);
    assert_eq!(r12.types, vec!["payment_card_field"]);

    // 13. Generic env / CLI credential assignments
    let r13 = redact_secrets_fast(
      r#"CUSTOM_API_KEY="my_super_secret_token_987654" CLIENT_SECRET=abcdefgh12345678"#.to_owned(),
      Vec::new(),
    );
    assert_eq!(
      r13.redacted,
      r#"CUSTOM_API_KEY="[REDACTED_SECRET]" CLIENT_SECRET=[REDACTED_SECRET]"#
    );
    assert_eq!(r13.findings_count, 2);
    assert_eq!(r13.types, vec!["env_secret_assignment"]);
  }

  #[test]
  fn scrubs_dynamic_secrets_with_leftmost_longest_and_min_length() {
    let secrets = vec![
      "".to_owned(),
      "abc".to_owned(),
      "vault_secret".to_owned(),
      "vault_secret_extended".to_owned(),
    ];
    let input =
      "abc vault_secret_extended and vault_secret with AKIAIOSFODNN7EXAMPLE".to_owned();
    let res = redact_secrets_fast(input, secrets);
    assert_eq!(
      res.redacted,
      "abc [REDACTED_VAULT_SECRET] and [REDACTED_VAULT_SECRET] with [REDACTED_AWS_KEY]"
    );
    assert_eq!(res.findings_count, 3);
    assert_eq!(res.types, vec!["vault_secret", "aws_access_key"]);
  }

  #[test]
  fn redact_dynamic_secrets_fast_single_pass() {
    let secrets = vec!["my_token".to_owned(), "my_token_longer".to_owned()];
    let out = redact_dynamic_secrets_fast(
      "a=my_token_longer b=my_token".to_owned(),
      secrets,
      "[REDACTED_VAULT_SECRET]".to_owned(),
    );
    assert_eq!(out, "a=[REDACTED_VAULT_SECRET] b=[REDACTED_VAULT_SECRET]");

    let unchanged = redact_dynamic_secrets_fast(
      "nothing secret here".to_owned(),
      vec!["absent_secret".to_owned()],
      "[X]".to_owned(),
    );
    assert_eq!(unchanged, "nothing secret here");
  }

  #[test]
  fn redos_adversarial_inputs_finish_in_linear_time() {
    let payload = format!(
      "-----BEGIN RSA PRIVATE KEY-----{} CARD_NUMBER={} Authorization: Bearer {} {}API_KEY postgres://user:{}",
      "A".repeat(30_000),
      "1 ".repeat(15_000),
      "x".repeat(30_000),
      "A_".repeat(15_000),
      "p".repeat(30_000),
    );
    // Warm up one-time static regex compilation so unoptimized debug CI runners
    // measure linear scan time rather than initial DFA compilation.
    let _ = compiled_patterns();

    let start = Instant::now();
    let res = redact_secrets_fast(payload, vec!["nonexistent_vault_secret_1234".to_owned()]);
    let elapsed = start.elapsed();

    assert!(
      elapsed.as_millis() < 2_500,
      "ReDoS adversarial input took too long: {elapsed:?}"
    );
    assert!(res.findings_count >= 1);
  }
}
