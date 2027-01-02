// Package service decides who may join the PAM product and its folders and accounts, and with which role.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/membership/models"
	"github.com/infisical/api/internal/domain/pam/membership/store"
	permmodels "github.com/infisical/api/internal/domain/pam/permission/models"
	permservice "github.com/infisical/api/internal/domain/pam/permission/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Stores are bound to one transaction.
type Stores struct {
	Members store.Store
	Locks   Locks
}

// Locks serialize grants against org offboarding and admin demotion.
type Locks interface {
	OrgAccess(ctx context.Context, rootOrgID uuid.UUID, actorIDs []uuid.UUID) error
	ProjectAdmins(ctx context.Context, projectID string) error
}

// Products answers PAM project (product) permission questions.
type Products interface {
	IsAdmin(ctx context.Context, actor *auth.Identity, projectID string) (bool, error)
	// AssertRead asserts the project permission Read on subject ("member" or "identity").
	AssertRead(ctx context.Context, actor *auth.Identity, projectID, subject string) error
}

// Permissions resolves PAM resource permissions.
type Permissions interface {
	GetPermission(ctx context.Context, caller permservice.Caller, projectID, folderID, accountID string) (*permmodels.Permission, error)
	ResourceIDsWithActions(ctx context.Context, caller permservice.Caller, projectID string, filter permmodels.ActionFilter) (permservice.ResourceIDs, error)
}

// Directory reads the actors and resources memberships point at.
type Directory interface {
	User(ctx context.Context, id uuid.UUID) (*models.UserRecord, error)
	GroupExists(ctx context.Context, id uuid.UUID) (bool, error)
	Identity(ctx context.Context, id uuid.UUID) (*models.IdentityRecord, error)
	Identities(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]models.IdentityRecord, error)
	FolderExists(ctx context.Context, projectID string, id uuid.UUID) (bool, error)
	Account(ctx context.Context, id uuid.UUID) (*models.Account, error)
	// UsersByIdentifier finds org users by username; an identifier matching several SSO accounts is ambiguous.
	UsersByIdentifier(ctx context.Context, orgID uuid.UUID, identifiers []string) (found map[string]uuid.UUID, ambiguous []string, err error)
}

// Sessions terminates the live PAM sessions whose user or identity no longer has launch access; by is the principal
// who changed the membership.
type Sessions interface {
	CloseLosingAccess(ctx context.Context, tx *pgtx.Tx, projectID string, by uuid.UUID, userIDs, identityIDs []uuid.UUID) error
}

// Approvals drops a user or group from the approver and bypasser lists of PAM folder policies.
type Approvals interface {
	RemoveFromFolderPolicies(ctx context.Context, tx *pgtx.Tx, projectID string, folderID *uuid.UUID, s models.Subject) error
}

// Limits reads the org plan's resource caps.
type Limits interface {
	ResourceLimits(ctx context.Context, orgID uuid.UUID) licensemodels.ResourceLimits
}

// Meter reports PAM identity usage after membership changes.
type Meter interface {
	PamIdentitiesChanged(ctx context.Context, orgID uuid.UUID)
}

// Events records the audit log and telemetry of a membership change.
type Events interface {
	Record(ctx context.Context, actor *auth.Identity, projectID string, e Event)
}

type EventKind string

const (
	EventAdded   EventKind = "added"
	EventUpdated EventKind = "updated"
	EventRemoved EventKind = "removed"
)

// Event is a membership change. Resource is nil for the PAM product.
type Event struct {
	Kind     EventKind
	Resource *models.Resource
	Subject  models.Subject
	Role     string
	Expiry   *string
}

type Deps struct {
	Tx          pgtx.Runner[Stores]
	Members     store.Store
	Products    Products
	Permissions Permissions
	Directory   Directory
	Sessions    Sessions
	Approvals   Approvals
	Limits      Limits
	Meter       Meter
	Events      Events
	Now         func() time.Time
	Logger      *slog.Logger
}

type Service struct{ deps *Deps }

func New(deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{deps: deps}
}

