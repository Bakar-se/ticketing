import { Redis } from "ioredis";
import nodemailer from "nodemailer";
import { buildAuthEmail } from "./auth-emails";
import { startEmailWorker, unknownEmailType } from "./email-worker";

// Same shape as the api's job. Deliberately duplicated: no shared package between services.
// New fields are optional: jobs queued by an older api version may not have them.
type TicketNotification = {
  type: "ticket.created" | "comment.created";
  ticketId: string;
  ticketKey?: string;
  ticketTitle: string;
  recipientEmail: string;
  recipientName: string;
  priority?: string;
  storyPoints?: number | null;
  dueDate?: string | null;
  commentBody?: string;
};

type InviteNotification = {
  type: "project.invite";
  recipientEmail: string;
  projectName: string;
  boardUrl: string;
};

type NotificationJob = TicketNotification | InviteNotification;

function buildEmail(d: NotificationJob) {
  if (d.type === "project.invite") {
    return {
      subject: `You're invited to ${d.projectName}`,
      text: [
        `You're invited to ${d.projectName}.`,
        "",
        "Sign in with this email address to join the project:",
        d.boardUrl,
      ].join("\n"),
    };
  }

  const tag = d.ticketKey ?? "Ticket";
  const label = d.ticketKey
    ? `${d.ticketKey}: ${d.ticketTitle}`
    : d.ticketTitle;

  if (d.type === "ticket.created") {
    const lines = [`Hi ${d.recipientName}, ticket ${label} was created.`, ""];
    if (d.priority) lines.push(`Priority: ${d.priority}`);
    if (d.storyPoints) lines.push(`Story points: ${d.storyPoints}`);
    if (d.dueDate) lines.push(`Due: ${d.dueDate}`);
    return {
      subject: `[${tag}] Created: ${d.ticketTitle}`,
      text: lines.join("\n"),
    };
  }

  if (d.type === "comment.created") {
    return {
      subject: `[${tag}] New comment: ${d.ticketTitle}`,
      text: `Hi ${d.recipientName}, a comment was added to ${label}:\n\n${d.commentBody ?? ""}`,
    };
  }

  throw unknownEmailType(d.type);
}

// BullMQ workers hold blocking Redis calls, so retries per request must be unlimited
const connection = new Redis(process.env.REDIS_URL!, {
  maxRetriesPerRequest: null,
});

const transport = nodemailer.createTransport({
  host: process.env.SMTP_HOST ?? "localhost",
  port: Number(process.env.SMTP_PORT ?? 1025),
  secure: false, // Mailpit speaks plain SMTP with no auth
  // Nodemailer waits minutes by default. Give up sooner, so an email in
  // progress at shutdown settles within stop_grace_period in docker-compose.yml.
  connectionTimeout: 5_000,
  greetingTimeout: 5_000,
  socketTimeout: 10_000,
});

const workers = [
  // Queue names must match the ones in apps/api and apps/auth
  startEmailWorker("notifications", buildEmail, connection, transport),
  startEmailWorker("auth-emails", buildAuthEmail, connection, transport),
];

// Kubernetes sends SIGTERM when it stops a pod: finish the current jobs, then exit
const shutdown = async () => {
  // With Redis away, close() never returns. Stay inside stop_grace_period.
  setTimeout(() => {
    console.error("shutdown timed out, exiting anyway");
    process.exit(1);
  }, 20_000);
  await Promise.all(workers.map((worker) => worker.close()));
  await connection.quit();
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
