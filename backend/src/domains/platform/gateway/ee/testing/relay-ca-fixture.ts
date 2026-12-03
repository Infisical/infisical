import { randomBytes } from "node:crypto";

import { TInstanceRelayCaKeys } from "../models/instance-relay-ca";
import { TOrgRelayCaKeys } from "../models/org-relay-ca";

const INSTANCE_RELAY_CA_COLUMNS = [
  "encryptedRootRelayPkiCaPrivateKey",
  "encryptedRootRelayPkiCaCertificate",
  "encryptedInstanceRelayPkiCaPrivateKey",
  "encryptedInstanceRelayPkiCaCertificate",
  "encryptedInstanceRelayPkiCaCertificateChain",
  "encryptedInstanceRelayPkiClientCaPrivateKey",
  "encryptedInstanceRelayPkiClientCaCertificate",
  "encryptedInstanceRelayPkiClientCaCertificateChain",
  "encryptedInstanceRelayPkiServerCaPrivateKey",
  "encryptedInstanceRelayPkiServerCaCertificate",
  "encryptedInstanceRelayPkiServerCaCertificateChain",
  "encryptedOrgRelayPkiCaPrivateKey",
  "encryptedOrgRelayPkiCaCertificate",
  "encryptedOrgRelayPkiCaCertificateChain",
  "encryptedInstanceRelaySshClientCaPrivateKey",
  "encryptedInstanceRelaySshClientCaPublicKey",
  "encryptedInstanceRelaySshServerCaPrivateKey",
  "encryptedInstanceRelaySshServerCaPublicKey"
] as const satisfies readonly (keyof TInstanceRelayCaKeys)[];

const ORG_RELAY_CA_COLUMNS = [
  "encryptedRelayPkiClientCaPrivateKey",
  "encryptedRelayPkiClientCaCertificate",
  "encryptedRelayPkiClientCaCertificateChain",
  "encryptedRelayPkiServerCaPrivateKey",
  "encryptedRelayPkiServerCaCertificate",
  "encryptedRelayPkiServerCaCertificateChain",
  "encryptedRelaySshClientCaPrivateKey",
  "encryptedRelaySshClientCaPublicKey",
  "encryptedRelaySshServerCaPrivateKey",
  "encryptedRelaySshServerCaPublicKey"
] as const satisfies readonly (keyof TOrgRelayCaKeys)[];

// A distinct random value per column, so a store that swaps two columns fails the round trip.
export const instanceRelayCaKeys = (): TInstanceRelayCaKeys =>
  Object.fromEntries(INSTANCE_RELAY_CA_COLUMNS.map((column) => [column, randomBytes(16)])) as TInstanceRelayCaKeys;

export const orgRelayCaKeys = (): TOrgRelayCaKeys =>
  Object.fromEntries(ORG_RELAY_CA_COLUMNS.map((column) => [column, randomBytes(16)])) as TOrgRelayCaKeys;
