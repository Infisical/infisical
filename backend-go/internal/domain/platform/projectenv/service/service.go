// Package service creates, reorders, deletes and restores a project's environments.
// Spec: backend/src/services/project-env/project-env-service.ts.
//
// Every write to a project's environments runs under that project's environment lock, so two
// writes cannot hand out the same position. A write that cannot get the lock waits for the marker
// the holder leaves when it is done.
package service

import (
	"context"
	"log/slog"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectenv/models"
	"github.com/infisical/api/internal/domain/platform/projectenv/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/limits"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

// Permission refuses an actor that may not take the action on the project's environments. It
// also refuses a project the actor cannot reach, so a passing check means the project is in the
// actor's organization.
type Permission interface {
	AssertEnvironments(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

// PlanLimits is what an organization's plan caps for environments.
type PlanLimits struct {
	// Environments is nil when the plan does not cap environments per project.
	Environments *int
	Resources    limits.Limits
}

type Plans interface {
	Limits(ctx context.Context, orgID uuid.UUID) (PlanLimits, error)
}

// Locks is the per-project environment lock and the marker its holder leaves.
type Locks interface {
	// Acquire returns held false when another write holds the lock.
	Acquire(ctx context.Context, projectID string) (release func(ctx context.Context), held bool)
	// WaitForMarker blocks until the marker is set (or cleared, when set is false).
	WaitForMarker(ctx context.Context, projectID string, set bool) error
	SetMarker(ctx context.Context, projectID string) error
	ClearMarker(ctx context.Context, projectID string) error
}

// The interfaces below are other domains' rows this service touches in its own transaction, as
// the TS service does.

type RootFolders interface {
	CreateRoot(ctx context.Context, envID uuid.UUID) error
}

type ApprovalPolicies interface {
	// PolicyTypeInEnvironment returns the type of a policy that covers the environment.
	PolicyTypeInEnvironment(ctx context.Context, envID uuid.UUID) (policyType string, found bool, err error)
}

// RestoreUsage counts what restoring an environment would bring back.
type RestoreUsage interface {
	WebhooksInEnvironment(ctx context.Context, envID uuid.UUID) (int, error)
	WebhooksInProject(ctx context.Context, projectID string) (int, error)
	RotationsInEnvironment(ctx context.Context, envID uuid.UUID) (int, error)
	RotationsInProject(ctx context.Context, projectID string) (int, error)
	// ImportsPastLimit returns the import count of a folder the restore would take past max.
	ImportsPastLimit(ctx context.Context, envID uuid.UUID, max int) (total int, found bool, err error)
}

type FolderGrants interface {
	// Invalidate makes readers of the project's folder grants rebuild their paths.
	Invalidate(ctx context.Context, projectID string) error
}

type Stores struct {
	Environments store.Store
	Folders      RootFolders
	Approvals    ApprovalPolicies
	Usage        RestoreUsage
	FolderGrants FolderGrants
}

type Deps struct {
	Store      store.Store
	Tx         pgtx.Runner[Stores]
	Permission Permission
	Plans      Plans
	Locks      Locks
}

type Service struct {
	logger *slog.Logger
	deps   Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "project-env")), deps: *deps}
}

const secretAccessPolicy = "secret-access"

// locked runs work under the project's environment lock.
func (s *Service) locked(ctx context.Context, projectID string, work func() error) error {
	release, held := s.deps.Locks.Acquire(ctx, projectID)
	if held {
		defer release(context.WithoutCancel(ctx))
	} else if err := s.deps.Locks.WaitForMarker(ctx, projectID, true); err != nil {
		return err
	}
	if err := work(); err != nil {
		return err
	}
	return s.deps.Locks.SetMarker(ctx, projectID)
}

