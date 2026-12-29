import { once } from 'node:events';
import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

type TicketNotification = {
  type: 'ticket.created' | 'comment.created';
  ticketId: string;
  ticketKey: string; // e.g. WEB-12
  ticketTitle: string;
  recipientEmail: string;
  recipientName: string;
  priority?: string;
  storyPoints?: number | null;
  dueDate?: string | null; // YYYY-MM-DD
  commentBody?: string;
};

export type InviteNotification = {
  type: 'project.invite';
  recipientEmail: string;
  projectName: string;
  boardUrl: string;
};

export type NotificationJob = TicketNotification | InviteNotification;

// Requests wait for enqueue(), so this is the most a Redis outage can add to one
const REDIS_LIMIT_MS = 1000;

@Injectable()
export class NotificationsService implements OnApplicationShutdown {
  private readonly logger = new Logger(NotificationsService.name);
  private readonly connection = new Redis(process.env.REDIS_URL!, {
    // Fail when Redis is away instead of holding commands until it's back
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
  });
  private readonly queue = new Queue<NotificationJob>('notifications', {
    connection: this.connection,
  });

  // Best effort: the record is already saved, so a Redis hiccup must not turn it into a 500.
  // false means the job isn't known to have reached the queue.
  // jobId names the event behind the email, so adding it twice queues it once.
  async enqueue(job: NotificationJob, jobId: string): Promise<boolean> {
    const signal = AbortSignal.timeout(REDIS_LIMIT_MS);
    try {
      // Without this, add() on a connection that was never ready would wait for
      // Redis, then send an email we had already reported as failed.
      if (this.connection.status !== 'ready') {
        await once(this.connection, 'ready', { signal });
      }
      const added = this.queue.add(job.type, job, {
        jobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 }, // retry after 1s, 2s, ...
        removeOnComplete: 100,
        removeOnFail: 500,
      });
      await orAbort(added, signal);
      return true;
    } catch (err) {
      this.logger.error(
        `Could not enqueue ${job.type}: ${(err as Error).message}`,
      );
      return false;
    }
  }

  // Runs after the HTTP server has closed, so requests in progress can still enqueue
  async onApplicationShutdown() {
    const signal = AbortSignal.timeout(REDIS_LIMIT_MS);
    try {
      await orAbort(this.queue.close(), signal);
      await orAbort(this.connection.quit(), signal);
    } catch {
      this.connection.disconnect(); // Redis is away, so there's nothing to flush
    }
  }
}

// Stops waiting when the signal aborts. The work itself isn't cancelled.
function orAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('Redis did not answer in time'));
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}
