import { Knex } from "knex";

import { BadRequestError } from "@app/lib/errors";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { TPkiApplicationProfileDALFactory } from "@app/services/pki-application/pki-application-profile-dal";

import { TApprovalPolicyDALFactory } from "../approval-policy-dal";
import { TApprovalResource } from "../approval-policy-types";

export type TCertificateProfileConditionsDep = {
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "find">;
  pkiApplicationProfileDAL: Pick<TPkiApplicationProfileDALFactory, "find">;
};

// Callers name profiles, but a profile can be renamed, so a saved policy covers the profiles by ID. The names stay
// stored, and follow a rename, for instances of the previous version: they match on them during an upgrade or after a
// rollback.
type TStoredProfileCondition = {
  profileNames: string[];
  // Missing on a policy an instance of the previous version saved after the migration ran.
  profileIds?: string[];
  // Names the migration found no profile for. The policy covers a profile that takes one of them.
  unmatchedProfileNames?: string[];
};

const getCoverage = ({ profileNames, profileIds, unmatchedProfileNames }: TStoredProfileCondition) =>
  profileIds ? { ids: profileIds, names: unmatchedProfileNames ?? [] } : { ids: [], names: profileNames };

export const policyCoversProfile = (
  policy: { conditions: { conditions: TStoredProfileCondition[] } },
  { profileId, profileName }: { profileId: string; profileName: string }
) =>
  policy.conditions.conditions.some((condition) => {
    const { ids, names } = getCoverage(condition);
    return ids.includes(profileId) || names.includes(profileName);
  });

const conditionsOf = (policy: { conditions?: unknown }) =>
  (policy.conditions as { conditions: TStoredProfileCondition[] }).conditions;

const getCurrentNames = async (
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "find">,
  conditions: TStoredProfileCondition[],
  tx?: Knex
) => {
  const ids = [...new Set(conditions.flatMap((condition) => getCoverage(condition).ids))];
  const profiles = ids.length ? await certificateProfileDAL.find({ $in: { id: ids } }, { tx }) : [];
  const nameById = new Map(profiles.map(({ id, slug }) => [id, slug]));
  return (condition: TStoredProfileCondition) => {
    const coverage = getCoverage(condition);
    return [...new Set([...coverage.ids.flatMap((id) => nameById.get(id) ?? []), ...coverage.names])];
  };
};

// Runs in the transaction that renamed the profile, after the rename. A policy that covered it by name would stop
// covering it, so it stores the ID from here on.
export const updatePoliciesForRenamedProfile = async (
  {
    approvalPolicyDAL,
    certificateProfileDAL,
    pkiApplicationProfileDAL
  }: TCertificateProfileConditionsDep & {
    approvalPolicyDAL: Pick<TApprovalPolicyDALFactory, "findCertificatePoliciesForUpdate" | "updateById">;
  },
  { projectId, profileId, previousName }: { projectId: string; profileId: string; previousName: string },
  tx: Knex
) => {
  const renamed = { profileId, profileName: previousName };
  const policies = (await approvalPolicyDAL.findCertificatePoliciesForUpdate(projectId, tx))
    .map((policy) => ({ id: policy.id, applicationId: policy.scopeId, conditions: conditionsOf(policy) }))
    .filter(({ conditions }) => policyCoversProfile({ conditions: { conditions } }, renamed));
  if (policies.length === 0) return;

  const attachedTo = new Set(
    (await pkiApplicationProfileDAL.find({ profileId }, { tx })).map(({ applicationId }) => applicationId)
  );
  const updated = policies.map(({ id, applicationId, conditions }) => {
    // A profile the Application doesn't have may only share the name the policy is waiting for, so the policy keeps it.
    const keepsName = Boolean(applicationId && !attachedTo.has(applicationId));
    return {
      id,
      conditions: conditions.map((condition) => {
        if (!policyCoversProfile({ conditions: { conditions: [condition] } }, renamed)) return condition;
        const { ids, names } = getCoverage(condition);
        return {
          ...condition,
          profileIds: [...new Set([...ids, profileId])],
          unmatchedProfileNames: keepsName ? names : names.filter((name) => name !== previousName)
        };
      })
    };
  });

  const currentNamesOf = await getCurrentNames(
    certificateProfileDAL,
    updated.flatMap(({ conditions }) => conditions),
    tx
  );
  for (const { id, conditions } of updated) {
    // The previous version can't return a policy with a condition that names no profile.
    const stored = conditions
      .map((condition) => ({ ...condition, profileNames: currentNamesOf(condition) }))
      .filter(({ profileNames }) => profileNames.length > 0);
    // eslint-disable-next-line no-await-in-loop
    await approvalPolicyDAL.updateById(id, { conditions: { version: 1, conditions: stored } }, tx);
  }
};

