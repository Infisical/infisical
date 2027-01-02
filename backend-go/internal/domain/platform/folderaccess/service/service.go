package service

import (
	"context"
	"errors"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/nanoid"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Permission interface {
	FolderRules(context.Context, *auth.Identity, string) (*casl.Ability, error)
}
type Plan interface {
	FolderRBAC(context.Context, uuid.UUID) bool
}
type Targets interface {
	FolderTarget(context.Context, uuid.UUID, string, access.Actor) (member, admin bool, err error)
}
type Effects interface {
	FolderGrantChanged(context.Context, *auth.Identity, string, *models.Grant) error
}

type Deps struct {
	Store        store.Store
	Tx           pgtx.Runner[store.Store]
	Permission   Permission
	Plan         Plan
	Targets      Targets
	Effects      Effects
	Roster       store.Roster
	MemberRoles  MemberRoles
	AuditAccess  AuditAccess
	AuditEffects AuditEffects
	AuditData    AuditData
}

type Service struct{ deps Deps }

func New(_ context.Context, _ *slog.Logger, deps *Deps) *Service { return &Service{*deps} }

type Location struct{ ProjectID, Environment, Path string }

func (s *Service) rules(ctx context.Context, actor *auth.Identity, project string) (*casl.Ability, error) {
	if !s.deps.Plan.FolderRBAC(ctx, actor.OrgID) {
		return nil, errutil.BadRequest("Failed to access folder access controls due to plan restriction. Upgrade your Infisical plan.")
	}
	return s.deps.Permission.FolderRules(ctx, actor, project)
}

func (s *Service) managedFolder(ctx context.Context, actor *auth.Identity, loc Location) (*models.Folder, *casl.Ability, error) {
	rules, err := s.rules(ctx, actor, loc.ProjectID)
	if err != nil {
		return nil, nil, err
	}
	path, err := models.CanonicalPath(loc.Path)
	if err != nil {
		return nil, nil, err
	}
	folder, err := s.deps.Store.FindFolder(ctx, loc.ProjectID, loc.Environment, path)
	if err != nil {
		return nil, nil, err
	}
	if folder == nil {
		return nil, nil, errutil.NotFound("Folder at path '%s' not found in environment with slug '%s' in project with ID '%s'", loc.Path, loc.Environment, loc.ProjectID)
	}
	if folder.Reserved {
		return nil, nil, errutil.BadRequest("Folder access cannot be granted on a reserved system folder.")
	}
	if err := rules.Assert(models.ManageAccess, project.SubSecretFolders, map[string]any{"environment": folder.Environment, "secretPath": folder.Path}); err != nil {
		return nil, nil, err
	}
	return folder, rules, nil
}

func targetLabel(holder access.Actor) string {
	if holder.Kind == access.ActorUser {
		return "User"
	}
	return "Machine identity"
}
func (s *Service) eligible(ctx context.Context, actor *auth.Identity, project string, holder access.Actor) error {
	member, admin, err := s.deps.Targets.FolderTarget(ctx, actor.OrgID, project, holder)
	if err != nil {
		return err
	}
	if !member {
		return errutil.NotFound("%s with ID '%s' is not a member of project with ID '%s'", targetLabel(holder), holder.ID, project)
	}
	if admin {
		return errutil.BadRequest("%s with ID '%s' has the project admin role. Project admins already have full access to every folder, so folder access cannot be granted to them.", targetLabel(holder), holder.ID)
	}
	return nil
}

