import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Linking } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { runtime } from "../../lib/runtime";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";

/** The switch `installDirectNotifications` follows; it needs no T3 Connect account. */
export function DirectNotificationsSection() {
  const gt = useGT();
  const m = useMessages();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [saving, setSaving] = useState(false);

  const allowed = async () => {
    const permission = await settleAsyncResult(() =>
      runtime.runPromiseExit(requestAgentNotificationPermission),
    );
    if (permission._tag === "Failure") {
      if (!isAtomCommandInterrupted(permission)) {
        Dialog.alert(
          gt`Notifications unavailable`,
          errorDisplayMessage(squashAtomCommandFailure(permission), m) ??
            gt`Could not request notification permission.`,
        );
      }
      return false;
    }
    if (permission.value.type === "granted") return true;
    Dialog.alert(
      gt`Notifications disabled`,
      gt`Notifications were denied for this app. Open Settings to enable them.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
      ],
    );
    return false;
  };

  const change = async (enabled: boolean) => {
    setSaving(true);
    if (!enabled || (await allowed())) {
      await savePreferences({ directNotificationsEnabled: enabled });
    }
    setSaving(false);
  };

  return (
    <SettingsSection title={gt`Your machines`}>
      <SettingsSwitchRow
        icon="bell.badge"
        label={gt`From your machines`}
        subtitle={gt`When you ask an agent to notify you, or a thread waits for you`}
        disabled={saving || !AsyncResult.isSuccess(preferences)}
        value={
          AsyncResult.isSuccess(preferences) &&
          preferences.value.directNotificationsEnabled === true
        }
        onValueChange={(enabled) => void change(enabled)}
      />
    </SettingsSection>
  );
}
