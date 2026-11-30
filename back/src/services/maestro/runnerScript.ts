import { shQuote } from "../../runtime/host.js";
import { assertGhToken } from "../accounts/token.js";
import { redactSecrets } from "../../utils/redactSecrets.js";

export const FULL_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export const OUTPUT_TAIL_BYTES = 4_000;

export function cleanOutput(text: string): string {
  const redacted = redactSecrets(String(text ?? ""));
  const bytes = Buffer.from(redacted, "utf8");
  return bytes.length <= OUTPUT_TAIL_BYTES ? redacted : "…\n" + bytes.subarray(bytes.length - OUTPUT_TAIL_BYTES).toString("utf8");
}

export function ghTokenPreamble(token: string): string[] {
  return [
    "set -e",
    `export GH_TOKEN=${shQuote(assertGhToken(token))}`,
    "set +e",
    "exec 2>&1",
  ];
}

export function buildDecodeCommand(text: string): string {
  return `printf '%s' '${Buffer.from(text, "utf8").toString("base64")}' | base64 -d`;
}
