import type { TActorContext } from "@app/domains/lib/actor-context";

export enum AgentVaultSkillFileMode {
  Regular = "0644",
  Executable = "0755"
}

export type TAgentVaultSkillFile = { path: string; mode: AgentVaultSkillFileMode; contentBase64: string };

export type TAgentVaultSkillScoped = { projectId: string; ctx: TActorContext };

export type TCreateSkillDTO = TAgentVaultSkillScoped & { files: TAgentVaultSkillFile[] };

export type TListSkillsDTO = TAgentVaultSkillScoped & {
  search?: string;
  name?: string;
  // Only the skills in bundles granted to the caller, leaving out the ones an admin reaches through their role.
  granted?: boolean;
  // The skills a session on this user's behalf could name. Exactly one of the two names the user.
  onBehalfOf?: { userId?: string; userEmail?: string };
  limit: number;
  offset: number;
};

export type TSkillByIdDTO = TAgentVaultSkillScoped & { skillId: string };

export type TUpdateSkillDTO = TSkillByIdDTO & { files: TAgentVaultSkillFile[]; baseVersion?: number };

export type TSkillVersionDTO = TSkillByIdDTO & { version: number };

export type TBundleSkillsDTO = TAgentVaultSkillScoped & { accessBundleId: string };

export type TBundleSkillDTO = TBundleSkillsDTO & { skillId: string };

export type TAddBundleSkillsDTO = TBundleSkillsDTO & { skillIds: string[] };

export type TAgentVaultSkill = {
  id: string;
  name: string;
  description: string;
  latestVersion: number;
  createdAt: Date;
  updatedAt: Date;
};

export type TAgentVaultSkillBundleRef = { id: string; name: string };

export type TAgentVaultSkillWithBundles = TAgentVaultSkill & {
  accessBundles: TAgentVaultSkillBundleRef[];
  // Whether the reader holds a grant on the skill itself, directly or through a group.
  isGranted: boolean;
};

export type TAgentVaultSkillVersion = {
  id: string;
  version: number;
  sha256: string;
  sizeBytes: number;
  fileCount: number;
  createdAt: Date;
};

export type TAgentVaultBundleSkill = { id: string; name: string; description: string; latestVersion: number };
