import { IResourceAlertProvider } from "../alert-types";
import { auditLogStreamAlertProviderFactory } from "./audit-log-stream-alert-provider";
import { certManagerAlertProviderFactory } from "./cert-manager-alert-provider";
import { certManagerApplicationAlertProviderFactory } from "./cert-manager-application-alert-provider";
import { certManagerCaAlertProviderFactory } from "./cert-manager-ca-alert-provider";
import { certManagerSignerAlertProviderFactory } from "./cert-manager-signer-alert-provider";
import { gatewayAlertProviderFactory } from "./gateway-alert-provider";
import { honeyTokenAlertProviderFactory } from "./honey-token-alert-provider";
import { identityCredentialAlertProviderFactory } from "./identity-credential-alert-provider";
import { pamFolderAlertProviderFactory } from "./pam-folder-alert-provider";
import { secretReminderAlertProviderFactory } from "./secret-reminder-alert-provider";
import { secretRotationAlertProviderFactory } from "./secret-rotation-alert-provider";
import { secretScanningAlertProviderFactory } from "./secret-scanning-alert-provider";
import { secretSyncAlertProviderFactory } from "./secret-sync-alert-provider";

// Construction reads no dependency, so empty deps are enough to inspect the provider's declared fields.
const build = (factory: (deps: never) => IResourceAlertProvider<never>) => factory({} as never);

describe("alert providers, description", () => {
  test.each([
    ["cert-manager", certManagerAlertProviderFactory],
    ["cert-manager.application", certManagerApplicationAlertProviderFactory],
    ["cert-manager.signer", certManagerSignerAlertProviderFactory],
    ["cert-manager.certificate-authority", certManagerCaAlertProviderFactory]
  ])("the %s provider sends the alert's description", (resourceType, factory) => {
    const provider = build(factory as never);
    expect(provider.resourceType).toBe(resourceType);
    expect(provider.sendsAlertDescription).toBe(true);
  });

  // These products' alert forms saved descriptions that were never sent, so sending them would be a surprise.
  test.each([
    ["audit-log.stream", auditLogStreamAlertProviderFactory],
    ["networking.gateway", gatewayAlertProviderFactory],
    ["secret.honey-token", honeyTokenAlertProviderFactory],
    ["identity.authentication", identityCredentialAlertProviderFactory],
    ["pam.folder", pamFolderAlertProviderFactory],
    ["secret.reminder", secretReminderAlertProviderFactory],
    ["secret.rotation", secretRotationAlertProviderFactory],
    ["secret-scanning.data-source", secretScanningAlertProviderFactory],
    ["secret.sync", secretSyncAlertProviderFactory]
  ])("the %s provider never sends the alert's description", (resourceType, factory) => {
    const provider = build(factory as never);
    expect(provider.resourceType).toBe(resourceType);
    expect(provider.sendsAlertDescription).toBeFalsy();
  });
});
