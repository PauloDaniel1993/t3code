import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { loadOrCreateAgentAwarenessDeviceId } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import {
  configureAndroidDirectNotifications,
  supportsAndroidDirectNotifications,
} from "../agent-awareness/androidNotifications";
import { usesOwnFirebaseProject } from "../agent-awareness/capabilities";
import {
  createDirectNotificationSync,
  type DirectNotificationTarget,
} from "./directNotifications.logic";

/** Only a build with the user's own Firebase project can receive what their machines send. */
export function supportsDirectNotifications(): boolean {
  return usesOwnFirebaseProject() && supportsAndroidDirectNotifications();
}

/** Serialized, so server config and connection updates that change nothing here stay silent. */
const targetAtom = Atom.make((get): string => {
  const preferences = get(mobilePreferencesAtom);
  const catalog = get(environmentCatalog.catalogValueAtom);
  const configs = get(environmentServerConfigsAtom);
  return JSON.stringify({
    enabled: AsyncResult.isSuccess(preferences)
      ? preferences.value.directNotificationsEnabled
      : undefined,
    known: catalog.isReady ? [...catalog.entries.keys()].sort() : null,
    reachable: [...get(connectedEnvironmentIdsAtom)]
      .filter((id) => configs.get(id)?.environment.capabilities.phoneNotifications === true)
      .sort(),
  } satisfies DirectNotificationTarget);
}).pipe(Atom.withLabel("mobile-direct-notifications:target"));

async function readPushToken(): Promise<string | null> {
  try {
    const token = await Notifications.getDevicePushTokenAsync();
    return token.type === "android" && typeof token.data === "string" ? token.data : null;
  } catch (error) {
    console.warn("[direct-notifications] push token lookup failed", error);
    return null;
  }
}

/** Keeps every connected machine's registration in step with this device's switch and push token. */
export function installDirectNotifications(): () => void {
  if (!supportsDirectNotifications()) return () => {};
  const options = { reportFailure: false };
  const sync = createDirectNotificationSync({
    configureDevice: configureAndroidDirectNotifications,
    readPushToken,
    register: async (environmentId, pushToken) => {
      const deviceId = await loadOrCreateAgentAwarenessDeviceId();
      const label = Constants.deviceName?.trim().slice(0, 100) || "Android";
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.registerPhoneNotifications,
        { environmentId, input: { deviceId, pushToken, label } },
        options,
      );
      return result._tag === "Success";
    },
    remove: async (environmentId) => {
      const deviceId = await loadOrCreateAgentAwarenessDeviceId();
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.removePhoneNotifications,
        { environmentId, input: { deviceId } },
        options,
      );
      return result._tag === "Success";
    },
  });
  const unsubscribe = appAtomRegistry.subscribe(
    targetAtom,
    (target) => void sync.setTarget(JSON.parse(target) as DirectNotificationTarget),
    { immediate: true },
  );
  const tokens = Notifications.addPushTokenListener((token) => {
    if (token.type === Platform.OS && typeof token.data === "string") {
      void sync.setPushToken(token.data);
    }
  });
  return () => {
    unsubscribe();
    tokens.remove();
  };
}
