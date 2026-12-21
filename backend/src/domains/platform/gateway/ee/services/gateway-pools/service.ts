import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionGatewayPoolActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  RESOURCE_LABEL,
  ResourceType,
  TResourceAuthMethodService,
  TResourceRef
} from "@app/domains/platform/resource-auth/ce/module";

import {
  GatewayUsageKind,
  TGatewayPoolConnectedResources,
  TGatewayPoolRecord
} from "../../../ce/services/dependencies";
import { GatewayPool } from "../../models/gateway-pool";
import { TGatewayPoolStore, TGatewayStore, TGatewayUsageReader } from "../dependencies";
import { assertGatewayPoolsOnPlan } from "../helpers/assert-gateway-pools-on-plan";

type TPoolWithDetails = Awaited<ReturnType<TGatewayPoolStore["listByOrgWithDetails"]>>[number];
type TPoolMember = Awaited<ReturnType<TGatewayPoolStore["listMembers"]>>[number];
type TPoolMembership = NonNullable<Awaited<ReturnType<TGatewayPoolStore["removeMember"]>>>;

export type TGatewayPoolListItem = TPoolWithDetails & { connectedResourcesCount: number };
export type TGatewayPoolWithMembers = TGatewayPoolRecord & { gateways: TPoolMember[] };
export type TGatewayPoolMembershipChange = { membership: TPoolMembership; poolName: string; gatewayName: string };

export type TGatewayPoolService = {
  createGatewayPool(input: { name: string; actor: TActorContext }): Promise<TGatewayPoolRecord>;
  listGatewayPools(actor: TActorContext): Promise<TGatewayPoolListItem[]>;
  getGatewayPoolById(input: { poolId: string; actor: TActorContext }): Promise<TGatewayPoolWithMembers>;
  updateGatewayPool(input: { poolId: string; name?: string; actor: TActorContext }): Promise<TGatewayPoolRecord>;
  // Returns the pool as it was before the delete.
  deleteGatewayPool(input: { poolId: string; actor: TActorContext }): Promise<TGatewayPoolRecord>;
  addGatewayToPool(input: {
    poolId: string;
    gatewayId: string;
    actor: TActorContext;
  }): Promise<TGatewayPoolMembershipChange>;
  removeGatewayFromPool(input: {
    poolId: string;
    gatewayId: string;
    actor: TActorContext;
  }): Promise<TGatewayPoolMembershipChange>;
  getConnectedResources(input: { poolId: string; actor: TActorContext }): Promise<TGatewayPoolConnectedResources>;
};

const poolNotFound = (poolId: string) =>
  new EntityNotFoundError({ message: `Gateway pool with ID ${poolId} not found` });

export class GatewayPoolService implements TGatewayPoolService {
  constructor(
    private readonly gatewayPoolStore: TGatewayPoolStore,
    private readonly gatewayStore: TGatewayStore,
    private readonly gatewayUsageReader: TGatewayUsageReader,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly resourceAuthMethodService: TResourceAuthMethodService
  ) {}

  async createGatewayPool({ name, actor }: { name: string; actor: TActorContext }): Promise<TGatewayPoolRecord> {
    await this.assertPermission(actor, OrgPermissionGatewayPoolActions.CreateGatewayPools);
    await assertGatewayPoolsOnPlan(this.licenseService, actor.org.id);

    const limits = await this.licenseService.getResourceLimits(actor.org.id);
    if (limits.max(ResourceLimit.GatewayPoolsPerOrg) !== null) {
      limits.assertWithin({
        limit: ResourceLimit.GatewayPoolsPerOrg,
        used: await this.gatewayPoolStore.countInOrgTree(actor.org.rootOrgId, { readFrom: ReadFrom.Primary }),
        describe: (max) =>
          `Your organization and its sub-organizations already have the maximum of ${max} gateway pools. Delete gateway pools you no longer use before creating another.`
      });
    }

    const pool = GatewayPool.create({ orgId: actor.org.id, name });
    await this.gatewayPoolStore.insert(pool);
    return pool.toJSON();
  }

  async listGatewayPools(actor: TActorContext): Promise<TGatewayPoolListItem[]> {
    await this.assertPermission(actor, OrgPermissionGatewayPoolActions.ListGatewayPools);

    const pools = await this.gatewayPoolStore.listByOrgWithDetails(actor.org.id);
    if (pools.length === 0) return [];

    const counts = await this.gatewayUsageReader.countForPools(pools.map((pool) => pool.id));
    return pools.map((pool) => ({ ...pool, connectedResourcesCount: counts.get(pool.id) ?? 0 }));
  }

  async getGatewayPoolById({ poolId, actor }: { poolId: string; actor: TActorContext }) {
    await this.assertPermission(actor, OrgPermissionGatewayPoolActions.ListGatewayPools);

    const pool = await this.gatewayPoolStore.findInOrg({ id: poolId, orgId: actor.org.id });
    if (!pool) throw poolNotFound(poolId);

    const gateways = await this.gatewayPoolStore.listMembers(poolId);
    return { ...pool.toJSON(), gateways };
  }

