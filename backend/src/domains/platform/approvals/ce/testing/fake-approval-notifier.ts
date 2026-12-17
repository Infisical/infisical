import { ApprovalNotificationEvent } from "../models/enums";
import { TApprovalApprover, TApprovalNotifier, TApprovalRequestView } from "../services/dependencies";

export type TRecordedNotification = {
  event: ApprovalNotificationEvent;
  request: TApprovalRequestView;
  approvers: TApprovalApprover[];
  actorId?: string;
  comment?: string;
  bypassReason?: string;
  failureReason?: string;
};

// Records every notice. Set failWith to make delivery throw, which the real notifier never does.
export class FakeApprovalNotifier implements TApprovalNotifier {
  notifications: TRecordedNotification[] = [];

  failWith: Error | null = null;

  notify: TApprovalNotifier["notify"] = async ({ type: _type, ...notice }) => {
    if (this.failWith) throw this.failWith;
    this.notifications.push(notice);
  };

  eventsFor(requestId: string): ApprovalNotificationEvent[] {
    return this.notifications.filter((notice) => notice.request.id === requestId).map((notice) => notice.event);
  }
}
