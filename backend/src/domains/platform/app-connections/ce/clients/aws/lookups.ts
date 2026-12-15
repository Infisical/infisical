import { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";

import { AppConnectionProvider, AWSRegion } from "../../models/app-connection-enums";
import { TAwsConnection } from "../../models/providers/aws/aws-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { AwsClient } from "./client";

export type TListAwsConnectionKmsKeys = {
  connectionId: string;
  region: AWSRegion;
  destination: SecretSync.AWSParameterStore | SecretSync.AWSSecretsManager;
};

export type TListAwsConnectionIamUsers = {
  connectionId: string;
};

export type TListAwsConnectionLoadBalancers = {
  connectionId: string;
  region: AWSRegion;
};

export type TListAwsConnectionListeners = {
  connectionId: string;
  region: AWSRegion;
  loadBalancerArn: string;
};

/** What the AWS connection routes look up, as the actor. */
export class AwsLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly instanceConfigService: TInstanceConfigService
  ) {}

  async listKmsKeys({ connectionId, region, destination }: TListAwsConnectionKmsKeys, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAwsConnection>(AppConnectionProvider.AWS, connectionId, actor);

    const kmsKeys = await new AwsClient(appConnection, this.instanceConfigService).listKmsKeys({ region, destination });

    return kmsKeys;
  }

  async listIamUsers({ connectionId }: TListAwsConnectionIamUsers, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAwsConnection>(AppConnectionProvider.AWS, connectionId, actor);

    const iamUsers = await new AwsClient(appConnection, this.instanceConfigService).listIamUsers();

    return iamUsers;
  }

  async listLoadBalancers({ connectionId, region }: TListAwsConnectionLoadBalancers, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAwsConnection>(AppConnectionProvider.AWS, connectionId, actor);

    const loadBalancers = await new AwsClient(appConnection, this.instanceConfigService).listLoadBalancers({ region });

    return loadBalancers;
  }

  async listListeners({ connectionId, region, loadBalancerArn }: TListAwsConnectionListeners, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAwsConnection>(AppConnectionProvider.AWS, connectionId, actor);

    const listeners = await new AwsClient(appConnection, this.instanceConfigService).listListeners({
      region,
      loadBalancerArn
    });

    return listeners;
  }
}
