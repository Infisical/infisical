package server

import (
	"context"
	"encoding/json"
	"slices"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	kmshandler "github.com/infisical/api/internal/domain/platform/kmscore/handler"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/ee/services/license"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

// orgKmsPermission answers the org permission subject "kms" from the
// membership tables.
//
// TODO(port): permission. Replace with the org permission service once it is
// ported. Until then this covers roles (built-in and custom, direct and
// through groups, temporary roles that have not expired) but not additional
// privileges, conditions on rules, or the org's SSO enforcement.
type orgKmsPermission struct{ db pg.DB }

const orgKmsSubject = "kms"

func (p orgKmsPermission) AssertKms(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, action kmsservice.KmsAction) error {
	actorColumn, groupTable, groupActorColumn := `"actorUserId"`, "user_group_membership", `"userId"`
	if actor.Actor == auth.ActorTypeIdentity {
		actorColumn, groupTable, groupActorColumn = `"actorIdentityId"`, "identity_group_membership", `"identityId"`
	}
	rows, err := p.db.Replica().Query(ctx, `
		SELECT r.role, cr.permissions
		FROM memberships m
		INNER JOIN membership_roles r ON r."membershipId" = m.id
		LEFT JOIN roles cr ON cr.id = r."customRoleId"
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId AND m."isActive"
			AND (m.`+actorColumn+` = @actorId OR m."actorGroupId" IN (SELECT "groupId" FROM `+groupTable+` WHERE `+groupActorColumn+` = @actorId))
			AND (NOT r."isTemporary" OR r."temporaryAccessEndTime" > now())`,
		pgx.NamedArgs{"orgId": orgID, "actorId": actor.ActorID})
	if err != nil {
		return errutil.DatabaseErr("Failed to load organization permission").WithErrf("orgKmsPermission.AssertKms: %w", err)
	}
	type roleRow struct {
		Role        string
		Permissions *string
	}
	roles, err := pgx.CollectRows(rows, pgx.RowToStructByPos[roleRow])
	if err != nil {
		return errutil.DatabaseErr("Failed to load organization permission").WithErrf("orgKmsPermission.AssertKms: %w", err)
	}
	if len(roles) == 0 {
		return errutil.Forbidden("You are not a member of this organization").WithName("PermissionDenied")
	}

	allowed := false
	for _, role := range roles {
		switch {
		case role.Role == "admin":
			allowed = true
		case role.Permissions != nil:
			var packed []gocasl.PackedRule
			if err := json.Unmarshal([]byte(*role.Permissions), &packed); err != nil {
				continue
			}
			// As in CASL, a later rule overrides an earlier one.
			for _, rule := range gocasl.UnpackRules(packed) {
				if slices.Contains(rule.Subject, orgKmsSubject) && (slices.Contains(rule.Action, string(action)) || slices.Contains(rule.Action, "manage")) {
					allowed = !rule.Inverted
				}
			}
		}
	}
	if !allowed {
		return errutil.Forbidden("You are not allowed to %s on %s", action, orgKmsSubject).WithName("PermissionDenied")
	}
	return nil
}

type externalKmsPlan struct{ license *license.Service }

func (p externalKmsPlan) HasExternalKms(ctx context.Context, orgID uuid.UUID) (bool, error) {
	plan, err := p.license.GetPlan(ctx, orgID.String())
	if err != nil {
		return false, err
	}
	return plan.ExternalKMS, nil
}

// MaxExternalKmsPerOrg is the plan's platformExternalKmsPerOrgLimit. Resource limits apply on Infisical Cloud
// only: a self-hosted instance has none.
func (p externalKmsPlan) MaxExternalKmsPerOrg(ctx context.Context, orgID uuid.UUID) (*int, error) {
	if p.license.GetInstanceType() != license.InstanceTypeCloud {
		return nil, nil //nolint:nilnil // nil is "no limit"
	}
	plan, err := p.license.GetPlan(ctx, orgID.String())
	if err != nil {
		return nil, err
	}
	return plan.PlatformExternalKmsPerOrgLimit, nil
}

type kmsAudit struct{ audit *auditlog.Service }

func (a kmsAudit) Record(ctx context.Context, actor *auth.Identity, event kmshandler.AuditEvent) error {
	var metadata auditlog.EventMetadata
	id, name := event.KmsID.String(), ""
	if event.Name != nil {
		name = *event.Name
	}
	switch event.Type {
	case kmshandler.AuditCreateKms:
		metadata = auditlog.CreateKmsEventMetadata{KmsID: id, Provider: event.Provider, Name: name, Description: event.Description}
	case kmshandler.AuditUpdateKms:
		metadata = auditlog.UpdateKmsEventMetadata{KmsID: id, Provider: event.Provider, Name: event.Name, Description: event.Description}
	case kmshandler.AuditDeleteKms:
		metadata = auditlog.DeleteKmsEventMetadata{KmsID: id, Name: name}
	case kmshandler.AuditGetKms:
		metadata = auditlog.GetKmsEventMetadata{KmsID: id, Name: name}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("kmsAudit.Record: unknown event %q", event.Type)
	}
	info := auditlog.BuildAuditLogInfo(actor)
	orgID := actor.OrgID
	return a.audit.CreateAuditLog(ctx, &auditlog.CreateAuditLogDTO{
		Event: auditlog.Event{Metadata: metadata}, Actor: info.Actor, OrgID: &orgID,
		IPAddress: info.IPAddress, UserAgent: info.UserAgent, UserAgentType: info.UserAgentType,
	})
}
