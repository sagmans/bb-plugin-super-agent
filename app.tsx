/**
 * The plugin's UI in bb: a Super Agent section in the sidebar, and Close
 * and Try again buttons in the header of each worker thread. There is no
 * page: the Super Agent chat and every worker are regular bb threads, so
 * bb's own thread list, chat and approval prompts serve them.
 */

import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { SuperAgentSection } from "@/components/super-agent-section.tsx";
import { currentActionError, subscribeActionError } from "@/lib/action-errors.ts";
import { isSectionHidden } from "@/lib/section-visibility.ts";
import { closeTicketAction, retryTicketAction } from "@/lib/thread-actions.ts";
import { ORCHESTRATOR_TITLE, SIDEBAR_SECTION_ICON, SIDEBAR_SECTION_ID } from "./src/constants.ts";

const pluginApp = definePluginApp((app) => {
  const section = app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: SIDEBAR_SECTION_ID,
    label: ORCHESTRATOR_TITLE,
    icon: SIDEBAR_SECTION_ICON,
    component: SuperAgentSection,
  });
  // bb forgets an open footer section at each load. The section is the
  // Super Agent's own place in the sidebar, so it opens again unless the
  // user hid it.
  if (!isSectionHidden()) {
    section.open();
  }
  // A header button cannot show why its call was refused. The section
  // can, so a failure opens it; the listener lives as long as the app.
  subscribeActionError(() => {
    if (currentActionError() !== null) {
      section.open();
    }
  });
  app.slots.experimental_threadAction(retryTicketAction);
  app.slots.experimental_threadAction(closeTicketAction);
});

export default pluginApp;
