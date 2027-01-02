// Package service holds the certificate policy use cases. Creating, changing and deleting a policy is gated twice:
// by the project role (create, read) and by the actor's role on the policy itself (edit, delete), the same split
// the TypeScript backend makes.
package service

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/models"
	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/store"
	accesscontrolmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Stores struct {
	Policies store.Store
	Grants   GrantStore
}

// GrantStore writes the actor memberships on a policy, in the policy's transaction.
type GrantStore interface {
	GrantCreatorFullAccess(ctx context.Context, actor *auth.Identity, projectID string, policyID uuid.UUID) error
	DeleteAll(ctx context.Context, projectID string, policyID uuid.UUID) error
}

type ProjectAction string

const (
	ProjectCreate ProjectAction = "create"
	ProjectRead   ProjectAction = "read"
)

// Permission checks the actor's project role on certificate policies. An empty name checks the action on any policy.
type Permission interface {
	Assert(ctx context.Context, actor *auth.Identity, projectID string, action ProjectAction, name string) error
	// ReadableFilter reports which policy names the actor's project role lets it read.
	ReadableFilter(ctx context.Context, actor *auth.Identity, projectID string) (func(name string) bool, error)
}

type ResourceAction string

const (
	ResourceEdit   ResourceAction = "edit"
	ResourceDelete ResourceAction = "delete"
)

// ResourceAccess checks the actor's role on one policy.
type ResourceAccess interface {
	Assert(ctx context.Context, actor *auth.Identity, projectID string, policyID uuid.UUID, name string, action ResourceAction) error
	// EditableIDs lists the policies of the project the actor holds an Admin or Operator role on.
	EditableIDs(ctx context.Context, actor *auth.Identity, projectID string) ([]string, error)
}

type ApplicationPermission interface {
	AssertRead(ctx context.Context, actor *auth.Identity, projectID, applicationID string) error
}

type Projects interface {
	OrgID(ctx context.Context, projectID string) (*uuid.UUID, error)
}

type Limits interface {
	GetResourceLimits(ctx context.Context, orgID uuid.UUID) (licensemodels.ResourceLimits, error)
}

type Deps struct {
	Store        store.Store
	Tx           pgtx.Runner[Stores]
	Permission   Permission
	Access       ResourceAccess
	Applications ApplicationPermission
	Projects     Projects
	Limits       Limits
	FIPSEnabled  bool
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

func notFound(id string) error {
	return errutil.NotFound("Certificate policy with ID '%s' not found. List your organization's certificate policies with GET /api/v1/cert-manager/certificate-policies to find the right ID.", id)
}

type CreateInput struct {
	ProjectID   string
	Name        string
	Description *string
	Rules       models.Rules
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.Policy, error) {
	if err := s.deps.Permission.Assert(ctx, actor, in.ProjectID, ProjectCreate, in.Name); err != nil {
		return nil, err
	}
	if err := in.Rules.Validate(s.deps.FIPSEnabled); err != nil {
		return nil, err
	}
	if in.Name == "" {
		return nil, errutil.BadRequest("A certificate policy needs a name. Set name in the request.")
	}
	if err := s.assertWithinLimit(ctx, actor.OrgID); err != nil {
		return nil, err
	}
	slug, err := s.uniqueSlug(ctx, in.ProjectID, in.Name, uuid.Nil)
	if err != nil {
		return nil, err
	}
	var created *models.Policy
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		p, err := st.Policies.Create(ctx, models.NewPolicy(in.ProjectID, slug, in.Description, in.Rules))
		if err != nil {
			return err
		}
		created = p
		return st.Grants.GrantCreatorFullAccess(ctx, actor, in.ProjectID, p.ID())
	})
	return created, err
}

