import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import TaskDeliveryIndex from "./011_TaskDeliveryIndex.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX IF EXISTS fork_v2_task_delivery_idx`;
  yield* TaskDeliveryIndex;
});
