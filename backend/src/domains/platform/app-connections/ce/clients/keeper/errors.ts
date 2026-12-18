import { TKeeperCommandResponse } from "../../models/providers/keeper/keeper-connection-types";

export class KeeperCommandError extends Error {
  statusCode?: number;

  constructor({ message, statusCode }: { message: string; statusCode?: number }) {
    super(message);
    this.name = "KeeperCommandError";
    this.statusCode = statusCode;
  }
}

export const keeperErrorReason = (body: unknown) => {
  if (!body || typeof body !== "object") return undefined;

  const { error, message } = body as TKeeperCommandResponse;
  if (typeof error === "string" && error.trim()) return error.trim();
  if (typeof message === "string" && message.trim()) return message.trim();

  return undefined;
};

export const redactSensitiveValues = (text: string, sensitiveValues: string[]) =>
  sensitiveValues.filter(Boolean).reduce((redacted, value) => redacted.split(value).join("[REDACTED]"), text);
