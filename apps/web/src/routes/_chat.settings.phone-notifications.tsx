import { createFileRoute } from "@tanstack/react-router";

import { PhoneNotificationSettingsPanel } from "../components/settings/PhoneNotificationSettings";

export const Route = createFileRoute("/_chat/settings/phone-notifications")({
  component: PhoneNotificationSettingsPanel,
});
