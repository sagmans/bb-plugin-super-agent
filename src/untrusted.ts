/**
 * Framing for text the plugin did not write (worker reports, titles,
 * project names) before it reaches the orchestrator. The orchestrator
 * trusts only lines that start with the keyed notice tag, so every piece
 * of such text goes through `asData`: it can then neither carry the tag,
 * nor break out of its quoted value, nor hide characters the model reads
 * but a person cannot see.
 */

import { randomBytes } from "node:crypto";
import { NOTICE_KEY_BYTES, NOTICE_TAG_LABEL, NOTICE_TAG_REDACTED } from "./constants.ts";

/**
 * Characters a reader cannot see (zero-width joiners, bidi marks, combining
 * grapheme joiners, variation selectors) can split a tag past a plain match.
 */
const INVISIBLE_CHARACTERS = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** Every dash form folds to "-", so a look-alike hyphen cannot hide the label. */
const DASHES = /\p{Pd}/gu;
/** JSON.stringify leaves these line breaks raw, so a model could read them as a new line. */
const RAW_LINE_BREAKS = /[\u0085\u2028\u2029]/gu;
/** Hex digits in a JSON `\uXXXX` escape. */
const UNICODE_ESCAPE_DIGITS = 4;
const HEX_RADIX = 16;

/** The JSON escape for one character, so the quoted value keeps it as visible text. */
function unicodeEscape(character: string): string {
  const code = character.codePointAt(0) ?? 0;
  return `\\u${code.toString(HEX_RADIX).padStart(UNICODE_ESCAPE_DIGITS, "0")}`;
}

/** A new install key; persisted by the store so notices survive reloads. */
function newNoticeKey(): string {
  return randomBytes(NOTICE_KEY_BYTES).toString("hex");
}

/** The tag that starts every real notice. */
function noticeTag(key: string): string {
  return `[${NOTICE_TAG_LABEL} ${key}]`;
}

function escapeForRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Quotes untrusted text as one JSON string. NFKC folds look-alike forms
 * (fullwidth brackets, ligatures) before the case-insensitive match, so a
 * variant of the label cannot slip through; the key is removed too, in
 * case the orchestrator ever echoed it into a request.
 */
function asData(text: string | null | undefined, key: string): string {
  // bb leaves some optional fields out instead of sending null.
  if (text === null || text === undefined) {
    return "null";
  }
  const forbidden = new RegExp(
    `${escapeForRegExp(NOTICE_TAG_LABEL)}|${escapeForRegExp(key)}`,
    "giu",
  );
  const clean = text
    .normalize("NFKC")
    .replaceAll(INVISIBLE_CHARACTERS, "")
    .replaceAll(DASHES, "-")
    .replaceAll(forbidden, NOTICE_TAG_REDACTED);
  return JSON.stringify(clean).replaceAll(RAW_LINE_BREAKS, unicodeEscape);
}

/**
 * Removes the key from text the orchestrator passes to a worker, so a
 * worker never learns it even if the orchestrator copied it by mistake.
 */
function withoutKey(text: string, key: string): string {
  return text.replaceAll(key, NOTICE_TAG_REDACTED);
}

export { asData, newNoticeKey, noticeTag, withoutKey };
