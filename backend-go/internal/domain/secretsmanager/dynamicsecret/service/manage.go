package service

import (
	"context"
	"errors"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/providers"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// UpdateInput edits a dynamic secret. Nil fields stay as they are; ClearMaxTTL removes the max TTL.
type UpdateInput struct {
	Location
	Name             string
	NewName          *string
	Inputs           providers.Inputs
	DefaultTTL       *string
	MaxTTL           *string
	ClearMaxTTL      bool
	Metadata         []models.MetadataEntry
	ReplaceMetadata  bool
	UsernameTemplate *string
}

// UpdateResult is the edited dynamic secret and the input paths the edit changed.
type UpdateResult struct {
	Result
	UpdatedFields []string
}

// Update edits the settings of a dynamic secret, revalidating the provider inputs and connection.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*UpdateResult, error) {
	project, err := s.project(ctx, actor, in.ProjectSlug)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permissions.ProjectAbility(ctx, actor, project.ID)
	if err != nil {
		return nil, err
	}
	if err := s.requirePlan(ctx, actor.OrgID.String(), "Failed to update dynamic secret due to plan restriction. Upgrade plan to create dynamic secret."); err != nil {
		return nil, err
	}
	folder, err := s.folderInEnvironment(ctx, project.ID, in.Location)
	if err != nil {
		return nil, err
	}
	ds, err := s.byName(ctx, folder, in.Name, errutil.NotFound("Dynamic secret with name '%s' in folder '%s' not found", in.Name, folder.Path))
	if err != nil {
		return nil, err
	}
	if err := ability.Assert(ActionEditRootCredential, in.Environment, in.Path, ds.Metadata()); err != nil {
		return nil, err
	}
	if in.ReplaceMetadata {
		if err := ability.Assert(ActionEditRootCredential, in.Environment, in.Path, in.Metadata); err != nil {
			return nil, err
		}
	}
	if in.NewName != nil {
		if err := s.nameTaken(ctx, folder, *in.NewName); err != nil {
			return nil, err
		}
	}
	provider, err := s.deps.Providers.For(ds.Type())
	if err != nil {
		return nil, err
	}
	stored, err := s.decryptInputs(ctx, project.ID, ds)
	if err != nil {
		return nil, err
	}
	merged := providers.Inputs{}
	for k, v := range stored {
		merged[k] = v
	}
	for k, v := range in.Inputs {
		merged[k] = v
	}
	edited := ds.Type().RestoreOmittedSecretFields(stored, merged)
	if gateway, err := usesGateway(in.Inputs); err != nil {
		return nil, err
	} else if gateway {
		return nil, errGatewayNotSupported()
	}

	before, err := provider.ValidateInputs(ctx, stored, providers.ValidateMeta{ProjectID: project.ID})
	if err != nil {
		var suffixErr *providers.GcpServiceAccountSuffixError
		if !errors.As(err, &suffixErr) {
			return nil, err
		}
		before = stored
	}
	activeLeases, err := s.deps.Store.CountLeases(ctx, ds.ID())
	if err != nil {
		return nil, err
	}
	after, err := provider.ValidateInputs(ctx, edited, providers.ValidateMeta{
		ProjectID: project.ID, DefaultTTL: stringOr(in.DefaultTTL), MaxTTL: stringOr(in.MaxTTL),
		PreviousInputs: stored, HasActiveLeases: activeLeases > 0,
	})
	if err != nil {
		return nil, err
	}
	newName := in.Name
	if in.NewName != nil {
		newName = *in.NewName
	}
	updatedFields := updatedFieldPaths(
		withSettings(before, ttlValue(ds.MaxTTL()), ds.DefaultTTL(), ds.Name(), in.UsernameTemplate),
		withSettings(after, ttlChange(in.MaxTTL, in.ClearMaxTTL), stringValue(in.DefaultTTL), newName, in.UsernameTemplate),
	)
	if err := provider.ValidateConnection(ctx, edited, project.ID); err != nil {
		return nil, err
	}
	encrypted, err := s.encryptInputs(ctx, project.ID, after)
	if err != nil {
		return nil, err
	}
	ds.Apply(models.Change{
		Name: in.NewName, DefaultTTL: in.DefaultTTL, MaxTTL: in.MaxTTL, ClearMaxTTL: in.ClearMaxTTL,
		EncryptedInput: encrypted, UsernameTemplate: in.UsernameTemplate,
		Metadata: in.Metadata, ReplaceMetadata: in.ReplaceMetadata,
	})
	var updated *models.DynamicSecret
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if in.ReplaceMetadata {
			if err := st.DynamicSecrets.ReplaceMetadata(ctx, actor.OrgID, ds.ID(), in.Metadata); err != nil {
				return err
			}
		}
		var err error
		updated, err = st.DynamicSecrets.Save(ctx, ds)
		return err
	})
	if errors.Is(err, store.ErrNameTaken) {
		return nil, errutil.BadRequest("Provided dynamic secret already exists under the folder")
	}
	if err != nil {
		return nil, err
	}
	readMetadata := ds.Metadata()
	if in.ReplaceMetadata {
		readMetadata = in.Metadata
	}
	var inputs providers.Inputs
	if ability.Can(ActionReadRootCredential, in.Environment, in.Path, readMetadata) {
		inputs = ds.Type().RedactInputs(after)
	}
	return &UpdateResult{
		Result: Result{
			DynamicSecret: updated, Inputs: inputs,
			ProjectID: project.ID, Environment: in.Environment, SecretPath: in.Path,
		},
		UpdatedFields: updatedFields,
	}, nil
}