func (s *Service) assertWithinLimit(ctx context.Context, orgID uuid.UUID) error {
	limits, err := s.deps.Limits.GetResourceLimits(ctx, orgID)
	if err != nil {
		return err
	}
	if limits.Max(licensemodels.ResourcePkiCertificatePoliciesPerOrg) == nil {
		return nil
	}
	used, err := s.deps.Store.CountInOrgTree(ctx, orgID)
	if err != nil {
		return err
	}
	return limits.AssertWithin(licensemodels.ResourcePkiCertificatePoliciesPerOrg, used, 1, func(max int) string {
		return fmt.Sprintf("Your organization already has the maximum of %d certificate policies. Delete policies you no longer use before creating another.", max)
	})
}

const (
	maxSlugLength      = 255
	slugSuffixedPrefix = 246
	slugAlphabet       = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
)

func truncate(value string, length int) string {
	if len(value) <= length {
		return value
	}
	return value[:length]
}

func randomID(length int) string {
	out := make([]byte, length)
	for i := range out {
		n, _ := rand.Int(rand.Reader, big.NewInt(int64(len(slugAlphabet))))
		out[i] = slugAlphabet[n.Int64()]
	}
	return string(out)
}

// uniqueSlug turns a name into the policy's slug, and suffixes it when another policy of the project has it.
func (s *Service) uniqueSlug(ctx context.Context, projectID, name string, self uuid.UUID) (string, error) {
	slug := strings.TrimRight(truncate(accesscontrolmodels.Slugify(name), maxSlugLength), "-")
	taken, err := s.deps.Store.FindByName(ctx, projectID, slug)
	if err != nil {
		return "", err
	}
	if taken == nil || taken.ID() == self {
		return slug, nil
	}
	suffixed := truncate(slug, slugSuffixedPrefix) + "-" + randomID(8)
	taken, err = s.deps.Store.FindByName(ctx, projectID, suffixed)
	if err != nil {
		return "", err
	}
	if taken == nil {
		return suffixed, nil
	}
	return accesscontrolmodels.Slugify(randomID(12)), nil
}

// findInActorOrg loads a policy, refusing one in another org's project as if it did not exist.
func (s *Service) findInActorOrg(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Policy, error) {
	p, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if p == nil {
		return nil, notFound(id.String())
	}
	orgID, err := s.deps.Projects.OrgID(ctx, p.ProjectID())
	if err != nil {
		return nil, err
	}
	if orgID == nil || *orgID != actor.OrgID {
		return nil, notFound(id.String())
	}
	return p, nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID, applicationID string) (*models.Policy, error) {
	p, err := s.findInActorOrg(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if applicationID != "" && (actor.Actor == auth.ActorTypeUser || actor.Actor == auth.ActorTypeIdentity) {
		err = s.deps.Applications.AssertRead(ctx, actor, p.ProjectID(), applicationID)
	} else {
		err = s.deps.Permission.Assert(ctx, actor, p.ProjectID(), ProjectRead, p.Name())
	}
	if err != nil {
		return nil, err
	}
	return p, nil
}

type ListInput struct {
	ProjectID    string
	Offset       int
	Limit        int
	Search       string
	EditableOnly bool
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) ([]*models.Policy, int, error) {
	if err := s.deps.Permission.Assert(ctx, actor, in.ProjectID, ProjectRead, ""); err != nil {
		return nil, 0, err
	}
	filter := store.ListFilter{ProjectID: in.ProjectID, Search: in.Search}
	if in.EditableOnly {
		ids, err := s.deps.Access.EditableIDs(ctx, actor, in.ProjectID)
		if err != nil {
			return nil, 0, err
		}
		filter.IDs = append([]string{}, ids...)
	}
	canRead, err := s.deps.Permission.ReadableFilter(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, 0, err
	}
	all, err := s.deps.Store.List(ctx, filter)
	if err != nil {
		return nil, 0, err
	}
	var readable []*models.Policy
	for _, p := range all {
		if canRead(p.Name()) {
			readable = append(readable, p)
		}
	}
	total := len(readable)
	start := min(in.Offset, total)
	end := min(start+in.Limit, total)
	return readable[start:end], total, nil
}

type UpdateInput struct {
	Name   *string
	Change models.Change
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, id uuid.UUID, in UpdateInput) (*models.Policy, error) {
	p, err := s.findInActorOrg(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Access.Assert(ctx, actor, p.ProjectID(), p.ID(), p.Name(), ResourceEdit); err != nil {
		return nil, err
	}
	if err := p.ValidateChange(in.Change, s.deps.FIPSEnabled); err != nil {
		return nil, err
	}
	if err := s.assertBoundProfilesStayValid(ctx, p, in.Change); err != nil {
		return nil, err
	}
	if in.Name != nil {
		slug, err := s.uniqueSlug(ctx, p.ProjectID(), *in.Name, p.ID())
		if err != nil {
			return nil, err
		}
		if slug != p.Name() {
			p.Rename(slug)
		}
	}
	p.Apply(in.Change)
	var updated *models.Policy
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if in.Change.Algorithms != nil || in.Change.CustomExtensions != nil {
			if err := st.Policies.LockByID(ctx, p.ID()); err != nil {
				return err
			}
			autoenroll, err := st.Policies.HasMicrosoftAutoenrollmentProfiles(ctx, p.ID())
			if err != nil {
				return err
			}
			if autoenroll {
				return errutil.NotImplemented("Changing the algorithms or custom extensions of a policy that Microsoft autoenrollment profiles use is not supported yet.")
			}
		}
		u, err := st.Policies.Update(ctx, p)
		if err != nil {
			return err
		}
		if u == nil {
			return errutil.NotFound("Failed to update certificate policy")
		}
		updated = u
		return nil
	})
	return updated, err
}