type CreateInput struct {
	ProjectID string
	Name      string
	Slug      string
	// Position is nil to add the environment at the end.
	Position *int
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.Environment, error) {
	if err := s.deps.Permission.AssertEnvironments(ctx, actor, in.ProjectID, ActionCreate); err != nil {
		return nil, err
	}
	var created *models.Environment
	err := s.locked(ctx, in.ProjectID, func() error {
		holder, err := s.deps.Store.FindSlugHolder(ctx, in.ProjectID, in.Slug)
		if err != nil {
			return err
		}
		if err := models.AssertSlugFree(in.Slug, holder, "CreateEnvironment"); err != nil {
			return err
		}
		plan, err := s.deps.Plans.Limits(ctx, actor.OrgID)
		if err != nil {
			return err
		}
		return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
			live, err := st.Environments.CountLive(ctx, in.ProjectID)
			if err != nil {
				return err
			}
			if plan.Environments != nil && live+1 > *plan.Environments {
				return errutil.BadRequest("Failed to create environment due to environment limit reached. Upgrade plan to create more environments.")
			}
			position, err := s.positionForNew(ctx, st.Environments, in.ProjectID, in.Position)
			if err != nil {
				return err
			}
			created, err = st.Environments.Insert(ctx, store.NewEnvironment{ProjectID: in.ProjectID, Name: in.Name, Slug: in.Slug, Position: position})
			if err != nil {
				return err
			}
			return st.Folders.CreateRoot(ctx, created.ID())
		})
	})
	if err != nil {
		return nil, err
	}
	return created, nil
}

// positionForNew makes room at the asked position, or returns the end of the list.
func (s *Service) positionForNew(ctx context.Context, environments store.Store, projectID string, asked *int) (int, error) {
	if asked == nil {
		last, err := environments.LastPosition(ctx, projectID)
		return last + 1, err
	}
	occupant, err := environments.FindAtPosition(ctx, projectID, *asked)
	if err != nil {
		return 0, err
	}
	if occupant != nil {
		if err := environments.ShiftPositionsFrom(ctx, projectID, *asked); err != nil {
			return 0, err
		}
	}
	return *asked, nil
}

type UpdateInput struct {
	ProjectID string
	ID        uuid.UUID
	Name      *string
	Slug      *string
	Position  *int
}

// Update returns the environment as it is now and as it was.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (updated, old *models.Environment, err error) {
	if err := s.deps.Permission.AssertEnvironments(ctx, actor, in.ProjectID, ActionEdit); err != nil {
		return nil, nil, err
	}
	err = s.locked(ctx, in.ProjectID, func() error {
		old, err = s.deps.Store.FindInProject(ctx, in.ID, in.ProjectID)
		if err != nil {
			return err
		}
		if old == nil {
			return errutil.NotFound("Environment with id '%s' in project with ID '%s' not found", in.ID, in.ProjectID)
		}
		if in.Slug != nil && *in.Slug != "" {
			holder, err := s.deps.Store.FindSlugHolder(ctx, in.ProjectID, *in.Slug)
			if err != nil {
				return err
			}
			if holder != nil && holder.ID() != in.ID {
				if err := models.AssertSlugFree(*in.Slug, holder, "UpdateEnvironment"); err != nil {
					return err
				}
			}
		}
		live, err := s.deps.Store.CountLive(ctx, in.ProjectID)
		if err != nil {
			return err
		}
		plan, err := s.deps.Plans.Limits(ctx, actor.OrgID)
		if err != nil {
			return err
		}
		// An update adds nothing, so it is refused only once the project is already over the limit.
		if plan.Environments != nil && live > *plan.Environments {
			return errutil.BadRequest("Failed to update environment due to environment limit exceeded. To update an environment, please upgrade your plan or remove unused environments.")
		}
		return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
			if in.Position != nil && *in.Position != 0 {
				occupant, err := st.Environments.FindAtPosition(ctx, in.ProjectID, *in.Position)
				if err != nil {
					return err
				}
				if occupant != nil && occupant.ID() != old.ID() {
					if err := st.Environments.MovePositions(ctx, in.ProjectID, old.Position(), *in.Position); err != nil {
						return err
					}
				}
			}
			updated, err = st.Environments.Update(ctx, old.ID(), store.Patch{Name: in.Name, Slug: in.Slug, Position: in.Position})
			if err != nil {
				return err
			}
			return st.FolderGrants.Invalidate(ctx, in.ProjectID)
		})
	})
	if err != nil {
		return nil, nil, err
	}
	return updated, old, nil
}

