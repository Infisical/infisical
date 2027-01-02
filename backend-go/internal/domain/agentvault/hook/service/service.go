// Package service is the saved-hook use cases: CRUD plus the services using each hook (usedBy), scoped to what the
// caller reaches. Spec: backend/src/ee/services/agent-vault-hook/agent-vault-hook-service.ts.
package service

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sort"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	avservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	"github.com/infisical/api/internal/domain/agentvault/hook/models"
	"github.com/infisical/api/internal/domain/agentvault/hook/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Stores struct{ Hooks store.Store }

// Access is the Agent Vault permission and reach of an actor in a project.
type Access interface {
	GetPermission(ctx context.Context, actor *auth.Identity, projectID string) (*avservice.Permission, error)
	GetReachability(ctx context.Context, actor *auth.Identity, projectID string) (*avservice.Reachability, error)
}

type Cipher interface {
	Encrypt(plainText []byte) ([]byte, error)
}

// ProjectCiphers returns the cipher of a project's secret-manager data key.
type ProjectCiphers interface {
	ProjectCipher(ctx context.Context, projectID string) (Cipher, error)
}

type License interface {
	HasFeature(ctx context.Context, orgID string, feature licensemodels.PlanFeature) bool
}

type Deps struct {
	Tx      pgtx.Runner[Stores]
	Hooks   store.Store
	Access  Access
	Ciphers ProjectCiphers
	License License
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// View is a hook with the services using it that the caller may see.
type View struct {
	Hook   *models.Hook
	UsedBy []models.ServiceRef
}

// ListInput pages a project's hooks.
type ListInput struct {
	Search string
	Limit  int
	Offset int
}

// UpdateInput changes a hook; a nil field keeps its value.
type UpdateInput struct {
	Name             *string
	Description      *string
	ClearDescription bool
	URL              *string
	Secret           *string
}

func hookNotFound(id uuid.UUID) error { return errutil.NotFound("Hook with ID '%s' not found", id) }

func duplicateName(name string) error {
	return errutil.Conflict("A hook named '%s' already exists.", name)
}

func (s *Service) authorize(ctx context.Context, actor *auth.Identity, projectID, action string) error {
	permission, err := s.deps.Access.GetPermission(ctx, actor, projectID)
	if err != nil {
		return err
	}
	return permission.Assert(action, avmodels.SubHooks)
}

// authorizeRead returns what the caller reaches: one who may read hooks but not every bundle sees only the services
// they reach, as with a variable's services.
func (s *Service) authorizeRead(ctx context.Context, actor *auth.Identity, projectID string) (avmodels.Reach, error) {
	reachability, err := s.deps.Access.GetReachability(ctx, actor, projectID)
	if err != nil {
		return avmodels.Reach{}, err
	}
	if err := reachability.Assert(avmodels.ActionRead, avmodels.SubHooks); err != nil {
		return avmodels.Reach{}, err
	}
	return reachability.Reach, nil
}

func (s *Service) assertOnPlan(ctx context.Context, actor *auth.Identity) error {
	if !s.deps.License.HasFeature(ctx, actor.OrgID.String(), licensemodels.FeatureAgentVaultHooks) {
		return errutil.BadRequest("%s", models.NotOnPlanMessage)
	}
	return nil
}

// sealSecret runs before any transaction: with an external KMS it is a network call.
func (s *Service) sealSecret(ctx context.Context, projectID, secret string) ([]byte, error) {
	cipher, err := s.deps.Ciphers.ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	plain, err := json.Marshal(struct {
		Value string `json:"value"`
	}{secret})
	if err != nil {
		return nil, errutil.InternalServer("Failed to seal hook secret").WithErrf("hook.sealSecret: %w", err)
	}
	return cipher.Encrypt(plain)
}

func views(ctx context.Context, st store.Store, hooks []*models.Hook, reach avmodels.Reach) ([]View, error) {
	ids := make([]uuid.UUID, len(hooks))
	for i, h := range hooks {
		ids[i] = h.ID()
	}
	usedBy, err := st.FindUsedBy(ctx, ids, reach)
	if err != nil {
		return nil, err
	}
	out := make([]View, len(hooks))
	for i, h := range hooks {
		refs := usedBy[h.ID()]
		if refs == nil {
			refs = []models.ServiceRef{}
		}
		out[i] = View{Hook: h, UsedBy: refs}
	}
	return out, nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string, in ListInput) ([]View, int, error) {
	reach, err := s.authorizeRead(ctx, actor, projectID)
	if err != nil {
		return nil, 0, err
	}
	hooks, total, err := s.deps.Hooks.List(ctx, store.ListFilter{ProjectID: projectID, Search: in.Search, Limit: in.Limit, Offset: in.Offset})
	if err != nil {
		return nil, 0, err
	}
	out, err := views(ctx, s.deps.Hooks, hooks, reach)
	return out, total, err
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*View, error) {
	reach, err := s.authorizeRead(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	hook, err := s.deps.Hooks.FindByID(ctx, projectID, id)
	if err != nil {
		return nil, err
	}
	if hook == nil {
		return nil, hookNotFound(id)
	}
	out, err := views(ctx, s.deps.Hooks, []*models.Hook{hook}, reach)
	if err != nil {
		return nil, err
	}
	return &out[0], nil
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, projectID string, fields models.Fields) (*View, error) {
	if err := s.authorize(ctx, actor, projectID, avmodels.ActionCreate); err != nil {
		return nil, err
	}
	if err := s.assertOnPlan(ctx, actor); err != nil {
		return nil, err
	}
	existing, err := s.deps.Hooks.FindByName(ctx, projectID, fields.Name, nil)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, duplicateName(fields.Name)
	}
	sealed, err := s.sealSecret(ctx, projectID, fields.Secret)
	if err != nil {
		return nil, err
	}
	created, err := s.deps.Hooks.Create(ctx, models.NewHook(projectID, fields, sealed))
	if errors.Is(err, store.ErrNameTaken) {
		return nil, duplicateName(fields.Name)
	}
	if err != nil {
		return nil, err
	}
	return &View{Hook: created, UsedBy: []models.ServiceRef{}}, nil
}

// Update reaches every session whose services use the hook on the proxy's next resolve. It reports whether the
// secret was replaced.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, in UpdateInput) (*View, bool, error) {
	if err := s.authorize(ctx, actor, projectID, avmodels.ActionEdit); err != nil {
		return nil, false, err
	}
	reach, err := s.authorizeRead(ctx, actor, projectID)
	if err != nil {
		return nil, false, err
	}
	current, err := s.deps.Hooks.FindByID(ctx, projectID, id)
	if err != nil {
		return nil, false, err
	}
	if current == nil {
		return nil, false, hookNotFound(id)
	}
	change := models.Change{Name: in.Name, Description: in.Description, ClearDescription: in.ClearDescription, URL: in.URL}
	secretReplaced := in.Secret != nil
	if current.ChangesBehaviour(change) || secretReplaced {
		if err := s.assertOnPlan(ctx, actor); err != nil {
			return nil, false, err
		}
	}
	if current.Renames(change) {
		existing, err := s.deps.Hooks.FindByName(ctx, projectID, *in.Name, &id)
		if err != nil {
			return nil, false, err
		}
		if existing != nil {
			return nil, false, duplicateName(*in.Name)
		}
	}
	if secretReplaced {
		if change.EncryptedSecret, err = s.sealSecret(ctx, projectID, *in.Secret); err != nil {
			return nil, false, err
		}
	}

	var view View
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		locked, err := st.Hooks.LockByID(ctx, projectID, id)
		if err != nil {
			return err
		}
		if locked == nil {
			return hookNotFound(id)
		}
		updated, err := st.Hooks.Update(ctx, locked.Apply(change))
		if err != nil {
			return err
		}
		out, err := views(ctx, st.Hooks, []*models.Hook{updated}, reach)
		if err != nil {
			return err
		}
		view = out[0]
		return nil
	})
	if errors.Is(err, store.ErrNameTaken) && in.Name != nil {
		return nil, false, duplicateName(*in.Name)
	}
	if err != nil {
		return nil, false, err
	}
	return &view, secretReplaced, nil
}

