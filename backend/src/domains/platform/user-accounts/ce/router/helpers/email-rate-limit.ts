import { normalizeEmail } from "@app/lib/validator";
import { smtpRateLimit } from "@app/server/config/rateLimiter";

// The SMTP rate limit for a public route that mails the body's `email`: keyed on that address, normalized, or on the IP
// when the body names none.
export const emailKeyedSmtpRateLimit = () =>
  smtpRateLimit({
    keyGenerator: (req) => {
      const email = (req.body as { email?: string })?.email;
      return email ? normalizeEmail(email).substring(0, 100) : req.realIp;
    }
  });
