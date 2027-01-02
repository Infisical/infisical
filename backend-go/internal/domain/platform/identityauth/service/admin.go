package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/iputil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	authMethodChangedEvent     = "identity.authentication.auth-method-changed"
	authenticationResourceType = "identity.authentication"
	instanceAdminRefusal       = "You are attempting to modify an instance admin identity. This requires elevated instance admin privileges"
)

type methodChange string

const (
	changeAdded   methodChange = "added"
	changeUpdated methodChange = "updated"
	changeRemoved methodChange = "removed"
)

// findManaged goes through the identity's organization membership, so a parent organization's
// identity invited in is found, then refused: only the organization that owns an identity manages
// its auth.
func (s *Service) findManaged(ctx context.Context, actor *auth.Identity, identityID, notFoundMessage string) (*ManagedIdentity, error) {
	found, err := s.deps.Directory.FindOrgMemberIdentity(ctx, identityID, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	if found == nil {
		if notFoundMessage != "" {
			return nil, errutil.NotFound("%s", notFoundMessage)
		}
		return nil, errutil.NotFound("Failed to find identity with ID %s", identityID)
	}
	if !found.Identity.IsOwnedBy(actor.OrgID.String()) {
		return nil, errutil.Forbidden("Sub organization not authorized to access this identity").WithName("PermissionDenied")
	}
	found.OrgID = actor.OrgID.String()
	return found, nil
}

func (s *Service) assertMayModifyInstanceAdmin(ctx context.Context, actor *auth.Identity, identityID string) error {
	if actor.IsSuperAdmin {
		return nil
	}
	isAdmin, err := s.deps.InstanceAdmins.IsInstanceAdminIdentity(ctx, identityID)
	if err != nil {
		return err
	}
	if isAdmin {
		return errutil.Forbidden(instanceAdminRefusal).WithName("PermissionDenied")
	}
	return nil
}

// assertCanManage is the gate of every attach, update and revoke: the identity, the permission,
// the privilege boundary, then the instance admin guard.
func (s *Service) assertCanManage(ctx context.Context, actor *auth.Identity, identityID string, action AuthAction, boundaryMessage string) (*ManagedIdentity, error) {
	return s.assertCanManageOr(ctx, actor, identityID, action, boundaryMessage, "")
}

// assertCanManageOr is assertCanManage with the message a missing identity answers, for the
// methods whose revoke has always worded it differently.
func (s *Service) assertCanManageOr(ctx context.Context, actor *auth.Identity, identityID string, action AuthAction, boundaryMessage, notFoundMessage string) (*ManagedIdentity, error) {
	managed, err := s.findManaged(ctx, actor, identityID, notFoundMessage)
	if err != nil {
		return nil, err
	}
	check := AuthAccessCheck{Identity: managed.Identity, OrgID: managed.OrgID, Action: action, BoundaryMessage: boundaryMessage}
	if err := s.deps.Permissions.AssertManage(ctx, actor, check); err != nil {
		return nil, err
	}
	if err := s.assertMayModifyInstanceAdmin(ctx, actor, managed.Identity.ID()); err != nil {
		return nil, err
	}
	return managed, nil
}

// assertCanAccess is the gate of every read.
func (s *Service) assertCanAccess(ctx context.Context, actor *auth.Identity, identityID string, action AuthAction) (*ManagedIdentity, error) {
	managed, err := s.findManaged(ctx, actor, identityID, "")
	if err != nil {
		return nil, err
	}
	check := AuthAccessCheck{Identity: managed.Identity, OrgID: managed.OrgID, Action: action}
	if err := s.deps.Permissions.AssertAccess(ctx, actor, check); err != nil {
		return nil, err
	}
	return managed, nil
}

// PolicyInput is the token settings a request sent; nil means the request left the field out.
type PolicyInput struct {
	TTL          *int64
	MaxTTL       *int64
	NumUsesLimit *int64
	Period       *int64
	TrustedIPs   []string // nil when left out
}

func orZero(v *int64) int64 {
	if v == nil {
		return 0
	}
	return *v
}

func (s *Service) parseTrustedIPs(ctx context.Context, orgID string, ips []string) ([]iputil.TrustedIP, error) {
	if ips == nil {
		return nil, nil
	}
	allowed, err := s.deps.Plan.AllowsIPAllowlisting(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return mi.ParseTrustedIPs(ips, allowed, mi.TrustedIPsSubjectAccessToken)
}

// newPolicy validates the settings of a config being attached. The TTL rule runs before the plan
// check on the trusted IPs.
func (s *Service) newPolicy(ctx context.Context, orgID string, in PolicyInput) (mi.AccessTokenPolicy, error) {
	rec := mi.AccessTokenPolicyRecord{TTL: orZero(in.TTL), MaxTTL: orZero(in.MaxTTL), NumUsesLimit: orZero(in.NumUsesLimit), Period: orZero(in.Period)}
	if _, err := mi.NewAccessTokenPolicy(rec); err != nil {
		return mi.AccessTokenPolicy{}, err
	}
	ips, err := s.parseTrustedIPs(ctx, orgID, in.TrustedIPs)
	if err != nil {
		return mi.AccessTokenPolicy{}, err
	}
	rec.TrustedIPs = ips
	return mi.NewAccessTokenPolicy(rec)
}

// changedPolicy validates an update against the stored policy, in the same order as newPolicy.
func (s *Service) changedPolicy(ctx context.Context, orgID string, existing mi.AccessTokenPolicy, in PolicyInput) (mi.AccessTokenPolicy, error) {
	changes := mi.AccessTokenPolicyChanges{TTL: in.TTL, MaxTTL: in.MaxTTL, NumUsesLimit: in.NumUsesLimit, Period: in.Period}
	if _, err := existing.Update(changes); err != nil {
		return mi.AccessTokenPolicy{}, err
	}
	ips, err := s.parseTrustedIPs(ctx, orgID, in.TrustedIPs)
	if err != nil {
		return mi.AccessTokenPolicy{}, err
	}
	if in.TrustedIPs != nil {
		changes.TrustedIPs = &ips
	}
	return existing.Update(changes)
}

type authMethodChangedData struct {
	OrgID        string   `json:"orgId"`
	ProjectID    *string  `json:"projectId"`
	ResourceType string   `json:"resourceType"`
	ResourceID   string   `json:"resourceId"`
	TargetIDs    []string `json:"targetIds"`
	AuthMethod   string   `json:"authMethod"`
	Change       string   `json:"change"`
	ActorType    string   `json:"actorType"`
	ActorID      string   `json:"actorId"`
	ChangedAt    string   `json:"changedAt"`
}

// runChange writes a config change in one transaction with its event. A removal also deletes the
// method's tokens and inserts a revocation marker there: without the marker a token issued
// through the method keeps authenticating until it expires.
func (s *Service) runChange(
	ctx context.Context, actor *auth.Identity, managed *ManagedIdentity, method auth.IdentityAuthMethod, change methodChange,
	write func(ctx context.Context, stores Stores) error,
) error {
	identityID := managed.Identity.ID()
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, stores Stores, tx *pgtx.Tx) error {
		if err := write(ctx, stores); err != nil {
			return err
		}
		if change == changeRemoved {
			if err := stores.Tokens.DeleteForAuthMethod(ctx, identityID, method); err != nil {
				return err
			}
			if err := stores.Tokens.InsertAuthMethodRevocation(ctx, identityID, method); err != nil {
				return err
			}
		}
		return s.deps.Events.EmitIn(ctx, tx, []eventmodels.Input{{
			ID:   uuid.New(),
			Type: authMethodChangedEvent,
			Data: authMethodChangedData{
				OrgID: managed.OrgID, ProjectID: managed.Identity.ProjectID(),
				ResourceType: authenticationResourceType, ResourceID: identityID, TargetIDs: []string{identityID},
				AuthMethod: string(method), Change: string(change),
				ActorType: string(actor.Actor), ActorID: actor.ActorID.String(),
				ChangedAt: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
			},
		}})
	})
	if err != nil {
		return err
	}
	if change == changeRemoved {
		if err := s.deps.TokenCaches.BumpRevocationVersion(ctx, identityID); err != nil {
			return err
		}
	}
	return s.deps.TokenCaches.InvalidateTrustedIPs(ctx, identityID, method)
}
