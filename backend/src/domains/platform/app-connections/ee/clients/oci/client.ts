import * as common from "oci-common";
import * as identity from "oci-identity";
import * as keymanagement from "oci-keymanagement";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "../../../ce/models/app-connection-enums";
import { OCIConnectionMethod } from "../../models/providers/oci/oci-connection-enums";
import { TOCIConnectionConfig } from "../../models/providers/oci/oci-connection-types";

export const ociConnectionOption = () => {
  return {
    name: "OCI" as const,
    app: AppConnectionProvider.OCI as const,
    methods: Object.values(OCIConnectionMethod) as [OCIConnectionMethod.AccessKey]
  };
};

/** Calls the OCI Identity and Key Management APIs with one connection's API key. */
export class OciClient {
  constructor(private readonly connection: Pick<TOCIConnectionConfig, "credentials">) {}

  async authProvider() {
    const {
      credentials: { fingerprint, privateKey, region, tenancyOcid, userOcid }
    } = this.connection;

    const provider = new common.SimpleAuthenticationDetailsProvider(
      tenancyOcid,
      userOcid,
      fingerprint,
      privateKey,
      null,
      common.Region.fromRegionId(region)
    );

    return provider;
  }

  async validateCredentials() {
    const provider = await this.authProvider();

    try {
      const identityClient = new identity.IdentityClient({
        authenticationDetailsProvider: provider
      });

      // Get user details - a lightweight call that validates all credentials
      await identityClient.getUser({ userId: this.connection.credentials.userOcid });
    } catch (error: unknown) {
      if (error instanceof Error) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }

    return this.connection.credentials;
  }

  async listCompartments() {
    const provider = await this.authProvider();

    const identityClient = new identity.IdentityClient({ authenticationDetailsProvider: provider });
    const keyManagementClient = new keymanagement.KmsVaultClient({
      authenticationDetailsProvider: provider
    });

    const rootCompartment = await identityClient
      .getTenancy({
        tenancyId: this.connection.credentials.tenancyOcid
      })
      .then((response) => ({
        ...response.tenancy,
        id: this.connection.credentials.tenancyOcid,
        name: response.tenancy.name ? `${response.tenancy.name} (root)` : "root"
      }));

    const compartments = await identityClient.listCompartments({
      compartmentId: this.connection.credentials.tenancyOcid,
      compartmentIdInSubtree: true,
      accessLevel: identity.requests.ListCompartmentsRequest.AccessLevel.Any,
      lifecycleState: identity.models.Compartment.LifecycleState.Active
    });

    const allCompartments = [rootCompartment, ...compartments.items];
    const filteredCompartments = [];

    for await (const compartment of allCompartments) {
      try {
        // Check if user can list vaults in this compartment
        await keyManagementClient.listVaults({
          compartmentId: compartment.id,
          limit: 1
        });

        filteredCompartments.push(compartment);
      } catch (error) {
        // Do nothing
      }
    }

    return filteredCompartments;
  }

  async listVaults(compartmentOcid: string) {
    const provider = await this.authProvider();

    const keyManagementClient = new keymanagement.KmsVaultClient({
      authenticationDetailsProvider: provider
    });

    const vaults = await keyManagementClient.listVaults({
      compartmentId: compartmentOcid
    });

    return vaults.items.filter((v) => v.lifecycleState === keymanagement.models.Vault.LifecycleState.Active);
  }

  async listVaultKeys(compartmentOcid: string, vaultOcid: string) {
    const provider = await this.authProvider();

    const kmsVaultClient = new keymanagement.KmsVaultClient({
      authenticationDetailsProvider: provider
    });

    const vault = await kmsVaultClient.getVault({
      vaultId: vaultOcid
    });

    const keyManagementClient = new keymanagement.KmsManagementClient({
      authenticationDetailsProvider: provider
    });

    keyManagementClient.endpoint = vault.vault.managementEndpoint;

    const keys = await keyManagementClient.listKeys({
      compartmentId: compartmentOcid
    });

    return keys.items.filter((v) => v.lifecycleState === keymanagement.models.KeySummary.LifecycleState.Enabled);
  }
}
