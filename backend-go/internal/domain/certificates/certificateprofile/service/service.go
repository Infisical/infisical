// Package service holds the certificate profile use cases.
package service

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificateprofile/models"
	"github.com/infisical/api/internal/domain/certificates/certificateprofile/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Stores struct {
	Profiles store.Store
	Grants   GrantStore
}

// GrantStore removes the resource-scoped access grants of a profile.
type GrantStore interface {
	DeleteAll(ctx context.Context, projectID string, profileID uuid.UUID) error
}

// Permission reads the actor's Certificate Manager project permission on certificate profiles.
type Permission interface {
	CanRead(ctx context.Context, actor *auth.Identity, projectID, slug string) (bool, error)
	// AssertReadAny passes when the actor may read at least some profiles of the project.
	AssertReadAny(ctx context.Context, actor *auth.Identity, projectID string) error
	ReadableFilter(ctx context.Context, actor *auth.Identity, projectID string) (func(slug string) bool, error)
}

// ResourceAccess checks the actor's role on one profile (Manage Access).
type ResourceAccess interface {
	AssertDelete(ctx context.Context, actor *auth.Identity, projectID string, profileID uuid.UUID, slug string) error
}

// Applications answers for the PKI applications a profile is attached to.
type Applications interface {
	CanReadAnyAttached(ctx context.Context, actor *auth.Identity, projectID string, profileID uuid.UUID) (bool, error)
	AttachedNames(ctx context.Context, profileID uuid.UUID) ([]string, error)
	// AttachedProfileIDs checks the actor may read the application and lists the profiles attached to it.
	AttachedProfileIDs(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID) ([]uuid.UUID, error)
}

// Projects reads the org that owns a project.
type Projects interface {
	OrgID(ctx context.Context, projectID string) (*uuid.UUID, error)
}

// CAChains decrypts an EST CA chain sealed with the project's data key.
type CAChains interface {
	Decrypt(ctx context.Context, projectID string, encrypted []byte) (string, error)
}

