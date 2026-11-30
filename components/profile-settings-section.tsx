/**
 * Native BB settings section using host-owned `ProviderModelPicker` and
 * `PermissionModePicker` controls so users never type raw provider or model
 * IDs by hand. Saves directly to this plugin's settings via `sdk.plugins.updateSettings`.
 */

import {
  type ExperimentalProviderModelPickerValue,
  experimental_usePluginId,
  experimental_useProviders,
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderModelPicker as ProviderModelPicker,
  useSdk,
  useSettings,
} from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import {
  DEFAULT_ORCHESTRATOR_PERMISSION_MODE,
  DEFAULT_ORCHESTRATOR_PROVIDER,
  DEFAULT_WORKER_EFFORT,
  DEFAULT_WORKER_MODEL,
  DEFAULT_WORKER_PERMISSION_MODE,
  DEFAULT_WORKER_PROVIDER,
  PERMISSION_MODES,
} from "../src/constants.ts";
import type { PermissionMode } from "../src/permission-modes.ts";
import { isRestrictedAutomationProvider } from "../src/worker-profile.ts";

interface ProfileKeySpec {
  provider: string;
  model: string;
  effort: string;
  mode: string;
}

const WORKER_KEYS: ProfileKeySpec = {
  provider: "workerProvider",
  model: "workerModel",
  effort: "workerReasoningEffort",
  mode: "workerPermissionMode",
};

const ORCHESTRATOR_KEYS: ProfileKeySpec = {
  provider: "orchestratorProvider",
  model: "orchestratorModel",
  effort: "orchestratorReasoningEffort",
  mode: "orchestratorPermissionMode",
};

function stringSetting(values: Record<string, unknown>, key: string, fallback = ""): string {
  const value = values[key];
  return typeof value === "string" ? value.trim() : fallback;
}

function modeSetting(
  values: Record<string, unknown>,
  key: string,
  fallback: PermissionMode,
): PermissionMode {
  const value = values[key];
  return PERMISSION_MODES.find((mode) => mode === value) ?? fallback;
}

interface RoleProfileCardProps {
  title: string;
  description: string;
  keys: ProfileKeySpec;
  values: Record<string, unknown>;
  defaults: { provider: string; model: string; effort: string; mode: PermissionMode };
  fallbackProviderId: string;
  saving: boolean;
  onSave: (patch: Record<string, string>) => void;
}

function RoleProfilePickers({
  customSet,
  providerId,
  model,
  reasoningLevel,
  activeProvider,
  permissionMode,
  fallbackProviderId,
  saving,
  onProfileChange,
  onModeChange,
  onPickCustom,
}: {
  customSet: boolean;
  providerId: string;
  model: string;
  reasoningLevel: string;
  activeProvider: string;
  permissionMode: PermissionMode;
  fallbackProviderId: string;
  saving: boolean;
  onProfileChange: (next: ExperimentalProviderModelPickerValue) => void;
  onModeChange: (mode: PermissionMode) => void;
  onPickCustom: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {customSet ? (
        <ProviderModelPicker
          value={{ providerId, model, reasoningLevel }}
          disabled={saving}
          onChange={onProfileChange}
        />
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={saving || fallbackProviderId === ""}
          onClick={onPickCustom}
        >
          <span>Using bb default — pick custom model</span>
        </Button>
      )}
      {activeProvider === "" ? null : (
        <PermissionModePicker
          providerId={activeProvider}
          value={permissionMode}
          disabled={saving}
          onChange={onModeChange}
        />
      )}
    </div>
  );
}

/** One role block (Workers or Super Agent router) with native pickers and default reset. */
function RoleProfileCard({
  title,
  description,
  keys,
  values,
  defaults,
  fallbackProviderId,
  saving,
  onSave,
}: RoleProfileCardProps) {
  const providerId = stringSetting(values, keys.provider, defaults.provider);
  const model = stringSetting(values, keys.model, defaults.model);
  const reasoningLevel = stringSetting(values, keys.effort, defaults.effort);
  const permissionMode = modeSetting(values, keys.mode, defaults.mode);
  const customSet = providerId !== "" && model !== "";
  const activeProvider = providerId === "" ? fallbackProviderId : providerId;

  const handleProfileChange = useCallback(
    (next: ExperimentalProviderModelPickerValue) => {
      onSave({
        [keys.provider]: next.providerId,
        [keys.model]: next.model,
        [keys.effort]: next.reasoningLevel,
      });
    },
    [keys, onSave],
  );
  const handleModeChange = useCallback(
    (mode: PermissionMode) => onSave({ [keys.mode]: mode }),
    [keys.mode, onSave],
  );
  const handleReset = useCallback(
    () =>
      onSave({
        [keys.provider]: defaults.provider,
        [keys.model]: defaults.model,
        [keys.effort]: defaults.effort,
      }),
    [keys, defaults, onSave],
  );
  const handlePickCustom = useCallback(() => {
    onSave({
      [keys.provider]: fallbackProviderId,
      [keys.model]: DEFAULT_WORKER_MODEL,
      [keys.effort]: DEFAULT_WORKER_EFFORT,
    });
  }, [keys, fallbackProviderId, onSave]);

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        {customSet ? (
          <Button size="sm" variant="ghost" disabled={saving} onClick={handleReset}>
            <span>Reset to default</span>
          </Button>
        ) : null}
      </div>
      <RoleProfilePickers
        customSet={customSet}
        providerId={providerId}
        model={model}
        reasoningLevel={reasoningLevel}
        activeProvider={activeProvider}
        permissionMode={permissionMode}
        fallbackProviderId={fallbackProviderId}
        saving={saving}
        onProfileChange={handleProfileChange}
        onModeChange={handleModeChange}
        onPickCustom={handlePickCustom}
      />
    </div>
  );
}

interface RoleDefaults {
  provider: string;
  model: string;
  effort: string;
  mode: PermissionMode;
}

const WORKER_DEFAULTS: RoleDefaults = {
  provider: DEFAULT_WORKER_PROVIDER,
  model: DEFAULT_WORKER_MODEL,
  effort: DEFAULT_WORKER_EFFORT,
  mode: DEFAULT_WORKER_PERMISSION_MODE,
};

const ORCHESTRATOR_DEFAULTS: RoleDefaults = {
  provider: DEFAULT_ORCHESTRATOR_PROVIDER,
  model: "",
  effort: "",
  mode: DEFAULT_ORCHESTRATOR_PERMISSION_MODE,
};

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
  return { saving, status, save };
}

function ProfileSettingsSection() {
  const { values, isLoading } = useSettings();
  const { providers } = experimental_useProviders();
  const { saving, status, save } = useSaveSettings();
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
        saving={saving}
        onSave={save}
      />
      <RoleProfileCard
        title="Super Agent router chat"
        description="Pick a fast, low-cost model for routing and triage. Applies when a new Super Agent chat is created."
        keys={ORCHESTRATOR_KEYS}
        values={currentValues}
        defaults={ORCHESTRATOR_DEFAULTS}
        fallbackProviderId={fallbackProviderId}
        saving={saving}
        onSave={save}
      />
    </div>
  );
}

export { ProfileSettingsSection };
