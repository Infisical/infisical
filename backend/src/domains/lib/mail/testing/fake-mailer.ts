import type { TSmtpSendMail } from "@app/services/smtp/smtp-service";

import type { TDomainMailer } from "../mail";

// Records every mail instead of sending it. Set `failWith` to make the next sends fail like an SMTP error.
export class FakeMailer implements TDomainMailer {
  sent: TSmtpSendMail[] = [];

  failWith: Error | null = null;

  isConnected = true;

  rejectedAddresses: string[] = [];

  verify = async () => this.isConnected;

  sendMail = async (mail: TSmtpSendMail) => {
    if (this.failWith) throw this.failWith;
    this.sent.push(mail);
    return { rejected: this.rejectedAddresses };
  };
}
