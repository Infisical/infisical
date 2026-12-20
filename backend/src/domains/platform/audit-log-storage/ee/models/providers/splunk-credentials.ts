import { z } from "zod";

// Credentials stored before the port existed have none, and resolve to this.
export const SPLUNK_DEFAULT_HEC_PORT = 8088;

export const SplunkCredentialsSchema = z.object({
  hostname: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .superRefine((val, ctx) => {
      if (val.includes("://")) {
        ctx.addIssue({
          code: "custom",
          message: "Hostname should not include protocol"
        });
        return;
      }

      try {
        const url = new URL(`https://${val}`);
        if (url.hostname !== val) {
          ctx.addIssue({
            code: "custom",
            message: "Must be a valid hostname without port or path"
          });
        }
      } catch {
        ctx.addIssue({ code: "custom", message: "Invalid hostname" });
      }
    }),
  port: z.number().int().min(1).max(65535).optional(),
  token: z.string().uuid().trim().min(1)
});

export type TSplunkCredentials = z.infer<typeof SplunkCredentialsSchema>;
