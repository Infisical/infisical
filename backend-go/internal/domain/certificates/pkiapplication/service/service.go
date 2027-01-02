// Package service holds the PKI application use cases: create, read, list, update and delete an
// application, attach and detach its certificate profiles, and the application permission every
// application route checks.
// Spec: backend/src/services/pki-application/pki-application-service.ts.
package service

import (
	"context"
	"errors"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/store"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Project permission subjects and actions this service checks.
const (
	projectSubApplication        = "certificate-application"
	projectSubCertificateProfile = "certificate-profiles"
	projectActionCreate          = "create"
	projectActionList            = "list"
	projectActionAttachProfiles  = "manage-application-attachments"
)

// ProjectPermissions resolves the actor's Certificate Manager project permission.
type ProjectPermissions interface {
	ProjectPermission(ctx context.Context, actor *auth.Identity, projectID string) (*ProjectPermission, error)
}

// ProjectAccess is what the actor holds in the project, for building an application permission.
type ProjectAccess struct {
	// IsAdmin is true when the actor holds the admin role, built-in or a custom role slugged admin.
	IsAdmin bool
	// IsMember is true when a role other than no-access is in force.
	IsMember bool
}

// ProjectMembership reads what the actor holds in the project and its organization.
type ProjectMembership interface {
	// FindProjectAccess returns nil when the actor holds no membership in the project. It refuses a
	// project of another organization or of another type.
	FindProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) (*ProjectAccess, error)
	AssertOrgMember(ctx context.Context, actor *auth.Identity) error
}

// ApplicationGrants reads the actor's memberships on one application.
type ApplicationGrants interface {
	ApplicationGrants(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID) (models.Grants, error)
}

// Limits reads the organization's resource caps.
type Limits interface {
	ResourceLimits(ctx context.Context, orgID uuid.UUID) (license.ResourceLimits, error)
}

// ApprovalScopes removes the approval policies and requests of a deleted application, in its transaction.
type ApprovalScopes interface {
	PurgeApplication(ctx context.Context, tx *pgtx.Tx, applicationID uuid.UUID) error
	// RemoveApplicationApprover drops a user or group from the approver steps of the application's
	// policies, in the caller's transaction.
	RemoveApplicationApprover(ctx context.Context, tx *pgtx.Tx, projectID string, applicationID uuid.UUID, userID, groupID *uuid.UUID) error
}

// MemberDirectory reads the users, machine identities and groups members are.
type MemberDirectory interface {
	// Details returns what identifies each actor found among ids.
	Details(ctx context.Context, kind models.MemberKind, ids []uuid.UUID) (map[uuid.UUID]models.MemberDetails, error)
	// UserIDsByUsername returns the users with the usernames, keyed by username.
	UserIDsByUsername(ctx context.Context, usernames []string) (map[string]uuid.UUID, error)
}

// Alerts deletes alerts in the caller's transaction.
type Alerts interface {
	DeleteForResource(ctx context.Context, tx *pgtx.Tx, resourceType, resourceID string) error
	DeleteByIDs(ctx context.Context, tx *pgtx.Tx, ids []string) error
}

// Stores are the stores a transaction binds.
type Stores struct {
	Applications store.Store
}

type Deps struct {
	Store              store.Store
	Tx                 pgtx.Runner[Stores]
	ProjectPermissions ProjectPermissions
	ProjectMembership  ProjectMembership
	ApplicationGrants  ApplicationGrants
	Limits             Limits
	Approvals          ApprovalScopes
	Alerts             Alerts
	Members            MemberDirectory
	CertificateKeys    CertificateKeys
	Plans              Plans
	SCEPCAs            SCEPCAs
	// SaltRounds is the bcrypt cost for EST passphrases and ACME EAB secrets.
	SaltRounds int
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "pki-application")), deps: deps}
}

// mustFind loads the application, refusing one missing or in another project.
func (s *Service) mustFind(ctx context.Context, projectID string, id uuid.UUID) (*models.Application, error) {
	app, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if app == nil || !app.BelongsTo(projectID) {
		return nil, models.NotFoundByID(id)
	}
	return app, nil
}

func nameTaken(err error, name string) error {
	if errors.Is(err, store.ErrNameTaken) {
		return models.NameTaken(name)
	}
	return err
}

