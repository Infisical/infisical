import type { TSmtpService } from "@app/services/smtp/smtp-service";

// Type-only: the SMTP service renders React templates, which a domain never loads. domains.ts passes the runtime one in.
export type TDomainMailer = Pick<TSmtpService, "sendMail" | "verify">;
