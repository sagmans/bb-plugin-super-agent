/**
 * Native BB settings section composing worker and Super Agent profile cards
 * backed by `sdk.plugins.updateSettings` and restricted-provider guardrails.
 */

import {
  experimental_usePluginId,
  experimental_useProviders,
  useSdk,
  useSettings,
} from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useState } from "react";
import {
  ORCHESTRATOR_DEFAULTS,
  ORCHESTRATOR_KEYS,
  WORKER_DEFAULTS,
  WORKER_KEYS,
} from "../lib/profile-settings.ts";
import { DEFAULT_ORCHESTRATOR_PROVIDER } from "../src/constants.ts";
import { isRestrictedAutomationProvider } from "../src/worker-profile.ts";
import { RoleProfileCard } from "./role-profile-card.tsx";

function SaveStatusBanner({ status }: { status: { kind: "ok" | "error"; text: string } | null }) {
  if (status === null) {
    return null;
  }
  return (
    <p
      role={status.kind === "error" ? "alert" : "status"}
      className={`text-xs ${status.kind === "error" ? "text-destructive" : "text-muted-foreground"}`}
    >
      {status.text}
    </p>
  );
}

function useSaveSettings() {
  const sdk = useSdk();
  const pluginId = experimental_usePluginId();
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const save = useCallback(
    (patch: Record<string, string>) => {
      setSaving(true);
      setStatus(null);
      sdk.plugins
        .updateSettings({ pluginId, values: patch })
        .then(
          () => setStatus({ kind: "ok", text: "Saved. New threads will use this profile." }),
          (cause: unknown) => {
            const message = cause instanceof Error ? cause.message : String(cause);
            setStatus({ kind: "error", text: `Could not save settings: ${message}` });
          },
        )
        .finally(() => setSaving(false));
    },
    [sdk, pluginId],
  );
  const reportError = useCallback((text: string) => {
    setStatus({ kind: "error", text });
  }, []);
  return { saving, status, save, reportError };
}

function ProfileSettingsSection() {
  const { values, isLoading } = useSettings();
  const { providers } = experimental_useProviders();
  const { saving, status, save, reportError } = useSaveSettings();
  const currentValues = values ?? {};
  const allowRestricted = currentValues.allowRestrictedProviders === true;
  const allowedProviders = allowRestricted
    ? providers
    : providers.filter((provider) => !isRestrictedAutomationProvider(provider.id));
  const fallbackProviderId =
    allowedProviders.find((provider) => provider.available)?.id ??
    allowedProviders[0]?.id ??
    DEFAULT_ORCHESTRATOR_PROVIDER;

  if (isLoading) {
    return <p className="text-xs text-muted-foreground">Loading profiles…</p>;
  }

  return (
    <div className="flex flex-col gap-3">
      <SaveStatusBanner status={status} />
      <RoleProfileCard
        title="Worker threads"
        description="Provider, model, reasoning effort, and maximum permission ceiling for newly spawned workers."
        keys={WORKER_KEYS}
        values={currentValues}
        defaults={WORKER_DEFAULTS}
        fallbackProviderId={fallbackProviderId}
        allowRestricted={allowRestricted}
        saving={saving}
        onSave={save}
        onBlocked={reportError}
      />
      <RoleProfileCard
        title="Super Agent router chat"
        description="Pick a fast, low-cost model for routing and triage. Applies when a new Super Agent chat is created."
        keys={ORCHESTRATOR_KEYS}
        values={currentValues}
        defaults={ORCHESTRATOR_DEFAULTS}
        fallbackProviderId={fallbackProviderId}
        allowRestricted={allowRestricted}
        saving={saving}
        onSave={save}
        onBlocked={reportError}
      />
    </div>
  );
}

export { ProfileSettingsSection };
