/**
 * A hidden thread as a thread list row. bb's live sidebar view may leave
 * hidden threads out, while its row metadata line takes a sidebar thread; this
 * fills that shape from the thread itself. What only the sidebar knows (queued
 * messages, background work, environment) is reported as absent.
 */
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

/** The fields read from bb's single-thread hook. */
type LiveThread = Pick<
  PluginSidebarThread,
  | "id"
  | "projectId"
  | "title"
  | "titleFallback"
  | "parentThreadId"
  | "lifecycleOwnerThreadId"
  | "parentNotifications"
  | "sourceThreadId"
  | "sectionId"
  | "originKind"
  | "originPluginId"
  | "providerId"
  | "status"
  | "pinnedAt"
  | "archivedAt"
  | "createdAt"
  | "updatedAt"
  | "lastReadAt"
  | "latestAttentionAt"
> & { runtime: { displayStatus: PluginSidebarThread["runtimeStatus"] } };

function hiddenThreadRow(thread: LiveThread): PluginSidebarThread {
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    titleFallback: thread.titleFallback,
    displayTitle: thread.title ?? thread.titleFallback ?? "",
    parentThreadId: thread.parentThreadId,
    lifecycleOwnerThreadId: thread.lifecycleOwnerThreadId,
    parentNotifications: thread.parentNotifications,
    sourceThreadId: thread.sourceThreadId,
    sectionId: thread.sectionId,
    originKind: thread.originKind,
    originPluginId: thread.originPluginId,
    providerId: thread.providerId,
    status: thread.status,
    runtimeStatus: thread.runtime.displayStatus,
    queuedWork: "none",
    hasPendingInteraction: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    indicator: "none",
    indicatorLabel: null,
    isUnread: false,
    isPinned: thread.pinnedAt !== null,
    pinnedAt: thread.pinnedAt,
    pinSortKey: null,
    isArchived: thread.archivedAt !== null,
    archivedAt: thread.archivedAt,
    href: "",
    isHidden: true,
    environment: null,
    host: null,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    lastReadAt: thread.lastReadAt,
    latestAttentionAt: thread.latestAttentionAt,
  };
}

export type { LiveThread };
export { hiddenThreadRow };