func (s *Service) assertBoundProfilesStayValid(ctx context.Context, p *models.Policy, c models.Change) error {
	if c.CustomExtensions == nil && !c.ChangesNames() {
		return nil
	}
	profiles, err := s.deps.Store.BoundProfiles(ctx, p.ID())
	if err != nil {
		return err
	}
	after := models.RestorePolicy(p.Record())
	after.Apply(c)
	for _, profile := range profiles {
		if c.CustomExtensions != nil && profile.DeclaresCustomExtensions {
			return errutil.NotImplemented("Changing the custom extension rules of a policy whose profiles set default custom extensions is not supported yet.")
		}
		if !c.ChangesNames() {
			continue
		}
		if err := after.DefaultSANsError(profile.DefaultSANs); err != nil {
			return errutil.BadRequest("Certificate profile '%s' uses this policy and would no longer be valid. %s", profile.Slug, messageOf(err))
		}
	}
	return nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Policy, error) {
	p, err := s.findInActorOrg(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Access.Assert(ctx, actor, p.ProjectID(), p.ID(), p.Name(), ResourceDelete); err != nil {
		return nil, err
	}
	if err := s.assertNotInUse(ctx, p); err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Grants.DeleteAll(ctx, p.ProjectID(), p.ID()); err != nil {
			return err
		}
		return st.Policies.Delete(ctx, p.ID())
	})
	if err != nil {
		return nil, err
	}
	return p, nil
}

func (s *Service) assertNotInUse(ctx context.Context, p *models.Policy) error {
	used, err := s.deps.Store.IsInUse(ctx, p.ID())
	if err != nil || !used {
		return err
	}
	profiles, err := s.deps.Store.BoundProfiles(ctx, p.ID())
	if err != nil {
		return err
	}
	if len(profiles) == 0 {
		return errutil.Forbidden("Cannot delete policy '%s' as it is currently in use by one or more certificates. Please ensure no certificates are using this policy before deleting it.", p.Name())
	}
	names := make([]string, len(profiles))
	for i, profile := range profiles {
		names[i] = profile.Slug
		if names[i] == "" {
			names[i] = profile.ID
		}
	}
	return errutil.Forbidden("Cannot delete policy '%s' as it is currently in use by the following certificate profiles: %s. Please remove this policy from these profiles before deleting it.", p.Name(), strings.Join(names, ", "))
}

func messageOf(err error) string {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Message
	}
	return err.Error()
}
