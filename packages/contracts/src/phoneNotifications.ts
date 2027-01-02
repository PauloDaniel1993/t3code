import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** The longest text `notify_user` sends; Android shows about this much when expanded. */
export const PHONE_NOTIFICATION_MAX_LENGTH = 300;

const DeviceId = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const DeviceLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(100));

export const PhoneNotificationDevice = Schema.Struct({
  deviceId: DeviceId,
  label: DeviceLabel,
  registeredAt: Schema.String,
});
export type PhoneNotificationDevice = typeof PhoneNotificationDevice.Type;

/** Never carries the key or a push token. */
export const PhoneNotificationStatus = Schema.Struct({
  /** The Firebase project the saved key sends through, or null when no key is saved. */
  projectId: Schema.NullOr(Schema.String),
  waitingAlerts: Schema.Boolean,
  devices: Schema.Array(PhoneNotificationDevice),
});
export type PhoneNotificationStatus = typeof PhoneNotificationStatus.Type;

export const PhoneNotificationConfigureInput = Schema.Struct({
  /** A Google service-account key file's contents. Null removes the saved key. */
  serviceAccountKey: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(20_000))),
  ),
  waitingAlerts: Schema.optionalKey(Schema.Boolean),
});
export type PhoneNotificationConfigureInput = typeof PhoneNotificationConfigureInput.Type;

export const PhoneNotificationRegisterInput = Schema.Struct({
  deviceId: DeviceId,
  label: DeviceLabel,
  pushToken: TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)),
});
export type PhoneNotificationRegisterInput = typeof PhoneNotificationRegisterInput.Type;

export const PhoneNotificationRemoveInput = Schema.Struct({ deviceId: DeviceId });
export type PhoneNotificationRemoveInput = typeof PhoneNotificationRemoveInput.Type;

export const PhoneNotificationSendResult = Schema.Struct({
  /** Phones Google accepted the message for. It does not report whether they showed it. */
  acceptedFor: Schema.Number,
});
export type PhoneNotificationSendResult = typeof PhoneNotificationSendResult.Type;

const MESSAGES = {
  not_configured:
    "Phone notifications are not set up on this machine. The user can add a Firebase key in Settings → General → Phone notifications.",
  no_devices:
    "No phone is registered with this machine. The user can turn on notifications from their machines in the phone app's Settings → Notifications while connected to this machine.",
  rate_limited: "Too many phone notifications were sent recently. Try again later.",
  invalid_key: "That is not a Google service-account key file.",
  refused: "Google refused the notification. Check the Firebase key and its permissions.",
  unreachable: "Google's notification service did not answer. The notification may not arrive.",
  storage: "Phone notification settings could not be read or saved on this machine.",
} as const;

export const PhoneNotificationErrorReason = Schema.Literals([
  "not_configured",
  "no_devices",
  "rate_limited",
  "invalid_key",
  "refused",
  "unreachable",
  "storage",
]);
export type PhoneNotificationErrorReason = typeof PhoneNotificationErrorReason.Type;

export class PhoneNotificationError extends Schema.TaggedError<PhoneNotificationError>()(
  "PhoneNotificationError",
  { reason: PhoneNotificationErrorReason },
) {
  override get message(): string {
    return MESSAGES[this.reason];
  }
}
