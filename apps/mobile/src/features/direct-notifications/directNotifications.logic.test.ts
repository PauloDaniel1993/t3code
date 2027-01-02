import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { createDirectNotificationSync } from "./directNotifications.logic";

const desk = EnvironmentId.make("desk");
const laptop = EnvironmentId.make("laptop");
const known = [desk, laptop];

function setup(options: { readonly token?: string | null } = {}) {
  const device: Array<readonly [boolean, ReadonlyArray<EnvironmentId>]> = [];
  const told: string[] = [];
  const state = { working: true };
  const sync = createDirectNotificationSync({
    configureDevice: (enabled, ids) => void device.push([enabled, ids]),
    readPushToken: async () => (options.token === undefined ? "token-1" : options.token),
    register: async (id, token) => (told.push(`register ${id} ${token}`), state.working),
    remove: async (id) => (told.push(`remove ${id}`), state.working),
  });
  return { sync, device, told, state };
}

it("registers once per connection, and retries one that failed", async () => {
  const { sync, device, told, state } = setup();
  const connected = { enabled: true, known, reachable: [desk] };
  state.working = false;
  await sync.setTarget(connected);
  state.working = true;
  await sync.setTarget(connected);
  await sync.setTarget(connected);
  expect(told).toEqual(["register desk token-1", "register desk token-1"]);
  expect(device.at(-1)).toEqual([true, known]);

  await sync.setTarget({ ...connected, reachable: [] });
  await sync.setTarget(connected);
  expect(told).toHaveLength(3);
});

it("sends a replaced push token to every connected machine", async () => {
  const { sync, told } = setup();
  await sync.setTarget({ enabled: true, known, reachable: known });
  await sync.setPushToken("token-2");
  expect(told.slice(2)).toEqual(["register desk token-2", "register laptop token-2"]);
});

it("removes this phone when switched off, including on machines that connect later", async () => {
  const { sync, device, told } = setup();
  await sync.setTarget({ enabled: true, known, reachable: [desk] });
  await sync.setTarget({ enabled: false, known, reachable: [desk] });
  await sync.setTarget({ enabled: false, known, reachable: known });
  expect(told).toEqual(["register desk token-1", "remove desk", "remove laptop"]);
  expect(device.at(-1)).toEqual([false, known]);
});

it("tells machines nothing before the user chooses or without a push token", async () => {
  const undecided = setup();
  await undecided.sync.setTarget({ enabled: undefined, known, reachable: known });
  const noToken = setup({ token: null });
  await noToken.sync.setTarget({ enabled: true, known, reachable: known });
  expect([...undecided.told, ...noToken.told]).toEqual([]);
});
