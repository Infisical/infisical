import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import type { TDynamicSecretOAuthConnectionServiceFactory } from "@app/ee/services/dynamic-secret-oauth-connection/dynamic-secret-oauth-connection-service";
import { SnowflakeProvider } from "@app/ee/services/dynamic-secret/providers/snowflake";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { AwsElastiCacheDatabaseProvider } from "./aws-elasticache";
import { AwsIamProvider } from "./aws-iam";
import { AwsMemoryDbDatabaseProvider } from "./aws-memorydb";
import { AzureEntraIDProvider } from "./azure-entra-id";
import { AzureSqlDatabaseProvider } from "./azure-sql-database";
import { CassandraProvider } from "./cassandra";
import { ClickhouseProvider } from "./clickhouse";
import { CouchbaseProvider } from "./couchbase";
import { ElasticSearchProvider } from "./elastic-search";
import { GcpIamProvider } from "./gcp-iam";
import { GithubProvider } from "./github";
import { IbmApiConnectProvider } from "./ibm-api-connect";
import { KafkaProvider } from "./kafka";
import { KubernetesProvider } from "./kubernetes";
import { LdapProvider } from "./ldap";
import { MilvusProvider } from "./milvus";
import { DynamicSecretProviders, TDynamicProviderFns } from "./models";
import { MongoAtlasProvider } from "./mongo-atlas";
import { MongoDBProvider } from "./mongo-db";
import { NeonProvider } from "./neon";
import { OAuth2Provider } from "./oauth2";
import { OpenRouterProvider } from "./openrouter";
import { PlanetScaleProvider } from "./planetscale";
import { RabbitMqProvider } from "./rabbit-mq";
import { RedisDatabaseProvider } from "./redis";
import { SapAseProvider } from "./sap-ase";
import { SapHanaProvider } from "./sap-hana";
import { SqlDatabaseProvider } from "./sql-database";
import { SshProvider } from "./ssh";
import { TailscaleProvider } from "./tailscale";
import { TotpProvider } from "./totp";
import { VerticaProvider } from "./vertica";

type TBuildDynamicSecretProviderDTO = {
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  instanceConfigService: TInstanceConfigService;
  dynamicSecretOAuthConnectionService: Pick<
    TDynamicSecretOAuthConnectionServiceFactory,
    "issueAccessToken" | "hasConnections"
  >;
};

export const buildDynamicSecretProviders = ({
  gatewayConnectionService,
  gatewayRoutingService,
  projectDAL,
  instanceConfigService,
  dynamicSecretOAuthConnectionService
}: TBuildDynamicSecretProviderDTO): Record<DynamicSecretProviders, TDynamicProviderFns> => ({
  [DynamicSecretProviders.SqlDatabase]: SqlDatabaseProvider({ gatewayConnectionService, gatewayRoutingService }),
  [DynamicSecretProviders.Clickhouse]: ClickhouseProvider({ gatewayConnectionService, gatewayRoutingService }),
  [DynamicSecretProviders.Cassandra]: CassandraProvider(),
  [DynamicSecretProviders.AwsIam]: AwsIamProvider(),
  [DynamicSecretProviders.Redis]: RedisDatabaseProvider(),
  [DynamicSecretProviders.AwsElastiCache]: AwsElastiCacheDatabaseProvider(),
  [DynamicSecretProviders.AwsMemoryDb]: AwsMemoryDbDatabaseProvider(),
  [DynamicSecretProviders.MongoAtlas]: MongoAtlasProvider(),
  [DynamicSecretProviders.MongoDB]: MongoDBProvider(),
  [DynamicSecretProviders.ElasticSearch]: ElasticSearchProvider(),
  [DynamicSecretProviders.RabbitMq]: RabbitMqProvider(),
  [DynamicSecretProviders.AzureEntraID]: AzureEntraIDProvider(),
  [DynamicSecretProviders.AzureSqlDatabase]: AzureSqlDatabaseProvider({
    gatewayConnectionService,
    gatewayRoutingService
  }),
  [DynamicSecretProviders.Ldap]: LdapProvider(),
  [DynamicSecretProviders.SapHana]: SapHanaProvider(),
  [DynamicSecretProviders.Snowflake]: SnowflakeProvider(),
  [DynamicSecretProviders.Totp]: TotpProvider(),
  [DynamicSecretProviders.SapAse]: SapAseProvider(),
  [DynamicSecretProviders.Kubernetes]: KubernetesProvider({ gatewayConnectionService, gatewayRoutingService }),
  [DynamicSecretProviders.Vertica]: VerticaProvider({ gatewayConnectionService, gatewayRoutingService }),
  [DynamicSecretProviders.GcpIam]: GcpIamProvider({ projectDAL, instanceConfigService }),
  [DynamicSecretProviders.Github]: GithubProvider(),
  [DynamicSecretProviders.Couchbase]: CouchbaseProvider(),
  [DynamicSecretProviders.Milvus]: MilvusProvider({ gatewayConnectionService, gatewayRoutingService }),
  [DynamicSecretProviders.Ssh]: SshProvider(),
  [DynamicSecretProviders.IbmApiConnect]: IbmApiConnectProvider(),
  [DynamicSecretProviders.Tailscale]: TailscaleProvider(),
  [DynamicSecretProviders.OAuth2]: OAuth2Provider({ dynamicSecretOAuthConnectionService }),
  [DynamicSecretProviders.Kafka]: KafkaProvider(),
  [DynamicSecretProviders.OpenRouter]: OpenRouterProvider(),
  [DynamicSecretProviders.Neon]: NeonProvider(),
  [DynamicSecretProviders.PlanetScale]: PlanetScaleProvider()
});
