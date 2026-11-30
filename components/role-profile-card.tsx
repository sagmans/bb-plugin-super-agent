/**
 * Reusable provider/model/permission profile card for the Super Agent settings
 * page, enforcing restricted consumer-OAuth ACP guardrails before saving and
 * never persisting guessed cross-provider models when opening the picker.
 */

import {
  type ExperimentalProviderModelPickerValue,
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderModelPicker as ProviderModelPicker,
} from "@get-bb/plugin-sdk/app";
// biome-ignore lint/correctness/noUndeclaredDependencies: bb's plugin host provides react at runtime; package.json deliberately lists only @types/react.
import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import {
  type ProfileKeySpec,
  type RoleDefaults,
  resolveRoleProfile,
  restrictedSelectionMessage,
} from "../lib/profile-settings.ts";
import type { PermissionMode } from "../src/permission-modes.ts";
import { isRestrictedAutomationProvider } from "../src/worker-profile.ts";

interface RoleProfileCardProps {
  title: string;
  description: string;
  keys: ProfileKeySpec;
  values: Record<string, unknown>;
  defaults: RoleDefaults;
  fallbackProviderId: string;
  allowRestricted: boolean;
  saving: boolean;
  onSave: (patch: Record<string, string>) => void;
  onBlocked: (message: string) => void;
}

/** Renders the host provider/model picker or explicit provider-default button plus mode picker. */
function RoleProfilePickers({
  showPicker,
  providerId,
  model,
  reasoningLevel,
  activeProvider,
  permissionMode,
  saving,
  onProfileChange,
  onModeChange,
  onOpenPicker,
}: {
  showPicker: boolean;
  providerId: string;
  model: string;
  reasoningLevel: string;
  activeProvider: string;
  permissionMode: PermissionMode;
  saving: boolean;
  onProfileChange: (next: ExperimentalProviderModelPickerValue) => void;
  onModeChange: (mode: PermissionMode) => void;
  onOpenPicker: () => void;
}) {
  const emptyModelLabel =
    providerId === ""
      ? "No provider set — pick provider & model"
      : `Using ${providerId} default model — pick custom model`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {showPicker ? (
        <ProviderModelPicker
          value={{ providerId: activeProvider, model, reasoningLevel }}
          disabled={saving}
          onChange={onProfileChange}
        />
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={saving || activeProvider === ""}
          onClick={onOpenPicker}
        >
          <span>{emptyModelLabel}</span>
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

/** One role block (Workers or Super Agent router) with guarded pickers and accurate default reset. */
function RoleProfileCard(props: RoleProfileCardProps) {
  const [pickingCustom, setPickingCustom] = useState(false);
  const resolved = resolveRoleProfile(props);
  const showPicker = pickingCustom || (resolved.providerId !== "" && resolved.model !== "");

  const handleProfileChange = useCallback(
    (next: ExperimentalProviderModelPickerValue) => {
      if (!props.allowRestricted && isRestrictedAutomationProvider(next.providerId)) {
        props.onBlocked(restrictedSelectionMessage(next.providerId));
        return;
      }
      setPickingCustom(false);
      props.onSave({
        [props.keys.provider]: next.providerId,
        [props.keys.model]: next.model,
        [props.keys.effort]: next.reasoningLevel,
      });
    },
    [props.allowRestricted, props.keys, props.onBlocked, props.onSave],
  );
  const handleModeChange = useCallback(
    (mode: PermissionMode) => props.onSave({ [props.keys.mode]: mode }),
    [props.keys.mode, props.onSave],
  );
  const handleReset = useCallback(() => {
    setPickingCustom(false);
    props.onSave({
      [props.keys.provider]: props.defaults.provider,
      [props.keys.model]: props.defaults.model,
      [props.keys.effort]: props.defaults.effort,
    });
  }, [props.keys, props.defaults, props.onSave]);
  const handleOpenPicker = useCallback(() => setPickingCustom(true), []);

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-foreground">{props.title}</h3>
          <p className="text-xs text-muted-foreground">{props.description}</p>
        </div>
        {resolved.isDefault ? null : (
          <Button size="sm" variant="ghost" disabled={props.saving} onClick={handleReset}>
            <span>Reset to default</span>
          </Button>
        )}
      </div>
      {resolved.savedRestricted ? (
        <p role="alert" className="text-xs text-destructive">
          {restrictedSelectionMessage(resolved.providerId)}
        </p>
      ) : null}
      <RoleProfilePickers
        showPicker={showPicker}
        providerId={resolved.providerId}
        model={resolved.model}
        reasoningLevel={resolved.reasoningLevel}
        activeProvider={resolved.activeProvider}
        permissionMode={resolved.permissionMode}
        saving={props.saving}
        onProfileChange={handleProfileChange}
        onModeChange={handleModeChange}
        onOpenPicker={handleOpenPicker}
      />
    </div>
  );
}

export { RoleProfileCard };
