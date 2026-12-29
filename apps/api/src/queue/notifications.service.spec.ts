import { once } from 'node:events';
import {
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from 'node:net';
import { Logger } from '@nestjs/common';
import {
  NotificationsService,
  type NotificationJob,
} from './notifications.service.js';

const job: NotificationJob = {
  type: 'project.invite',
  recipientEmail: 'sam@company.com',
  projectName: 'Web app',
  boardUrl: 'http://localhost:3000/projects/1',
};

describe('enqueue while Redis is away', () => {
  let server: Server;
  let sockets: Socket[];

  beforeEach(async () => {
    Logger.overrideLogger(false);
    sockets = [];
    // Accepts connections and never answers, like a frozen Redis
    server = createServer((socket) => {
      socket.on('error', () => {});
      sockets.push(socket);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    process.env.REDIS_URL = `redis://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  async function stopServer() {
    if (!server.listening) return;
    sockets.forEach((socket) => socket.destroy());
    server.close();
    await once(server, 'close');
  }

  afterEach(stopServer);

  async function expectQuickFailure() {
    const service = new NotificationsService();
    try {
      const started = Date.now();
      expect(await service.enqueue(job, 'project.invite-1')).toBe(false);
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      const closing = Date.now();
      await service.onApplicationShutdown();
      expect(Date.now() - closing).toBeLessThan(1500);
    }
  }

  it('gives up quickly when Redis refuses connections', async () => {
    await stopServer();
    await expectQuickFailure();
  });

  it('gives up quickly when Redis accepts connections but never answers', async () => {
    await expectQuickFailure();
  });
});
