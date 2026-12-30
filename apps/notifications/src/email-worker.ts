import { UnrecoverableError, Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import type { Transporter } from "nodemailer";

type Email = { subject: string; text: string };

const SENT = "sent";

// For a type this build doesn't know, which means the worker is older than the
// service that queued the job. Retries end within seconds, too soon for a deploy
// to help, so fail at once. Takes the type only: job data can hold one-time links.
export function unknownEmailType(type: string) {
  return new UnrecoverableError(`unknown email type "${type}"`);
}

export function startEmailWorker<T extends { recipientEmail: string }>(
  queue: string,
  buildEmail: (data: T) => Email,
  connection: Redis,
  transport: Transporter,
) {
  const worker = new Worker<T>(
    queue,
    async (job: Job<T>) => {
      // BullMQ delivers at least once. If an earlier run sent the email but
      // couldn't report back, don't send it again.
      if (job.progress === SENT) return;

      const { subject, text } = buildEmail(job.data as T);
      await transport.sendMail({
        // A crash between sending and recording it still repeats the email.
        // The same Message-ID lets mail servers recognise the copy.
        messageId: `<${queue}-${job.id}-${job.timestamp}@trackbit.local>`,
        from: process.env.MAIL_FROM ?? "tickets@trackbit.local",
        to: job.data.recipientEmail,
        subject,
        text,
      });

      // The email is out, so failing here must not trigger a retry
      await job
        .updateProgress(SENT)
        .catch((err: Error) =>
          console.error(`${queue}: could not record job ${job.id} as sent: ${err.message}`),
        );
    },
    { connection, concurrency: 5 },
  );

  // Never log job.data: auth emails carry one-time links
  worker.on("completed", (job) =>
    console.log(`${queue}: sent ${job.name} (job ${job.id})`),
  );
  worker.on("failed", (job, err) =>
    console.error(`${queue}: ${job?.name} (job ${job?.id}) failed: ${err.message}`),
  );
  console.log(`notifications worker listening on queue "${queue}"`);
  return worker;
}