// Result is a created or changed membership.
type Result struct {
	MembershipID uuid.UUID
	Subject      models.Subject
	Role         string
	CreatedAt    time.Time
	ExpiresAt    *time.Time
}

func (s *Service) requireProductAdmin(ctx context.Context, actor *auth.Identity, projectID string) error {
	isAdmin, err := s.deps.Products.IsAdmin(ctx, actor, projectID)
	if err != nil {
		return err
	}
	if !isAdmin {
		return errutil.Forbidden("Only PAM product admins can perform this action")
	}
	return nil
}

func (s *Service) validateActor(ctx context.Context, orgID uuid.UUID, projectID string, subject models.Subject) error {
	switch subject.Kind {
	case models.KindUser:
		u, err := s.deps.Directory.User(ctx, subject.ID)
		if err != nil {
			return err
		}
		if u == nil {
			return errutil.NotFound("User with ID '%s' not found", subject.ID)
		}
		return s.assertOrgAccess(ctx, orgID, subject, "User must be an active member of this organization")
	case models.KindGroup:
		ok, err := s.deps.Directory.GroupExists(ctx, subject.ID)
		if err != nil {
			return err
		}
		if !ok {
			return errutil.NotFound("Group with ID '%s' not found", subject.ID)
		}
		inOrg, err := s.deps.Members.GroupInOrg(ctx, orgID, subject.ID)
		if err != nil {
			return err
		}
		if !inOrg {
			return errutil.BadRequest("Group does not belong to this organization")
		}
		return nil
	default:
		identity, err := s.deps.Directory.Identity(ctx, subject.ID)
		if err != nil {
			return err
		}
		if identity == nil {
			return errutil.NotFound("Identity with ID '%s' not found", subject.ID)
		}
		if identity.ProjectID != nil && *identity.ProjectID != projectID {
			return errutil.BadRequest("Identities scoped to another project cannot be added as PAM members")
		}
		return s.assertOrgAccess(ctx, orgID, subject, "Identity must be an active member of this organization")
	}
}

func (s *Service) assertOrgAccess(ctx context.Context, orgID uuid.UUID, subject models.Subject, message string) error {
	active, err := s.deps.Members.ActiveOrgAccess(ctx, orgID, idsOf(subject, models.KindUser), idsOf(subject, models.KindIdentity))
	if err != nil {
		return err
	}
	if !active[subject.ID] {
		return errutil.BadRequest("%s", message)
	}
	return nil
}

func idsOf(s models.Subject, k models.Kind) []uuid.UUID {
	if s.Kind != k {
		return []uuid.UUID{}
	}
	return []uuid.UUID{s.ID}
}

// lockActorForGrant locks the actor's org access and re-checks it, so a grant cannot race an offboarding.
func lockActorForGrant(ctx context.Context, st Stores, orgID uuid.UUID, subject models.Subject) error {
	if subject.Kind == models.KindGroup {
		return nil
	}
	if err := st.Locks.OrgAccess(ctx, orgID, []uuid.UUID{subject.ID}); err != nil {
		return err
	}
	active, err := st.Members.ActiveOrgAccess(ctx, orgID, idsOf(subject, models.KindUser), idsOf(subject, models.KindIdentity))
	if err != nil {
		return err
	}
	if !active[subject.ID] {
		return errutil.BadRequest("'%s' is no longer an active member of this organization, so access was not granted.", subject.ID)
	}
	return nil
}

// closeSessionsLosingAccess expands a group to its users and identities.
func (s *Service) closeSessionsLosingAccess(ctx context.Context, st Stores, tx *pgtx.Tx, projectID string, by uuid.UUID, subject models.Subject) error {
	users, identities := idsOf(subject, models.KindUser), idsOf(subject, models.KindIdentity)
	if subject.Kind == models.KindGroup {
		var err error
		if users, identities, err = st.Members.GroupMembers(ctx, subject.ID); err != nil {
			return err
		}
	}
	if len(users)+len(identities) == 0 {
		return nil
	}
	return s.deps.Sessions.CloseLosingAccess(ctx, tx, projectID, by, users, identities)
}

func callerFrom(actor *auth.Identity) (permservice.Caller, error) {
	return permservice.CallerFrom(actor)
}
