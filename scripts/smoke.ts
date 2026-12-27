/**
 * Release-blocking smoke scenarios for the pre-push hook: the dogfooded
 * user journey, the races and injection paths that review found, then
 * the routing, resume and retry rules taken from the dsh-superagent design,
 * the rules that came with regular worker threads, the optional Linear
 * tracking, the worker profile, the cause of a failed worker turn, the
 * threads a worker started that its ticket's close clears, the clone
 * of a ticket on a git project, with real git, and a worker that ends a
 * turn to wait for the threads it started.
 * Each loads the real plugin into the SDK's fake host.
 */

import { registerHooks } from "node:module";
import process from "node:process";

/**
 * The fake host imports three optional SDK peers for features this plugin
 * never uses: better-sqlite3 (`bb.database`), cron-parser (schedules) and
 * hono (HTTP routes). Installing them would add a native build that
 * `.npmrc` blocks on purpose, plus packages with no use here. Each import
 * resolves to a shim that fails closed: any use throws instead of passing
 * silently, so a future feature that needs one cannot be smoke-tested by
 * accident.
 */
const unavailable = (feature: string) =>
  `throw new Error("${feature} is not available in the smoke scenario");`;
const OPTIONAL_PEER_SHIMS: Record<string, string> = {
  "better-sqlite3": `export default class Database { constructor() { ${unavailable("bb.database")} } }`,
  "cron-parser": `export const CronExpressionParser = { parse() { ${unavailable("bb.schedules")} } };`,
  hono: `export class Hono { constructor() { ${unavailable("bb.http routes")} } }`,
};
registerHooks({
  resolve: (specifier, context, nextResolve) => {
    const shim = OPTIONAL_PEER_SHIMS[specifier];
    return shim === undefined
      ? nextResolve(specifier, context)
      : { url: `data:text/javascript,${encodeURIComponent(shim)}`, shortCircuit: true };
  },
});

// Imported after the hook so the fake host picks up the shims.
const { runJourney } = await import("./smoke-journey.ts");
const { runRaces } = await import("./smoke-races.ts");
const { runRecovery } = await import("./smoke-recovery.ts");
const { runLifecycle } = await import("./smoke-lifecycle.ts");
const { runRouting } = await import("./smoke-routing.ts");
const { runResume } = await import("./smoke-resume.ts");
const { runNotice } = await import("./smoke-notice.ts");
const { runRetry } = await import("./smoke-retry.ts");
const { runModes } = await import("./smoke-modes.ts");
const { runArchive } = await import("./smoke-archive.ts");
const { runTracking } = await import("./smoke-tracking.ts");
const { runProfile } = await import("./smoke-profile.ts");
const { runFailureCause } = await import("./smoke-failure-cause.ts");
const { runStateless } = await import("./smoke-stateless.ts");
const { runCoalesce } = await import("./smoke-coalesce.ts");
const { runLinearFirst } = await import("./smoke-linear-first.ts");
const { runAccept } = await import("./smoke-accept.ts");
const { runSelfArchive } = await import("./smoke-self-archive.ts");
const { runSessions } = await import("./smoke-sessions.ts");
const { runSessionsLifecycle } = await import("./smoke-sessions-lifecycle.ts");
const { runAdvertised } = await import("./smoke-advertised.ts");
const { runRelatedThreads } = await import("./smoke-related-threads.ts");
const { runClones } = await import("./smoke-clones.ts");
const { runReuseThreads } = await import("./smoke-reuse-threads.ts");
const { runWaitingWorkers } = await import("./smoke-waiting-workers.ts");
await runJourney();
await runRaces();
await runRecovery();
await runLifecycle();
await runRouting();
await runResume();
await runNotice();
await runRetry();
await runModes();
await runArchive();
await runTracking();
await runProfile();
await runFailureCause();
await runStateless();
await runCoalesce();
await runLinearFirst();
await runAccept();
await runSelfArchive();
await runSessions();
await runSessionsLifecycle();
await runAdvertised();
await runRelatedThreads();
await runClones();
await runReuseThreads();
await runWaitingWorkers();
process.stdout.write("Smoke scenarios passed.\n");
