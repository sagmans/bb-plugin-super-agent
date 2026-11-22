/**
 * One read of a thread together with every thread bb ties to it. Both
 * the close of a ticket (`RelatedThreads`, which must not archive a tree
 * that still runs) and a worker's turn end (`WaitingWorkers`, which must
 * not call a worker done while threads it started still run) ask the
 * same question of bb, so they read the tree the same way.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { MAX_THREAD_IDS_PER_LOOKUP } from "./constants.ts";

type BbThreadRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

/**
 * The rows of the thread and everything bb's archive would take with it:
 * its descendants, hidden ones included, and the cascade bb names
 * (lifecycle-owned threads have no parent link). A descendant bb leaves
 * out is deleted or archived, so it runs nothing. Null when the tree has
 * more threads than one lookup may name.
 */
async function readThreadTree(bb: BbPluginApi, threadId: string): Promise<BbThreadRow[] | null> {
  const [descendants, cascade] = await Promise.all([
    bb.sdk.threads.experimental_listDescendants({ threadIds: [threadId], includeHidden: true }),
    bb.sdk.threads.experimental_listCascade({ threadIds: [threadId], action: "archive" }),
  ]);
  const tree = new Set([
    threadId,
    ...(descendants.threads[0]?.descendantIds ?? []),
    ...(cascade.threads[0]?.cascadeThreadIds ?? []),
  ]);
  if (tree.size > MAX_THREAD_IDS_PER_LOOKUP) {
    return null;
  }
  return bb.sdk.threads.list({ threadIds: [...tree], includeHidden: true, limit: tree.size });
}

export { type BbThreadRow, readThreadTree };
