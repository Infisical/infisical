// Package service holds the PAM folder use cases. Folder access is never implicit: product admins create folders
// and become their admin, everyone else needs a folder or account role, and an org admin enters a folder only by
// an explicit, audited membership write (GrantAdminAccess).
// Spec: backend/src/ee/services/pam-folder/pam-folder-service.ts and pam-folder-router.ts.
package service

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/folder/models"
	"github.com/infisical/api/internal/domain/pam/folder/store"
	permmodels "github.com/infisical/api/internal/domain/pam/permission/models"
	permservice "github.com/infisical/api/internal/domain/pam/permission/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Stores struct {
	Folders store.Store
}

// Products checks the actor's membership on the PAM project; isAdmin is true for a PAM product admin.
type Products interface {
	Verify(ctx context.Context, actor *auth.Identity, projectID string) (isAdmin bool, err error)
}

// Permissions evaluates PAM resource roles.
type Permissions interface {
	GetPermission(ctx context.Context, caller permservice.Caller, projectID, folderID, accountID string) (*permmodels.Permission, error)
	ResourceIDsWithActions(ctx context.Context, caller permservice.Caller, projectID string, filter permmodels.ActionFilter) (permservice.ResourceIDs, error)
}

// OrgAdmins is true when the actor holds the org Admin role, directly or through a group.
type OrgAdmins interface {
	IsOrgAdmin(ctx context.Context, actor *auth.Identity) (bool, error)
}

// Limits returns the org's PAM folder cap: nil when there is none.
type Limits interface {
	AssertFolderWithin(ctx context.Context, orgID uuid.UUID, used func() (int, error)) error
}

// Cleanup removes what other domains hold for a folder, inside the delete's transaction.
type Cleanup interface {
	FolderDeleted(ctx context.Context, tx *pgtx.Tx, folderID uuid.UUID) error
}

// AdminAccessNotice is what the folder's admins are told when an org admin lets themselves in.
type AdminAccessNotice struct {
	OrgID      uuid.UUID
	ActorName  string
	FolderName string
	Recipients []store.Recipient
}

type Notifier interface {
	FolderAdminAccessIssued(ctx context.Context, notice AdminAccessNotice) error
}

// Events records the audit log and telemetry of a folder change.
type Events interface {
	Audit(ctx context.Context, actor *auth.Identity, projectID string, event Event)
	Track(ctx context.Context, actor *auth.Identity, event Event)
}

type Deps struct {
	Tx          pgtx.Runner[Stores]
	Folders     store.Store
	Products    Products
	Permissions Permissions
	OrgAdmins   OrgAdmins
	Limits      Limits
	Cleanup     Cleanup
	Notifier    Notifier
	Events      Events
	Logger      *slog.Logger
	// Now defaults to time.Now.
	Now func() time.Time
}

type Service struct {
	deps *Deps
}

func New(deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	if deps.Logger == nil {
		deps.Logger = slog.Default()
	}
	return &Service{deps: deps}
}

func actorOf(actor *auth.Identity) store.Actor {
	id := actor.ActorID
	if actor.Actor == auth.ActorTypeUser {
		return store.Actor{UserID: &id}
	}
	return store.Actor{IdentityID: &id}
}

