/**
 * CoreBlow — PII Scanner
 *
 * Detects and masks personally identifiable information
 * in text. Supports emails, phones, SSNs, credit cards,
 * IPs, and custom patterns.
 */

/** PII type */
export type PIIType = "email" | "phone" | "ssn" | "credit_card" | "ip_address" | "custom";

/** Optional runtime configuration for PII scanning */
export interface PIIScannerOptions {
  /** Skip loopback, unspecified, and RFC1918/link-local IPv4 addresses (e.g. 127.0.0.1, 192.168.x.x, 10.x.x.x). */
  skipPrivateIps?: boolean;
  /** Validate candidate 16-digit credit card numbers using the Luhn checksum before flagging. */
  validateCreditCardLuhn?: boolean;
  /** Skip bare contiguous 10-digit numbers without phone separators (e.g. timestamps / build IDs). */
  skipUnformattedPhones?: boolean;
}

/** Validates a numeric string with the Luhn checksum algorithm. */
export function isValidLuhn(raw: string): boolean {
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = Number.parseInt(digits[i]!, 10);
    if (Number.isNaN(digit)) return false;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

/** Returns true for invalid octets, loopback, unspecified, link-local, or private IPv4 ranges. */
export function isPrivateOrLoopbackIp(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number.parseInt(p, 10));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = nums;
  if (a === 127 || a === 0 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

/** PII match */
export interface PIIMatch {
  type: PIIType;
  value: string;
  masked: string;
  startIndex: number;
  endIndex: number;
}

/** PII scan result */
export interface PIIScanResult {
  hasPII: boolean;
  matches: PIIMatch[];
  maskedText: string;
  piiCount: number;
}

/**
 * CoreBlow PII Scanner
 */
export class PIIScanner {
  private patterns: Array<{ type: PIIType; regex: RegExp; mask: (v: string) => string }>;
  private stats = { scanned: 0, piiFound: 0 };
  private options: PIIScannerOptions;

  constructor(options: PIIScannerOptions = {}) {
    this.options = { ...options };
    this.patterns = [
      {
        type: "email",
        regex: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
        mask: (v) => v.replace(/(.{2}).*(@.*)/, "$1***$2"),
      },
      {
        type: "phone",
        regex: /(?:\+\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g,
        mask: (v) => v.slice(0, 3) + "***" + v.slice(-2),
      },
      { type: "ssn", regex: /\b\d{3}-\d{2}-\d{4}\b/g, mask: () => "***-**-****" },
      {
        type: "credit_card",
        regex: /\b\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}\b/g,
        mask: (v) => "****-****-****-" + v.slice(-4),
      },
      {
        type: "ip_address",
        regex: /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g,
        mask: (v) => v.replace(/\d+$/, "***"),
      },
    ];
  }

  /** Updates runtime PII filtering options (e.g. when switching Guardrails policy). */
  setOptions(options: PIIScannerOptions): void {
    this.options = { ...this.options, ...options };
  }

  /**
   * Scan text for PII.
   */
  scan(text: string): PIIScanResult {
    this.stats.scanned++;
    const matches: PIIMatch[] = [];
    for (const { type, regex, mask } of this.patterns) {
      const re = new RegExp(regex.source, regex.flags);
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const value = m[0];
        if (!value) {
          re.lastIndex += 1;
          continue;
        }
        if (type === "phone" && this.options.skipUnformattedPhones) {
          const prevChar = m.index > 0 ? text[m.index - 1]! : "";
          const nextChar =
            m.index + value.length < text.length ? text[m.index + value.length]! : "";
          if (/^\d+$/.test(value) || /\d/.test(prevChar) || /\d/.test(nextChar)) {
            continue;
          }
        }
        if (type === "credit_card" && this.options.validateCreditCardLuhn && !isValidLuhn(value)) {
          continue;
        }
        if (type === "ip_address" && this.options.skipPrivateIps && isPrivateOrLoopbackIp(value)) {
          continue;
        }
        const masked = mask(value);
        matches.push({
          type,
          value,
          masked,
          startIndex: m.index,
          endIndex: m.index + value.length,
        });
      }
    }

    // Single-pass offset-based replacement prevents sequential String.prototype.replace
    // from corrupting earlier masked tokens or hitting non-matching prefix substrings.
    let maskedText = text;
    if (matches.length > 0) {
      const sorted = [...matches].toSorted((a, b) =>
        a.startIndex !== b.startIndex ? a.startIndex - b.startIndex : b.endIndex - a.endIndex,
      );
      const nonOverlapping: PIIMatch[] = [];
      let cursor = -1;
      for (const item of sorted) {
        if (item.startIndex >= cursor) {
          nonOverlapping.push(item);
          cursor = item.endIndex;
        }
      }
      let out = "";
      let pos = 0;
      for (const item of nonOverlapping) {
        out += text.slice(pos, item.startIndex) + item.masked;
        pos = item.endIndex;
      }
      out += text.slice(pos);
      maskedText = out;
    }

    this.stats.piiFound += matches.length;

    return { hasPII: matches.length > 0, matches, maskedText, piiCount: matches.length };
  }

  /**
   * Add custom pattern.
   */
  addPattern(type: string, regex: RegExp, maskFn: (v: string) => string): void {
    this.patterns.push({ type: type as PIIType, regex, mask: maskFn });
  }

  /**
   * Get stats.
   */
  getStats(): typeof this.stats {
    return { ...this.stats };
  }

  /**
   * List pattern types.
   */
  listTypes(): string[] {
    return this.patterns.map((p) => p.type);
  }

  /** Count pattern types */
  count(): number {
    return this.patterns.length;
  }
}
