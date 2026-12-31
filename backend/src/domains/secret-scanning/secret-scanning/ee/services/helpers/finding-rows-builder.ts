import { RuleViolationError } from "@app/domains/lib/errors";
import { KmsDataKey, type TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";

import type { TFindingLocationRow, TScanMatch } from "../../models/scan-match";

export type TToFindingRows = (matches: TScanMatch[]) => Promise<TFindingLocationRow[]>;

export type TFindingRowsBuilder = {
  // Gets the org's data key once, so call it once per scan rather than once per match.
  forProject(projectId: string): Promise<TToFindingRows>;
};

// The rows hold their value's blind index under the org's key, the same one a secret in the org has for that value, so
// a finding can be matched against the org's secrets without decrypting them.
export class FindingRowsBuilder implements TFindingRowsBuilder {
  constructor(
    private readonly projectsService: Pick<TProjectsService, "findProject">,
    private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">
  ) {}

  async forProject(projectId: string): Promise<TToFindingRows> {
    const project = await this.projectsService.findProject(projectId);
    if (!project) throw new RuleViolationError({ message: "The project this data source belongs to was deleted." });

    const orgCipher = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: project.orgId
    });

    // A rule that matches only a file's path reports no value, so its matches get no blind index rather than all
    // sharing the one of an empty value, which would group them into one finding.
    return (matches) =>
      Promise.all(
        matches.map(async ({ secretValue, ...match }) => ({
          ...match,
          secretFindingBlindIndex: secretValue
            ? await orgCipher.generateSecretBlindIndex(Buffer.from(secretValue))
            : null
        }))
      );
  }
}
