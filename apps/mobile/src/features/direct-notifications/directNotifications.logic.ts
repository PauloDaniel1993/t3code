import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export interface DirectNotificationTarget {
  /** Undefined until the saved preference loads, or while this device has never chosen. */
  readonly enabled: boolean | undefined;
  /** Every saved machine, or null until the catalog loads. */
  readonly known: ReadonlyArray<EnvironmentId> | null;
  /** Connected machines that can send notifications. */
  readonly reachable: ReadonlyArray<EnvironmentId>;
}

/** What this device and its machines can be told. Commands resolve to whether they worked. */
interface DirectNotificationPorts {
  readonly configureDevice: (enabled: boolean, known: ReadonlyArray<EnvironmentId>) => void;
  readonly readPushToken: () => Promise<string | null>;
  readonly register: (environmentId: EnvironmentId, pushToken: string) => Promise<boolean>;
  readonly remove: (environmentId: EnvironmentId) => Promise<boolean>;
}

/** Tells each machine once per connection, and again when the switch or push token changes. */
export function createDirectNotificationSync(ports: DirectNotificationPorts) {
  // What each machine was last told on its current connection.
  const told = new Map<EnvironmentId, string>();
  let target: DirectNotificationTarget = { enabled: undefined, known: null, reachable: [] };
  let pushToken: string | null = null;
  let running: Promise<void> | null = null;
  let again = false;

  const tell = async (
    environmentId: EnvironmentId,
    message: string,
    send: () => Promise<boolean>,
  ) => {
    if (told.get(environmentId) === message) return;
    told.set(environmentId, message);
    // A failure is forgotten, so the next connection or change tries again.
    if (!(await send()) && told.get(environmentId) === message) told.delete(environmentId);
  };

  const syncOnce = async () => {
    const { enabled, known, reachable } = target;
    if (known !== null) ports.configureDevice(enabled === true, known);
    for (const id of told.keys()) if (!reachable.includes(id)) told.delete(id);
    if (enabled === undefined || reachable.length === 0) return;
    if (!enabled) {
      await Promise.all(reachable.map((id) => tell(id, "off", () => ports.remove(id))));
      return;
    }
    const token = (pushToken ??= await ports.readPushToken());
    if (token === null) return;
    await Promise.all(
      reachable.map((id) => tell(id, `on:${token}`, () => ports.register(id, token))),
    );
  };

  const drain = async () => {
    while (again) {
      again = false;
      try {
        await syncOnce();
      } catch (error) {
        console.warn("[direct-notifications] registration failed", error);
      }
    }
    running = null;
  };
  const sync = () => {
    again = true;
    return (running ??= drain());
  };

  return {
    setTarget: (next: DirectNotificationTarget) => {
      target = next;
      return sync();
    },
    setPushToken: (next: string) => {
      if (next === pushToken) return Promise.resolve();
      pushToken = next;
      return sync();
    },
  };
}
