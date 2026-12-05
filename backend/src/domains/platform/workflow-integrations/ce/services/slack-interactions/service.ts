import crypto from "node:crypto";

import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { logger } from "@app/lib/logger";

// Slack's own replay window for signed requests.
const SLACK_SIGNATURE_MAX_AGE_SECONDS = 5 * 60;

// What Slack accepts back from a modal submission to show errors beside its fields.
export type TSlackInteractionResponse = { response_action: "errors"; errors: Record<string, string> };

// The product that answers Slack's button clicks and modal submissions. The domain has verified the request came from
// Slack before calling it; the body is Slack's form body as sent.
export type TSlackInteractionHandler = {
  // Runs before the acknowledgement: its answer is Slack's response body, and the interaction ends there.
  immediateResponse(formBody: string): TSlackInteractionResponse | null;
  // Runs after the acknowledgement, because Slack drops an interaction it hasn't heard back about within 3 seconds.
  handle(formBody: string): Promise<void>;
};

export type TSlackInteractionService = {
  // Once, at boot. Interactions that arrive before a handler is registered are acknowledged and dropped.
  registerHandler(handler: TSlackInteractionHandler): void;
  isSignatureValid(input: { rawBody: string; timestamp?: string; signature?: string }): Promise<boolean>;
  // Returns what to answer Slack with now; the handler's follow-up runs in the background.
  acknowledge(formBody: string): TSlackInteractionResponse | "";
};

export class SlackInteractionService implements TSlackInteractionService {
  private handler: TSlackInteractionHandler | null = null;

  constructor(
    private readonly instanceConfigService: Pick<TInstanceConfigService, "getSlackCredentials">,
    private readonly now: () => Date
  ) {}

  registerHandler(handler: TSlackInteractionHandler): void {
    if (this.handler) throw new Error("A Slack interaction handler is already registered");
    this.handler = handler;
  }

  async isSignatureValid({
    rawBody,
    timestamp,
    signature
  }: {
    rawBody: string;
    timestamp?: string;
    signature?: string;
  }): Promise<boolean> {
    const { signingSecret } = await this.instanceConfigService.getSlackCredentials();
    if (!signingSecret || !timestamp || !signature) return false;

    const sentAt = Number(timestamp);
    if (!Number.isInteger(sentAt) || Math.abs(this.now().getTime() / 1000 - sentAt) > SLACK_SIGNATURE_MAX_AGE_SECONDS) {
      return false;
    }

    const expected = Buffer.from(
      `v0=${crypto.createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`
    );
    const received = Buffer.from(signature);
    return expected.length === received.length && crypto.timingSafeEqual(expected, received);
  }

  acknowledge(formBody: string): TSlackInteractionResponse | "" {
    const { handler } = this;
    if (!handler) return "";

    const immediate = handler.immediateResponse(formBody);
    if (immediate) return immediate;

    void handler.handle(formBody).catch((err: unknown) => {
      logger.error(err, "Failed to handle a Slack interaction");
    });
    return "";
  }
}
