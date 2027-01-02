import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PhoneNotificationError,
  type PhoneNotificationConfigureInput,
  type PhoneNotificationErrorReason,
} from "@t3tools/contracts/phoneNotifications";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { useRef, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";

const SECTION_ID = "phone-notifications";
const MAX_KEY_FILE_BYTES = 20_000;

const isPhoneNotificationError = Schema.is(PhoneNotificationError);

const FAILURES: Record<PhoneNotificationErrorReason, string | Msg> = {
  not_configured: msg("Add a Firebase key first."),
  no_devices: msg("No phone is registered with this machine yet."),
  rate_limited: msg("Too many notifications were sent recently. Try again later."),
  invalid_key: msg("That is not a Google service account key file."),
  refused: msg("Google refused the notification. Check the key and its permissions."),
  unreachable: msg("Google's notification service did not answer."),
  storage: msg("This machine could not read or save its notification settings."),
};

/** Notifications one machine sends to the user's own phone, without T3 Connect. */
export function PhoneNotificationSettings() {
  const gt = useGT();
  const { environment, scope } = useSettingsScope();
  const title = gt`Phone notifications`;
  if (scope.kind !== "environment" || !environment) {
    return (
      <SettingsSection title={title} id={SECTION_ID} variant="plain">
        <SettingsScopeNotice target="environment" targetId={SECTION_ID} inline>
          {gt`Choose one machine to set up its phone notifications.`}
        </SettingsScopeNotice>
      </SettingsSection>
    );
  }
  return (
    <SettingsSection title={title} id={SECTION_ID}>
      {environment.serverConfig?.environment.capabilities.phoneNotifications === true ? (
        <PhoneNotificationRows
          key={environment.environmentId}
          environmentId={environment.environmentId}
        />
      ) : (
        <SettingsRow
          title={gt`Unavailable`}
          description={gt`Connect to ${{ environment: environment.label }} and update it to use phone notifications.`}
        />
      )}
    </SettingsSection>
  );
}

function PhoneNotificationRows({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.phoneNotifications({ environmentId, input: {} }),
  );
  const canConfigure = useAtomValue(
    serverEnvironment.configurePhoneNotifications.permissionAtom(environmentId),
  );
  const canOperate = useAtomValue(
    serverEnvironment.testPhoneNotifications.permissionAtom(environmentId),
  );
  const configureCommand = useAtomCommand(serverEnvironment.configurePhoneNotifications);
  const removeCommand = useAtomCommand(serverEnvironment.removePhoneNotifications);
  const testCommand = useAtomCommand(serverEnvironment.testPhoneNotifications);
  const keyFile = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{
    readonly row: "key" | "waiting" | "test" | "device";
    readonly failed: boolean;
    readonly text: string;
  } | null>(null);

  const status = query.data;
  if (status === null) {
    return query.error === null ? (
      <SettingsRow title={gt`Loading…`} />
    ) : (
      <SettingsRow
        title={gt`Could not load phone notifications`}
        description={query.error}
        control={
          <Button size="xs" variant="outline" onClick={query.refresh}>
            <T>Retry</T>
          </Button>
        }
      />
    );
  }

  const fail = (row: NonNullable<typeof notice>["row"], error: unknown) =>
    setNotice({
      row,
      failed: true,
      text: isPhoneNotificationError(error)
        ? messages(FAILURES[error.reason])
        : gt`The request failed.`,
    });

  const configure = async (row: "key" | "waiting", input: PhoneNotificationConfigureInput) => {
    setBusy(true);
    setNotice(null);
    const result = await configureCommand({ environmentId, input });
    setBusy(false);
    if (result._tag === "Failure") fail(row, squashAtomCommandFailure(result));
    else query.refresh();
  };

  const saveKey = async (file: File) => {
    if (file.size > MAX_KEY_FILE_BYTES) {
      setNotice({ row: "key", failed: true, text: messages(FAILURES.invalid_key) });
      return;
    }
    await configure("key", { serviceAccountKey: await file.text() });
  };

  const removeDevice = async (deviceId: string) => {
    setBusy(true);
    setNotice(null);
    const result = await removeCommand({ environmentId, input: { deviceId } });
    setBusy(false);
    if (result._tag === "Failure") fail("device", squashAtomCommandFailure(result));
    else query.refresh();
  };

  const sendTest = async () => {
    setBusy(true);
    setNotice(null);
    const result = await testCommand({ environmentId, input: {} });
    setBusy(false);
    if (result._tag === "Failure") fail("test", squashAtomCommandFailure(result));
    else {
      setNotice({
        row: "test",
        failed: false,
        text: gt`Google accepted it. It should reach your phone in a few seconds.`,
      });
    }
    // Sending drops phones Google no longer knows.
    query.refresh();
  };

  const noticeFor = (row: NonNullable<typeof notice>["row"]) =>
    notice?.row === row ? (
      <span
        role={notice.failed ? "alert" : "status"}
        className={notice.failed ? "text-destructive" : undefined}
      >
        {notice.text}
      </span>
    ) : null;

  return (
    <>
      <SettingsRow
        title={gt`Firebase key`}
        description={
          status.projectId === null
            ? gt`The service account key file for the Firebase project your phone app was built with. Agents can then notify your phone when you ask them to.`
            : gt`Sends through ${{ project: status.projectId }}. Notification text passes through Google.`
        }
        status={noticeFor("key")}
        control={
          <div className="flex gap-2">
            <input
              ref={keyFile}
              hidden
              type="file"
              accept=".json,application/json"
              aria-label={gt`Firebase key file`}
              disabled={busy || !canConfigure}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                // Lets the same file be chosen again after a failure.
                event.currentTarget.value = "";
                if (file) void saveKey(file);
              }}
            />
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !canConfigure}
              onClick={() => keyFile.current?.click()}
            >
              {status.projectId === null ? gt`Choose key file` : gt`Replace`}
            </Button>
            {status.projectId === null ? null : (
              <Button
                size="xs"
                variant="ghost-destructive"
                disabled={busy || !canConfigure}
                aria-label={gt`Remove Firebase key`}
                onClick={() => void configure("key", { serviceAccountKey: null })}
              >
                <T>Remove</T>
              </Button>
            )}
          </div>
        }
      />
      <SettingsRow
        title={gt`Questions and approvals`}
        description={gt`Notify your phone when a thread waits for you and you aren't looking at it.`}
        status={noticeFor("waiting")}
        control={
          <Switch
            checked={status.waitingAlerts}
            disabled={busy || !canConfigure || status.projectId === null}
            onCheckedChange={(waitingAlerts) => void configure("waiting", { waitingAlerts })}
            aria-label={gt`Questions and approvals`}
          />
        }
      />
      {status.devices.map((device) => (
        <SettingsRow
          key={device.deviceId}
          title={device.label}
          description={gt`Receives notifications from this machine.`}
          control={
            <Button
              size="xs"
              variant="ghost-destructive"
              disabled={busy || !canOperate}
              aria-label={gt`Remove ${{ device: device.label }}`}
              onClick={() => void removeDevice(device.deviceId)}
            >
              <T>Remove</T>
            </Button>
          }
        />
      ))}
      <SettingsRow
        title={gt`Test notification`}
        description={
          status.devices.length === 0
            ? gt`No phone yet. In the phone app, connect to this machine and turn on Settings → Notifications → From your machines.`
            : gt`Sends a notification to every phone listed here.`
        }
        status={noticeFor("device") ?? noticeFor("test")}
        control={
          <Button
            size="xs"
            variant="outline"
            disabled={
              busy || !canOperate || status.projectId === null || status.devices.length === 0
            }
            onClick={() => void sendTest()}
          >
            <T>Send test</T>
          </Button>
        }
      />
    </>
  );
}
