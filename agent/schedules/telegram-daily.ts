// Nitro scheduled task — thin spawner, same shape as agent/schedules/memory-night.ts.
// Fires at 03:45 in the PROCESS's local time (agent/instrumentation.ts sets TZ from
// ASSISTANT_TIMEZONE at startup), a quarter of an hour before the 04:00 memory night (MEMORY_NIGHT_TIME):
// everything the completed day owes daily/<yesterday>.md has to be in that file BEFORE
// the night reads it and turns the day into cards.
//
// Two steps on this one tick, strictly one after the other: the personal-Telegram slice,
// then the pre-pass that inlines the text of the day's document attachments. Sequential
// because they take the same .memory.lock — running them together would just make one
// wait on the other's flock for up to 15 minutes.
//
// That lock is the one the night takes too, so none of them ever race on
// the day file — a slow step simply makes the night wait.
import { defineSchedule } from "eve/schedules";
import { resolvePaths } from "../lib/schedule-paths.js";
import { SCHEDULE_CRON } from "../lib/schedule-table.ts";
import { runScheduledJob } from "../lib/schedule-runner.ts";

export default defineSchedule({
  cron: SCHEDULE_CRON["telegram-daily"],
  run({ waitUntil }) {
    const { root, statusPath, memoryLockPath, factsPath } = resolvePaths();
    const shared = {
      root,
      nodeBin: process.execPath,
      lockPath: memoryLockPath,
      statusPath,
      factsPath,
    };
    waitUntil(
      (async () => {
        await runScheduledJob({
          name: "telegram-daily",
          argv: ["scripts/memory/telegram-daily.ts"],
          ...shared,
        });
        await runScheduledJob({
          name: "attachments-daily",
          argv: ["scripts/memory/attachments-daily.ts"],
          ...shared,
        });
      })(),
    );
  },
});