  async updateGatewayPool({
    poolId,
    name,
    actor
  }: {
    poolId: string;
    name?: string;
    actor: TActorContext;
  }): Promise<TGatewayPoolRecord> {
    await this.assertPermission(actor, OrgPermissionGatewayPoolActions.EditGatewayPools);
    await assertGatewayPoolsOnPlan(this.licenseService, actor.org.id);

    const existingPool = await this.gatewayPoolStore.findInOrg({ id: poolId, orgId: actor.org.id });
    if (!existingPool) throw poolNotFound(poolId);

    if (name === undefined) return existingPool.toJSON();

    const updated = await this.gatewayPoolStore.rename(poolId, name);
    if (!updated) throw poolNotFound(poolId);
    return updated.toJSON();
  }

  async deleteGatewayPool({ poolId, actor }: { poolId: string; actor: TActorContext }): Promise<TGatewayPoolRecord> {
    await this.assertPermission(actor, OrgPermissionGatewayPoolActions.DeleteGatewayPools);

    const existingPool = await this.gatewayPoolStore.findInOrg({ id: poolId, orgId: actor.org.id });
    if (!existingPool) throw poolNotFound(poolId);

    // The foreign key from Resource Auth's Kubernetes configs would refuse too, but only with the generic consumer
    // message, which cannot name the resources an admin has to repoint.
    const reviewers = await this.resourceAuthMethodService.listKubernetesReviewers({ gatewayPoolId: poolId });
    if (reviewers.length) {
      const names = await this.describeReviewers(actor.org.id, reviewers);
      throw new RuleViolationError({
        message: `Gateway pool '${existingPool.name}' reviews Kubernetes tokens for ${names.join(", ")}. Point them at a different reviewer before deleting this pool.`
      });
    }

    const iacProjects = await this.gatewayUsageReader.listKindForPool(GatewayUsageKind.IacProjects, poolId);
    if (iacProjects.length) {
      throw new RuleViolationError({
        message: `Gateway pool '${existingPool.name}' runs infrastructure for project(s) ${iacProjects.map((project) => `'${project.name}'`).join(", ")}. Choose a different gateway or pool in those projects' Infrastructure Management settings before deleting this pool.`
      });
    }

    await this.gatewayPoolStore.delete(existingPool);
    return existingPool.toJSON();
  }

  async addGatewayToPool({
    poolId,
    gatewayId,
    actor
  }: {
    poolId: string;
    gatewayId: string;
    actor: TActorContext;
  }): Promise<TGatewayPoolMembershipChange> {
    await this.assertPermission(actor, OrgPermissionGatewayPoolActions.EditGatewayPools);
    await assertGatewayPoolsOnPlan(this.licenseService, actor.org.id);

    const { pool, gateway } = await this.findPoolAndGateway({ poolId, gatewayId, orgId: actor.org.id });

    const membership = await this.gatewayPoolStore.addMember({ poolId, gatewayId });
    return { membership, poolName: pool.name, gatewayName: gateway.name };
  }

  async removeGatewayFromPool({
    poolId,
    gatewayId,
    actor
  }: {
    poolId: string;
    gatewayId: string;
    actor: TActorContext;
  }): Promise<TGatewayPoolMembershipChange> {
    await this.assertPermission(actor, OrgPermissionGatewayPoolActions.EditGatewayPools);

    const { pool, gateway } = await this.findPoolAndGateway({ poolId, gatewayId, orgId: actor.org.id });

    const membership = await this.gatewayPoolStore.removeMember({ poolId, gatewayId });
    if (!membership) {
      throw new EntityNotFoundError({ message: "Gateway is not a member of this pool." });
    }
    return { membership, poolName: pool.name, gatewayName: gateway.name };
  }

  async getConnectedResources({
    poolId,
    actor
  }: {
    poolId: string;
    actor: TActorContext;
  }): Promise<TGatewayPoolConnectedResources> {
    await this.assertPermission(actor, OrgPermissionGatewayPoolActions.ListGatewayPools);

    const pool = await this.gatewayPoolStore.findInOrg({ id: poolId, orgId: actor.org.id });
    if (!pool) throw poolNotFound(poolId);

    return this.gatewayUsageReader.listForPool(poolId);
  }

  private async assertPermission(actor: TActorContext, action: OrgPermissionGatewayPoolActions): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action, subject: OrgPermissionSubjects.GatewayPool });
  }

  private async findPoolAndGateway({ poolId, gatewayId, orgId }: { poolId: string; gatewayId: string; orgId: string }) {
    const pool = await this.gatewayPoolStore.findInOrg({ id: poolId, orgId });
    if (!pool) throw poolNotFound(poolId);

    const gateway = await this.gatewayStore.findInOrg({ id: gatewayId, orgId });
    if (!gateway) {
      throw new EntityNotFoundError({ message: `Gateway with ID ${gatewayId} not found` });
    }
    return { pool, gateway };
  }

  // Gateways by name; anything else Resource Auth binds is named by its kind and id.
  private async describeReviewers(orgId: string, reviewers: TResourceRef[]): Promise<string[]> {
    const gatewayIds = reviewers.filter((ref) => ref.type === ResourceType.Gateway).map((ref) => ref.id);
    const gateways = gatewayIds.length ? await this.gatewayStore.listByIds({ orgId, ids: gatewayIds }) : [];
    const gatewayNames = new Map(gateways.map((gateway) => [gateway.id, gateway.name]));

    return reviewers.map((ref) =>
      ref.type === ResourceType.Gateway
        ? `'${gatewayNames.get(ref.id) ?? ref.id}'`
        : `${RESOURCE_LABEL[ref.type]} '${ref.id}'`
    );
  }
}
