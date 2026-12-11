import { ExternalSystemError } from "../errors";
import { SmtpTemplates } from "./index";
import { sendMailOrThrow } from "./send-mail";
import { FakeMailer } from "./testing/fake-mailer";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const mail = {
  template: SmtpTemplates.SetupPassword,
  subjectLine: "Subject",
  recipients: ["ada@example.com"],
  substitutions: {}
};

describe("sendMailOrThrow", () => {
  test("should send the mail", async () => {
    // Setup
    const mailer = new FakeMailer();

    // Action
    await sendMailOrThrow(mailer, mail, { isCloud: false });

    // Assert
    expect(mailer.sent).toEqual([mail]);
  });

  test("should point a self-hosted admin at the SMTP settings when the send fails", async () => {
    // Setup
    const mailer = new FakeMailer();
    mailer.failWith = new Error("connect ECONNREFUSED");

    // Action
    const result = sendMailOrThrow(mailer, mail, { isCloud: false });

    // Assert
    await expect(result).rejects.toBeInstanceOf(ExternalSystemError);
    await expect(result).rejects.toMatchObject({
      name: "SmtpError",
      message:
        "Failed to send email. This is likely due to a misconfigured SMTP server. Please check your SMTP settings and try again."
    });
  });

  test("should hide the SMTP details from a cloud user", async () => {
    // Setup
    const mailer = new FakeMailer();
    mailer.failWith = new Error("connect ECONNREFUSED");

    // Action
    const result = sendMailOrThrow(mailer, mail, { isCloud: true });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "SmtpError",
      message: "We could not send you an email. Please try again later."
    });
  });
});