type CreateInput struct {
	ProjectID   string
	Name        string
	Description *string
	ProfileIDs  []uuid.UUID
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.Application, error) {
	permission, err := s.deps.ProjectPermissions.ProjectPermission(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(projectActionCreate, projectSubApplication, nil); err != nil {
		return nil, err
	}
	app, err := models.NewApplication(in.ProjectID, in.Name, in.Description)
	if err != nil {
		return nil, err
	}
	existing, err := s.deps.Store.FindByName(ctx, in.ProjectID, in.Name)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, models.NameTaken(in.Name)
	}
	if err := s.assertRoomForApplication(ctx, actor.OrgID); err != nil {
		return nil, err
	}
	if len(in.ProfileIDs) > 0 {
		if err := s.assertCanAttach(ctx, permission, in.ProjectID, in.ProfileIDs); err != nil {
			return nil, err
		}
	}

	var created *models.Application
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		var err error
		if created, err = st.Applications.Create(ctx, app); err != nil {
			return err
		}
		if err := st.Applications.AttachProfiles(ctx, created.ID(), in.ProfileIDs); err != nil {
			return err
		}
		kind, ok := actorKind(actor)
		if !ok {
			return nil
		}
		return st.Applications.AddCreatorMembership(ctx, store.CreatorMembership{
			OrgID: actor.OrgID, ProjectID: in.ProjectID, ApplicationID: created.ID(), ActorKind: kind, ActorID: actor.ActorID,
		})
	})
	if err != nil {
		return nil, nameTaken(err, in.Name)
	}
	return created, nil
}

func actorKind(actor *auth.Identity) (store.ActorKind, bool) {
	switch actor.Actor {
	case auth.ActorTypeUser:
		return store.ActorUser, true
	case auth.ActorTypeIdentity:
		return store.ActorIdentity, true
	}
	return "", false
}

func (s *Service) assertRoomForApplication(ctx context.Context, orgID uuid.UUID) error {
	limits, err := s.deps.Limits.ResourceLimits(ctx, orgID)
	if err != nil {
		return err
	}
	if limits.Max(license.ResourcePkiApplicationsPerOrg) == nil {
		return nil
	}
	used, err := s.deps.Store.CountInOrgTree(ctx, orgID)
	if err != nil {
		return err
	}
	return limits.AssertWithin(license.ResourcePkiApplicationsPerOrg, used, 1, models.LimitMessage)
}

