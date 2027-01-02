package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// KmsAction is an action on the organization permission subject "kms".
type KmsAction string

const (
	KmsActionRead   KmsAction = "read"
	KmsActionCreate KmsAction = "create"
	KmsActionEdit   KmsAction = "edit"
	KmsActionDelete KmsAction = "delete"
)

// OrgKmsPermission answers whether the actor may act on the KMS of an org.
type OrgKmsPermission interface {
	AssertKms(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, action KmsAction) error
}

// ExternalKmsPlan is what the org's plan says about external KMS.
type ExternalKmsPlan interface {
	HasExternalKms(ctx context.Context, orgID uuid.UUID) (bool, error)
	// MaxExternalKmsPerOrg is nil when the plan sets no limit.
	MaxExternalKmsPerOrg(ctx context.Context, orgID uuid.UUID) (*int, error)
}

type ExternalKmsAccessDeps struct {
	ExternalKms *ExternalKms
	Stores      Stores
	Permission  OrgKmsPermission
	Plan        ExternalKmsPlan
}

// ExternalKmsAccess is the external KMS API as an actor may use it: each
// method checks the actor's permission on the KMS of the org that owns the
// key, and the plan where the feature is paid, before it calls ExternalKms.
type ExternalKmsAccess struct {
	deps ExternalKmsAccessDeps
}

func NewExternalKmsAccess(deps *ExternalKmsAccessDeps) *ExternalKmsAccess {
	return &ExternalKmsAccess{deps: *deps}
}

type CreateExternalKmsRequest struct {
	Name        string
	Description *string
	Provider    models.ProviderInputs
}

func (a *ExternalKmsAccess) Create(ctx context.Context, actor *auth.Identity, req CreateExternalKmsRequest) (*ExternalKmsDetails, error) {
	if err := a.deps.Permission.AssertKms(ctx, actor, actor.OrgID, KmsActionCreate); err != nil {
		return nil, err
	}
	if err := a.requirePlan(ctx, actor.OrgID, "Failed to create external KMS due to plan restriction. Upgrade to the Enterprise plan."); err != nil {
		return nil, err
	}
	limit, err := a.deps.Plan.MaxExternalKmsPerOrg(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	input := CreateExternalKmsInput{OrgID: actor.OrgID, Name: req.Name, Description: req.Description, Provider: req.Provider}
	if limit != nil {
		input.CountCap = &CountCap{RootOrgID: actor.RootOrgID, AssertWithin: func(used int) error {
			if used+1 <= *limit {
				return nil
			}
			return errutil.BadRequest(
				"Your organization and its sub-organizations already have the maximum of %d external KMS configurations. Delete external KMS configurations you no longer use before adding another.", *limit,
			).WithName("ResourceLimitExceeded").WithDetails(map[string]any{"limit": "externalKmsPerOrg", "max": *limit, "used": used, "adding": 1})
		}}
	}
	return a.deps.ExternalKms.Create(ctx, input)
}

func (a *ExternalKmsAccess) Update(ctx context.Context, actor *auth.Identity, id string, input UpdateExternalKmsInput) (*ExternalKmsDetails, error) {
	key, err := a.requireExternalKey(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := a.deps.Permission.AssertKms(ctx, actor, key.OrgID, KmsActionEdit); err != nil {
		return nil, err
	}
	if err := a.requirePlan(ctx, key.OrgID, "Failed to update external KMS due to plan restriction. Upgrade to the Enterprise plan."); err != nil {
		return nil, err
	}
	return a.deps.ExternalKms.Update(ctx, key.ID, input)
}

// Delete removes an external KMS. A non-empty expectedProvider refuses a KMS of another provider.
func (a *ExternalKmsAccess) Delete(ctx context.Context, actor *auth.Identity, id, expectedProvider string) (*ExternalKmsDetails, error) {
	key, err := a.requireExternalKey(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := a.deps.Permission.AssertKms(ctx, actor, key.OrgID, KmsActionDelete); err != nil {
		return nil, err
	}
	if expectedProvider != "" {
		current, err := a.deps.ExternalKms.Get(ctx, key.ID)
		if err != nil {
			return nil, err
		}
		if current.Key.External.Provider != expectedProvider {
			return nil, errutil.BadRequest("KMS provider mismatch. Expected %s, got %s", expectedProvider, current.Key.External.Provider)
		}
	}
	return a.deps.ExternalKms.Delete(ctx, key.ID)
}

func (a *ExternalKmsAccess) List(ctx context.Context, actor *auth.Identity) ([]*models.KmsKey, error) {
	if err := a.deps.Permission.AssertKms(ctx, actor, actor.OrgID, KmsActionRead); err != nil {
		return nil, err
	}
	return a.deps.ExternalKms.List(ctx, actor.OrgID)
}

// Get reads any KMS key's org for the permission check, so an internal key
// the actor may not read answers 403 and one they may read answers 404.
func (a *ExternalKmsAccess) Get(ctx context.Context, actor *auth.Identity, id string) (*ExternalKmsDetails, error) {
	key, err := a.findKey(ctx, id)
	if err != nil {
		return nil, err
	}
	if key == nil {
		return nil, errutil.NotFound("Could not find KMS with ID '%s'", id)
	}
	if err := a.deps.Permission.AssertKms(ctx, actor, key.OrgID, KmsActionRead); err != nil {
		return nil, err
	}
	return a.deps.ExternalKms.Get(ctx, key.ID)
}

func (a *ExternalKmsAccess) GetByName(ctx context.Context, actor *auth.Identity, name string) (*ExternalKmsDetails, error) {
	if err := a.deps.Permission.AssertKms(ctx, actor, actor.OrgID, KmsActionRead); err != nil {
		return nil, err
	}
	return a.deps.ExternalKms.GetByName(ctx, actor.OrgID, name)
}

func (a *ExternalKmsAccess) FetchGcpKeys(ctx context.Context, actor *auth.Identity, credential models.GcpCredential, region string) ([]string, error) {
	if err := a.deps.Permission.AssertKms(ctx, actor, actor.OrgID, KmsActionRead); err != nil {
		return nil, err
	}
	if err := a.requirePlan(ctx, actor.OrgID, "Failed to fetch GCP KMS keys due to plan restriction. Upgrade to the Enterprise plan."); err != nil {
		return nil, err
	}
	return a.deps.ExternalKms.FetchGcpKeys(ctx, credential, region)
}

func (a *ExternalKmsAccess) requirePlan(ctx context.Context, orgID uuid.UUID, message string) error {
	allowed, err := a.deps.Plan.HasExternalKms(ctx, orgID)
	if err != nil {
		return err
	}
	if !allowed {
		return errutil.BadRequest("%s", message)
	}
	return nil
}

// findKey treats an ID that is not a UUID as unknown: no key can have it.
func (a *ExternalKmsAccess) findKey(ctx context.Context, id string) (*models.KmsKey, error) {
	parsed, err := uuid.Parse(id)
	if err != nil {
		return nil, nil //nolint:nilnil // absent, like a store lookup
	}
	return a.deps.Stores.Keys.FindByID(ctx, parsed)
}

func (a *ExternalKmsAccess) requireExternalKey(ctx context.Context, id string) (*models.KmsKey, error) {
	key, err := a.findKey(ctx, id)
	if err != nil {
		return nil, err
	}
	if key == nil || !key.IsExternal() {
		return nil, errutil.NotFound("External KMS with ID '%s' not found", id)
	}
	return key, nil
}