type DeleteInput struct {
	ProjectID string
	ID        uuid.UUID
	// HardDelete removes the environment at once instead of scheduling it.
	HardDelete bool
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, in DeleteInput) (*models.Environment, error) {
	if err := s.deps.Permission.AssertEnvironments(ctx, actor, in.ProjectID, ActionDelete); err != nil {
		return nil, err
	}
	notFound := errutil.NotFound("Environment with id '%s' in project with ID '%s' not found", in.ID, in.ProjectID).WithName("DeleteEnvironment")
	var deleted *models.Environment
	err := s.locked(ctx, in.ProjectID, func() error {
		return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
			policyType, inUse, err := st.Approvals.PolicyTypeInEnvironment(ctx, in.ID)
			if err != nil {
				return err
			}
			if inUse {
				user := "an approval policy"
				if policyType == secretAccessPolicy {
					user = "a secret access approval policy"
				}
				return errutil.BadRequest("Environment is in use by %s", user).WithName("DeleteEnvironment")
			}
			if in.HardDelete {
				deleted, err = st.Environments.Delete(ctx, in.ID, in.ProjectID)
				if err != nil {
					return err
				}
				if deleted == nil {
					return notFound
				}
				if err := st.Environments.ClosePositionGap(ctx, in.ProjectID, deleted.Position()); err != nil {
					return err
				}
				return st.FolderGrants.Invalidate(ctx, in.ProjectID)
			}

			target, err := st.Environments.FindInProject(ctx, in.ID, in.ProjectID)
			if err != nil {
				return err
			}
			if target == nil {
				return notFound
			}
			last, err := st.Environments.LastPosition(ctx, in.ProjectID)
			if err != nil {
				return err
			}
			// Closing the gap frees the last position, which the deleted environment then takes.
			if err := st.Environments.ClosePositionGap(ctx, in.ProjectID, target.Position()); err != nil {
				return err
			}
			now := time.Now()
			by := store.DeletedBy{}
			switch actor.Actor {
			case auth.ActorTypeUser:
				by.UserID = &actor.ActorID
			case auth.ActorTypeIdentity:
				by.IdentityID = &actor.ActorID
			}
			deleted, err = st.Environments.SoftDelete(ctx, in.ID, in.ProjectID, models.DeleteAfterFrom(now), now, by, last)
			if err != nil {
				return err
			}
			if deleted == nil {
				return notFound
			}
			return st.FolderGrants.Invalidate(ctx, in.ProjectID)
		})
	})
	if err != nil {
		return nil, err
	}
	return deleted, nil
}

// Restore brings back an environment still inside its grace period. It needs the delete
// permission, as the TS service does.
func (s *Service) Restore(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*models.Environment, error) {
	if err := s.deps.Permission.AssertEnvironments(ctx, actor, projectID, ActionDelete); err != nil {
		return nil, err
	}
	release, held := s.deps.Locks.Acquire(ctx, projectID)
	defer func() {
		cleanup := context.WithoutCancel(ctx)
		if err := s.deps.Locks.ClearMarker(cleanup, projectID); err != nil {
			s.logger.WarnContext(ctx, "clearing the environment operation marker", slog.Any("error", err))
		}
		if held {
			release(cleanup)
		}
	}()
	if !held {
		if err := s.deps.Locks.WaitForMarker(ctx, projectID, false); err != nil {
			return nil, err
		}
	}
	if err := s.deps.Locks.SetMarker(ctx, projectID); err != nil {
		return nil, err
	}
	plan, err := s.deps.Plans.Limits(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	notFound := errutil.NotFound("Soft-deleted environment with id '%s' in project with ID '%s' not found", id, projectID).WithName("RestoreEnvironment")

	var restored *models.Environment
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		target, err := st.Environments.FindIncludingDeleted(ctx, id)
		if err != nil {
			return err
		}
		if target == nil || target.ProjectID() != projectID || !target.IsDeleted() {
			return notFound
		}
		now := time.Now()
		if err := target.AssertRestorable(now); err != nil {
			return err
		}
		conflict, err := st.Environments.FindBySlug(ctx, projectID, target.Slug())
		if err != nil {
			return err
		}
		if conflict != nil {
			return errutil.BadRequest(
				"Cannot restore environment: slug '%s' is already in use by another environment in this project. Rename or remove the conflicting environment, then retry.",
				target.Slug()).WithName("RestoreEnvironment")
		}
		live, err := st.Environments.CountLive(ctx, projectID)
		if err != nil {
			return err
		}
		if plan.Environments != nil && live+1 > *plan.Environments {
			return errutil.BadRequest("Failed to restore environment due to environment limit reached. Upgrade plan or remove an existing environment.")
		}
		if err := assertRestoreWithinLimits(ctx, st.Usage, plan.Resources, target); err != nil {
			return err
		}
		last, err := st.Environments.LastPosition(ctx, projectID)
		if err != nil {
			return err
		}
		restored, err = st.Environments.Restore(ctx, id, projectID, last+1, now)
		if err != nil {
			return err
		}
		if restored == nil {
			return notFound
		}
		return st.FolderGrants.Invalidate(ctx, projectID)
	})
	if err != nil {
		return nil, err
	}
	return restored, nil
}