// assertCanAttach refuses profiles outside the project, then any the actor may not attach.
func (s *Service) assertCanAttach(ctx context.Context, permission *ProjectPermission, projectID string, profileIDs []uuid.UUID) error {
	profiles, err := s.deps.Store.FindProjectProfiles(ctx, projectID, profileIDs)
	if err != nil {
		return err
	}
	if len(profiles) != len(profileIDs) {
		return models.ProfilesOutsideProject()
	}
	for _, profile := range profiles {
		if err := permission.Assert(projectActionAttachProfiles, projectSubCertificateProfile, map[string]any{"slug": profile.Slug}); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) GetByID(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*models.Application, error) {
	app, err := s.mustFind(ctx, projectID, id)
	if err != nil {
		return nil, err
	}
	if err := s.assertApplication(ctx, actor, projectID, id, models.ActionRead); err != nil {
		return nil, err
	}
	return app, nil
}

func (s *Service) GetByName(ctx context.Context, actor *auth.Identity, projectID, name string) (*models.Application, error) {
	app, err := s.deps.Store.FindByName(ctx, projectID, name)
	if err != nil {
		return nil, err
	}
	if app == nil {
		return nil, models.NotFoundByName(name)
	}
	if err := s.assertApplication(ctx, actor, projectID, app.ID(), models.ActionRead); err != nil {
		return nil, err
	}
	return app, nil
}

type ListInput struct {
	ProjectID string
	Filter    models.ListFilter
	// OnlyMember lists only the applications the actor is a member of, even for a project admin.
	OnlyMember bool
}

// ListedApplication is a list row with whether the actor is a member of the application.
type ListedApplication struct {
	models.ListItem
	IsMember bool
}

type ListResult struct {
	Applications []ListedApplication
	Total        int
}

// List shows a project admin every application, and anyone else the applications they are a member of.
func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) (*ListResult, error) {
	permission, err := s.deps.ProjectPermissions.ProjectPermission(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(projectActionList, projectSubApplication, nil); err != nil {
		return nil, err
	}
	kind, _ := actorKind(actor)
	memberIDs, err := s.deps.Store.MemberApplicationIDs(ctx, in.ProjectID, kind, actor.ActorID)
	if err != nil {
		return nil, err
	}
	isMember := make(map[uuid.UUID]bool, len(memberIDs))
	for _, id := range memberIDs {
		isMember[id] = true
	}

	filter := in.Filter
	if !permission.IsAdmin || in.OnlyMember {
		scoped := []uuid.UUID{}
		seen := map[uuid.UUID]bool{}
		for _, id := range memberIDs {
			if !seen[id] && inFilter(id, in.Filter.ApplicationIDs) {
				seen[id] = true
				scoped = append(scoped, id)
			}
		}
		if len(scoped) == 0 {
			return &ListResult{Applications: []ListedApplication{}, Total: 0}, nil
		}
		filter.ApplicationIDs = scoped
	}

	items, err := s.deps.Store.List(ctx, in.ProjectID, filter)
	if err != nil {
		return nil, err
	}
	total, err := s.deps.Store.Count(ctx, in.ProjectID, filter.Search, filter.ApplicationIDs)
	if err != nil {
		return nil, err
	}
	listed := make([]ListedApplication, len(items))
	for i, item := range items {
		listed[i] = ListedApplication{ListItem: item, IsMember: isMember[item.Application.ID]}
	}
	return &ListResult{Applications: listed, Total: total}, nil
}

func inFilter(id uuid.UUID, ids []uuid.UUID) bool {
	if ids == nil {
		return true
	}
	for _, candidate := range ids {
		if candidate == id {
			return true
		}
	}
	return false
}

type UpdateInput struct {
	ProjectID string
	ID        uuid.UUID
	Name      *string
	// SetDescription replaces the description with Description, which may be nil to clear it.
	SetDescription bool
	Description    *string
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*models.Application, error) {
	app, err := s.mustFind(ctx, in.ProjectID, in.ID)
	if err != nil {
		return nil, err
	}
	if err := s.assertApplication(ctx, actor, in.ProjectID, in.ID, models.ActionEdit); err != nil {
		return nil, err
	}
	if in.Name != nil && *in.Name != "" && app.IsRenamedBy(*in.Name) {
		collision, err := s.deps.Store.FindByName(ctx, in.ProjectID, *in.Name)
		if err != nil {
			return nil, err
		}
		if collision != nil {
			return nil, models.NameTaken(*in.Name)
		}
	}
	if in.Name != nil {
		if err := app.Rename(*in.Name); err != nil {
			return nil, err
		}
	}
	if in.SetDescription {
		if err := app.Describe(in.Description); err != nil {
			return nil, err
		}
	}
	updated, err := s.deps.Store.Save(ctx, app)
	if err != nil {
		name := ""
		if in.Name != nil {
			name = *in.Name
		}
		return nil, nameTaken(err, name)
	}
	if updated == nil {
		return nil, models.NotFoundByID(in.ID)
	}
	return updated, nil
}

// Delete removes the application with its memberships, approval policies and requests, and the
// alerts left with nothing to watch.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*models.Application, error) {
	app, err := s.mustFind(ctx, projectID, id)
	if err != nil {
		return nil, err
	}
	if err := s.assertApplication(ctx, actor, projectID, id, models.ActionDelete); err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		apps := st.Applications
		if err := apps.LockForDelete(ctx, app.ProjectID()); err != nil {
			return err
		}
		if err := apps.LockByID(ctx, id); err != nil {
			return err
		}
		syncs, err := apps.ProjectSyncs(ctx, app.ProjectID(), &id, nil)
		if err != nil {
			return err
		}
		if err := apps.DeleteMemberships(ctx, id); err != nil {
			return err
		}
		if err := s.deps.Approvals.PurgeApplication(ctx, tx, id); err != nil {
			return err
		}
		if err := s.deps.Alerts.DeleteForResource(ctx, tx, models.AlertResourceApplication, id.String()); err != nil {
			return err
		}
		if err := s.deleteAlertsTargetingOnly(ctx, tx, apps, app.ProjectID(), id); err != nil {
			return err
		}
		syncIDs := make([]string, len(syncs))
		for i, sync := range syncs {
			syncIDs[i] = sync.ID
		}
		if err := s.reapOrphanedSyncAlerts(ctx, tx, apps, app.ProjectID(), id, syncIDs); err != nil {
			return err
		}
		return apps.Delete(ctx, id)
	})
	if err != nil {
		return nil, err
	}
	return app, nil
}

func (s *Service) deleteAlertsTargetingOnly(ctx context.Context, tx *pgtx.Tx, apps store.Store, projectID string, id uuid.UUID) error {
	alerts, err := apps.ListAlertsForUpdate(ctx, projectID, models.AlertResourceCertManager)
	if err != nil {
		return err
	}
	cleanup := models.NewOnlyResourceCleanup(alerts, "applicationIds", id.String())
	var live []string
	if others := cleanup.OtherIDs(); len(others) > 0 {
		if live, err = apps.FindLiveIDs(ctx, projectID, others); err != nil {
			return err
		}
	}
	return s.deps.Alerts.DeleteByIDs(ctx, tx, cleanup.AlertIDs(live))
}