func stringOr(v *string) string {
	if v == nil {
		return ""
	}
	return *v
}

// stringValue is v as the JSON the TS audit diff compares: undefined (dropped) when nil.
func stringValue(v *string) any {
	if v == nil {
		return nil
	}
	return *v
}

func ttlValue(v *string) any {
	if v == nil {
		return nil
	}
	return *v
}

func ttlChange(v *string, clear bool) any {
	if clear || v == nil {
		return nil
	}
	return *v
}

func withSettings(inputs providers.Inputs, maxTTL, defaultTTL any, name string, usernameTemplate *string) map[string]any {
	out := map[string]any{}
	for k, v := range inputs {
		out[k] = v
	}
	out["maxTTL"], out["defaultTTL"], out["name"] = maxTTL, defaultTTL, name
	out["usernameTemplate"] = stringValue(usernameTemplate)
	return out
}

// storedInputs decrypts and revalidates the stored inputs for display. Deferred providers show them as stored.
func (s *Service) storedInputs(ctx context.Context, projectID string, ds *models.DynamicSecret) (providers.Inputs, error) {
	stored, err := s.decryptInputs(ctx, projectID, ds)
	if err != nil {
		return nil, err
	}
	if providers.IsDeferred(ds.Type()) {
		return stored, nil
	}
	provider, err := s.deps.Providers.For(ds.Type())
	if err != nil {
		return nil, err
	}
	inputs, err := provider.ValidateInputs(ctx, stored, providers.ValidateMeta{ProjectID: projectID})
	var suffixErr *providers.GcpServiceAccountSuffixError
	if errors.As(err, &suffixErr) {
		return stored, nil
	}
	return inputs, err
}

// DeleteInput removes a dynamic secret. IsForced deletes it without revoking its leases.
type DeleteInput struct {
	Location
	Name     string
	IsForced bool
}

