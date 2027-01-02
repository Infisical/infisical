package service

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type ProjectUpdates interface {
	UpdateProject(context.Context, string, *models.Update) (*models.Project, error)
}

type ProjectDeletion interface {
	FindIncludingDeleted(context.Context, string) (*models.Project, error)
	SoftDeleteProject(context.Context, *models.Project) (*models.Project, error)
	ExpireDeletedProject(context.Context, *models.Project) (*models.Project, error)
}

type TransactionProjects interface {
	InsertProject(context.Context, *pgtx.Tx, models.NewInput) (*models.Project, error)
	RestoreProject(context.Context, *pgtx.Tx, string, time.Time) (*models.Project, error)
	LockAndCountWorkspaces(context.Context, *pgtx.Tx, uuid.UUID) (int, error)
}

type ProjectRules interface {
	Assert(action, subject string, fields map[string]any) error
	HasRole(string) bool
	HasBuiltInAdmin() bool
}

type WritePermission interface {
	CanCreate(context.Context, *auth.Identity) (canUseKMS bool, err error)
	ProjectRules(context.Context, *auth.Identity, string) (ProjectRules, error)
}

type CreationKMS interface {
	ValidateProjectKey(context.Context, *pgtx.Tx, *auth.Identity, string) (uuid.UUID, error)
}

type WriteDivision interface {
	DefaultCertProject(context.Context, uuid.UUID) (string, error)
	SharedTargets(context.Context, uuid.UUID, string) ([]string, error)
	CountProjects(context.Context, uuid.UUID, models.Type, bool) (int, error)
}

type WritePlan interface {
	Plan(context.Context, uuid.UUID) *license.Plan
}

type WriteRoles interface {
	FindRoleID(context.Context, string, string) (string, error)
}

type DeleteLock interface {
	Lock(context.Context, string) (func(context.Context) error, error)
}

type Lifecycle interface {
	BeforeDelete(context.Context, string) error
	BeforeRestore(context.Context, *models.Project, *license.Plan) error
	InvalidateProject(context.Context, string) error
}

type CreationTelemetry interface {
	ProjectCreated(context.Context, *auth.Identity, *models.Project)
}

type Creation interface {
	LockCreation(context.Context, uuid.UUID) error
	AddCreator(context.Context, *models.Project, *auth.Identity) error
	DefaultEnvironments(context.Context, string) ([]Environment, error)
	CountProjects(context.Context, uuid.UUID, models.Type, bool) (int, error)
	CountAppConnections(context.Context, uuid.UUID, string) (used, adding int, err error)
}

type WriteDeps struct {
	Updates                         ProjectUpdates
	Deletion                        ProjectDeletion
	Projects                        TransactionProjects
	Permission                      WritePermission
	Division                        WriteDivision
	Plan                            WritePlan
	Roles                           WriteRoles
	Lock                            DeleteLock
	Lifecycle                       Lifecycle
	Telemetry                       CreationTelemetry
	KMS                             CreationKMS
	Tx                              pgtx.Runner[Creation]
	IsCloud, InfraManagementEnabled bool
}

