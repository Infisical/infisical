import { Knex } from "knex";

import { TableName } from "../schemas";

const CERTIFICATE_POLICY_TYPES = ["cert-request", "cert-revocation", "cert-deletion"];

// Policies stored only the names of the profiles they cover. Names no profile has are kept apart, so a policy waiting
// for a profile with that name still applies once there is one.
export async function up(knex: Knex): Promise<void> {
  await knex.raw(
    `UPDATE :policies: AS policy
     SET conditions = jsonb_set(policy.conditions, '{conditions}', (
       SELECT jsonb_agg(
         CASE WHEN condition.value -> 'profileIds' IS NOT NULL THEN condition.value
         ELSE condition.value || (
           SELECT jsonb_build_object(
             'profileIds', COALESCE(jsonb_agg(profile.id ORDER BY named.position) FILTER (WHERE profile.id IS NOT NULL), '[]'),
             'unmatchedProfileNames', COALESCE(jsonb_agg(named.name ORDER BY named.position) FILTER (WHERE profile.id IS NULL), '[]')
           )
           FROM jsonb_array_elements_text(condition.value -> 'profileNames') WITH ORDINALITY AS named(name, position)
           LEFT JOIN :profiles: AS profile ON profile.slug = named.name AND profile."projectId" = policy."projectId"
         ) END
         ORDER BY condition.position
       )
       FROM jsonb_array_elements(policy.conditions -> 'conditions') WITH ORDINALITY AS condition(value, position)
     ))
     WHERE policy.type = ANY(:types)
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(policy.conditions -> 'conditions') AS condition(value)
         WHERE condition.value -> 'profileIds' IS NULL
       )`,
    {
      policies: TableName.ApprovalPolicies,
      profiles: TableName.PkiCertificateProfile,
      types: CERTIFICATE_POLICY_TYPES
    }
  );
}

// The previous version matches on the names, so they're read again from the IDs. A condition whose profiles are all gone
// keeps the names it had, since that version refuses to return one without any.
export async function down(knex: Knex): Promise<void> {
  await knex.raw(
    `UPDATE :policies: AS policy
     SET conditions = jsonb_set(policy.conditions, '{conditions}', (
       SELECT jsonb_agg(
         CASE WHEN condition.value -> 'profileIds' IS NULL THEN condition.value
         ELSE jsonb_build_object('profileNames', COALESCE((
           SELECT jsonb_agg(covered.name)
           FROM (
             SELECT profile.slug AS name
             FROM jsonb_array_elements_text(condition.value -> 'profileIds') AS stored(id)
             JOIN :profiles: AS profile ON profile.id = stored.id::uuid
             UNION
             SELECT unmatched.name
             FROM jsonb_array_elements_text(COALESCE(condition.value -> 'unmatchedProfileNames', '[]')) AS unmatched(name)
           ) AS covered
         ), condition.value -> 'profileNames')) END
         ORDER BY condition.position
       )
       FROM jsonb_array_elements(policy.conditions -> 'conditions') WITH ORDINALITY AS condition(value, position)
     ))
     WHERE policy.type = ANY(:types)
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(policy.conditions -> 'conditions') AS condition(value)
         WHERE condition.value -> 'profileIds' IS NOT NULL
       )`,
    {
      policies: TableName.ApprovalPolicies,
      profiles: TableName.PkiCertificateProfile,
      types: CERTIFICATE_POLICY_TYPES
    }
  );
}
