import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { chunkArray } from "@app/lib/fn";

import {
  assignUnindexedFindings,
  mergeFindings,
  TFindingMerge,
  TFindingState,
  TMergeableFinding
} from "../models/finding-merge";
import { TReopenedFinding } from "../models/scan-match";

const CHUNK_SIZE = 1000;

const MERGEABLE_COLUMNS = [
  "id",
  "resourceId",
  "scanId",
  "rule",
  "status",
  "triagedAt",
  "triagedByUserId",
  "triageComment",
  "resolvedAt",
  "lastDetectedAt",
  "createdAt"
] as const;

type TUnindexedMergeResult = {
  findingByBlindIndex: ReadonlyMap<string, TFindingState>;
  mergedIntoById: ReadonlyMap<string, string>;
  reopenedFindings: TReopenedFinding[];
};

const lockMergeable = async (trx: Knex, findingIds: string[]): Promise<Map<string, TMergeableFinding>> => {
  const findingById = new Map<string, TMergeableFinding>();
  for (const chunk of chunkArray([...new Set(findingIds)].sort(), CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    const findings = (await trx(TableName.SecretScanningFinding)
      .whereIn("id", chunk)
      .orderBy("id")
      .forUpdate()
      .select(...MERGEABLE_COLUMNS)) as TMergeableFinding[];
    findings.forEach((finding) => findingById.set(finding.id, finding));
  }
  return findingById;
};

const findResourceNames = async (trx: Knex, resourceIds: string[]): Promise<Map<string, string>> => {
  const nameById = new Map<string, string>();
  for (const chunk of chunkArray(resourceIds, CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    const resources = await trx(TableName.SecretScanningResource).whereIn("id", chunk).select("id", "name");
    resources.forEach(({ id, name }) => nameById.set(id, name));
  }
  return nameById;
};

const selectWithEarlierLocations = async (trx: Knex, findingIds: string[], scanId: string): Promise<Set<string>> => {
  const ids = new Set<string>();
  for (const chunk of chunkArray(findingIds, CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    const rows = (await trx(TableName.SecretScanningFindingLocation)
      .whereIn("findingId", chunk)
      .whereNot("scanId", scanId)
      .distinct("findingId")) as { findingId: string }[];
    rows.forEach(({ findingId }) => ids.add(findingId));
  }
  return ids;
};

const moveLocations = async (trx: Knex, mergedIntoById: ReadonlyMap<string, string>): Promise<void> => {
  for (const chunk of chunkArray([...mergedIntoById.keys()], CHUNK_SIZE)) {
    // A pull request check saved finding ids, so a merged-away finding's id lives on as the id of its oldest location,
    // which listByIdsOrLocationIdsForUpdate resolves.
    // eslint-disable-next-line no-await-in-loop
    await trx.raw(
      `UPDATE ?? AS l SET id = o."findingId"
       FROM (
         SELECT DISTINCT ON (x."findingId") x.id, x."findingId"
         FROM ?? AS x
         WHERE x."findingId" = ANY(?::uuid[])
           AND NOT EXISTS (SELECT 1 FROM ?? AS t WHERE t.id = x."findingId")
         ORDER BY x."findingId", x."createdAt", x.id
       ) AS o
       WHERE l.id = o.id`,
      [
        TableName.SecretScanningFindingLocation,
        TableName.SecretScanningFindingLocation,
        chunk,
        TableName.SecretScanningFindingLocation
      ]
    );

    // eslint-disable-next-line no-await-in-loop
    await trx.raw(
      `UPDATE ?? AS l SET "findingId" = v.winner
       FROM unnest(?::uuid[], ?::uuid[]) AS v(loser, winner)
       WHERE l."findingId" = v.loser`,
      [TableName.SecretScanningFindingLocation, chunk, chunk.map((id) => mergedIntoById.get(id)!)]
    );
  }
};

const saveMerges = async (trx: Knex, merges: TFindingMerge[]): Promise<void> => {
  for (const chunk of chunkArray(merges, CHUNK_SIZE)) {
    const members = chunk.flatMap(({ id, memberIds }) => memberIds.map((memberId) => ({ id, memberId })));
    // The timestamps are copied in SQL, since a JS Date would drop their microseconds.
    // eslint-disable-next-line no-await-in-loop
    await trx.raw(
      `UPDATE ?? AS w
       SET status = m.status,
         "resolvedAt" = CASE WHEN m.status = v.status THEN v."resolvedAt" END,
         "triagedAt" = v."triagedAt",
         "triagedByUserId" = v."triagedByUserId",
         "triageComment" = m."triageComment",
         "createdAt" = d."createdAt",
         "lastDetectedAt" = d."lastDetectedAt"
       FROM unnest(?::uuid[], ?::uuid[], ?::text[], ?::text[]) AS m(id, "verdictId", status, "triageComment")
       JOIN ?? AS v ON v.id = m."verdictId"
       JOIN (
         SELECT g.id, min(f."createdAt") AS "createdAt", max(f."lastDetectedAt") AS "lastDetectedAt"
         FROM unnest(?::uuid[], ?::uuid[]) AS g(id, "memberId")
         JOIN ?? AS f ON f.id = g."memberId"
         GROUP BY g.id
       ) AS d ON d.id = m.id
       WHERE w.id = m.id`,
      [
        TableName.SecretScanningFinding,
        chunk.map(({ id }) => id),
        chunk.map(({ verdictId }) => verdictId),
        chunk.map(({ status }) => status),
        chunk.map(({ triageComment }) => triageComment) as string[],
        TableName.SecretScanningFinding,
        members.map(({ id }) => id),
        members.map(({ memberId }) => memberId),
        TableName.SecretScanningFinding
      ]
    );
  }
};

export const mergeUnindexedFindings = async (
  trx: Knex,
  {
    scanId,
    blindIndexByFindingId,
    findingByBlindIndex
  }: {
    scanId: string;
    blindIndexByFindingId: ReadonlyMap<string, string>;
    findingByBlindIndex: ReadonlyMap<string, TFindingState>;
  }
): Promise<TUnindexedMergeResult> => {
  // Every finding the scan goes on to lock is locked here, in one id order, so the scan never takes a lower id after a
  // higher one.
  const findingById = await lockMergeable(trx, [
    ...blindIndexByFindingId.keys(),
    ...[...findingByBlindIndex.values()].map(({ id }) => id)
  ]);

  const assignment = assignUnindexedFindings({ blindIndexByFindingId, findingByBlindIndex, findingById });
  const { losersByWinnerId, mergedIntoById } = assignment;

  for (const chunk of chunkArray(assignment.indexed, CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    await trx.raw(
      `UPDATE ?? AS f SET "secretFindingBlindIndex" = v."blindIndex"
       FROM unnest(?::uuid[], ?::text[]) AS v(id, "blindIndex")
       WHERE f.id = v.id`,
      [TableName.SecretScanningFinding, chunk.map(({ id }) => id), chunk.map(({ blindIndex }) => blindIndex)]
    );
  }

  if (!mergedIntoById.size) {
    return { findingByBlindIndex: assignment.findingByBlindIndex, mergedIntoById, reopenedFindings: [] };
  }

  const resourceNameById = await findResourceNames(trx, [
    ...new Set([...findingById.values()].map(({ resourceId }) => resourceId))
  ]);
  const winnersOfThisScan = [...losersByWinnerId.keys()].filter((id) => findingById.get(id)!.scanId === scanId);
  const idsWithEarlierLocations = await selectWithEarlierLocations(trx, winnersOfThisScan, scanId);

  const results = [...losersByWinnerId].map(([winnerId, losers]) =>
    mergeFindings({
      winner: findingById.get(winnerId)!,
      losers,
      scanId,
      hasEarlierLocations: idsWithEarlierLocations.has(winnerId),
      resourceNameById
    })
  );
  const merges = results.map(({ merge }) => merge);

  await moveLocations(trx, mergedIntoById);
  await saveMerges(trx, merges);
  for (const chunk of chunkArray([...mergedIntoById.keys()], CHUNK_SIZE)) {
    // eslint-disable-next-line no-await-in-loop
    await trx(TableName.SecretScanningFinding).whereIn("id", chunk).delete();
  }

  const mergedStatusById = new Map(merges.map(({ id, status }) => [id, status]));
  return {
    findingByBlindIndex: new Map(
      [...assignment.findingByBlindIndex].map(([blindIndex, { id, status }]) => [
        blindIndex,
        { id, status: mergedStatusById.get(id) ?? status }
      ])
    ),
    mergedIntoById,
    reopenedFindings: results.flatMap(({ reopened }) => reopened ?? [])
  };
};