func (s *Service) reapOrphanedSyncAlerts(ctx context.Context, tx *pgtx.Tx, apps store.Store, projectID string, id uuid.UUID, syncIDs []string) error {
	alerts, err := apps.ListAlertsForUpdate(ctx, projectID, models.AlertResourcePkiSync)
	if err != nil {
		return err
	}
	cleanup := models.NewSyncAlertCleanup(alerts, []string{id.String()}, syncIDs)
	candidateApps, candidateSyncs := cleanup.CandidateIDs()
	var liveApps []string
	if len(candidateApps) > 0 {
		if liveApps, err = apps.FindLiveIDs(ctx, projectID, candidateApps); err != nil {
			return err
		}
	}
	var liveSyncs []models.SyncRef
	if len(candidateSyncs) > 0 {
		if liveSyncs, err = apps.ProjectSyncs(ctx, projectID, nil, candidateSyncs); err != nil {
			return err
		}
	}
	return s.deps.Alerts.DeleteByIDs(ctx, tx, cleanup.AlertIDs(liveApps, liveSyncs))
}

func (s *Service) ListProfiles(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) ([]models.Profile, error) {
	if _, err := s.mustFind(ctx, projectID, id); err != nil {
		return nil, err
	}
	if err := s.assertApplication(ctx, actor, projectID, id, models.ActionRead); err != nil {
		return nil, err
	}
	return s.deps.Store.ListProfiles(ctx, id)
}

// AttachProfiles attaches the profiles not attached yet and returns every attached profile.
func (s *Service) AttachProfiles(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, profileIDs []uuid.UUID) ([]models.Profile, *models.Application, error) {
	app, err := s.mustFind(ctx, projectID, id)
	if err != nil {
		return nil, nil, err
	}
	if err := s.assertApplication(ctx, actor, projectID, id, models.ActionManageProfiles); err != nil {
		return nil, nil, err
	}
	profiles, err := s.deps.Store.FindProjectProfiles(ctx, projectID, profileIDs)
	if err != nil {
		return nil, nil, err
	}
	if len(profiles) != len(profileIDs) {
		return nil, nil, models.ProfilesOutsideProject()
	}
	permission, err := s.deps.ProjectPermissions.ProjectPermission(ctx, actor, projectID)
	if err != nil {
		return nil, nil, err
	}
	for _, profile := range profiles {
		if err := permission.Assert(projectActionAttachProfiles, projectSubCertificateProfile, map[string]any{"slug": profile.Slug}); err != nil {
			return nil, nil, err
		}
	}
	var attached []models.Profile
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		existing, err := st.Applications.ListProfiles(ctx, id)
		if err != nil {
			return err
		}
		if err := st.Applications.AttachProfiles(ctx, id, models.MissingProfiles(profileIDs, existing)); err != nil {
			return err
		}
		attached, err = st.Applications.ListProfiles(ctx, id)
		return err
	})
	if err != nil {
		return nil, nil, err
	}
	return attached, app, nil
}

// DetachProfile detaches a profile no certificate sync of the application selects certificates by.
func (s *Service) DetachProfile(ctx context.Context, actor *auth.Identity, projectID string, id, profileID uuid.UUID) (*models.Application, error) {
	app, err := s.mustFind(ctx, projectID, id)
	if err != nil {
		return nil, err
	}
	if err := s.assertApplication(ctx, actor, projectID, id, models.ActionManageProfiles); err != nil {
		return nil, err
	}
	attached, err := s.deps.Store.HasProfile(ctx, id, profileID)
	if err != nil {
		return nil, err
	}
	if !attached {
		return nil, models.ProfileNotAttached(id, profileID)
	}
	profiles, err := s.deps.Store.FindProjectProfiles(ctx, projectID, []uuid.UUID{profileID})
	if err != nil {
		return nil, err
	}
	if len(profiles) == 0 {
		return nil, models.ProfileNotFound(profileID)
	}
	permission, err := s.deps.ProjectPermissions.ProjectPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(projectActionAttachProfiles, projectSubCertificateProfile, map[string]any{"slug": profiles[0].Slug}); err != nil {
		return nil, err
	}
	syncs, err := s.deps.Store.ApplicationSyncs(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := models.CheckProfileNotFilteredBySyncs(profileID, syncs); err != nil {
		return nil, err
	}
	if err := s.deps.Store.DetachProfile(ctx, id, profileID); err != nil {
		return nil, err
	}
	return app, nil
}

// Permissions returns what the actor may do on the application, for the UI.
func (s *Service) Permissions(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*models.Permission, error) {
	if _, err := s.mustFind(ctx, projectID, id); err != nil {
		return nil, err
	}
	permission, err := s.ApplicationPermission(ctx, actor, projectID, id)
	if err != nil {
		return nil, err
	}
	if err := assertRules(permission.Rules, models.ActionRead, models.SubApplication, nil); err != nil {
		return nil, err
	}
	return permission, nil
}
