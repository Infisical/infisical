import { request } from "@app/lib/config/request";

import type { TLoopsClient, TLoopsSignUp } from "../../services/dependencies";

export class LoopsClient implements TLoopsClient {
  constructor(private readonly apiKey: string) {}

  async sendSignUp({ email, firstName, lastName }: TLoopsSignUp): Promise<void> {
    await request.post(
      "https://app.loops.so/api/v1/events/send",
      { eventName: "Sign Up", email, firstName, lastName },
      { headers: { Accept: "application/json", Authorization: `Bearer ${this.apiKey}` } }
    );
  }
}
