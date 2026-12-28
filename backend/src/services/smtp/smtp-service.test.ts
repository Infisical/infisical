import { beforeEach, describe, expect, test, vi } from "vitest";

import { smtpServiceFactory } from "./smtp-service";
import { SmtpTemplates } from "./smtp-templates";

const { transportSendMail } = vi.hoisted(() => ({
  transportSendMail: vi.fn<(mail: { to: string }) => Promise<{ rejected: string[] }>>()
}));

vi.mock("nodemailer", () => ({
  createTransport: () => ({ sendMail: transportSendMail, verify: vi.fn(), set: vi.fn() })
}));

vi.mock("@react-email/components", () => ({ render: async () => "<p>alert</p>" }));

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ isCloud: false, SITE_URL: "http://localhost:8080" })
}));

const mail = {
  template: SmtpTemplates.AlertNotification,
  subjectLine: "Certificate expiring",
  recipients: ["john.smith@example.com", "jane.doe@example.com"],
  substitutions: {}
};

beforeEach(() => {
  transportSendMail.mockReset();
});

describe("smtpServiceFactory sendMail", () => {
  test("returns the addresses the mail server refused", async () => {
    transportSendMail.mockResolvedValue({ rejected: ["jane.doe@example.com"] });

    const result = await smtpServiceFactory({ host: "smtp.example.com", from: "alerts@example.com" }).sendMail(mail);

    expect(result).toEqual({ rejected: ["jane.doe@example.com"] });
    expect(transportSendMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "john.smith@example.com, jane.doe@example.com" })
    );
  });

  test("returns no refused addresses when SMTP is not configured", async () => {
    const result = await smtpServiceFactory({ from: "alerts@example.com" }).sendMail(mail);

    expect(result).toEqual({ rejected: [] });
    expect(transportSendMail).not.toHaveBeenCalled();
  });
});
