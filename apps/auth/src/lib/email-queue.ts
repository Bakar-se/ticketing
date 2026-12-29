// apps/auth/src/lib/email-queue.ts
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Queue } from "bullmq";
import IORedis from "ioredis";

// Must match the queue name in apps/notifications (two places, same string).
export const AUTH_EMAIL_QUEUE = "auth-emails";

type Recipient = { recipientEmail: string; recipientName: string };

// Must match AuthEmailJob in apps/notifications/src/auth-emails.ts
export type AuthEmailJob = Recipient &
  (
    | { type: "password.reset"; resetUrl: string }
    | { type: "email.verify"; verifyUrl: string }
    | { type: "email.change.approve"; newEmail: string; approveUrl: string }
    | { type: "email.change.confirm"; confirmUrl: string }
  );

const connection = new IORedis(process.env.REDIS_URL!, {
  // Fail when Redis is away; queueAuthEmail does the retrying
  enableOfflineQueue: false,
  maxRetriesPerRequest: 0,
});

export const authEmailQueue = new Queue<AuthEmailJob>(AUTH_EMAIL_QUEUE, {
  connection,
});

// Long enough to ride out a Redis restart. After that, drop the email: nobody
// wants a reset link minutes later, and they can ask for another.
const GIVE_UP_AFTER_MS = 60_000;
const ATTEMPT_LIMIT_MS = 2_000;

const waiting = new Set<Promise<void>>();

// Deliberately NOT awaited by callers. If we waited only when the user exists,
// response time would reveal which emails have accounts.
export function queueAuthEmail(job: AuthEmailJob) {
  const queued = addWithRetries(job).finally(() => waiting.delete(queued));
  waiting.add(queued);
}

// Emails wait in memory while Redis is away, so give them a moment before exiting
export async function closeAuthEmailQueue(limitMs = 5_000) {
  await Promise.race([Promise.all(waiting), sleep(limitMs)]);
  if (waiting.size > 0) {
    console.error(`exiting with ${waiting.size} auth email(s) not queued`);
  }
  connection.disconnect();
}

// Never rejects. Logs the type only: the job holds a one-time link.
async function addWithRetries(job: AuthEmailJob) {
  const id = randomUUID();
  const giveUpAt = Date.now() + GIVE_UP_AFTER_MS;
  for (;;) {
    try {
      return await addOnce(job, id);
    } catch (err) {
      if (Date.now() >= giveUpAt) {
        console.error(`gave up queueing ${job.type} email: ${(err as Error).message}`);
        return;
      }
      await sleep(1_000);
    }
  }
}

async function addOnce(job: AuthEmailJob, id: string) {
  // add() on a connection that was never ready would wait for Redis indefinitely
  if (connection.status !== "ready") throw new Error("Redis is not connected");
  const added = authEmailQueue.add(job.type, job, {
    // An attempt that timed out may still have worked. This outlives the retries,
    // and unlike a jobId it still applies after the sent job is removed.
    deduplication: { id, ttl: GIVE_UP_AFTER_MS * 2 },
    attempts: 3,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: true,
    removeOnFail: { age: 3600 }, // jobs hold one-time links, so don't keep failures around
  });
  const timer = new AbortController();
  try {
    await Promise.race([
      added,
      sleep(ATTEMPT_LIMIT_MS, undefined, { signal: timer.signal }).then(() => {
        throw new Error("Redis did not answer in time");
      }),
    ]);
  } finally {
    timer.abort();
  }
}
