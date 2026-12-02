import { EntityNotFoundError, ExternalSystemError } from "@app/domains/lib/errors";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";

import { TUserEngagementClient, TUserStore } from "../dependencies";

export type TUserEngagementService = {
  // Files the user's wish with the support desk.
  fileWish(input: { userId: string; orgId: string; text: string }): Promise<void>;
};

export class UserEngagementService implements TUserEngagementService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly organizationsService: TOrganizationsService,
    private readonly engagementClient: TUserEngagementClient
  ) {}

  async fileWish({ userId, orgId, text }: { userId: string; orgId: string; text: string }): Promise<void> {
    const [user, org] = await Promise.all([
      this.userStore.findById(userId),
      this.organizationsService.findOrganization(orgId)
    ]);
    if (!user) throw new EntityNotFoundError({ message: `User with ID '${userId}' not found` });
    if (!org) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });
    if (!this.engagementClient.isConfigured()) {
      throw new ExternalSystemError({ message: "Pylon is not configured." });
    }

    const requesterName = `${user.firstName} ${user.lastName} (${org.name})`;
    await this.engagementClient.fileWish({
      title: `New Wish From: ${requesterName}`,
      bodyHtml: text,
      requesterEmail: user.email ?? undefined,
      requesterName
    });
  }
}
