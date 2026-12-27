/**
 * The plugin's UI in bb:
 * - Unified Super Agent `navPanel` with dedicated sidebar (`Triage Inbox`,
 *   Active/Archived hidden threads), bare draft composer (`new`), live hidden
 *   thread view (`thread/<id>`), dynamic page title, and Needs-you badge.
 * - Compact sidebar footer disclosure for starting a new hidden thread (without
 *   creating anything on click) and quick top-3 urgent ticket access.
 * - App-wide send keys: Enter adds a newline and Cmd/Ctrl+Enter or Cmd/Ctrl+S
 *   sends in every bb composer (`lib/composer-keys.ts`).
 * - "New Super Agent thread" palette command with a default shortcut, since
 *   a button beside bb's New thread would mean replacing bb's navigation.
 * - "Archive Super Agent thread" command (Mod+Shift+A), since bb's own
 *   archive shortcut does not reach the plugin's chat page.
 * - Native worker thread surfaces: row metadata badges, context-card rows
 *   linking back to both the Triage Inbox and originating Super Agent thread,
 *   and Accept / Stop / Retry header actions.
 * - Native settings section with host provider/model/permission pickers.
 */

import {
  definePluginApp,
  type PluginAppSetup,
  experimental_THREAD_INFO_ROW_GROUPS as ROW_GROUPS,
} from "@get-bb/plugin-sdk/app";
import { ProfileSettingsSection } from "@/components/profile-settings-section.tsx";
import { SuperAgentSection } from "@/components/super-agent-section.tsx";
import { SuperAgentSidebar } from "@/components/super-agent-sidebar.tsx";
import {
  TicketContextCardRow,
  TicketContextSegmentSummary,
  TicketRowMetadata,
} from "@/components/thread-surfaces.tsx";
import { TriageHeaderActions, TriageInbox } from "@/components/triage-inbox.tsx";
import { currentActionError, subscribeActionError } from "@/lib/action-errors.ts";
import { archiveSessionCommand } from "@/lib/archive-session-command.ts";
import {
  NAVIGATOR_BRIDGE_OVERLAY_ID,
  NavigatorBridge,
  newThreadCommand,
} from "@/lib/new-thread-command.ts";
import { isSectionHidden } from "@/lib/section-visibility.ts";
import { SEND_KEYS_OVERLAY_ID, SendKeysOverlay } from "@/lib/send-keys-overlay.ts";
import { closeTicketAction, retryTicketAction } from "@/lib/thread-actions.ts";
import {
  useSuperAgentPageTitle,
  useTicketContextSegmentVisible,
  useTicketRowData,
  useTriageBadge,
} from "@/lib/tickets.ts";
import {
  INBOX_PANEL_ICON,
  INBOX_PANEL_ID,
  INBOX_PANEL_PATH,
  INBOX_PANEL_TITLE,
  ORCHESTRATOR_TITLE,
  SETTINGS_SECTION_PROFILES_ID,
  SIDEBAR_SECTION_ICON,
  SIDEBAR_SECTION_ID,
  THREAD_CONTEXT_CARD_ROW_ID,
  THREAD_CONTEXT_SEGMENT_GROUP,
  THREAD_CONTEXT_SEGMENT_ID,
  THREAD_ROW_METADATA_ID,
} from "./src/constants.ts";

const ROW_METADATA_ORDER = 20;
const CONTEXT_CARD_ORDER = 35;

function registerThreadSurfaces(app: Parameters<PluginAppSetup>[0]): void {
  app.slots.experimental_threadAction(retryTicketAction);
  app.slots.experimental_threadAction(closeTicketAction);

  app.slots.experimental_threadRowMetadata({
    id: THREAD_ROW_METADATA_ID,
    order: ROW_METADATA_ORDER,
    useData: useTicketRowData,
    component: TicketRowMetadata,
  });

  app.slots.experimental_threadContextCardRow({
    id: THREAD_CONTEXT_CARD_ROW_ID,
    group: ROW_GROUPS.environment,
    order: CONTEXT_CARD_ORDER,
    component: TicketContextCardRow,
  });

  app.slots.experimental_threadContextSegment({
    id: THREAD_CONTEXT_SEGMENT_ID,
    title: "Super Agent ticket",
    group: THREAD_CONTEXT_SEGMENT_GROUP,
    order: CONTEXT_CARD_ORDER,
    summary: TicketContextSegmentSummary,
    useVisible: useTicketContextSegmentVisible,
  });
}

const pluginApp = definePluginApp((app) => {
  app.slots.navPanel({
    id: INBOX_PANEL_ID,
    title: INBOX_PANEL_TITLE,
    icon: INBOX_PANEL_ICON,
    path: INBOX_PANEL_PATH,
    component: TriageInbox,
    headerContent: TriageHeaderActions,
    // biome-ignore lint/style/useNamingConvention: BB plugin SDK names this navPanel field experimental_sidebar.
    experimental_sidebar: SuperAgentSidebar,
    // biome-ignore lint/style/useNamingConvention: BB plugin SDK names this navPanel field experimental_usePageTitle.
    experimental_usePageTitle: useSuperAgentPageTitle,
    // biome-ignore lint/style/useNamingConvention: BB plugin SDK names this navPanel field experimental_useBadge.
    experimental_useBadge: useTriageBadge,
  });

  const section = app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: SIDEBAR_SECTION_ID,
    label: ORCHESTRATOR_TITLE,
    icon: SIDEBAR_SECTION_ICON,
    component: SuperAgentSection,
  });
  if (!isSectionHidden()) {
    section.open();
  }
  subscribeActionError(() => {
    if (currentActionError() !== null) {
      section.open();
    }
  });

  app.slots.experimental_appOverlay({
    id: NAVIGATOR_BRIDGE_OVERLAY_ID,
    component: NavigatorBridge,
  });
  app.commands.register(newThreadCommand);
  app.commands.register(archiveSessionCommand);

  // Every composer in bb, not only Super Agent chats, follows the same send keys, unless the user turned them off.
  app.slots.experimental_appOverlay({ id: SEND_KEYS_OVERLAY_ID, component: SendKeysOverlay });

  registerThreadSurfaces(app);

  app.slots.settingsSection({
    id: SETTINGS_SECTION_PROFILES_ID,
    title: "Agent profiles",
    description:
      "Choose the provider, model, reasoning effort, and permission ceiling for worker threads and the Super Agent router chat.",
    component: ProfileSettingsSection,
  });
});

export default pluginApp;
