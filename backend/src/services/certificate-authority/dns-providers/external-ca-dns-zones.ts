import { Knex } from "knex";
import { z } from "zod";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";

import { ACME_DNS_PROVIDER_APP_CONNECTION_MAP } from "../acme/acme-certificate-authority-fns";
import { DNS_TXT_RECORD_PROVIDERS, TDnsZoneLookupDeps } from "./dns-txt-records";
import { ExternalCaDnsZoneSchema, ExternalCaStoredDnsZoneSchema } from "./external-ca-dns-zones-schemas";

export type TExternalCaDnsZoneInput = z.infer<typeof ExternalCaDnsZoneSchema>;

export type TExternalCaDnsZone = z.infer<typeof ExternalCaStoredDnsZoneSchema>;

const WILDCARD_PREFIX = "*.";

export const isNameUnder = (name: string, zoneName: string) => name === zoneName || name.endsWith(`.${zoneName}`);

export const stripWildcard = (name: string) =>
  name.startsWith(WILDCARD_PREFIX) ? name.slice(WILDCARD_PREFIX.length) : name;

type TExternalCaDnsZoneFnsDeps = {
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findExistingIdsForKeyShare">;
  dnsZoneLookupDeps: TDnsZoneLookupDeps;
};

export const externalCaDnsZoneFns = ({
  appConnectionService,
  appConnectionDAL,
  dnsZoneLookupDeps
}: TExternalCaDnsZoneFnsDeps) => {
  const resolveDnsZones = async ({
    dnsZones,
    projectId,
    actor
  }: {
    dnsZones: TExternalCaDnsZoneInput[] | undefined;
    projectId: string;
    actor: TActorContext;
  }) => {
    if (!dnsZones) return undefined;

    const resolvedZones: TExternalCaDnsZone[] = await Promise.all(
      dnsZones.map(async (zone) => {
        const connection = await appConnectionService.validateAppConnectionUsageById(
          ACME_DNS_PROVIDER_APP_CONNECTION_MAP[zone.provider],
          { connectionId: zone.appConnectionId, projectId },
          actor
        );

        let dnsZone: { id: string; name: string } | undefined;
        try {
          dnsZone = await DNS_TXT_RECORD_PROVIDERS[zone.provider].getZone(
            connection,
            zone.hostedZoneId,
            dnsZoneLookupDeps
          );
        } catch (error) {
          throw new BadRequestError({
            message: `App connection with ID '${zone.appConnectionId}' couldn't use DNS zone '${zone.hostedZoneId}': ${(error as Error)?.message ?? "Unknown error"}`
          });
        }
        if (!dnsZone) {
          throw new BadRequestError({
            message: `DNS zone '${zone.hostedZoneId}' wasn't found through App connection with ID '${zone.appConnectionId}'. Check the zone ID and that the connection can see the zone.`
          });
        }

        return {
          provider: zone.provider,
          appConnectionId: connection.id,
          hostedZoneId: dnsZone.id,
          zoneName: dnsZone.name
        };
      })
    );

    const duplicateZone = resolvedZones.find(
      ({ zoneName }, index) => resolvedZones.findIndex((zone) => zone.zoneName === zoneName) !== index
    );
    if (duplicateZone) {
      throw new BadRequestError({
        message: `DNS zone '${duplicateZone.zoneName}' is linked more than once. Link each zone once.`
      });
    }

    return resolvedZones;
  };

  const lockDnsZoneConnections = async (dnsZones: TExternalCaDnsZone[] | undefined, tx: Knex) => {
    if (!dnsZones?.length) return;
    const appConnectionIds = [...new Set(dnsZones.map(({ appConnectionId }) => appConnectionId))].sort();
    const lockedConnectionIds = await appConnectionDAL.findExistingIdsForKeyShare(appConnectionIds, tx);
    const deletedAppConnectionId = appConnectionIds.find((id) => !lockedConnectionIds.includes(id));
    if (deletedAppConnectionId) {
      throw new NotFoundError({
        message: `App connection with ID '${deletedAppConnectionId}' was deleted while the certificate authority was being saved. Link the DNS zone with an existing connection.`
      });
    }
  };

  const assertCanUseStoredDnsZoneConnections = async (
    dnsZones: TExternalCaDnsZone[],
    projectId: string,
    actor: TActorContext
  ) => {
    const connectionsToCheck = new Map(
      dnsZones.map(({ appConnectionId, provider }) => [appConnectionId, ACME_DNS_PROVIDER_APP_CONNECTION_MAP[provider]])
    );
    await Promise.all(
      [...connectionsToCheck].map(([appConnectionId, app]) =>
        appConnectionService.validateAppConnectionUsageById(app, { connectionId: appConnectionId, projectId }, actor)
      )
    );
  };

  return { resolveDnsZones, lockDnsZoneConnections, assertCanUseStoredDnsZoneConnections };
};
