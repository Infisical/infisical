import { TCaptchaClient } from "../services/dependencies";

// Accepts the tokens in `accepted`. Set `failWith` to make the provider unreachable.
export class FakeCaptchaClient implements TCaptchaClient {
  readonly accepted = new Set<string>();

  readonly verified: string[] = [];

  failWith: Error | null = null;

  async verify(token: string): Promise<boolean> {
    this.verified.push(token);
    if (this.failWith) throw this.failWith;
    return this.accepted.has(token);
  }
}
