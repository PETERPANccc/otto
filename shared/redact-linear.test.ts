// Redaction runs on the server's only thread for every engine event, protocol line and tool result, so its work must grow
// with the text, never with its square: a quadratic pattern held a Cloud home's thread for minutes on one tool output of a
// few MB (a base64url blob), and the home stopped answering its health checks.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { redactSecretsInText } from "./redact.ts";

const MB = 1_048_576;
// Random base64url can hold a real key's shape after a dash or underscore (`-sk-…`, `_ghp_…`), which redaction masks by
// design; with neither character there is no word boundary inside, so no key pattern can start in it.
const plainBlob = (bytes: number) => randomBytes(bytes).toString("base64url").replace(/[-_]/gu, "x");
const timed = (text: string) => { const at = performance.now(); const out = redactSecretsInText(text); return { out, ms: performance.now() - at }; };

describe("redactSecretsInText on large text", () => {
  // Each took seconds to minutes before (2 MB of base64url: about 4 minutes, measured; 2 MB of BEGIN lines with no END:
  // about 50 s); now well under a second each. The bound here is wide, so a slow machine never fails it.
  const shapes: Array<[string, () => string]> = [
    ["base64url", () => randomBytes(Math.ceil((2 * MB * 3) / 4)).toString("base64url").slice(0, 2 * MB)],
    ["hyphenated words", () => "ab-".repeat(MB / 3)],
    ["names ending in -key", () => "a-key".repeat(MB / 5)],
    ["JWT-like starts", () => `-eyJ${"a".repeat(30)}`.repeat(MB / 34)],
    ["private key BEGIN lines with no END", () => "fixtures/key.pem:REDACTED_KEY`;
    expect(redactSecretsInText(`a ${block("MIIEsecret1")} b ${block("MIIEsecret22")} c`))
      .toBe(`a REDACTED_KEY b REDACTED_KEY c`);
    const open = "-----BEGIN PRIVATE KEY-----\nMIIEnoend";
    expect(redactSecretsInText(open)).toBe(open);
  });
});