// Delete removes a dynamic secret. With leases and not forced it is marked deleting and its leases are
// revoked in the background before the secret is removed.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, in DeleteInput) (*Result, error) {
	project, err := s.project(ctx, actor, in.ProjectSlug)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permissions.ProjectAbility(ctx, actor, project.ID)
	if err != nil {
		return nil, err
	}
	folder, err := s.folderInEnvironment(ctx, project.ID, in.Location)
	if err != nil {
		return nil, err
	}
	ds, err := s.byName(ctx, folder, in.Name, errutil.NotFound("Dynamic secret with name '%s' in folder '%s' not found", in.Name, folder.Path))
	if err != nil {
		return nil, err
	}
	if err := ability.Assert(ActionDeleteRootCredential, in.Environment, in.Path, ds.Metadata()); err != nil {
		return nil, err
	}
	leases, err := s.deps.Store.ListLeases(ctx, ds.ID())
	if err != nil {
		return nil, err
	}
	result := &Result{ProjectID: project.ID, Environment: in.Environment, SecretPath: in.Path}
	if !in.IsForced && len(leases) > 0 {
		ds.MarkDeleting()
		if result.DynamicSecret, err = s.deps.Store.Save(ctx, ds); err != nil {
			return nil, err
		}
		if err := s.deps.Revocations.Prune(ctx, ds.ID()); err != nil {
			return nil, err
		}
		return result, nil
	}
	if in.IsForced {
		for _, lease := range leases {
			if err := s.deps.Revocations.Cancel(ctx, lease.ID()); err != nil {
				return nil, err
			}
		}
	}
	if result.DynamicSecret, err = s.deps.Store.Delete(ctx, ds.ID()); err != nil {
		return nil, err
	}
	return result, nil
}

// GetInput names a dynamic secret in a folder.
type GetInput struct {
	Location
	Name string
}

// Get returns a dynamic secret with its redacted inputs.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, in GetInput) (*Result, error) {
	project, err := s.project(ctx, actor, in.ProjectSlug)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permissions.ProjectAbility(ctx, actor, project.ID)
	if err != nil {
		return nil, err
	}
	folder, err := s.folderInEnvironment(ctx, project.ID, in.Location)
	if err != nil {
		return nil, err
	}
	// the missing quote after the name is in the TS message clients see
	ds, err := s.byName(ctx, folder, in.Name, errutil.NotFound("Dynamic secret with name '%s in folder '%s' not found", in.Name, in.Path))
	if err != nil {
		return nil, err
	}
	if err := ability.Assert(ActionReadRootCredential, in.Environment, in.Path, ds.Metadata()); err != nil {
		return nil, err
	}
	if err := ability.Assert(ActionEditRootCredential, in.Environment, in.Path, ds.Metadata()); err != nil {
		return nil, err
	}
	inputs, err := s.storedInputs(ctx, project.ID, ds)
	if err != nil {
		return nil, err
	}
	return &Result{
		DynamicSecret: ds, Inputs: ds.Type().RedactInputs(inputs),
		ProjectID: project.ID, Environment: in.Environment, SecretPath: in.Path,
	}, nil
}

// List returns the dynamic secrets of a folder the actor may read.
func (s *Service) List(ctx context.Context, actor *auth.Identity, loc Location) ([]*models.DynamicSecret, string, error) {
	if loc.ProjectSlug == "" {
		return nil, "", errutil.BadRequest("Project ID or slug required")
	}
	project, err := s.project(ctx, actor, loc.ProjectSlug)
	if err != nil {
		return nil, "", err
	}
	ability, err := s.deps.Permissions.ProjectAbility(ctx, actor, project.ID)
	if err != nil {
		return nil, "", err
	}
	if err := ability.Assert(ActionReadRootCredential, loc.Environment, loc.Path, nil); err != nil {
		return nil, "", err
	}
	folder, err := s.folderInEnvironment(ctx, project.ID, loc)
	if err != nil {
		return nil, "", err
	}
	all, err := s.deps.Store.ListByFolder(ctx, folder.ID)
	if err != nil {
		return nil, "", err
	}
	readable := make([]*models.DynamicSecret, 0, len(all))
	for _, ds := range all {
		if ability.Can(ActionReadRootCredential, loc.Environment, loc.Path, ds.Metadata()) {
			readable = append(readable, ds)
		}
	}
	return readable, project.ID, nil
}
