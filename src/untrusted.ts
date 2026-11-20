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
/** A model can read a control character, a line feed above all, as the start of a new line. */
const CONTROL_CHARACTERS = /\p{Cc}/gu;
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

/**
 * Every character class that must not reach the orchestrator in a short value
 * it reads unquoted (an attachment path or label). `asData` guards quoted text
 * with its own steps (the JSON quoting escapes the line-breaking controls), so
 * this module stays the one owner of what counts as hidden.
 */
const HIDDEN_CHARACTERS = [CONTROL_CHARACTERS, INVISIBLE_CHARACTERS, RAW_LINE_BREAKS] as const;

/** For a value that must stay exact, such as a path: the caller refuses it. */
function hasHiddenCharacters(text: string): boolean {
  // `search` ignores the global flag's position, so the shared patterns stay stateless here.
  return HIDDEN_CHARACTERS.some((pattern) => text.search(pattern) >= 0);
}

/**
 * For a value a person named, such as a file name: an emoji name holds
 * invisible characters by design, so the value is cleaned and not refused.
 */
function withoutHiddenCharacters(text: string): string {
  return HIDDEN_CHARACTERS.reduce((clean, pattern) => clean.replaceAll(pattern, ""), text);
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

export {
  asData,
  hasHiddenCharacters,
  newNoticeKey,
  noticeTag,
  withoutHiddenCharacters,
  withoutKey,
};
