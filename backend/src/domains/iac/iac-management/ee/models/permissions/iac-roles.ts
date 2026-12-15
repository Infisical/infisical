import { AbilityBuilder, createMongoAbility, MongoAbility } from "@casl/ability";

import {
  ProjectPermissionActions,
  ProjectPermissionAppConnectionActions,
  ProjectPermissionAuditLogsActions,
  ProjectPermissionGroupActions,
  ProjectPermissionIacRunActions,
  ProjectPermissionIacSettingsActions,
  ProjectPermissionIacStateActions,
  ProjectPermissionIacVariableActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

type TBuilder = AbilityBuilder<MongoAbility<ProjectPermissionSet>>;

const builder = () => new AbilityBuilder<MongoAbility<ProjectPermissionSet>>(createMongoAbility);

const canRead = ({ can }: TBuilder) => {
  can([ProjectPermissionIacRunActions.Read], ProjectPermissionSub.IacRuns);
  can([ProjectPermissionIacVariableActions.Read], ProjectPermissionSub.IacVariables);
  can([ProjectPermissionIacStateActions.Read], ProjectPermissionSub.IacState);
  can([ProjectPermissionIacSettingsActions.Read], ProjectPermissionSub.IacSettings);
};

const buildViewerRules = () => {
  const b = builder();
  canRead(b);
  return b.rules;
};

// May start plans and read their result, never apply: the role for people who propose changes.
const buildPlannerRules = () => {
  const b = builder();
  canRead(b);
  b.can([ProjectPermissionIacRunActions.Plan, ProjectPermissionIacRunActions.Cancel], ProjectPermissionSub.IacRuns);
  return b.rules;
};

// Terraform variables only: environment variables would let an Operator read the sensitive values and raw state
// the role withholds, so they stay with Admin.
const buildOperatorRules = () => {
  const b = builder();
  canRead(b);
  b.can(
    [ProjectPermissionIacRunActions.Plan, ProjectPermissionIacRunActions.Apply, ProjectPermissionIacRunActions.Cancel],
    ProjectPermissionSub.IacRuns
  );
  b.can(
    [
      ProjectPermissionIacVariableActions.Create,
      ProjectPermissionIacVariableActions.Edit,
      ProjectPermissionIacVariableActions.Delete
    ],
    ProjectPermissionSub.IacVariables
  );
  b.can([ProjectPermissionIacStateActions.Lock], ProjectPermissionSub.IacState);
  return b.rules;
};

// Written out rather than aliased to the generic project admin, which also manages secrets, CMEKs and service tokens.
const buildAdminRules = () => {
  const b = builder();
  const { can } = b;
  canRead(b);
  can(
    [ProjectPermissionIacRunActions.Plan, ProjectPermissionIacRunActions.Apply, ProjectPermissionIacRunActions.Cancel],
    ProjectPermissionSub.IacRuns
  );
  can(
    [
      ProjectPermissionIacVariableActions.Create,
      ProjectPermissionIacVariableActions.Edit,
      ProjectPermissionIacVariableActions.Delete,
      ProjectPermissionIacVariableActions.ManageEnvironment
    ],
    ProjectPermissionSub.IacVariables
  );
  can(
    [
      ProjectPermissionIacStateActions.ReadRaw,
      ProjectPermissionIacStateActions.Lock,
      ProjectPermissionIacStateActions.ForceUnlock,
      ProjectPermissionIacStateActions.Import
    ],
    ProjectPermissionSub.IacState
  );
  can([ProjectPermissionIacSettingsActions.Edit], ProjectPermissionSub.IacSettings);
  can(
    [
      ProjectPermissionAppConnectionActions.Read,
      ProjectPermissionAppConnectionActions.Create,
      ProjectPermissionAppConnectionActions.Edit,
      ProjectPermissionAppConnectionActions.Delete,
      ProjectPermissionAppConnectionActions.Connect
    ],
    ProjectPermissionSub.AppConnections
  );
  can(
    [
      ProjectPermissionMemberActions.Create,
      ProjectPermissionMemberActions.Edit,
      ProjectPermissionMemberActions.Delete,
      ProjectPermissionMemberActions.Read,
      ProjectPermissionMemberActions.GrantPrivileges,
      ProjectPermissionMemberActions.AssignRole,
      ProjectPermissionMemberActions.AssignAdditionalPrivileges,
      ProjectPermissionMemberActions.AssumePrivileges
    ],
    ProjectPermissionSub.Member
  );
  can(
    [
      ProjectPermissionGroupActions.Create,
      ProjectPermissionGroupActions.Edit,
      ProjectPermissionGroupActions.Delete,
      ProjectPermissionGroupActions.Read,
      ProjectPermissionGroupActions.GrantPrivileges,
      ProjectPermissionGroupActions.AssignRole
    ],
    ProjectPermissionSub.Groups
  );
  [ProjectPermissionSub.Role, ProjectPermissionSub.Settings].forEach((subject) => {
    can(
      [
        ProjectPermissionActions.Read,
        ProjectPermissionActions.Edit,
        ProjectPermissionActions.Create,
        ProjectPermissionActions.Delete
      ],
      subject
    );
  });
  can([ProjectPermissionActions.Edit, ProjectPermissionActions.Delete], ProjectPermissionSub.Project);
  can([ProjectPermissionAuditLogsActions.Read], ProjectPermissionSub.AuditLogs);
  return b.rules;
};

export const iacProjectAdminPermissions = buildAdminRules();
export const iacProjectOperatorPermissions = buildOperatorRules();
export const iacProjectPlannerPermissions = buildPlannerRules();
export const iacProjectViewerPermissions = buildViewerRules();
