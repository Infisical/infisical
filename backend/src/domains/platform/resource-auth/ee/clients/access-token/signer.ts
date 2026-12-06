import { crypto } from "@app/lib/crypto";

import { TAccessTokenSigner } from "../../services/dependencies";

export class AccessTokenSigner implements TAccessTokenSigner {
  constructor(private readonly authSecret: string) {}

  sign(payload: Record<string, unknown>): string {
    return crypto.jwt().sign(payload, this.authSecret);
  }
}
