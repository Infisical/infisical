import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";

// The id self-hosted events carry. Undefined on Infisical Cloud, and while the instance config can't be read.
export class InstanceIdResolver {
  private instanceId: Promise<string | undefined> | undefined;

  constructor(
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly isInfisicalCloud: boolean
  ) {}

  async resolve(): Promise<string | undefined> {
    if (this.isInfisicalCloud) return undefined;
    this.instanceId ??= this.instanceConfigService
      .getSettings()
      .then(({ instanceId }) => instanceId)
      .catch(() => {
        this.instanceId = undefined;
        return undefined;
      });
    return this.instanceId;
  }
}
