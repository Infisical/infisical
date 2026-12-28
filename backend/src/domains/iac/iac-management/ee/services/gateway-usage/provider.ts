import { ReadFrom } from "@app/domains/lib/data-access";
import {
  GatewayUsageKind,
  TGatewayConnectedIacProject,
  TGatewayUsageProvider
} from "@app/domains/platform/gateway/ce/module";
import { TProjectsService } from "@app/domains/platform/projects/ce/module";

import { TIacExecutorAssignment, TIacProjectSettingsStore } from "../dependencies";

type TExecutorColumn = "gatewayId" | "gatewayPoolId";

// Lists the projects whose runs execute on a gateway or pool, for the gateway's "connected resources" views and its
// delete guards. A project waiting to be deleted is left out: nobody can change its settings, and its settings row
// goes when it does.
export class IacGatewayUsageProvider implements TGatewayUsageProvider<GatewayUsageKind.IacProjects> {
  readonly kind = GatewayUsageKind.IacProjects;

  constructor(
    private readonly projectSettingsStore: Pick<TIacProjectSettingsStore, "listByExecutors">,
    private readonly projectsService: Pick<TProjectsService, "listProjectsByIds">
  ) {}

  findByGateway(gatewayId: string): Promise<TGatewayConnectedIacProject[]> {
    return this.findProjects("gatewayId", gatewayId);
  }

  countByGateways(gatewayIds: string[]): Promise<Map<string, number>> {
    return this.countProjects("gatewayId", gatewayIds);
  }

  findByPool(poolId: string): Promise<TGatewayConnectedIacProject[]> {
    return this.findProjects("gatewayPoolId", poolId);
  }

  countByPools(poolIds: string[]): Promise<Map<string, number>> {
    return this.countProjects("gatewayPoolId", poolIds);
  }

  private async findProjects(column: TExecutorColumn, executorId: string): Promise<TGatewayConnectedIacProject[]> {
    const assignments = await this.liveAssignments(column, [executorId]);
    return assignments.map(({ projectId, name }) => ({ id: projectId, name }));
  }

  private async countProjects(column: TExecutorColumn, executorIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const { executorId } of await this.liveAssignments(column, executorIds)) {
      counts.set(executorId, (counts.get(executorId) ?? 0) + 1);
    }
    return counts;
  }

  private async liveAssignments(
    column: TExecutorColumn,
    executorIds: string[]
  ): Promise<(TIacExecutorAssignment & { name: string })[]> {
    // From the primary: a delete guard that missed an executor saved a moment ago, or the project it belongs to, would
    // let the foreign key clear it.
    const assignments = await this.projectSettingsStore.listByExecutors(
      { column, ids: executorIds },
      { readFrom: ReadFrom.Primary }
    );
    if (!assignments.length) return [];
    const projects = await this.projectsService.listProjectsByIds(
      {
        projectIds: [...new Set(assignments.map((assignment) => assignment.projectId))],
        orgIds: [...new Set(assignments.map((assignment) => assignment.orgId))]
      },
      { readFrom: ReadFrom.Primary }
    );
    const names = new Map(projects.map((project) => [project.id, project.name]));
    return assignments.flatMap((assignment) => {
      const name = names.get(assignment.projectId);
      return name === undefined ? [] : [{ ...assignment, name }];
    });
  }
}
