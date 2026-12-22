import { crypto } from "@app/lib/crypto";

import { GitHubManifestState, TGitHubManifestStateRecord } from "../../models/github-manifest-state";
import { TGitHubManifestStateSigner } from "../../services/dependencies";

export class GitHubManifestStateSigner implements TGitHubManifestStateSigner {
  constructor(private readonly authSecret: string) {}

  sign(state: GitHubManifestState): string {
    return crypto.jwt().sign(state.toJSON(), this.authSecret, { expiresIn: GitHubManifestState.TTL_SECONDS });
  }

  verify(token: string): GitHubManifestState {
    let claims: Partial<TGitHubManifestStateRecord> & { exp?: number };
    try {
      claims = crypto.jwt().verify(token, this.authSecret) as typeof claims;
    } catch {
      throw GitHubManifestState.invalidError();
    }
    return GitHubManifestState.fromClaims(claims);
  }
}
