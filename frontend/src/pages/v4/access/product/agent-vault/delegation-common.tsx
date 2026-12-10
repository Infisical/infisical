import { HoverCard, HoverCardContent, HoverCardTrigger } from "@infisical/cipher/ui/hover-card";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline } from "@infisical/cipher/ui/layout";
import { Link } from "@tanstack/react-router";

import { AgentVaultMemberType } from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultDelegationDetail,
  TAgentVaultMissingAccess
} from "@app/hooks/api/agentVault/types";
import { ProjectType } from "@app/hooks/api/projects/types";

import { orgHref } from "../../../links";
import { projectBase } from "../../../shell/navigation";
import { useGo } from "../../navigation";
import { useProjectScope } from "../../project/scope";
import { Muted } from "../../ui";

import styles from "./delegation.module.css";

export const DELEGATION_DOCS_URL =
  "https://infisical.com/docs/documentation/platform/agent-vault/sessions-on-behalf-of-users";

export const ALL_MEMBERS = "all-members";

export type DelegationSubject = {
  key: string;
  type: AgentVaultMemberType.User | AgentVaultMemberType.Group | typeof ALL_MEMBERS;
  id: string;
  name: string;
  subtitle: string;
  addedAt: string;
} & TAgentVaultMissingAccess;

const missingAccessOf = ({
  missingAccessBundles,
  missingServices,
  missingSkills
}: TAgentVaultMissingAccess): TAgentVaultMissingAccess => ({
  missingAccessBundles,
  missingServices,
  missingSkills
});

export const hasMissingAccess = (access: TAgentVaultMissingAccess) =>
  access.missingAccessBundles.length > 0 ||
  access.missingServices.length > 0 ||
  access.missingSkills.length > 0;

export const delegationSubjects = (
  delegation: TAgentVaultDelegationDetail | null | undefined
): DelegationSubject[] => [
  ...(delegation?.groups ?? []).map((group) => ({
    key: `group:${group.id}`,
    type: AgentVaultMemberType.Group as const,
    id: group.id,
    name: group.name,
    subtitle: "Group",
    addedAt: group.addedAt,
    ...missingAccessOf(group)
  })),
  ...(delegation?.users ?? []).map((user) => {
    const name = [user.firstName, user.lastName].filter(Boolean).join(" ");
    return {
      key: `user:${user.id}`,
      type: AgentVaultMemberType.User as const,
      id: user.id,
      name: name || user.username || user.email || "Unknown",
      subtitle: user.email || user.username,
      addedAt: user.addedAt,
      ...missingAccessOf(user)
    };
  })
];

export const subjectOnBehalfOf = (subject: Pick<DelegationSubject, "type" | "name">) =>
  subject.type === AgentVaultMemberType.Group
    ? `members of "${subject.name}"`
    : `"${subject.name}"`;

export const SubjectName = ({ name, subtitle }: { name: string; subtitle: string }) => (
  <Inline gap={8}>
    <span title={name}>{name}</span>
    <Muted>{subtitle}</Muted>
  </Inline>
);

const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

// An admin can leave access out of a delegation on purpose, so this informs rather than warns.
export const MissingAccessHint = ({
  access,
  machineIdentityName,
  onBehalfOf
}: {
  access: TAgentVaultMissingAccess;
  machineIdentityName: string;
  onBehalfOf: string;
}) => {
  const go = useGo();
  const { orgId, projectId } = useProjectScope();
  const {
    missingAccessBundles: bundles,
    missingServices: services,
    missingSkills: skills
  } = access;
  if (!hasMissingAccess(access)) return null;

  const kinds = [
    { count: bundles.length, noun: "bundle", icon: "package" as const },
    { count: services.length, noun: "service", icon: "proxy" as const },
    { count: skills.length, noun: "skill", icon: "book" as const }
  ].filter((kind) => kind.count > 0);

  return (
    <HoverCard openDelay={150} closeDelay={100}>
      <HoverCardTrigger asChild>
        <button type="button" className={styles.hint}>
          <Icon name={kinds[0].icon} size="var(--cipher-size-icon-caption)" />
          {`${kinds.map((kind) => countOf(kind.count, kind.noun)).join(", ")} excluded`}
        </button>
      </HoverCardTrigger>
      <HoverCardContent align="end">
        <div className={styles.hintBody}>
          <Muted>{`Sessions on behalf of ${onBehalfOf} can't use these, because "${machineIdentityName}" isn't granted them.`}</Muted>
          <ul className={styles.bundleList}>
            {bundles.map((bundle) => (
              <li key={bundle.id}>
                <Link
                  {...go.link(
                    `${orgHref(orgId, projectBase(ProjectType.AgentVault, projectId))}/access-bundles/${bundle.id}`
                  )}
                  className={styles.bundleLink}
                >
                  {bundle.name}
                </Link>
              </li>
            ))}
            {services.map((service) => (
              <li key={service.id}>{`${service.name} (service)`}</li>
            ))}
            {skills.map((skill) => (
              <li key={skill.id}>{`${skill.name} (skill)`}</li>
            ))}
          </ul>
          <Muted>
            {`To include one, grant it to "${machineIdentityName}" from its access settings.${
              services.length || skills.length
                ? " Grant a service or skill on its own, not through an access bundle."
                : ""
            }`}
          </Muted>
        </div>
      </HoverCardContent>
    </HoverCard>
  );
};
