import { randomUUID } from "node:crypto";

import type { TDomainQueue } from "@app/domains/lib/jobs";
import type { QueueJobs, QueueName } from "@app/queue";

import { NotificationType } from "../../models/user-notification";

// Names are frozen: old pods share this queue during a rolling deploy. Cast instead of imported because the
// queue module is in an import cycle with crypto.
export const InAppNotificationsQueues = {
  delivery: "user-notification" as QueueName.UserNotification,
  deliveryJob: "user-notification-job" as QueueJobs.UserNotification
};

// Also the job payload, so old pods must keep being able to read and write it.
export type TCreateUserNotificationInput = {
  userId: string;
  // Set it whenever the link is org-scoped: without it the notification shows in every org the user opens, and
  // the link breaks in the wrong one.
  orgId?: string;
  type: NotificationType;
  title: string;
  body?: string;
  link?: string;
};

export class DeliveryQueue {
  constructor(private readonly queueService: Pick<TDomainQueue, "queue">) {}

  async enqueue(notifications: TCreateUserNotificationInput[]): Promise<void> {
    await this.queueService.queue(
      InAppNotificationsQueues.delivery,
      InAppNotificationsQueues.deliveryJob,
      { notifications },
      { jobId: randomUUID() }
    );
  }
}
