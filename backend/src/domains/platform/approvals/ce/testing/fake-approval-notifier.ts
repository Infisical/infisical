import { ApprovalNotificationEvent } from "../models/enums";
import { TApprovalApprover, TApprovalRequestView } from "../services/dependencies";
import { TApprovalNotificationService } from "../services/notifications/service";

export type TRecordedNotification = {
  event: ApprovalNotificationEvent;
  request: TApprovalRequestView;
  approvers: TApprovalApprover[];
  actorId?: string;
  comment?: string;
  bypassReason?: string;
  failureReason?: string;
};

// Records every notice. Set failWith to make delivery throw, which the real service never does.
export class FakeApprovalNotifier implements TApprovalNotificationService {
  notifications: TRecordedNotification[] = [];

  failWith: Error | null = null;

  notify: TApprovalNotificationService["notify"] = async ({ type: _type, ...notice }) => {
    if (this.failWith) throw this.failWith;
    this.notifications.push(notice);
  };

  eventsFor(requestId: string): ApprovalNotificationEvent[] {
    return this.notifications.filter((notice) => notice.request.id === requestId).map((notice) => notice.event);
  }
}
