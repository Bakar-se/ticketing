import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo, type Server } from "node:net";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Runs the real process against a real Redis. Database 15 keeps it away from
// the development queues.
const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379/15";
const SECRET = "http://localhost:3000/reset-password?token=one-time-secret";

const ticketJob = {
  type: "ticket.created",
  ticketId: "t1",
  ticketKey: "WEB-1",
  ticketTitle: "Fix login",
  recipientEmail: "ticket@company.com",
  recipientName: "Alex Doe",
};
const resetJob = {
  type: "password.reset",
  recipientEmail: "reset@company.com",
  recipientName: "Alex Doe",
  resetUrl: SECRET,
};

let redis: Redis;
let notifications: Queue;
let authEmails: Queue;
let smtp: Awaited<ReturnType<typeof startSmtp>>;
let app: ChildProcess;
let output: string;

// Just enough SMTP. Holds each message until release() is called.
async function startSmtp() {
  const state = { held: 0, delivered: [] as string[], refuse: false };
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const server: Server = createServer((socket) => {
    let message: string | null = null;
    socket.on("error", () => {});
    socket.write("220 test\r\n");
    socket.on("data", async (chunk) => {
      const text = chunk.toString();
      if (message !== null || text.startsWith("DATA")) {
        if (message === null) {
          message = "";
          socket.write("354 go\r\n");
          return;
        }
        message += text;
        if (!message.endsWith("\r\n.\r\n")) return;
        const whole = message;
        message = null;
        state.held++;
        await released;
        state.delivered.push(whole);
        socket.write("250 ok\r\n");
      } else if (text.startsWith("QUIT")) {
        socket.end("221 bye\r\n");
      } else if (text.startsWith("RCPT") && state.refuse) {
        socket.write("550 refused\r\n");
      } else {
        socket.write("250 ok\r\n");
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { state, release, port, close: () => server.close() };
}

beforeEach(async () => {
  redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  await redis.flushdb();
  notifications = new Queue("notifications", { connection: redis });
  authEmails = new Queue("auth-emails", { connection: redis });
  smtp = await startSmtp();
  output = "";
  app = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    env: { ...process.env, REDIS_URL, SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtp.port) },
  });
  app.stdout!.on("data", (d) => (output += d));
  app.stderr!.on("data", (d) => (output += d));
});

afterEach(async () => {
  if (app.exitCode === null && app.signalCode === null) {
    app.kill("SIGKILL");
    await once(app, "exit");
  }
  smtp.close();
  await redis.flushdb();
  await redis.quit();
});

// The other queue stays idle, so neither worker can hide behind the other
it.each([
  { queue: "notifications", job: ticketJob },
  { queue: "auth-emails", job: resetJob },
])("finishes an email from $queue in progress before it exits", async ({ queue, job }) => {
  const target = queue === "notifications" ? notifications : authEmails;
  await target.add(job.type, job);
  await vi.waitFor(() => expect(smtp.state.held).toBe(1), 10_000);

  const exited = once(app, "exit");
  app.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(app.exitCode).toBeNull();
  smtp.release();

  expect(await exited).toEqual([0, null]);
  expect(smtp.state.delivered).toHaveLength(1);
  expect(await target.getJobCounts("active", "completed")).toEqual({ active: 0, completed: 1 });
}, 20_000);

it("logs a failed job on either queue without its one-time link", async () => {
  smtp.state.refuse = true;
  await notifications.add("ticket.created", ticketJob);
  await authEmails.add("password.reset", resetJob);

  await vi.waitFor(() => {
    expect(output).toMatch(/notifications: ticket\.created \(job \d+\) failed: .*550/);
    expect(output).toMatch(/auth-emails: password\.reset \(job \d+\) failed: .*550/);
  }, 10_000);
  expect(output).not.toContain("one-time-secret");
}, 20_000);

it("does not send again when a job that already sent its email runs twice", async () => {
  smtp.release();
  // Delayed, so it can be marked as sent before the worker picks it up
  const job = await notifications.add("ticket.created", ticketJob, { delay: 1_500 });
  await job.updateProgress("sent");

  await vi.waitFor(async () => expect(await job.getState()).toBe("completed"), 10_000);
  expect(smtp.state.delivered).toHaveLength(0);
}, 20_000);

it.each(["notifications", "auth-emails"])("fails an unknown type on %s without sending or retrying", async (queue) => {
  smtp.release();
  const target = queue === "notifications" ? notifications : authEmails;
  const job = await target.add(
    "brand.new",
    { ...resetJob, type: "brand.new" },
    { attempts: 3, backoff: { type: "fixed", delay: 100 } },
  );

  await vi.waitFor(async () => expect(await job.getState()).toBe("failed"), 10_000);
  const failed = await target.getJob(job.id!);
  expect(failed!.failedReason).toBe('unknown email type "brand.new"');
  expect(failed!.attemptsMade).toBe(1);
  expect(smtp.state.delivered).toHaveLength(0);
  await vi.waitFor(() => expect(output).toContain('failed: unknown email type "brand.new"'));
  expect(output).not.toContain("one-time-secret");
}, 20_000);

it.each([
  { job: ticketJob, subject: "[WEB-1] Created: Fix login" },
  { job: { ...ticketJob, type: "comment.created", commentBody: "Done" }, subject: "[WEB-1] New comment: Fix login" },
  {
    job: { type: "project.invite", recipientEmail: "sam@company.com", projectName: "Web app", boardUrl: "http://x" },
    subject: "You're invited to Web app",
  },
])("sends the $job.type email", async ({ job, subject }) => {
  smtp.release();
  await notifications.add(job.type, job);
  await vi.waitFor(() => expect(smtp.state.delivered).toHaveLength(1), 10_000);
  expect(smtp.state.delivered[0]).toContain(`Subject: ${subject}`);
}, 20_000);
