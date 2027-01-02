package server

import (
	"context"
	"encoding/json"
	"slices"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"

	kmshandler "github.com/infisical/api/internal/domain/platform/kmscore/handler"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/ee/services/license"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
)

// orgKmsPermission answers the org permission subject "kms" from the actor's organization grants.
type orgKmsPermission struct{ permission *permission.Service }

const orgKmsSubject = "kms"

func (p orgKmsPermission) AssertKms(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, action kmsservice.KmsAction) error {
	roles, member, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, orgID)
	if err != nil {
		return err
	}
	if !member {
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
	var ev auditlog.Event
	id, name := event.KmsID.String(), ""
	if event.Name != nil {
		name = *event.Name
	}
	switch event.Type {
	case kmshandler.AuditCreateKms:
		ev.Type = auditlog.EventTypeCreateKms
		ev.Metadata = auditlog.CreateKmsEventMetadata{KmsID: id, Provider: event.Provider, Name: name, Description: event.Description}
	case kmshandler.AuditUpdateKms:
		ev.Type = auditlog.EventTypeUpdateKms
		ev.Metadata = auditlog.UpdateKmsEventMetadata{KmsID: id, Provider: event.Provider, Name: event.Name, Description: event.Description}
	case kmshandler.AuditDeleteKms:
		ev.Type = auditlog.EventTypeDeleteKms
		ev.Metadata = auditlog.DeleteKmsEventMetadata{KmsID: id, Name: name}
	case kmshandler.AuditGetKms:
		ev.Type = auditlog.EventTypeGetKms
		ev.Metadata = auditlog.GetKmsEventMetadata{KmsID: id, Name: name}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("kmsAudit.Record: unknown event %q", event.Type)
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: ev})
}
