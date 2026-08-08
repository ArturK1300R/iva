// Nitro scheduled task — thin spawner, same shape as agent/schedules/memory-daily.ts.
// Fires at 03:45 in the PROCESS's local time (agent/instrumentation.ts sets TZ from
// ASSISTANT_TIMEZONE at startup), a quarter of an hour before the 04:00 memory rollup:
// the personal-Telegram slice of the completed day has to be in daily/<yesterday>.md
// BEFORE the rollup reads that file and turns the day into cards.
//
// Takes the same .memory.lock the rollup and the doctor take, so the two never race on
// the day file — a slow slice simply makes the rollup wait for the lock.
import { defineSchedule } from "eve/schedules";
import { resolvePaths } from "../lib/schedule-paths.js";
import { runScheduledJob } from "../../scripts/lib/schedule-runner.ts";

export default defineSchedule({
  cron: "45 3 * * *",
  run({ waitUntil }) {
    const { root, statusPath, memoryLockPath } = resolvePaths();
    waitUntil(
      runScheduledJob({
        name: "telegram-daily",
        argv: ["scripts/memory/telegram-daily.ts"],
        root,
        nodeBin: process.execPath,
        lockPath: memoryLockPath,
        statusPath,
      }),
    );
  },
});