type Deps struct {
	Store        store.Store
	Tx           pgtx.Runner[Stores]
	Permission   Permission
	Access       ResourceAccess
	Applications Applications
	Projects     Projects
	CAChains     CAChains
	SiteURL      string
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

func notFound(id uuid.UUID) error {
	return errutil.NotFound("Certificate profile with ID '%s' not found. List your organization's certificate profiles with GET /api/v1/cert-manager/certificate-profiles to find the right ID.", id)
}

func readDenied() error {
	return errutil.Forbidden("You are not allowed to read on certificate-profiles").WithName("PermissionDenied")
}

// assertRead lets the actor read the profile with the project permission, or through any application it is attached to.
func (s *Service) assertRead(ctx context.Context, actor *auth.Identity, projectID string, profileID uuid.UUID, slug string) error {
	ok, err := s.deps.Permission.CanRead(ctx, actor, projectID, slug)
	if err != nil || ok {
		return err
	}
	ok, err = s.deps.Applications.CanReadAnyAttached(ctx, actor, projectID, profileID)
	if err != nil {
		return err
	}
	if !ok {
		return readDenied()
	}
	return nil
}

// View is a profile with its configuration as the API shows it: secrets decrypted or dropped, endpoints resolved.
type View struct {
	*models.Details
	ESTCAChain       string
	ACMEDirectoryURL string
	SCEPEndpointURL  string
	SCEPChallengeURL string
}

// view resolves a profile's endpoints. A single profile shows them only for its own enrollment type; the list shows
// every configuration it has, as the TS service does.
func (s *Service) view(ctx context.Context, d *models.Details, onlyOwnEnrollment bool) *View {
	p := d.Profile
	v := &View{Details: d}
	if d.EST != nil && len(d.EST.EncryptedCAChain) > 0 {
		chain, err := s.deps.CAChains.Decrypt(ctx, p.ProjectID(), d.EST.EncryptedCAChain)
		if err != nil {
			s.logger.WarnContext(ctx, "failed to decrypt EST CA chain", "profileId", p.ID(), "error", err)
		} else {
			v.ESTCAChain = chain
		}
	}
	if d.ACME != nil && (!onlyOwnEnrollment || p.EnrollmentType() == models.EnrollmentACME) {
		v.ACMEDirectoryURL = fmt.Sprintf("%s/api/v1/cert-manager/acme/profiles/%s/directory", s.deps.SiteURL, p.ID())
	}
	if d.SCEP != nil && (!onlyOwnEnrollment || p.EnrollmentType() == models.EnrollmentSCEP) {
		v.SCEPEndpointURL = fmt.Sprintf("%s/scep/%s/pkiclient.exe", s.deps.SiteURL, p.ID())
		if d.SCEP.IsDynamic() {
			v.SCEPChallengeURL = fmt.Sprintf("%s/scep/%s/challenge", s.deps.SiteURL, p.ID())
		}
	}
	return v
}

type ListInput struct {
	ProjectID      string
	Offset, Limit  int
	Search         string
	EnrollmentType models.EnrollmentType
	IssuerType     models.IssuerType
	CAID           *uuid.UUID
	ApplicationID  *uuid.UUID
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) ([]*View, int, error) {
	filter := store.ListFilter{
		ProjectID: in.ProjectID, Search: in.Search, EnrollmentType: in.EnrollmentType, IssuerType: in.IssuerType, CAID: in.CAID,
	}
	canRead := func(string) bool { return true }
	// An application's members see the profiles attached to it; other actors are checked on the project.
	if in.ApplicationID != nil && (actor.Actor == auth.ActorTypeUser || actor.Actor == auth.ActorTypeIdentity) {
		ids, err := s.deps.Applications.AttachedProfileIDs(ctx, actor, in.ProjectID, *in.ApplicationID)
		if err != nil {
			return nil, 0, err
		}
		if len(ids) == 0 {
			return []*View{}, 0, nil
		}
		filter.IDs = ids
	} else {
		if err := s.deps.Permission.AssertReadAny(ctx, actor, in.ProjectID); err != nil {
			return nil, 0, err
		}
		var err error
		if canRead, err = s.deps.Permission.ReadableFilter(ctx, actor, in.ProjectID); err != nil {
			return nil, 0, err
		}
	}

	all, err := s.deps.Store.List(ctx, filter)
	if err != nil {
		return nil, 0, err
	}
	readable := []*View{}
	for _, d := range all {
		if canRead(d.Profile.Slug()) {
			readable = append(readable, &View{Details: d})
		}
	}
	total := len(readable)
	page := readable[min(in.Offset, total):min(in.Offset+in.Limit, total)]
	for i, v := range page {
		page[i] = s.view(ctx, v.Details, false)
	}
	return page, total, nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*View, error) {
	d, err := s.deps.Store.FindDetails(ctx, id)
	if err != nil {
		return nil, err
	}
	// A profile in another organization answers like a missing one, so the ID's existence is not confirmed.
	if d == nil || d.OrgID != actor.OrgID {
		return nil, notFound(id)
	}
	p := d.Profile
	if err := s.assertRead(ctx, actor, p.ProjectID(), p.ID(), p.Slug()); err != nil {
		return nil, err
	}

	return s.view(ctx, d, true), nil
}

func (s *Service) GetBySlug(ctx context.Context, actor *auth.Identity, projectID, slug string) (*models.Profile, error) {
	p, err := s.deps.Store.FindBySlug(ctx, projectID, slug)
	if err != nil {
		return nil, err
	}
	if p == nil {
		return nil, errutil.NotFound("Certificate profile named '%s' not found in this organization. List your organization's certificate profiles with GET /api/v1/cert-manager/certificate-profiles to find the right name.", slug)
	}
	if err := s.assertRead(ctx, actor, projectID, p.ID(), slug); err != nil {
		return nil, err
	}
	return p, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Profile, error) {
	p, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if p == nil {
		return nil, notFound(id)
	}
	orgID, err := s.deps.Projects.OrgID(ctx, p.ProjectID())
	if err != nil {
		return nil, err
	}
	if orgID == nil || *orgID != actor.OrgID {
		return nil, notFound(id)
	}
	if err := s.deps.Access.AssertDelete(ctx, actor, p.ProjectID(), p.ID(), p.Slug()); err != nil {
		return nil, err
	}
	names, err := s.deps.Applications.AttachedNames(ctx, id)
	if err != nil {
		return nil, err
	}
	if len(names) > 0 {
		return nil, attachedError(names)
	}

	var deleted *models.Profile
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Grants.DeleteAll(ctx, p.ProjectID(), id); err != nil {
			return err
		}
		deleted, err = st.Profiles.Delete(ctx, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, errutil.NotFound("Failed to delete certificate profile")
	}
	return deleted, nil
}

func attachedError(names []string) error {
	unique := slices.Compact(slices.Sorted(slices.Values(names)))
	list := strings.Join(unique[:min(5, len(unique))], ", ")
	if more := len(unique) - 5; more > 0 {
		list = fmt.Sprintf("%s, and %d more", list, more)
	}
	plural := "s"
	if len(unique) == 1 {
		plural = ""
	}
	return errutil.BadRequest("Cannot delete this certificate profile while it is attached to %d application%s (%s). Detach the profile from those applications first.", len(unique), plural, list)
}