func assertSubtree(rules *casl.Ability, folder *models.Folder, remove bool) error {
	subtree := casl.Rule{Action: casl.StringList{models.ManageAccess}, Subject: casl.StringList{project.SubSecretFolders}, Conditions: map[string]any{"environment": folder.Environment, "secretPath": map[string]any{"$glob": models.Subtree(folder.Path)}}}
	subset := casl.MustAbility([]casl.Rule{subtree})
	for _, r := range rules.RulesFor(models.ManageAccess, project.SubSecretFolders) {
		candidate := subtree
		candidate.Conditions, candidate.Inverted = r.Conditions, r.Inverted
		if r.Inverted {
			if len(casl.ValidatePermissionBoundary(casl.MustAbility([]casl.Rule{subtree, candidate}), subset)) > 0 {
				break
			}
		} else if len(casl.ValidatePermissionBoundary(casl.MustAbility([]casl.Rule{candidate}), subset)) == 0 {
			return nil
		}
	}
	if remove {
		return errutil.Forbidden("Removing folder access that applies to subfolders requires permission to manage access on '%s' and every folder below it in environment with slug '%s'. Ask someone who can manage access on all of its subfolders to remove it.", folder.Path, folder.Environment).WithName("RecursiveFolderAccessNotAllowed")
	}
	return errutil.Forbidden("Applying folder access to subfolders requires permission to manage access on '%s' and every folder below it in environment with slug '%s'. Grant access on this folder only, or ask someone who can manage access on all of its subfolders.", folder.Path, folder.Environment).WithName("RecursiveFolderAccessNotAllowed")
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, loc Location, holder access.Actor, role models.Role, window *models.Window, recursive bool) (*models.Grant, error) {
	if err := models.AssertFullAccessPermanent(role, window != nil); err != nil {
		return nil, err
	}
	folder, rules, err := s.managedFolder(ctx, actor, loc)
	if err != nil {
		return nil, err
	}
	if recursive {
		if err := assertSubtree(rules, folder, false); err != nil {
			return nil, err
		}
	}
	if err := s.eligible(ctx, actor, loc.ProjectID, holder); err != nil {
		return nil, err
	}
	var result *models.Grant
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		existing, err := st.LockGrant(ctx, loc.ProjectID, folder.ID, holder)
		if err != nil {
			return err
		}
		if existing != nil {
			return store.ErrDuplicate
		}
		result, err = st.Insert(ctx, models.RestoreGrant(models.GrantRecord{Name: strings.ToLower(nanoid.AlphaNumeric(8)), ProjectID: loc.ProjectID, Folder: *folder, Holder: holder, Role: role, Window: window, Recursive: recursive}))
		if err != nil {
			return err
		}
		return st.BumpFolderVersion(ctx, loc.ProjectID)
	})
	if errors.Is(err, store.ErrDuplicate) {
		return nil, errutil.BadRequest("%s with ID '%s' already has folder access on this folder with the '%s' role or another one. Update the existing access instead of creating a new one.", targetLabel(holder), holder.ID, role)
	}
	return s.finish(ctx, actor, "create", result, err)
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, loc Location, holder access.Actor, changes models.Changes) (*models.Grant, error) {
	return s.change(ctx, actor, loc, holder, &changes)
}
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, loc Location, holder access.Actor) (*models.Grant, error) {
	return s.change(ctx, actor, loc, holder, nil)
}

func (s *Service) change(ctx context.Context, actor *auth.Identity, loc Location, holder access.Actor, changes *models.Changes) (*models.Grant, error) {
	folder, rules, err := s.managedFolder(ctx, actor, loc)
	if err != nil {
		return nil, err
	}
	remove := changes == nil
	action := "delete"
	if !remove {
		action = "update"
		if err := s.eligible(ctx, actor, loc.ProjectID, holder); err != nil {
			return nil, err
		}
	}
	var result *models.Grant
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		existing, err := st.LockGrant(ctx, loc.ProjectID, folder.ID, holder)
		if err != nil {
			return err
		}
		if existing == nil {
			suffix := ""
			if !remove {
				suffix = ". Create one first."
			}
			return errutil.NotFound("No folder access found for %s with ID '%s' on the folder at path '%s' in environment with slug '%s'%s", strings.ToLower(targetLabel(holder)), holder.ID, folder.Path, folder.Environment, suffix)
		}
		r := existing.Record()
		r.Folder = *folder
		current := models.RestoreGrant(r)
		result = current
		if !remove {
			result, err = current.Change(*changes)
			if err != nil {
				return err
			}
		}
		if r.Recursive || result.Record().Recursive {
			if err := assertSubtree(rules, folder, remove); err != nil {
				return err
			}
		}
		if remove {
			err = st.Delete(ctx, current)
		} else {
			result, err = st.Save(ctx, result)
		}
		if err != nil {
			return err
		}
		return st.BumpFolderVersion(ctx, loc.ProjectID)
	})
	return s.finish(ctx, actor, action, result, err)
}

func (s *Service) finish(ctx context.Context, actor *auth.Identity, action string, g *models.Grant, err error) (*models.Grant, error) {
	if err != nil {
		return nil, err
	}
	if s.deps.Effects != nil {
		if err := s.deps.Effects.FolderGrantChanged(ctx, actor, action, g); err != nil {
			return nil, err
		}
	}
	return g, nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string, holder access.Actor) ([]*models.Grant, error) {
	rules, err := s.rules(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	subject := project.SubMember
	if holder.Kind == access.ActorIdentity {
		subject = project.SubIdentity
	}
	if err := rules.Assert("read", subject, nil); err != nil {
		return nil, err
	}
	return s.deps.Store.ListGrants(ctx, projectID, holder)
}
