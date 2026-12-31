import { ProjectMembershipRole } from "@app/db/schemas";
import type { TSecretScanningNotificationJob } from "@app/domains/domains";
import { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { getConfig } from "@app/lib/config/env";
import { SmtpTemplates } from "@app/services/smtp/smtp-service";

import { secretScanningNotificationServiceFactory } from "./secret-scanning-notification-service";

vi.mock("@app/domains/domains", () => ({ SecretScanningScanStatus: { Completed: "completed", Failed: "failed" } }));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn() } }));
vi.mock("@app/lib/config/env", () => ({ getConfig: vi.fn() }));

const member = (userId: string, role: string) => ({
  userId,
  user: { email: `${userId}@example.com` },
  roles: [{ role }]
});

const build = ({ isSmtpConfigured = true }: { isSmtpConfigured?: boolean } = {}) => {
  vi.mocked(getConfig).mockReturnValue({
    isSmtpConfigured,
    SITE_URL: "https://app.infisical.test"
  } as unknown as ReturnType<typeof getConfig>);

  const createUserNotifications =
    vi.fn<(notifications: { userId: string; type: string; title: string; link?: string }[]) => Promise<void>>();
  const sendMail = vi.fn(async () => {});
  const service = secretScanningNotificationServiceFactory({
    projectDAL: { findById: async () => ({ id: "project-1", orgId: "org-1" }) },
    projectMembershipDAL: {
      findAllProjectMembers: async () => [
        member("admin", ProjectMembershipRole.Admin),
        member("committer", ProjectMembershipRole.Member),
        member("other", ProjectMembershipRole.Member)
      ]
    },
    inAppNotificationService: { createUserNotifications },
    smtpService: { sendMail }
  } as unknown as Parameters<typeof secretScanningNotificationServiceFactory>[0]);

  return { service, createUserNotifications, sendMail };
};

const dataSource = { id: "source-1", name: "my-source", type: "github", projectId: "project-1" };

const completedJob = {
  dataSource,
  resourceName: "org/repo",
  status: "completed",
  numberOfSecrets: 2,
  scanId: "scan-1",
  isDiffScan: true,
  authorName: "Committer",
  authorEmail: "committer@example.com"
} as TSecretScanningNotificationJob;

const failedJob = {
  dataSource,
  resourceName: "org/repo",
  status: "failed",
  errorMessage: "clone failed"
} as TSecretScanningNotificationJob;

describe("secretScanningNotificationService.processNotification", () => {
  test("should tell project admins and the commit author about leaked secrets, linking to the scan's findings", async () => {
    // Setup
    const { service, createUserNotifications, sendMail } = build();

    // Action
    await service.processNotification(completedJob);

    // Assert
    const type = NotificationType.SECRET_SCANNING_SECRETS_DETECTED;
    const link = "/organizations/org-1/projects/secret-scanning/project-1/findings?scanId=scan-1";
    expect(createUserNotifications.mock.calls[0][0]).toEqual([
      expect.objectContaining({ userId: "admin", type, title: "Incident Alert: Secret(s) Leaked", link }),
      expect.objectContaining({ userId: "committer", type, title: "Incident Alert: Secret(s) Leaked", link })
    ]);
    expect(sendMail).toHaveBeenCalledExactlyOnceWith({
      recipients: ["admin@example.com", "committer@example.com"],
      template: SmtpTemplates.SecretScanningV2SecretsDetected,
      subjectLine: "Incident Alert: Secret(s) Leaked",
      substitutions: expect.objectContaining({ numberOfSecrets: 2, url: `https://app.infisical.test${link}` }) as object
    });
  });

  test("should tell only project admins about a failed scan, linking to the data source", async () => {
    // Setup
    const { service, createUserNotifications, sendMail } = build();

    // Action
    await service.processNotification(failedJob);

    // Assert
    const link = "/organizations/org-1/projects/secret-scanning/project-1/data-sources/github/source-1";
    expect(createUserNotifications.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        userId: "admin",
        type: NotificationType.SECRET_SCANNING_SCAN_FAILED,
        title: "Secret Scanning Failed",
        link
      })
    ]);
    expect(sendMail).toHaveBeenCalledExactlyOnceWith({
      recipients: ["admin@example.com"],
      template: SmtpTemplates.SecretScanningV2ScanFailed,
      subjectLine: "Secret Scanning Failed",
      substitutions: expect.objectContaining({
        dataSourceName: "my-source",
        errorMessage: "clone failed",
        url: `https://app.infisical.test${link}`
      }) as object
    });
  });

  test("should send nothing when email isn't configured", async () => {
    // Setup
    const { service, createUserNotifications, sendMail } = build({ isSmtpConfigured: false });

    // Action
    await service.processNotification(completedJob);

    // Assert
    expect(createUserNotifications).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });

  test("should throw when the email can't be sent, so the job is retried", async () => {
    // Setup
    const { service, sendMail } = build();
    sendMail.mockRejectedValue(new Error("smtp down"));

    // Action
    const sent = service.processNotification(failedJob);

    // Assert
    await expect(sent).rejects.toThrow("smtp down");
  });
});