func (s *Service) find(ctx context.Context, projectID string, id uuid.UUID) (*models.Folder, error) {
	f, err := s.deps.Folders.Find(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := models.AssertInProject(f, id, projectID); err != nil {
		return nil, err
	}
	return f, nil
}

func (s *Service) verifyProductAdmin(ctx context.Context, actor *auth.Identity, projectID string) error {
	isAdmin, err := s.deps.Products.Verify(ctx, actor, projectID)
	if err != nil {
		return err
	}
	if !isAdmin {
		return errutil.Forbidden("Only PAM product admins can perform this action")
	}
	return nil
}

func (s *Service) folderPermission(ctx context.Context, actor *auth.Identity, projectID string, folderID uuid.UUID) (*permmodels.Permission, error) {
	caller, err := permservice.CallerFrom(actor)
	if err != nil {
		return nil, err
	}
	return s.deps.Permissions.GetPermission(ctx, caller, projectID, folderID.String(), "")
}

func (s *Service) assertFolderAction(ctx context.Context, actor *auth.Identity, projectID string, folderID uuid.UUID, action permmodels.Action) error {
	p, err := s.folderPermission(ctx, actor, projectID, folderID)
	if err != nil {
		return err
	}
	return p.Assert(action)
}

func (s *Service) resourceIDs(ctx context.Context, actor *auth.Identity, projectID string, filter permmodels.ActionFilter) (permservice.ResourceIDs, error) {
	caller, err := permservice.CallerFrom(actor)
	if err != nil {
		return permservice.ResourceIDs{}, err
	}
	return s.deps.Permissions.ResourceIDsWithActions(ctx, caller, projectID, filter)
}

// canJoinFolders: joining is for a person holding the org Admin role itself, so it is no escalation; machine
// identities are excluded so entering a folder is always a human decision.
func (s *Service) canJoinFolders(ctx context.Context, actor *auth.Identity) (bool, error) {
	if actor.Actor != auth.ActorTypeUser {
		return false, nil
	}
	return s.deps.OrgAdmins.IsOrgAdmin(ctx, actor)
}

type ListInput struct {
	Search                  string
	OnlyAccessible          bool
	FilterByAction          *permmodels.Action
	IncludeNonMemberFolders bool
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string, in ListInput) ([]models.Listed, error) {
	if _, err := s.deps.Products.Verify(ctx, actor, projectID); err != nil {
		return nil, err
	}
	filter := permmodels.ActionFilter{AnyOf: []permmodels.Action{permmodels.ActionReadFolder, permmodels.ActionReadAccounts}}
	if in.FilterByAction != nil {
		filter = permmodels.ActionFilter{AnyOf: []permmodels.Action{*in.FilterByAction}}
	}
	ids, err := s.resourceIDs(ctx, actor, projectID, filter)
	if err != nil {
		return nil, err
	}
	accountIDs := ids.AccountIDs
	if in.FilterByAction != nil && *in.FilterByAction == permmodels.ActionCreateAccounts {
		accountIDs = nil
	}
	visible := []models.Listed{}
	if len(ids.FolderIDs) > 0 || len(accountIDs) > 0 {
		visible, err = s.deps.Folders.List(ctx, projectID, store.ListFilter{
			FolderIDs: ids.FolderIDs, AccountIDs: accountIDs, Search: in.Search, OnlyAccessible: in.OnlyAccessible,
		})
		if err != nil {
			return nil, err
		}
	}
	if !in.IncludeNonMemberFolders || in.FilterByAction != nil {
		return visible, nil
	}
	canJoin, err := s.canJoinFolders(ctx, actor)
	if err != nil || !canJoin {
		return visible, err
	}

	all, err := s.deps.Folders.List(ctx, projectID, store.ListFilter{Search: in.Search, OnlyAccessible: in.OnlyAccessible})
	if err != nil {
		return nil, err
	}
	admin, err := s.resourceIDs(ctx, actor, projectID, permmodels.ActionFilter{AllOf: []permmodels.Action{permmodels.ActionManageMembers}})
	if err != nil {
		return nil, err
	}
	visibleByID := make(map[uuid.UUID]models.Listed, len(visible))
	for _, f := range visible {
		visibleByID[f.ID] = f
	}
	// A visible folder keeps the row the caller normally gets, whose account count covers only what they reach.
	for i, f := range all {
		access := models.CallerAccessNone
		v, isVisible := visibleByID[f.ID]
		switch {
		case slices.Contains(admin.FolderIDs, f.ID.String()):
			access = models.CallerAccessAdmin
		case isVisible:
			access = models.CallerAccessMember
		}
		if isVisible {
			all[i] = v
		}
		all[i].CallerAccess = &access
	}
	return all, nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*models.Listed, error) {
	if err := s.assertFolderAction(ctx, actor, projectID, id, permmodels.ActionReadFolder); err != nil {
		return nil, err
	}
	f, err := s.find(ctx, projectID, id)
	if err != nil {
		return nil, err
	}
	n, err := s.deps.Folders.CountAccounts(ctx, id)
	if err != nil {
		return nil, err
	}
	return &models.Listed{Folder: *f, AccountCount: n}, nil
}

// FolderPermissions is the caller's packed rules on a folder and, for a member manager only, its memberships.
type FolderPermissions struct {
	Rules       [][]string
	Memberships []permmodels.Membership
}

func (s *Service) Permissions(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*FolderPermissions, error) {
	if _, err := s.find(ctx, projectID, id); err != nil {
		return nil, err
	}
	p, err := s.folderPermission(ctx, actor, projectID, id)
	if err != nil {
		return nil, err
	}
	if err := p.Assert(permmodels.ActionReadFolder); err != nil {
		return nil, err
	}
	out := &FolderPermissions{Rules: p.Pack(), Memberships: []permmodels.Membership{}}
	// Read-only roles must not enumerate members.
	if p.Can(permmodels.ActionManageMembers) {
		out.Memberships = p.Memberships()
	}
	return out, nil
}

type CreateInput struct {
	Name        string
	Description *string
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, projectID string, in CreateInput) (*models.Folder, error) {
	if err := s.verifyProductAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	err := s.deps.Limits.AssertFolderWithin(ctx, actor.OrgID, func() (int, error) {
		return s.deps.Folders.CountInOrgTree(ctx, actor.RootOrgID)
	})
	if err != nil {
		return nil, err
	}
	var folder *models.Folder
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		f, err := st.Folders.Create(ctx, projectID, in.Name, in.Description)
		if err != nil {
			return err
		}
		if f == nil {
			return models.AlreadyExists(in.Name)
		}
		if _, err := st.Folders.AddAdmin(ctx, actor.OrgID, projectID, f.ID, actorOf(actor)); err != nil {
			return err
		}
		folder = f
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.deps.Events.Audit(ctx, actor, projectID, Event{Kind: EventCreated, Folder: folder, Description: folder.Description})
	s.deps.Events.Track(ctx, actor, Event{Kind: EventCreated, Folder: folder})
	return folder, nil
}

type UpdateInput struct {
	Name *string
	// DescriptionSet is true when the request carried description, Description nil then clearing it.
	DescriptionSet bool
	Description    *string
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, in UpdateInput) (*models.Folder, error) {
	if err := s.assertFolderAction(ctx, actor, projectID, id, permmodels.ActionEditFolder); err != nil {
		return nil, err
	}
	if _, err := s.find(ctx, projectID, id); err != nil {
		return nil, err
	}
	change := models.Update{Name: in.Name}
	if in.DescriptionSet {
		change.Description, change.ClearDescription = in.Description, in.Description == nil
	}
	f, nameTaken, err := s.deps.Folders.Update(ctx, id, change)
	if err != nil {
		return nil, err
	}
	if nameTaken {
		return nil, models.AlreadyExists(*in.Name)
	}
	if f == nil {
		return nil, models.NotFound(id)
	}
	s.deps.Events.Audit(ctx, actor, projectID, Event{Kind: EventUpdated, Folder: f, Name: in.Name, Description: in.Description})
	s.deps.Events.Track(ctx, actor, Event{Kind: EventUpdated, Folder: f})
	return f, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*models.Folder, error) {
	if err := s.assertFolderAction(ctx, actor, projectID, id, permmodels.ActionDeleteFolder); err != nil {
		return nil, err
	}
	existing, err := s.find(ctx, projectID, id)
	if err != nil {
		return nil, err
	}
	n, err := s.deps.Folders.CountAccounts(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := existing.AssertDeletable(n); err != nil {
		return nil, err
	}
	var deleted *models.Folder
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := st.Folders.DeleteMembers(ctx, id); err != nil {
			return err
		}
		if err := s.deps.Cleanup.FolderDeleted(ctx, tx, id); err != nil {
			return err
		}
		deleted, err = st.Folders.Delete(ctx, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, models.NotFound(id)
	}
	s.deps.Events.Audit(ctx, actor, projectID, Event{Kind: EventDeleted, Folder: deleted})
	s.deps.Events.Track(ctx, actor, Event{Kind: EventDeleted, Folder: deleted})
	return deleted, nil
}

// AdminAccess is the membership GrantAdminAccess wrote; PreviousRole is the active role it replaced.
type AdminAccess struct {
	Folder       *models.Folder
	Member       *store.Member
	PreviousRole *string
}

func alreadyAdmin(f *models.Folder) error {
	return errutil.Conflict("You're already an admin of folder \"%s\"", f.Name)
}

func (s *Service) GrantAdminAccess(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*AdminAccess, error) {
	if _, err := s.deps.Products.Verify(ctx, actor, projectID); err != nil {
		return nil, err
	}
	canJoin, err := s.canJoinFolders(ctx, actor)
	if err != nil {
		return nil, err
	}
	if !canJoin {
		return nil, errutil.Forbidden("Only organization admins can join a PAM folder as admin")
	}
	folder, err := s.find(ctx, projectID, id)
	if err != nil {
		return nil, err
	}
	// Same test the folder list uses for callerAccess, so a temporary or group-held admin is refused too.
	admin, err := s.resourceIDs(ctx, actor, projectID, permmodels.ActionFilter{AllOf: []permmodels.Action{permmodels.ActionManageMembers}})
	if err != nil {
		return nil, err
	}
	if slices.Contains(admin.FolderIDs, id.String()) {
		return nil, alreadyAdmin(folder)
	}

	result := &AdminAccess{Folder: folder}
	now := s.deps.Now()
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		// Locked so a concurrent join waits for this one and then sees its admin role.
		existing, err := st.Folders.LockMember(ctx, projectID, id, actorOf(actor))
		if err != nil {
			return err
		}
		if existing == nil {
			m, err := st.Folders.AddAdmin(ctx, actor.OrgID, projectID, id, actorOf(actor))
			if err != nil {
				return err
			}
			if m == nil {
				return errutil.Conflict("Your access to folder \"%s\" changed while this request was running. Refresh and try again.", folder.Name)
			}
			result.Member = m
			return nil
		}
		var active []store.Role
		if existing.IsActive {
			for _, r := range existing.Roles {
				if !r.IsTemporary || (r.EndsAt != nil && r.EndsAt.After(now)) {
					active = append(active, r)
				}
			}
		}
		for _, r := range active {
			if r.Role == string(permmodels.ResourceRoleAdmin) {
				return alreadyAdmin(folder)
			}
		}
		if err := st.Folders.MakeAdmin(ctx, existing.ID); err != nil {
			return err
		}
		if len(active) > 0 {
			result.PreviousRole = &active[0].Role
		}
		result.Member = existing
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.deps.Events.Audit(ctx, actor, projectID, Event{Kind: EventOrgAdminAccess, Folder: folder, PreviousRole: result.PreviousRole})
	s.notifyFolderAdmins(ctx, actor, folder)
	return result, nil
}

// notifyFolderAdmins never fails the request: the access is already granted and audited.
func (s *Service) notifyFolderAdmins(ctx context.Context, actor *auth.Identity, folder *models.Folder) {
	ctx = context.WithoutCancel(ctx)
	go func() {
		if err := s.notify(ctx, actor, folder); err != nil {
			s.deps.Logger.ErrorContext(ctx, fmt.Sprintf("Failed to notify folder admins of an org admin joining [folderId=%s]", folder.ID), slog.Any("error", err))
		}
	}()
}

func (s *Service) notify(ctx context.Context, actor *auth.Identity, folder *models.Folder) error {
	admins, err := s.deps.Folders.ListAdminRecipients(ctx, folder.ProjectID, folder.ID, s.deps.Now())
	if err != nil {
		return err
	}
	admins = slices.DeleteFunc(admins, func(r store.Recipient) bool { return r.UserID == actor.ActorID })
	if len(admins) == 0 {
		return nil
	}
	name := "An organization admin"
	if u, err := s.deps.Folders.FindUser(ctx, actor.ActorID); err != nil {
		return err
	} else if u != nil && u.Email != "" {
		name = u.Email
	} else if u != nil && u.Username != "" {
		name = u.Username
	}
	return s.deps.Notifier.FolderAdminAccessIssued(ctx, AdminAccessNotice{OrgID: actor.OrgID, ActorName: name, FolderName: folder.Name, Recipients: admins})
}
