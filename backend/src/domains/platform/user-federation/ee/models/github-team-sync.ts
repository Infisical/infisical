import { RuleViolationError } from "@app/domains/lib/errors";

// How many members a refusal or a skipped-members note names before it summarizes the rest.
const REPORT_LIMIT = 10;

// A GitHub link: the GitHub account id an Infisical user signed in with. Only a verified one matches.
export type TGithubAccountLink = { externalId: string; userId: string; isEmailVerified?: boolean | null };

// One membership change a GitHub team sync made, as its audit log names it.
export type TGithubTeamMembershipChange = {
  action: "add" | "remove";
  groupId: string;
  groupName: string;
  userId: string;
  username: string;
};

export class GithubTeamSync {
  private constructor() {}

  // The teams keyed by the Infisical group they map to: the team name in lowercase. Two teams with the same lowercase
  // name would sync into one group, so they are refused before anything changes.
  static mapTeamsByName<T extends { name: string }>(teams: T[]) {
    const teamsByName = new Map<string, T>();

    teams.forEach((team) => {
      const normalizedName = team.name.toLowerCase();
      const existingTeam = teamsByName.get(normalizedName);
      if (existingTeam) {
        throw new RuleViolationError({
          message: `GitHub teams '${existingTeam.name}' and '${team.name}' both map to the Infisical group '${normalizedName}'. Rename one of the GitHub teams, then run the sync again. No group changes were applied.`
        });
      }
      teamsByName.set(normalizedName, team);
    });

    return teamsByName;
  }

  // Matches a GitHub team member to an active member of the org by the GitHub account id of a verified link, never by
  // login, which a GitHub user can rename to anything.
  static buildMemberMatcher(links: TGithubAccountLink[], activeUserIds: Set<string>) {
    const userIdByGithubId = new Map(
      links.flatMap((link) =>
        link.isEmailVerified === true && activeUserIds.has(link.userId)
          ? ([[link.externalId, link.userId]] as const)
          : []
      )
    );

    return (member: { databaseId: number | null }) =>
      member.databaseId === null ? undefined : userIdByGithubId.get(String(member.databaseId));
  }

  // A group member without a verified GitHub link can't be matched to a team member, so the sync would remove them.
  // Refuses instead, naming them.
  static assertGroupMembersLinked({
    currentUserIds,
    linkedUserIds,
    activeUsers,
    noChangesApplied = false
  }: {
    currentUserIds: Set<string>;
    linkedUserIds: Set<string>;
    activeUsers: { id: string; email?: string | null }[];
    noChangesApplied?: boolean;
  }) {
    const unlinkedUserIds = [...currentUserIds].filter((userId) => !linkedUserIds.has(userId));
    if (!unlinkedUserIds.length) return;

    const emailsByUserId = new Map(activeUsers.map((user) => [user.id, user.email]));
    const listedMembers = unlinkedUserIds.slice(0, REPORT_LIMIT).map((userId) => emailsByUserId.get(userId) ?? userId);
    const remainingCount = unlinkedUserIds.length - listedMembers.length;
    const remainingMessage = remainingCount > 0 ? ` and ${remainingCount} more` : "";
    const completionMessage = noChangesApplied ? " No changes were applied." : "";

    throw new RuleViolationError({
      message: `GitHub team sync cannot safely reconcile ${unlinkedUserIds.length} existing group member${unlinkedUserIds.length === 1 ? "" : "s"} without a verified GitHub sign-in (${listedMembers.join(", ")}${remainingMessage}). Ask them to sign in with GitHub, or remove them from the corresponding Infisical groups, then run the sync again.${completionMessage}`
    });
  }

  // The note a manual sync returns about team members it skipped because they have no verified link.
  static describeUnmatchedMembers(logins: Set<string>): string {
    const unmatchedLogins = [...logins].sort();
    const listedLogins = unmatchedLogins.slice(0, REPORT_LIMIT);
    const remainingCount = unmatchedLogins.length - listedLogins.length;
    const remainingMessage = remainingCount > 0 ? ` and ${remainingCount} more` : "";
    return `Skipped ${unmatchedLogins.length} GitHub team member${unmatchedLogins.length === 1 ? "" : "s"} without a verified Infisical GitHub link (${listedLogins.join(", ")}${remainingMessage}). Ask them to sign in with GitHub, then run the sync again.`;
  }
}