type CreateInput struct {
	Project             models.NewInput
	Template, KMSKeyID  string
	DefaultEnvironments bool
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (out ProjectDetails, err error) {
	w := s.deps.Writes
	if in.Project.Type == models.TypeIacManagement && !w.InfraManagementEnabled {
		return out, errutil.BadRequest("Infrastructure Management is not available on this instance.")
	}
	policy := policyFor(in.Project.Type)
	if policy.createRefusal != "" {
		return out, errutil.BadRequest("%s", policy.createRefusal)
	}
	if in.Template != "default" && policy.templateRefusal != "" {
		return out, errutil.BadRequest("%s", policy.templateRefusal)
	}
	canUseKMS, err := w.Permission.CanCreate(ctx, actor)
	if err != nil {
		return out, err
	}
	plan := w.Plan.Plan(ctx, actor.OrgID)
	err = w.Tx.Run(ctx, func(ctx context.Context, c Creation, tx *pgtx.Tx) error {
		if err := c.LockCreation(ctx, actor.OrgID); err != nil {
			return err
		}
		if err := s.workspaceLimit(ctx, tx, actor.OrgID, in.Project.Type, plan, "Failed to create workspace due to plan limit reached. Upgrade plan to add more workspaces."); err != nil {
			return err
		}
		if err := s.projectCap(ctx, actor, c, in.Project.Type, plan, false); err != nil {
			return err
		}
		if policy.oneProject {
			count, err := c.CountProjects(ctx, actor.OrgID, in.Project.Type, false)
			if err != nil {
				return err
			}
			if count > 0 {
				return errutil.BadRequest("Secret Scanning is limited to one project per organization at this time.")
			}
		}
		if in.KMSKeyID != "" {
			if !canUseKMS {
				return errutil.Forbidden("You don't have permission to use this KMS key")
			}
			keyID, err := w.KMS.ValidateProjectKey(ctx, tx, actor, in.KMSKeyID)
			if err != nil {
				return err
			}
			in.Project.KmsSecretManagerKeyID = &keyID
		}
		if in.Template != "default" {
			return errutil.NotImplemented("Project creation from a template is not implemented")
		}
		if in.Project.Type == models.TypeAgentVault {
			return errutil.NotImplemented("Project creation for Agent Vault requires a managed MCP gateway")
		}
		in.Project.OrgID = actor.OrgID
		project, err := w.Projects.InsertProject(ctx, tx, in.Project)
		if err != nil {
			return err
		}
		if err := c.AddCreator(ctx, project, actor); err != nil {
			return err
		}
		out.Project = project
		if in.DefaultEnvironments && !policy.noDefaultEnvironments {
			out.Environments, err = c.DefaultEnvironments(ctx, project.ID())
		}
		return err
	})
	if err == nil && w.Telemetry != nil {
		w.Telemetry.ProjectCreated(ctx, actor, out.Project)
	}
	return out, err
}

func (s *Service) workspaceLimit(ctx context.Context, tx *pgtx.Tx, orgID uuid.UUID, kind models.Type, plan *license.Plan, message string) error {
	if !policyFor(kind).planLimit || !plan.IsLimited(license.LimitProjects) {
		return nil
	}
	count, err := s.deps.Writes.Projects.LockAndCountWorkspaces(ctx, tx, orgID)
	if err != nil {
		return err
	}
	if plan.Exceeds(license.LimitProjects, count, 1) {
		return errutil.BadRequest("%s", message)
	}
	return nil
}

func (s *Service) projectCap(ctx context.Context, actor *auth.Identity, c Creation, kind models.Type, plan *license.Plan, restoring bool) error {
	if !s.deps.Writes.IsCloud || !policyFor(kind).orgCap {
		return nil
	}
	limits := license.ResourceLimitsFromPlan(plan)
	if limits.Max(license.ResourceProjectsPerOrg) == nil {
		return nil
	}
	root := actor.RootOrgID
	if root == uuid.Nil {
		root = actor.OrgID
	}
	count, err := c.CountProjects(ctx, root, kind, true)
	if err != nil {
		return err
	}
	return limits.AssertWithin(license.ResourceProjectsPerOrg, count, 1, func(max int) string {
		action := "Delete projects you no longer use before creating another."
		if restoring {
			action = "Delete a project before restoring this one."
		}
		return fmt.Sprintf("Your organization and its sub-organizations already have the maximum of %d Secrets Management projects. %s", max, action)
	})
}

func (s *Service) liveProject(ctx context.Context, id string) (*models.Project, error) {
	p, err := s.deps.Projects.FindProject(ctx, id)
	if err == nil && p == nil {
		err = errutil.NotFound("Project with ID '%s' not found", id)
	}
	return p, err
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, id string, patch *models.Update, roleSlug *string) (*models.Project, error) {
	w := s.deps.Writes
	p, err := s.liveProject(ctx, id)
	if err != nil {
		return nil, err
	}
	rules, err := w.Permission.ProjectRules(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := rules.Assert("edit", "settings", nil); err != nil {
		return nil, err
	}
	policy := policyFor(p.Type())
	if policy.updateRefusal != "" {
		return nil, errutil.BadRequest("%s", policy.updateRefusal)
	}
	if patch.SecretDetectionIgnoreValues != nil && !rules.HasRole("admin") {
		return nil, errutil.Forbidden("Only admins can update secret detection ignore values")
	}
	if policy.adminUpdateRefusal != "" && !rules.HasRole("admin") {
		return nil, errutil.Forbidden("%s", policy.adminUpdateRefusal).WithName("PermissionDenied")
	}
	if days := patch.AuditLogsRetentionDays; days != nil {
		if err := rules.Assert("edit", "audit-logs", nil); err != nil {
			return nil, err
		}
		if w.IsCloud {
			return nil, errutil.BadRequest("The audit logs retention period can not be updated on Infisical Cloud instances.")
		}
		plan := w.Plan.Plan(ctx, p.OrgID())
		if !plan.Has(license.FeatureAuditLogs) {
			return nil, errutil.BadRequest("Failed to update the audit logs retention period because audit logs are not included in your current plan. Upgrade your plan to configure retention.")
		}
		if max := plan.AuditLogsRetentionDays(); max != nil && *days > *max {
			return nil, errutil.BadRequest("Failed to update the audit logs retention period because your current plan allows a maximum of %d days. Upgrade your plan to increase this limit.", *max)
		}
	}
	if roleSlug != nil {
		if !rules.HasBuiltInAdmin() {
			return nil, errutil.Forbidden("Only project admins can change the default role")
		}
		role, err := s.defaultRole(ctx, p, *roleSlug)
		if err != nil {
			return nil, err
		}
		patch.DefaultMembershipRole = &role
	}
	updated, err := w.Updates.UpdateProject(ctx, id, patch)
	if err == nil && updated == nil {
		err = errutil.NotFound("Project with ID '%s' not found", id)
	}
	return updated, err
}

func (s *Service) defaultRole(ctx context.Context, p *models.Project, slug string) (string, error) {
	if !policyFor(p.Type()).defaultRole {
		return "", errutil.BadRequest("A default role can only be set on Secrets Management projects.")
	}
	switch slug {
	case "admin", "member", "viewer", "no-access":
		return slug, nil
	}
	w := s.deps.Writes
	if !w.Plan.Plan(ctx, p.OrgID()).Has(license.FeatureRbac) {
		return "", errutil.BadRequest("Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default project membership role.")
	}
	role, err := w.Roles.FindRoleID(ctx, p.ID(), slug)
	if err == nil && role == "" {
		err = errutil.NotFound("Project role with slug '%s' not found", slug)
	}
	return role, err
}

type DeletionResult struct {
	Project *models.Project
	Slug    string
	Hard    bool
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id string, hard bool) (out DeletionResult, err error) {
	w := s.deps.Writes
	p, err := s.liveProject(ctx, id)
	if err != nil {
		return out, err
	}
	rules, err := w.Permission.ProjectRules(ctx, actor, id)
	if err != nil {
		return out, err
	}
	if err := rules.Assert("delete", "workspace", nil); err != nil {
		return out, err
	}
	if err := p.AssertDeletable(); err != nil {
		return out, err
	}
	if refusal := policyFor(p.Type()).deleteRefusal; refusal != "" {
		return out, errutil.BadRequest("%s", refusal)
	}
	if p.Type() == models.TypeCertificateManager {
		count, err := w.Division.CountProjects(ctx, p.OrgID(), p.Type(), false)
		if err != nil {
			return out, err
		}
		if count <= 1 {
			return out, errutil.BadRequest("Cannot delete the last Certificate Manager project in this organization. Create another Certificate Manager project first.")
		}
		active, err := w.Division.DefaultCertProject(ctx, p.OrgID())
		if err != nil {
			return out, err
		}
		if active == id {
			return out, errutil.BadRequest("Cannot delete the active Certificate Manager project. Set another project as active in Organization Settings → Certificate Manager first.")
		}
	}
	release, err := w.Lock.Lock(ctx, id)
	if err != nil {
		return out, errutil.BadRequest("Project is already being deleted.")
	}
	defer func() {
		if releaseErr := release(context.WithoutCancel(ctx)); err == nil {
			err = releaseErr
		}
	}()
	targets, err := w.Division.SharedTargets(ctx, p.OrgID(), id)
	if err != nil {
		return out, err
	}
	if len(targets) != 0 {
		preview := "'" + strings.Join(targets[:min(len(targets), 5)], "', '") + "'"
		if len(targets) > 5 {
			preview += fmt.Sprintf(", and %d more", len(targets)-5)
		}
		return out, errutil.BadRequest("Project '%s' can't be deleted while it shares secrets with other projects: %s. Revoke their access in Project Settings → Policies → Cross-Project Secret Sharing first, then retry.", p.Name(), preview)
	}
	if err := w.Lifecycle.BeforeDelete(ctx, id); err != nil {
		return out, err
	}
	current, err := w.Deletion.FindIncludingDeleted(ctx, id)
	if err != nil {
		return out, err
	}
	if current == nil {
		return out, errutil.NotFound("Project with ID '%s' not found", id)
	}
	grace := current.SoftDelete(hard, policyFor(current.Type()).deleteGrace, models.DeletedBy{Type: string(actor.Actor), ID: actor.ActorID}, time.Now())
	deleted, err := w.Deletion.SoftDeleteProject(ctx, current)
	if err != nil {
		return out, err
	}
	if deleted == nil {
		return out, errutil.NotFound("Project with ID '%s' not found", id)
	}
	return DeletionResult{Project: deleted, Slug: p.Slug(), Hard: !grace}, w.Lifecycle.InvalidateProject(ctx, id)
}

func (s *Service) findDeleted(ctx context.Context, actor *auth.Identity, id string) (*models.Project, error) {
	if err := s.deps.OrgPermission.AssertAccessAllProjects(ctx, actor); err != nil {
		return nil, err
	}
	p, err := s.deps.Writes.Deletion.FindIncludingDeleted(ctx, id)
	if err != nil {
		return nil, err
	}
	if p == nil {
		return nil, models.DeletedNotFound(id)
	}
	if err := p.AssertDeletedInOrg(actor.OrgID); err != nil {
		return nil, err
	}
	return p, nil
}

func (s *Service) PermanentlyDelete(ctx context.Context, actor *auth.Identity, id string) (out DeletionResult, err error) {
	w := s.deps.Writes
	p, err := s.findDeleted(ctx, actor, id)
	if err != nil {
		return out, err
	}
	release, err := w.Lock.Lock(ctx, id)
	if err != nil {
		return out, errutil.BadRequest("Project is already being deleted.")
	}
	defer func() {
		if releaseErr := release(context.WithoutCancel(ctx)); err == nil {
			err = releaseErr
		}
	}()
	current, err := w.Deletion.FindIncludingDeleted(ctx, id)
	if err != nil {
		return out, err
	}
	if current == nil {
		return out, models.DeletedNotFound(id)
	}
	current.Expire(time.Now())
	expired, err := w.Deletion.ExpireDeletedProject(ctx, current)
	if err == nil && expired == nil {
		err = models.DeletedNotFound(id)
	}
	return DeletionResult{Project: expired, Slug: p.Slug(), Hard: true}, err
}

func (s *Service) Restore(ctx context.Context, actor *auth.Identity, id string) (out *models.Project, err error) {
	w := s.deps.Writes
	p, err := s.findDeleted(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := p.AssertRestorable(time.Now()); err != nil {
		return nil, err
	}
	release, err := w.Lock.Lock(ctx, id)
	if err != nil {
		return nil, errutil.BadRequest("Cannot restore project: it is being permanently deleted.")
	}
	defer func() {
		if releaseErr := release(context.WithoutCancel(ctx)); err == nil {
			err = releaseErr
		}
	}()
	if _, err := s.findDeleted(ctx, actor, id); err != nil {
		return nil, err
	}
	plan := w.Plan.Plan(ctx, p.OrgID())
	if err := w.Lifecycle.BeforeRestore(ctx, p, plan); err != nil {
		return nil, err
	}
	err = w.Tx.Run(ctx, func(ctx context.Context, c Creation, tx *pgtx.Tx) error {
		if w.IsCloud && policyFor(p.Type()).orgCap && license.ResourceLimitsFromPlan(plan).Max(license.ResourceProjectsPerOrg) != nil {
			if err := c.LockCreation(ctx, p.OrgID()); err != nil {
				return err
			}
		}
		if err := s.workspaceLimit(ctx, tx, p.OrgID(), p.Type(), plan, "Failed to restore project due to project limit reached. Upgrade plan or remove an existing project."); err != nil {
			return err
		}
		if w.IsCloud {
			limits := license.ResourceLimitsFromPlan(plan)
			if limits.Max(license.ResourceAppConnectionsPerOrg) != nil {
				root := actor.RootOrgID
				if root == uuid.Nil {
					root = actor.OrgID
				}
				used, adding, err := c.CountAppConnections(ctx, root, id)
				if err != nil {
					return err
				}
				if adding > 0 {
					if err := limits.AssertWithin(license.ResourceAppConnectionsPerOrg, used, adding, func(max int) string {
						return fmt.Sprintf("Restoring this project would bring your organization and its sub-organizations past the maximum of %d app connections. Delete app connections you no longer use before restoring it.", max)
					}); err != nil {
						return err
					}
				}
			}
		}
		if err := s.projectCap(ctx, actor, c, p.Type(), plan, true); err != nil {
			return err
		}
		var err error
		out, err = w.Projects.RestoreProject(ctx, tx, id, time.Now())
		if err == nil && out == nil {
			return models.GracePeriodElapsed()
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, w.Lifecycle.InvalidateProject(ctx, id)
}
