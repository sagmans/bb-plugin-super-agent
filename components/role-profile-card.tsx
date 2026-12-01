/**
 * Reusable provider/model/permission profile card for the Super Agent settings
 * page, enforcing Gemini-only models on Antigravity ACP providers before saving
 * and keeping the custom picker open until persistence settles.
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
  type ResolvedRoleProfile,
  type RoleDefaults,
  resolveRoleProfile,
  thirdPartyAntigravityModelMessage,
} from "../lib/profile-settings.ts";
import type { PermissionMode } from "../src/permission-modes.ts";
import { isThirdPartyAntigravityModel } from "../src/worker-profile.ts";

interface RoleProfileCardProps {
  title: string;
  description: string;
  keys: ProfileKeySpec;
  values: Record<string, unknown>;
  defaults: RoleDefaults;
  fallbackProviderId: string;
  saving: boolean;
  onSave: (patch: Record<string, string>) => Promise<boolean>;
  onBlocked: (message: string) => void;
}

/** Renders the host provider/model picker or explicit provider-default button plus mode picker. */
function RoleProfilePickers({
  showPicker,
  resolved,
  saving,
  onProfileChange,
  onModeChange,
  onOpenPicker,
}: {
  showPicker: boolean;
  resolved: ResolvedRoleProfile;
  saving: boolean;
  onProfileChange: (next: ExperimentalProviderModelPickerValue) => void;
  onModeChange: (mode: PermissionMode) => void;
  onOpenPicker: () => void;
}) {
  const emptyModelLabel =
    resolved.providerId === ""
      ? "No provider set — pick provider & model"
      : `Using ${resolved.providerId} default model — pick custom model`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {showPicker ? (
        <ProviderModelPicker
          value={{
            providerId: resolved.activeProvider,
            model: resolved.model,
            reasoningLevel: resolved.reasoningLevel,
          }}
          disabled={saving}
          onChange={onProfileChange}
        />
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={saving || resolved.activeProvider === ""}
          onClick={onOpenPicker}
        >
          <span>{emptyModelLabel}</span>
        </Button>
      )}
      {resolved.activeProvider === "" ? null : (
        <PermissionModePicker
          providerId={resolved.activeProvider}
          value={resolved.permissionMode}
          disabled={saving}
          onChange={onModeChange}
        />
      )}
    </div>
  );
}

/** One role block (Workers or Super Agent router) with Gemini-only Antigravity guard and default reset. */
function RoleProfileCard(props: RoleProfileCardProps) {
  const [pickingCustom, setPickingCustom] = useState(false);
  const resolved = resolveRoleProfile(props);
  const showPicker = pickingCustom || (resolved.providerId !== "" && resolved.model !== "");

  const saveAndClosePicker = useCallback(
    (patch: Record<string, string>) => {
      props.onSave(patch).then((saved) => {
        if (saved) {
          setPickingCustom(false);
        }
      });
    },
    [props.onSave],
  );
  const handleProfileChange = useCallback(
    (next: ExperimentalProviderModelPickerValue) => {
      if (isThirdPartyAntigravityModel(next.providerId, next.model)) {
        props.onBlocked(thirdPartyAntigravityModelMessage(next.providerId, next.model));
        return;
      }
      saveAndClosePicker({
        [props.keys.provider]: next.providerId,
        [props.keys.model]: next.model,
        [props.keys.effort]: next.reasoningLevel,
      });
    },
    [props.keys, props.onBlocked, saveAndClosePicker],
  );
  const handleModeChange = useCallback(
    (mode: PermissionMode) => {
      props.onSave({ [props.keys.mode]: mode });
    },
    [props.keys.mode, props.onSave],
  );
  const handleReset = useCallback(() => {
    saveAndClosePicker({
      [props.keys.provider]: props.defaults.provider,
      [props.keys.model]: props.defaults.model,
      [props.keys.effort]: props.defaults.effort,
    });
  }, [props.keys, props.defaults, saveAndClosePicker]);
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
      {resolved.savedThirdPartyAgyModel ? (
        <p role="alert" className="text-xs text-destructive">
          {thirdPartyAntigravityModelMessage(resolved.activeProvider, resolved.model)}
        </p>
      ) : null}
      <RoleProfilePickers
        showPicker={showPicker}
        resolved={resolved}
        saving={props.saving}
        onProfileChange={handleProfileChange}
        onModeChange={handleModeChange}
        onOpenPicker={handleOpenPicker}
      />
    </div>
  );
}

export { RoleProfileCard };
