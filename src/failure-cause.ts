/**
 * Why a worker turn failed, read from the worker thread. bb's failure
 * event is not enough for that. Its text is bb's newest error of the
 * whole thread, so it can be from an older turn. And it is empty for a
 * failure inside the provider, such as a model that the provider does not
 * know or a rate limit: bb keeps the provider's words only as an event of
 * the thread (seen in real bb: tickets T-18 and T-20 failed "without an
 * error message" while the thread showed the cause). Without this lookup
 * the user must open the worker thread to learn what to correct.
 *
 * The text found here is stored and sent as every ticket summary is: the
 * store cuts it to the summary length, and a notice quotes it as data.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  EVENT_PROVIDER_ERROR,
  EVENT_SYSTEM_ERROR,
  EVENT_TURN_REQUESTED,
  FAILURE_CAUSE_EVENT_LIMIT,
  FAILURE_CAUSE_TIMEOUT_MS,
  PROVIDER_ERROR_PREFIX,
} from "./constants.ts";
import { withFields } from "./log.ts";

/** The fields of a thread event that the lookup reads; all unchecked, as bb sent them. */
interface EventLike {
  type?: unknown;
  data?: { detail?: unknown; message?: unknown; willRetry?: unknown } | null;
}

/** One entry of bb's answer as an event; an entry that is no object reads as an event of no type. */
function eventOf(entry: unknown): EventLike {
  return typeof entry === "object" && entry !== null ? entry : {};
}

/** A text field of an event, or `undefined` when it holds no words. */
function wordsOf(field: unknown): string | undefined {
  const words = typeof field === "string" ? field.trim() : "";
  return words === "" ? undefined : words;
}

/**
 * The cause that one event gives, or `undefined` when it gives none.
 * bb's own error stays in bb's words, as the failure event gives them.
 * The provider's words get a prefix that says whose they are; real bb
 * puts them in `detail` and a fixed label in `message`. An error that the
 * provider tried again did not end the turn, so it is no cause.
 */
function causeOf(event: EventLike): string | undefined {
  if (event.type === EVENT_SYSTEM_ERROR) {
    return wordsOf(event.data?.message);
  }
  if (event.type !== EVENT_PROVIDER_ERROR || event.data?.willRetry === true) {
    return undefined;
  }
  const words = wordsOf(event.data?.detail) ?? wordsOf(event.data?.message);
  return words === undefined ? undefined : `${PROVIDER_ERROR_PREFIX}${words}`;
}

/**
 * The newest cause of the newest turn in `events`, which bb lists newest
 * first. The walk ends at the request that started that turn: an error
 * before it belongs to an older turn, and would name a cause that is no
 * longer true.
 */
function causeIn(events: unknown): string | undefined {
  if (!Array.isArray(events)) {
    return undefined;
  }
  for (const event of events.map(eventOf)) {
    if (event.type === EVENT_TURN_REQUESTED) {
      return undefined;
    }
    const cause = causeOf(event);
    if (cause !== undefined) {
      return cause;
    }
  }
  return undefined;
}

/**
 * The cause of a worker's failed turn as its thread holds it, or
 * `undefined` when the thread holds none. A failed lookup also gives
 * `undefined`: the cause only adds to the failure, so the ticket must
 * fail with or without it.
 */
async function failureCauseOf(bb: BbPluginApi, threadId: string): Promise<string | undefined> {
  const started = Date.now();
  try {
    const events = await bb.sdk.threads.events.list({
      threadId,
      types: [EVENT_SYSTEM_ERROR, EVENT_PROVIDER_ERROR, EVENT_TURN_REQUESTED],
      order: "desc",
      limit: String(FAILURE_CAUSE_EVENT_LIMIT),
      signal: AbortSignal.timeout(FAILURE_CAUSE_TIMEOUT_MS),
    });
    return causeIn(events);
  } catch (cause) {
    bb.log.warn(
      withFields("failure cause lookup failed; the ticket fails without it", {
        threadId,
        elapsedMs: Date.now() - started,
        cause: String(cause),
      }),
    );
    return undefined;
  }
}

export { failureCauseOf };
