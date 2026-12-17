import RE2 from "re2";
import { z } from "zod";

import { WebhookAuthType } from "../../../models/enums";

const WEBHOOK_MAX_HEADERS = 20;

export const WEBHOOK_MAX_HEADERS_LENGTH = 4096;

const WEBHOOK_AUTH_FIELDS_BY_TYPE: Record<WebhookAuthType, string[]> = {
  [WebhookAuthType.Bearer]: ["authCredentials"],
  [WebhookAuthType.Basic]: ["basicUsername", "basicPassword"],
  [WebhookAuthType.Header]: ["authHeaderName", "authHeaderValue"]
};

const WEBHOOK_AUTH_FIELDS = Object.values(WEBHOOK_AUTH_FIELDS_BY_TYPE).flat();

export const WEBHOOK_AUTH_SECRET_FIELD_BY_TYPE: Record<WebhookAuthType, string> = {
  [WebhookAuthType.Bearer]: "authCredentials",
  [WebhookAuthType.Basic]: "basicPassword",
  [WebhookAuthType.Header]: "authHeaderValue"
};

const WEBHOOK_RESERVED_HEADERS = [
  "content-type",
  "x-infisical-signature",
  "content-length",
  "transfer-encoding",
  "connection",
  "host"
];

const httpHeaderNameRegex = new RE2("^[A-Za-z0-9!#$%&'*+.^_`|~-]+$");
export const httpHeaderValueRegex = new RE2("^[\\t\\x20-\\x7e\\x80-\\xff]*$");

export const UNSENDABLE_CHARACTER_MESSAGE =
  "has a character that can't be sent in an HTTP header, such as an emoji, a control character, or an invisible space. Re-enter the value";

const headerNameSchema = (reserved: string[]) =>
  z
    .string()
    .trim()
    .min(1, "Header names cannot be empty")
    .max(128, "Header names cannot be longer than 128 characters")
    .refine(
      (key) => httpHeaderNameRegex.test(key),
      "Header names can only contain letters, digits, and -_.!#$%&'*+^`|~"
    )
    .refine(
      (key) => !reserved.includes(key.toLowerCase()),
      (key) => ({
        message:
          key.toLowerCase() === "authorization"
            ? "Use Authentication to set the 'Authorization' header"
            : `Header '${key}' is set by Infisical and cannot be overridden`
      })
    );

const headerValueSchema = (label: string) =>
  z
    .string()
    .max(4096, `${label} cannot be longer than 4096 characters`)
    .refine((value) => httpHeaderValueRegex.test(value), `${label} ${UNSENDABLE_CHARACTER_MESSAGE}`);

const WebhookChannelHeaderSchema = z
  .object({
    key: headerNameSchema([...WEBHOOK_RESERVED_HEADERS, "authorization"]),
    value: z
      .string()
      .min(1, "Header values cannot be empty")
      .max(4096, "Header values cannot be longer than 4096 characters")
  })
  .refine(
    (header) => httpHeaderValueRegex.test(header.value),
    (header) => ({ message: `The value for header '${header.key}' ${UNSENDABLE_CHARACTER_MESSAGE}`, path: ["value"] })
  );

// Whether http:// is accepted, and whether the refusal names the variable that allows it, depend on the instance.
export const buildWebhookChannelConfigSchema = ({ allowHttp, isCloud }: { allowHttp: boolean; isCloud: boolean }) =>
  z
    .object({
      url: z
        .string()
        .max(2048)
        .url()
        .superRefine((url, ctx) => {
          if (url.startsWith("https://")) return;
          if (allowHttp && url.startsWith("http://")) return;
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Webhook URL must use HTTPS.${isCloud ? "" : " If you are self-hosting, you can allow HTTP webhook URLs by setting the 'ALERT_WEBHOOK_ALLOW_HTTP' environment variable to 'true' on your instance."}`
          });
        }),
      signingSecret: z.string().max(256).optional().nullable(),
      authType: z.nativeEnum(WebhookAuthType).optional(),
      authCredentials: headerValueSchema("The token").optional(),
      basicUsername: z
        .string()
        .max(256, "The username cannot be longer than 256 characters")
        .refine((username) => !username.includes(":"), "The username cannot contain ':'")
        .optional(),
      basicPassword: z.string().max(256, "The password cannot be longer than 256 characters").optional(),
      authHeaderName: headerNameSchema(WEBHOOK_RESERVED_HEADERS).optional(),
      authHeaderValue: headerValueSchema("The API key").optional(),
      headers: z
        .array(WebhookChannelHeaderSchema)
        .max(WEBHOOK_MAX_HEADERS, `A webhook channel can have at most ${WEBHOOK_MAX_HEADERS} headers`)
        .optional()
        .refine(
          (headers) => {
            const names = (headers ?? []).map((header) => header.key.toLowerCase());
            return new Set(names).size === names.length;
          },
          { message: "Header names must be unique" }
        )
    })
    .superRefine((config, ctx) => {
      const require = (field: keyof typeof config, message: string) => {
        if (!config[field]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
      };

      let authLength = 0;
      switch (config.authType) {
        case WebhookAuthType.Bearer:
          require("authCredentials", "Enter a token for bearer authentication");
          authLength = config.authCredentials?.length ?? 0;
          break;
        case WebhookAuthType.Basic:
          require("basicUsername", "Enter a username for basic authentication");
          require("basicPassword", "Enter a password for basic authentication");
          authLength = (config.basicUsername?.length ?? 0) + (config.basicPassword?.length ?? 0);
          break;
        case WebhookAuthType.Header: {
          require("authHeaderName", "Enter a header name for API key authentication");
          require("authHeaderValue", "Enter an API key for API key authentication");
          authLength = (config.authHeaderName?.length ?? 0) + (config.authHeaderValue?.length ?? 0);
          const authHeaderName = config.authHeaderName?.toLowerCase();
          if (authHeaderName && config.headers?.some((header) => header.key.toLowerCase() === authHeaderName)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["headers"],
              message: `Header '${config.authHeaderName}' is already set by Authentication`
            });
          }
          break;
        }
        default:
          break;
      }

      const headersLength = (config.headers ?? []).reduce(
        (total, header) => total + header.key.length + header.value.length,
        0
      );
      if (authLength + headersLength > WEBHOOK_MAX_HEADERS_LENGTH) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["headers"],
          message: `Authentication and custom headers can add up to at most ${WEBHOOK_MAX_HEADERS_LENGTH} characters`
        });
      }
    })
    .transform((config) => {
      const kept = new Set(config.authType ? WEBHOOK_AUTH_FIELDS_BY_TYPE[config.authType] : []);
      return Object.fromEntries(
        Object.entries(config).filter(([field]) => kept.has(field) || !WEBHOOK_AUTH_FIELDS.includes(field))
      ) as typeof config;
    });

export type TWebhookChannelConfig = z.infer<ReturnType<typeof buildWebhookChannelConfigSchema>>;