// Delete is never plan-gated: the services using the hook stop being checked by it, and the result names every one
// of them for the audit log. Services are locked before the hook, then read again under the hook's lock, which keeps
// any further service from taking it.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*View, error) {
	if err := s.authorize(ctx, actor, projectID, avmodels.ActionDelete); err != nil {
		return nil, err
	}
	var view View
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Hooks.LockServiceNames(ctx, projectID); err != nil {
			return err
		}
		if _, err := st.Hooks.LockServicesUsing(ctx, projectID, id); err != nil {
			return err
		}
		locked, err := st.Hooks.LockByID(ctx, projectID, id)
		if err != nil {
			return err
		}
		if locked == nil {
			return hookNotFound(id)
		}
		services, err := st.Hooks.LockServicesUsing(ctx, projectID, id)
		if err != nil {
			return err
		}
		ids := make([]uuid.UUID, len(services))
		for i, service := range services {
			ids[i] = service.ID
		}
		if err := st.Hooks.DetachFromServices(ctx, ids); err != nil {
			return err
		}
		if err := st.Hooks.Delete(ctx, id); err != nil {
			return err
		}
		sort.SliceStable(services, func(i, j int) bool { return services[i].Name < services[j].Name })
		view = View{Hook: locked, UsedBy: services}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &view, nil
}
