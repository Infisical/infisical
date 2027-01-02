package service

import (
	"context"
	"slices"
	"time"

	"github.com/google/uuid"

	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/iputil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// IdentityAction is an action on the identity permission subject, named the
// same at the organization and at a project.
type IdentityAction string

const (
	IdentityActionRead            IdentityAction = "read"
	IdentityActionCreate          IdentityAction = "create"
	IdentityActionEdit            IdentityAction = "edit"
	IdentityActionDelete          IdentityAction = "delete"
	IdentityActionGrantPrivileges IdentityAction = "grant-privileges"
	IdentityActionEditAuth        IdentityAction = "edit-auth"
	IdentityActionRevokeAuth      IdentityAction = "revoke-auth"
	IdentityActionCreateToken     IdentityAction = "create-token"
	IdentityActionGetToken        IdentityAction = "get-token"
	IdentityActionDeleteToken     IdentityAction = "delete-token"
)

// IdentityPermissions checks the actor's permission on an identity: at the
// project that manages it, or at its organization.
type IdentityPermissions interface {
	AssertAccess(ctx context.Context, actor *auth.Identity, identity *models.Identity, action IdentityAction) error
	// AssertAuthAccess also requires, on the legacy privilege system, that the
	// actor out-ranks every grant the identity holds; boundaryMessage words that refusal.
	AssertAuthAccess(ctx context.Context, actor *auth.Identity, identity *models.Identity, action IdentityAction, boundaryMessage string) error
}

type InstanceAdmins interface {
	IsInstanceAdminIdentity(ctx context.Context, identityID string) (bool, error)
}

type Plans interface {
	IPAllowlistingAllowed(ctx context.Context, orgID string) (bool, error)
}

// EventEmitter writes outbox events in the caller's transaction.
type EventEmitter interface {
	EmitIn(ctx context.Context, tx *pgtx.Tx, events []eventmodels.Input) error
}

// The event names are frozen: alerts are stored against them.
const (
	authMethodChangedEventType         = "identity.authentication.auth-method-changed"
	identityAuthenticationResourceType = "identity.authentication"
)

type AuthMethodChangeKind string

const (
	AuthMethodAdded             AuthMethodChangeKind = "added"
	AuthMethodUpdated           AuthMethodChangeKind = "updated"
	AuthMethodRemoved           AuthMethodChangeKind = "removed"
	AuthMethodCredentialAdded   AuthMethodChangeKind = "credential-added"
	AuthMethodCredentialUpdated AuthMethodChangeKind = "credential-updated"
	AuthMethodCredentialRevoked AuthMethodChangeKind = "credential-revoked"
)

func (k AuthMethodChangeKind) movesTrustedIPs() bool {
	return k == AuthMethodAdded || k == AuthMethodUpdated || k == AuthMethodRemoved
}

// ManagedIdentity is an identity found through the actor's organization.
type ManagedIdentity struct {
	Identity    *models.Identity
	OrgID       string
	AuthMethods []auth.IdentityAuthMethod
}

func (m *ManagedIdentity) Has(method auth.IdentityAuthMethod) bool {
	return slices.Contains(m.AuthMethods, method)
}

// ChangedCredential is the token or client secret a credential change was about.
type ChangedCredential struct {
	ID   string
	Name *string
}

type AuthMethodChange struct {
	Managed    *ManagedIdentity
	Actor      *auth.Identity
	AuthMethod auth.IdentityAuthMethod
	Kind       AuthMethodChangeKind
}

type authMethodChangedEvent struct {
	OrgID          string   `json:"orgId"`
	ProjectID      *string  `json:"projectId"`
	ResourceType   string   `json:"resourceType"`
	ResourceID     string   `json:"resourceId"`
	TargetIDs      []string `json:"targetIds"`
	AuthMethod     string   `json:"authMethod"`
	Change         string   `json:"change"`
	ActorType      string   `json:"actorType"`
	ActorID        string   `json:"actorId"`
	ChangedAt      string   `json:"changedAt"`
	CredentialID   string   `json:"credentialId,omitempty"`
	CredentialName string   `json:"credentialName,omitempty"`
}

type AuthMethodAdminDeps struct {
	Identities   store.IdentityStore
	OrgRoles     OrgRoleHolders
	Permissions  IdentityPermissions
	Admins       InstanceAdmins
	Plans        Plans
	Events       EventEmitter
	AccessTokens *AccessTokens
	Tx           Tx
	Now          func() time.Time
}

// AuthMethodAdmin is what every auth method's attach, update, revoke and
// credential use cases share: finding the identity through the actor's org,
// the permission checks, the token policy rules and the change event.
type AuthMethodAdmin struct {
	deps AuthMethodAdminDeps
}

func NewAuthMethodAdmin(deps AuthMethodAdminDeps) *AuthMethodAdmin {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &AuthMethodAdmin{deps: deps}
}

// ManageCheck is one AssertCanManage call.
type ManageCheck struct {
	IdentityID      string
	Action          IdentityAction
	BoundaryMessage string
	// NotFoundMessage replaces the default "Failed to find identity with ID ..." message.
	NotFoundMessage string
	// SkipInstanceAdminGuard lets a non instance admin act on an instance admin identity.
	SkipInstanceAdminGuard bool
}

// AssertCanManage is the check for repointing an identity's auth or minting it a credential.
func (s *AuthMethodAdmin) AssertCanManage(ctx context.Context, actor *auth.Identity, check ManageCheck) (*ManagedIdentity, error) {
	managed, err := s.findManaged(ctx, actor, check.IdentityID, check.NotFoundMessage)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permissions.AssertAuthAccess(ctx, actor, managed.Identity, check.Action, check.BoundaryMessage); err != nil {
		return nil, err
	}
	if !check.SkipInstanceAdminGuard {
		if err := s.assertMayModifyInstanceAdmin(ctx, actor, check.IdentityID); err != nil {
			return nil, err
		}
	}
	return managed, nil
}

// AssertCanAccess is the check for reading or editing an identity. action is read or edit.
func (s *AuthMethodAdmin) AssertCanAccess(ctx context.Context, actor *auth.Identity, identityID string, action IdentityAction, guardInstanceAdmin bool) (*ManagedIdentity, error) {
	managed, err := s.findManaged(ctx, actor, identityID, "")
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permissions.AssertAccess(ctx, actor, managed.Identity, action); err != nil {
		return nil, err
	}
	if guardInstanceAdmin {
		if err := s.assertMayModifyInstanceAdmin(ctx, actor, identityID); err != nil {
			return nil, err
		}
	}
	return managed, nil
}

// findManaged goes through the identity's org membership, so a parent org's
// identity invited in is found, then refused: only the org that owns an
// identity manages its auth.
func (s *AuthMethodAdmin) findManaged(ctx context.Context, actor *auth.Identity, identityID, notFoundMessage string) (*ManagedIdentity, error) {
	if notFoundMessage == "" {
		notFoundMessage = "Failed to find identity with ID " + identityID
	}
	orgID := actor.OrgID.String()
	identity, err := s.deps.Identities.FindByID(ctx, identityID)
	if err != nil {
		return nil, err
	}
	if identity == nil {
		return nil, errutil.NotFound("%s", notFoundMessage)
	}
	authMethods, err := s.deps.Identities.ListAuthMethods(ctx, identityID)
	if err != nil {
		return nil, err
	}
	holdsRole, err := s.deps.OrgRoles.HoldsOrgRole(ctx, identityID, orgID)
	if err != nil {
		return nil, err
	}
	if !holdsRole {
		return nil, errutil.NotFound("%s", notFoundMessage)
	}
	if !identity.IsOwnedBy(orgID) {
		return nil, errutil.Forbidden("Sub organization not authorized to access this identity")
	}
	return &ManagedIdentity{Identity: identity, OrgID: orgID, AuthMethods: authMethods}, nil
}

func (s *AuthMethodAdmin) assertMayModifyInstanceAdmin(ctx context.Context, actor *auth.Identity, identityID string) error {
	return assertMayModifyInstanceAdmin(ctx, s.deps.Admins, actor, identityID)
}

// Only an instance admin may change an instance admin identity, its auth methods or its credentials.
func assertMayModifyInstanceAdmin(ctx context.Context, admins InstanceAdmins, actor *auth.Identity, identityID string) error {
	if actor.IsSuperAdmin && (actor.Actor == auth.ActorTypeUser || actor.Actor == auth.ActorTypeIdentity) {
		return nil
	}
	isAdmin, err := admins.IsInstanceAdminIdentity(ctx, identityID)
	if err != nil {
		return err
	}
	if isAdmin {
		return errutil.Forbidden("You are attempting to modify an instance admin identity. This requires elevated instance admin privileges")
	}
	return nil
}

func (s *AuthMethodAdmin) ParseTrustedIPs(ctx context.Context, orgID string, ips []string, subject models.TrustedIPsSubject) ([]iputil.TrustedIP, error) {
	allowed, err := s.deps.Plans.IPAllowlistingAllowed(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return models.ParseTrustedIPs(ips, allowed, subject)
}

// PolicyInput is the token policy an attach or update asks for. A nil field is
// zero on attach and keeps its value on update; TrustedIPs nil leaves the IPs alone.
type PolicyInput struct {
	OrgID                             string
	TTL, MaxTTL, NumUsesLimit, Period *int64
	TrustedIPs                        []string
	TrustedIPsSubject                 models.TrustedIPsSubject
	// Existing is the stored policy an update changes.
	Existing *models.AccessTokenPolicy
}

func valueOr(v *int64) int64 {
	if v == nil {
		return 0
	}
	return *v
}

// ValidatePolicy checks the TTL rule before the plan's IP allowlisting rule, so
// a request breaking both is refused for its TTLs.
func (s *AuthMethodAdmin) ValidatePolicy(ctx context.Context, in PolicyInput) (models.AccessTokenPolicy, error) {
	changes := models.AccessTokenPolicyChanges{TTL: in.TTL, MaxTTL: in.MaxTTL, NumUsesLimit: in.NumUsesLimit, Period: in.Period}
	record := models.AccessTokenPolicyRecord{TTL: valueOr(in.TTL), MaxTTL: valueOr(in.MaxTTL), NumUsesLimit: valueOr(in.NumUsesLimit), Period: valueOr(in.Period)}
	var err error
	if in.Existing != nil {
		_, err = in.Existing.Update(changes)
	} else {
		_, err = models.NewAccessTokenPolicy(record)
	}
	if err != nil {
		return models.AccessTokenPolicy{}, err
	}

	var trustedIPs []iputil.TrustedIP
	if in.TrustedIPs != nil {
		if trustedIPs, err = s.ParseTrustedIPs(ctx, in.OrgID, in.TrustedIPs, in.TrustedIPsSubject); err != nil {
			return models.AccessTokenPolicy{}, err
		}
	}
	if in.Existing != nil {
		if in.TrustedIPs != nil {
			changes.TrustedIPs = &trustedIPs
		}
		return in.Existing.Update(changes)
	}
	record.TrustedIPs = trustedIPs
	return models.NewAccessTokenPolicy(record)
}

// RunChange runs write in a transaction together with the change event and,
// when the method is removed, the deletion and revocation of its tokens. write
// returns the credential a credential change was about, nil otherwise.
func (s *AuthMethodAdmin) RunChange(ctx context.Context, change AuthMethodChange, write func(ctx context.Context, st Stores) (*ChangedCredential, error)) error {
	identity := change.Managed.Identity
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		credential, err := write(ctx, st)
		if err != nil {
			return err
		}
		if change.Kind == AuthMethodRemoved {
			if _, err := st.AccessTokens.DeleteForAuthMethod(ctx, identity.ID(), change.AuthMethod); err != nil {
				return err
			}
			// Without the marker a token issued through the method keeps authenticating until it
			// expires, so it commits with the removal or not at all.
			if err := s.deps.AccessTokens.InsertScopedRevocation(ctx, st.Revocations, identity.ID(), string(change.AuthMethod)); err != nil {
				return err
			}
		}
		event := authMethodChangedEvent{
			OrgID: change.Managed.OrgID, ProjectID: identity.ProjectID(),
			ResourceType: identityAuthenticationResourceType, ResourceID: identity.ID(), TargetIDs: []string{identity.ID()},
			AuthMethod: string(change.AuthMethod), Change: string(change.Kind),
			ActorType: string(change.Actor.Actor), ActorID: change.Actor.ActorID.String(),
			ChangedAt: s.deps.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		}
		if credential != nil {
			event.CredentialID = credential.ID
			if credential.Name != nil {
				event.CredentialName = *credential.Name
			}
		}
		return s.deps.Events.EmitIn(ctx, tx, []eventmodels.Input{{ID: uuid.New(), Type: authMethodChangedEventType, Data: event, Time: s.deps.Now()}})
	})
	if err != nil {
		return err
	}
	if change.Kind == AuthMethodRemoved {
		s.deps.AccessTokens.BumpRevocationVersion(ctx, identity.ID())
	}
	if change.Kind.movesTrustedIPs() {
		s.deps.AccessTokens.InvalidateTrustedIPs(ctx, identity.ID(), change.AuthMethod)
	}
	return nil
}
