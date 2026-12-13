import { isCustomProjectRole } from "@app/helpers/roles";
import type { Project, UpdateProjectDTO } from "@app/hooks/api/projects/types";

import { accessDemo, useDemoAccessState } from "../access/demo";
import { createFixtureStore } from "../fixture-store";
import type { ProjectSettingsAdapter } from "./contract";

type ProjectPatch = Partial<Project> & { deleted?: boolean };

const patches = createFixtureStore<Record<string, ProjectPatch>>({});

const storedDefaultRole = (slug: string, roles: { id: string; slug: string }[]) => {
  if (!isCustomProjectRole(slug)) return slug;
  const role = roles.find((entry) => entry.slug === slug);
  if (!role) throw new Error(`Project role with slug '${slug}' not found`);
  return role.id;
};

const patchOf = (
  {
    newProjectName,
    newProjectDescription,
    newSlug,
    defaultMembershipRoleSlug,
    ...rest
  }: Omit<UpdateProjectDTO, "projectId">,
  roles: { id: string; slug: string }[]
): Partial<Project> => {
  const patch: Partial<Project> = { ...rest };
  if (newProjectName !== undefined) patch.name = newProjectName;
  if (newProjectDescription !== undefined) patch.description = newProjectDescription;
  if (newSlug !== undefined) patch.slug = newSlug;
  if (defaultMembershipRoleSlug !== undefined)
    patch.defaultMembershipRole = storedDefaultRole(defaultMembershipRoleSlug, roles);
  return patch;
};

const applyPatch = (projectId: string, patch: ProjectPatch) =>
  patches.update((current) => ({
    ...current,
    [projectId]: { ...current[projectId], ...patch }
  }));

export const projectSettingsDemo: ProjectSettingsAdapter = {
  useMembershipFacts: () => ({
    data: { isAdmin: true, isDirectMember: true },
    isPending: false,
    error: null
  }),
  useProject: (projectId) => {
    const query = accessDemo.useProject(projectId);
    const patch = patches.use()[projectId];
    if (!query.data || !patch) return query;
    const { deleted, ...rest } = patch;
    if (deleted) return { data: undefined, isPending: false, error: query.error };
    return { ...query, data: { ...query.data, ...rest } };
  },
  useUpdateProject: () => {
    const { projectRoles } = useDemoAccessState();
    return {
      isPending: false,
      mutateAsync: async ({ projectId, ...dto }) => {
        applyPatch(projectId, patchOf(dto, projectRoles));
        return { id: projectId } as Project;
      }
    };
  },
  useDeleteProject: () => ({
    isPending: false,
    mutateAsync: async ({ projectID }) => {
      applyPatch(projectID, { deleted: true });
      return { id: projectID } as Project;
    }
  })
};
