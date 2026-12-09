import { afterEach, describe, expect, it } from "vitest";
import { resetCoreBlowNativeCacheForTest } from "../../packages/native/index.js";
import {
  clearDynamicRedactionSecretsForTest,
  redactSecrets,
  registerDynamicRedactionSecrets,
} from "./secret-redactor.js";

const ORIGINAL_DISABLE_NATIVE = process.env.COREBLOW_DISABLE_NATIVE;

function restoreNativeEnv(): void {
  if (ORIGINAL_DISABLE_NATIVE === undefined) {
    delete process.env.COREBLOW_DISABLE_NATIVE;
  } else {
    process.env.COREBLOW_DISABLE_NATIVE = ORIGINAL_DISABLE_NATIVE;
  }
  resetCoreBlowNativeCacheForTest();
}

describe("secret-redactor", () => {
  afterEach(() => {
    clearDynamicRedactionSecretsForTest();
    restoreNativeEnv();
  });
  it("masks Anthropic API keys", () => {
    const raw = "Using Anthropic key sk-ant-api03-abcdef1234567890abcdef1234567890 for inference.";
    const result = redactSecrets(raw);
    expect(result.redacted).not.toContain("sk-ant-api03");
    expect(result.redacted).toContain("[REDACTED_ANTHROPIC_KEY]");
    expect(result.types).toContain("anthropic_api_key");
    expect(result.findingsCount).toBe(1);
  });

  it("masks OpenAI and Groq API keys", () => {
    const raw =
      "OpenAI key: sk-proj-1234567890abcdefghijklmnop and Groq: gsk_abcdef1234567890abcdef";
    const result = redactSecrets(raw);
    expect(result.redacted).toContain("[REDACTED_OPENAI_KEY]");
    expect(result.redacted).toContain("[REDACTED_GROQ_KEY]");
    expect(result.types).toContain("openai_api_key");
    expect(result.types).toContain("groq_api_key");
    expect(result.findingsCount).toBe(2);
  });

  it("masks Google API keys and GitHub tokens", () => {
    const raw =
      "Google AIzaSyD1234567890abcdef1234567890abcde and GitHub ghp_1234567890abcdefghijklmnopqrstuvwx";
    const result = redactSecrets(raw);
    expect(result.redacted).toContain("[REDACTED_GOOGLE_KEY]");
    expect(result.redacted).toContain("[REDACTED_GITHUB_TOKEN]");
    expect(result.types).toContain("google_api_key");
    expect(result.types).toContain("github_token");
  });

  it("masks AWS Access Key IDs and Slack tokens", () => {
    const raw =
      "AWS: AKIAIOSFODNN7EXAMPLE and Slack: xoxb-12345678901-12345678901-abcdefghijklmnopqrstuvwx";
    const result = redactSecrets(raw);
    expect(result.redacted).toContain("[REDACTED_AWS_KEY]");
    expect(result.redacted).toContain("[REDACTED_SLACK_TOKEN]");
    expect(result.types).toContain("aws_access_key");
    expect(result.types).toContain("slack_token");
  });

  it("masks Telegram bot tokens and Bearer headers", () => {
    const raw =
      "Telegram token 123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_12345678 and Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.xyz";
    const result = redactSecrets(raw);
    expect(result.redacted).toContain("[REDACTED_TELEGRAM_BOT_TOKEN]");
    expect(result.redacted).toContain("[REDACTED_BEARER_TOKEN]");
    expect(result.types).toContain("telegram_bot_token");
    expect(result.types).toContain("bearer_token");
  });

  it("masks embedded database passwords in connection URLs", () => {
    const raw =
      "Connect to postgres://app_user:super_secret_p4ssword@db.internal:5432/coreblow and mongodb+srv://admin:m0ng0_s3cr3t@cluster0.net/prod";
    const result = redactSecrets(raw);
    expect(result.redacted).not.toContain("super_secret_p4ssword");
    expect(result.redacted).not.toContain("m0ng0_s3cr3t");
    expect(result.redacted).toContain(
      "postgres://app_user:[REDACTED_DB_PASSWORD]@db.internal:5432/coreblow",
    );
    expect(result.redacted).toContain(
      "mongodb+srv://admin:[REDACTED_DB_PASSWORD]@cluster0.net/prod",
    );
    expect(result.types).toContain("database_password");
  });

  it("masks PEM private key blocks completely", () => {
    const raw = `-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEA0Y1+abcdefghijklmnopqrstuvwxyz
-----END RSA PRIVATE KEY-----`;
    const result = redactSecrets(raw);
    expect(result.redacted).toBe("[REDACTED_PRIVATE_KEY_BLOCK]");
    expect(result.types).toContain("private_key");
    expect(result.findingsCount).toBe(1);
  });

  it("leaves clean strings untouched", () => {
    const raw = "CoreBlow ReAct Engine executed git status successfully on branch main.";
    const result = redactSecrets(raw);
    expect(result.redacted).toBe(raw);
    expect(result.findingsCount).toBe(0);
    expect(result.types).toHaveLength(0);
  });

  it("masks payment card fields and env secret assignments", () => {
    const raw =
      'CARD_NUMBER=4111-1111-1111-1111 CVV=999 CUSTOM_API_KEY="my_super_secret_token_987654"';
    const result = redactSecrets(raw);
    expect(result.redacted).not.toContain("4111-1111-1111-1111");
    expect(result.redacted).not.toContain("999");
    expect(result.redacted).not.toContain("my_super_secret_token_987654");
    expect(result.redacted).toContain("[REDACTED_CARD_DATA]");
    expect(result.redacted).toContain("[REDACTED_SECRET]");
  });

  it("masks registered dynamic vault secrets with leftmost-longest precedence", () => {
    registerDynamicRedactionSecrets(["abc", "vault_secret", "vault_secret_extended"]);
    const raw = "abc vault_secret_extended and vault_secret with AKIAIOSFODNN7EXAMPLE";
    const result = redactSecrets(raw);
    expect(result.redacted).toBe(
      "abc [REDACTED_VAULT_SECRET] and [REDACTED_VAULT_SECRET] with [REDACTED_AWS_KEY]",
    );
    expect(result.findingsCount).toBe(3);
    expect(result.types).toEqual(["vault_secret", "aws_access_key"]);
  });

  it("achieves exact output parity between native binding and pure-TS fallback", () => {
    registerDynamicRedactionSecrets(["vault_tok_short", "vault_tok_short_plus"]);
    const samples = [
      "",
      "Clean log line with no credentials whatsoever.",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Y1+abcdefghijklmnopqrstuvwxyz\n-----END RSA PRIVATE KEY-----",
      "Anthropic sk-ant-api03-abcdef1234567890abcdef1234567890",
      "OpenAI sk-proj-1234567890abcdefghijklmnop and sk-svcacct-1234567890abcdefghijklmnop",
      "Google AIzaSyD1234567890abcdef1234567890abcde",
      "Groq gsk_abcdef1234567890abcdef",
      "GitHub ghp_1234567890abcdefghijklmnopqrstuvwx github_pat_1234567890abcdefghijklmnopqrstuvwxyzABCD",
      "AWS AKIAIOSFODNN7EXAMPLE",
      "Slack xoxb-12345678901-12345678901-abcdefghijklmnopqrstuvwx xapp-1-A0123456789-1234567890-0123456789abcdef0123456789abcdef",
      "Telegram 123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_12345678",
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.xyz {"authorization": "bearer abcdef0123456789.token"}',
      "postgres://app_user:super_secret_p4ssword@db.internal:5432/coreblow mongodb+srv://admin:m0ng0_s3cr3t@cluster0.net/prod",
      'CARD_NUMBER=4111-1111-1111-1111 CVV=999 "cardNumber": "4242 4242 4242 4242"',
      'CUSTOM_API_KEY="my_super_secret_token_987654" CLIENT_SECRET=abcdefgh12345678',
      "vault_tok_short_plus and vault_tok_short alongside gsk_abcdef1234567890abcdef",
    ];

    for (const sample of samples) {
      delete process.env.COREBLOW_DISABLE_NATIVE;
      resetCoreBlowNativeCacheForTest();
      const nativeOrAutoResult = redactSecrets(sample);

      process.env.COREBLOW_DISABLE_NATIVE = "1";
      resetCoreBlowNativeCacheForTest();
      const fallbackResult = redactSecrets(sample);

      expect(nativeOrAutoResult).toEqual(fallbackResult);
    }
  });

  it("handles ReDoS adversarial inputs in linear time", () => {
    const adversarial = [
      `-----BEGIN RSA PRIVATE KEY-----${"A".repeat(25_000)}`,
      `CARD_NUMBER=${"1 ".repeat(12_000)}`,
      `Authorization: Bearer ${"x".repeat(25_000)}`,
      `${"A_".repeat(12_000)}API_KEY`,
      `postgres://user:${"p".repeat(25_000)}`,
    ].join(" ");

    const start = performance.now();
    const result = redactSecrets(adversarial);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(1_000);
    expect(result.findingsCount).toBeGreaterThanOrEqual(1);
    expect(result.types).toContain("bearer_token");
  });
});
