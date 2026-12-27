/**
 * The working and prompt cache sign of one Super Agent chat. The chats are
 * hidden threads, so bb's thread list, where other threads show the sign,
 * leaves them out.
 */

// biome-ignore lint/performance/noNamespaceImport: a named import of a hook that the pinned SDK types lack would not compile.
import * as sdk from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useMemo } from "react";
import { CACHE_SIGN_ATTRIBUTE, CACHE_SIGN_CSS } from "@/lib/cache-sign.ts";
import { hiddenThreadRow, type LiveThread } from "@/lib/hidden-thread-row.ts";

type UseLiveThread = (threadId: string) => { thread: LiveThread | null };

const SIGN_PROPS = { [CACHE_SIGN_ATTRIBUTE]: "" };
const ThreadRowMetadata = sdk.experimental_ThreadRowMetadata;

/** bb's single-thread hook, live for hidden threads too. Older bb versions lack it and show no sign. */
const useLiveThread: UseLiveThread =
  // biome-ignore lint/style/useNamingConvention: BB plugin SDK names this hook experimental_useThread.
  (sdk as { experimental_useThread?: UseLiveThread }).experimental_useThread ??
  (() => ({ thread: null }));

function CacheSign({ threadId }: { threadId: string }) {
  const { thread } = useLiveThread(threadId);
  const row = useMemo(() => (thread === null ? null : hiddenThreadRow(thread)), [thread]);
  if (row === null) {
    return null;
  }
  return (
    <span {...SIGN_PROPS} className="flex w-4 shrink-0 items-center justify-center">
      <style>{CACHE_SIGN_CSS}</style>
      <ThreadRowMetadata thread={row} />
    </span>
  );
}

export { CacheSign };