export const certificateProfileConditionsFactory = ({
  certificateProfileDAL,
  pkiApplicationProfileDAL
}: TCertificateProfileConditionsDep): Required<Pick<TApprovalResource, "resolveConditions" | "presentConditions">> & {
  resolveMatchInputs: <I extends { profileName: string }>(
    projectId: string,
    inputs: I
  ) => Promise<(I & { profileId: string }) | null>;
} => ({
  // A profile the policy already covers can be saved again after it's detached from the Application: its certificates
  // are still there, and dropping it would end their approval.
  resolveConditions: async ({ projectId, scopeId, conditions, stored, tx }) => {
    const requested = conditions as TStoredProfileCondition[];
    if (requested.length === 0 || requested.some(({ profileNames }) => profileNames.length === 0)) {
      throw new BadRequestError({
        message: "Select at least one certificate profile. A policy without one never applies to any certificate."
      });
    }

    const names = [...new Set(requested.flatMap(({ profileNames }) => profileNames))];
    const profiles = await certificateProfileDAL.find({ projectId, $in: { slug: names } }, { tx });
    const attachedIds = scopeId
      ? new Set((await pkiApplicationProfileDAL.find({ applicationId: scopeId }, { tx })).map((row) => row.profileId))
      : null;
    const storedPolicy = { conditions: { conditions: (stored ?? []) as TStoredProfileCondition[] } };
    const idByName = new Map(
      profiles
        .filter(
          ({ id, slug }) =>
            !attachedIds ||
            attachedIds.has(id) ||
            policyCoversProfile(storedPolicy, { profileId: id, profileName: slug })
        )
        .map(({ id, slug }) => [slug, id])
    );

    const unknown = names.filter((name) => !idByName.has(name));
    if (unknown.length > 0) {
      const one = unknown.length === 1;
      const problem = scopeId
        ? `${one ? "isn't" : "aren't"} attached to this Application. Attach ${one ? "it" : "them"} to the Application first`
        : `${one ? "doesn't" : "don't"} exist. Check the ${one ? "name" : "names"}`;
      throw new BadRequestError({
        message: `Certificate ${one ? "profile" : "profiles"} ${unknown.map((name) => `'${name}'`).join(", ")} ${problem}, or remove ${one ? "it" : "them"} from the policy.`
      });
    }

    return requested.map(({ profileNames }) => ({
      profileNames,
      profileIds: profileNames.map((name) => idByName.get(name)!)
    }));
  },

  // A condition whose profiles were all deleted covers nothing, and sending it back in an update would be refused.
  presentConditions: async (policies, tx) => {
    const currentNamesOf = await getCurrentNames(certificateProfileDAL, policies.flatMap(conditionsOf), tx);
    return policies.map((policy) =>
      conditionsOf(policy)
        .map((condition) => ({ profileNames: currentNamesOf(condition) }))
        .filter(({ profileNames }) => profileNames.length > 0)
    );
  },

  resolveMatchInputs: async (projectId, inputs) => {
    const [profile] = await certificateProfileDAL.find({ projectId, slug: inputs.profileName });
    return profile ? { ...inputs, profileId: profile.id } : null;
  }
});
