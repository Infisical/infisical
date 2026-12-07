import { TDeletedEnvironment } from "../services/dependencies";
import { TEnvironmentSummary, TSecretsEnvironmentService } from "../services/environments/service";

export class FakeSecretsEnvironmentService implements TSecretsEnvironmentService {
  readonly live = new Map<string, TEnvironmentSummary[]>();

  readonly deleted = new Map<string, TDeletedEnvironment[]>();

  findLiveEnvironments: TSecretsEnvironmentService["findLiveEnvironments"] = async (projectIds) =>
    new Map(projectIds.map((id) => [id, this.live.get(id) ?? []]));

  findDeletedEnvironments: TSecretsEnvironmentService["findDeletedEnvironments"] = async (projectId) =>
    this.deleted.get(projectId) ?? [];
}
