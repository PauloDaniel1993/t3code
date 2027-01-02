import Constants from "expo-constants";
import { Platform } from "react-native";
import { supportsAndroidAgentNotifications } from "./androidNotifications";

/**
 * This build's Firebase project belongs to the user, so their machines can send to it and the
 * T3 Connect relay cannot.
 */
export function usesOwnFirebaseProject(): boolean {
  return Platform.OS === "android" && Constants.expoConfig?.extra?.directPush === true;
}

export function supportsAgentAwarenessPush() {
  return Platform.OS === "android"
    ? supportsAndroidAgentNotifications()
    : Platform.OS === "ios" && Constants.expoConfig?.extra?.iosPersonalTeamBuild !== true;
}