// assertRestoreWithinLimits refuses a restore that would bring back more webhooks, rotations or
// imports than the plan allows.
func assertRestoreWithinLimits(ctx context.Context, usage RestoreUsage, resources limits.Limits, env *models.Environment) error {
	if _, capped := resources.Max("webhooksPerProject"); capped {
		restoring, err := usage.WebhooksInEnvironment(ctx, env.ID())
		if err != nil {
			return err
		}
		if restoring > 0 {
			used, err := usage.WebhooksInProject(ctx, env.ProjectID())
			if err != nil {
				return err
			}
			err = resources.AssertWithin(limits.Check{Limit: "webhooksPerProject", Used: used, Adding: restoring, Describe: func(max int) string {
				return "Restoring environment '" + env.Slug() + "' would bring its " + strconv.Itoa(restoring) + " webhooks back and the project past the maximum of " + strconv.Itoa(max) + " webhooks. Delete webhooks you no longer use before restoring it."
			}})
			if err != nil {
				return err
			}
		}
	}
	if _, capped := resources.Max("secretRotationsPerProject"); capped {
		restoring, err := usage.RotationsInEnvironment(ctx, env.ID())
		if err != nil {
			return err
		}
		if restoring > 0 {
			used, err := usage.RotationsInProject(ctx, env.ProjectID())
			if err != nil {
				return err
			}
			err = resources.AssertWithin(limits.Check{Limit: "secretRotationsPerProject", Used: used, Adding: restoring, Describe: func(max int) string {
				return "Restoring environment '" + env.Slug() + "' would bring its " + strconv.Itoa(restoring) + " secret rotations back and the project past the maximum of " + strconv.Itoa(max) + " secret rotations. Delete rotations you no longer use before restoring it."
			}})
			if err != nil {
				return err
			}
		}
	}
	if maxImports, capped := resources.Max("importsPerFolder"); capped {
		total, past, err := usage.ImportsPastLimit(ctx, env.ID(), maxImports)
		if err != nil {
			return err
		}
		if past {
			return errutil.BadRequest(
				"Restoring environment '%s' would bring back imports that read from it and take a folder to %d secret imports, past the maximum of %d. Remove imports from folders that import '%s' before restoring it.",
				env.Slug(), total, maxImports, env.Slug()).WithName("ResourceLimitExceeded")
		}
	}
	return nil
}

// GetByID looks the environment up before checking access, since the project comes from it.
func (s *Service) GetByID(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Environment, error) {
	env, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if env == nil {
		return nil, errutil.NotFound("Environment with ID '%s' not found", id)
	}
	if err := s.deps.Permission.AssertEnvironments(ctx, actor, env.ProjectID(), ActionRead); err != nil {
		return nil, err
	}
	return env, nil
}

func (s *Service) GetBySlug(ctx context.Context, actor *auth.Identity, projectID, slug string) (*models.Environment, error) {
	if err := s.deps.Permission.AssertEnvironments(ctx, actor, projectID, ActionRead); err != nil {
		return nil, err
	}
	env, err := s.deps.Store.FindBySlug(ctx, projectID, slug)
	if err != nil {
		return nil, err
	}
	if env == nil {
		return nil, errutil.NotFound("Environment with slug '%s' in project with ID '%s' not found", slug, projectID)
	}
	return env, nil
}
