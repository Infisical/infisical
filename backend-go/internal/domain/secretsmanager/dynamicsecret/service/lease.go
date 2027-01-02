package service

import (
	"context"
	"encoding/json"

	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/providers"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// LeaseResult is a lease with the dynamic secret it was taken from.
type LeaseResult struct {
	Lease         *models.Lease
	DynamicSecret *models.DynamicSecret
	// Data is the issued credentials; only set when the lease is created.
	Data        map[string]any
	ProjectID   string
	Environment string
	SecretPath  string
}

// CreateLeaseInput takes a lease on a dynamic secret. TTL "" uses the default TTL.
type CreateLeaseInput struct {
	Location
	Name   string
	TTL    string
	Config *models.LeaseConfig
}

var unsafeUsernameChars = regexp.MustCompile(`[^a-zA-Z0-9_-]`)

func safeUsername(raw string) string {
	name := unsafeUsernameChars.ReplaceAllString(raw, "_")
	if len(name) > 63 {
		name = name[:63]
	}
	if name == "" {
		return "inf_user"
	}
	return name
}

func (s *Service) leaseIdentity(ctx context.Context, actor *auth.Identity) (providers.Identity, error) {
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return providers.Identity{}, nil
	}
	name, err := s.deps.Actors.Name(ctx, actor)
	if err != nil || name == "" {
		return providers.Identity{}, err
	}
	if actor.Actor == auth.ActorTypeUser {
		if local, _, found := strings.Cut(name, "@"); found && local != "" {
			name = local
		}
	}
	return providers.Identity{Name: safeUsername(name)}, nil
}

// CreateLease issues credentials from a dynamic secret and schedules their revocation at expiry.
func (s *Service) CreateLease(ctx context.Context, actor *auth.Identity, in CreateLeaseInput) (*LeaseResult, error) {
	project, err := s.project(ctx, actor, in.ProjectSlug)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permissions.ProjectAbility(ctx, actor, project.ID)
	if err != nil {
		return nil, err
	}
	if err := s.requirePlan(ctx, actor.OrgID.String(), "Failed to create lease due to plan restriction. Upgrade plan to create dynamic secret."); err != nil {
		return nil, err
	}
	folder, err := s.folderWithSlug(ctx, project.ID, in.Location)
	if err != nil {
		return nil, err
	}
	ds, err := s.byName(ctx, folder, in.Name, errutil.NotFound("Dynamic secret with name '%s' in folder with path '%s' not found", in.Name, in.Path))
	if err != nil {
		return nil, err
	}
	if err := ability.Assert(ActionLease, in.Environment, in.Path, ds.Metadata()); err != nil {
		return nil, err
	}
	taken, err := s.deps.Store.CountLeases(ctx, ds.ID())
	if err != nil {
		return nil, err
	}
	if taken >= s.deps.MaxLeaseLimit {
		return nil, errutil.BadRequest("Max lease limit reached. Limit: %d", s.deps.MaxLeaseLimit)
	}
	provider, err := s.deps.Providers.For(ds.Type())
	if err != nil {
		return nil, err
	}
	inputs, err := s.decryptInputs(ctx, project.ID, ds)
	if err != nil {
		return nil, err
	}
	expireAt, withinMax, err := ds.ExpiryFor(s.now(), in.TTL)
	if err != nil {
		return nil, err
	}
	if !withinMax {
		return nil, errutil.BadRequest("TTL cannot be larger than max TTL")
	}
	identity, err := s.leaseIdentity(ctx, actor)
	if err != nil {
		return nil, err
	}
	usernameTemplate := ""
	if t := ds.UsernameTemplate(); t != nil {
		usernameTemplate = *t
	}
	// TODO(port): secret-validation-rules — pass the project's password constraints for generated passwords.
	issued, err := provider.Create(ctx, providers.CreateRequest{
		Inputs: inputs, ExpireAt: expireAt, UsernameTemplate: usernameTemplate, Identity: identity,
		DynamicSecret: providers.DynamicSecretRef{Name: ds.Name(), Type: ds.Type()}, ProjectID: project.ID, Config: in.Config,
	})
	if err != nil {
		return nil, err
	}
	leaseData := persistedLeaseData(issued.Data, provider.PersistedLeaseFields())
	var encryptedLeaseData []byte
	if leaseData != nil {
		plain, err := json.Marshal(leaseData)
		if err != nil {
			return nil, fmt.Errorf("encode lease data: %w", err)
		}
		if encryptedLeaseData, err = s.deps.Cipher.Encrypt(ctx, project.ID, plain); err != nil {
			return nil, err
		}
	}
	var config []byte
	if in.Config != nil {
		if config, err = json.Marshal(in.Config); err != nil {
			return nil, fmt.Errorf("encode lease config: %w", err)
		}
	}
	lease, err := s.deps.Store.CreateLease(ctx, models.NewLease(ds.ID(), issued.EntityID, expireAt, config, encryptedLeaseData))
	if err != nil {
		// the credential already exists upstream; without a lease row nothing would ever revoke it
		if _, revokeErr := provider.Revoke(ctx, providers.RevokeRequest{
			Inputs: inputs, EntityID: issued.EntityID, ProjectID: project.ID, LeaseData: leaseData, Config: in.Config,
		}); revokeErr != nil {
			s.logger.ErrorContext(ctx, "Failed to revoke credential after lease insert failed",
				"dynamicSecretId", ds.ID(), "provider", ds.Type(), "error", revokeErr)
		}
		return nil, err
	}
	if err := s.deps.Revocations.Schedule(ctx, lease.ID(), ds.ID(), expireAt); err != nil {
		return nil, err
	}
	return &LeaseResult{
		Lease: lease, DynamicSecret: ds, Data: issued.Data,
		ProjectID: project.ID, Environment: in.Environment, SecretPath: in.Path,
	}, nil
}

func persistedLeaseData(data map[string]any, fields []string) map[string]string {
	if len(fields) == 0 {
		return nil
	}
	out := map[string]string{}
	for _, f := range fields {
		if v, ok := data[f].(string); ok {
			out[f] = v
		}
	}
	return out
}

func (s *Service) leaseData(ctx context.Context, projectID string, lease *models.Lease) (map[string]string, error) {
	if len(lease.EncryptedLeaseData()) == 0 {
		return nil, nil
	}
	plain, err := s.deps.Cipher.Decrypt(ctx, projectID, lease.EncryptedLeaseData())
	if err != nil {
		return nil, err
	}
	var data map[string]string
	if err := json.Unmarshal(plain, &data); err != nil {
		return nil, fmt.Errorf("decode lease %s data: %w", lease.ID(), err)
	}
	return data, nil
}

func leaseConfig(lease *models.Lease) *models.LeaseConfig {
	if len(lease.Config()) == 0 || string(lease.Config()) == "null" {
		return nil
	}
	var config models.LeaseConfig
	if err := json.Unmarshal(lease.Config(), &config); err != nil {
		return nil
	}
	return &config
}

func (s *Service) folderWithSlug(ctx context.Context, projectID string, loc Location) (*Folder, error) {
	folder, err := s.deps.Folders.FindByPath(ctx, projectID, loc.Environment, loc.Path)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Folder with path '%s' in environment with slug '%s' not found", loc.Path, loc.Environment)
	}
	return folder, nil
}

// leaseInFolder loads a lease and its dynamic secret, both of which must live in folder.
func (s *Service) leaseInFolder(ctx context.Context, folder *Folder, leaseID uuid.UUID, requireFolder bool) (*models.Lease, *models.DynamicSecret, error) {
	lease, err := s.deps.Store.FindLease(ctx, leaseID)
	if err != nil {
		return nil, nil, err
	}
	notFound := errutil.NotFound("Dynamic secret lease with ID '%s' not found", leaseID)
	if lease == nil {
		return nil, nil, notFound
	}
	ds, err := s.deps.Store.FindByID(ctx, lease.DynamicSecretID())
	if err != nil {
		return nil, nil, err
	}
	if requireFolder && (ds == nil || ds.FolderID() != folder.ID) {
		return nil, nil, notFound
	}
	if ds == nil || ds.FolderID() != folder.ID {
		return nil, nil, errutil.NotFound("Dynamic secret with ID '%s' not found", lease.DynamicSecretID())
	}
	return lease, ds, nil
}

// LeaseInput names a lease in a folder.
type LeaseInput struct {
	Location
	LeaseID uuid.UUID
}

// RevokeLeaseInput revokes a lease. IsForced removes it even when the provider fails to revoke.
type RevokeLeaseInput struct {
	LeaseInput
	IsForced bool
}

// RevokeLease revokes the credentials and deletes the lease. A failed, unforced revocation marks the
// lease failed and queues a retry instead.
func (s *Service) RevokeLease(ctx context.Context, actor *auth.Identity, in RevokeLeaseInput) (*LeaseResult, error) {
	project, err := s.project(ctx, actor, in.ProjectSlug)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permissions.ProjectAbility(ctx, actor, project.ID)
	if err != nil {
		return nil, err
	}
	folder, err := s.folderWithSlug(ctx, project.ID, in.Location)
	if err != nil {
		return nil, err
	}
	lease, ds, err := s.leaseInFolder(ctx, folder, in.LeaseID, true)
	if err != nil {
		return nil, err
	}
	if err := ability.Assert(ActionLease, in.Environment, in.Path, ds.Metadata()); err != nil {
		return nil, err
	}
	result := &LeaseResult{DynamicSecret: ds, ProjectID: project.ID, Environment: in.Environment, SecretPath: in.Path}
	revokeErr := s.revokeUpstream(ctx, project.ID, ds, lease)
	if revokeErr != nil && !in.IsForced {
		lease.MarkRevocationFailed(truncateDetails(revokeErr.Error()))
		if result.Lease, err = s.deps.Store.SaveLease(ctx, lease); err != nil {
			return nil, err
		}
		if err := s.deps.Revocations.QueueFailed(ctx, lease.ID(), ds.ID()); err != nil {
			return nil, err
		}
		return result, nil
	}
	if revokeErr == nil {
		s.recordRevocationResult(ctx, ds, true)
	}
	if err := s.deps.Revocations.Cancel(ctx, lease.ID()); err != nil {
		return nil, err
	}
	if result.Lease, err = s.deps.Store.DeleteLease(ctx, lease.ID()); err != nil {
		return nil, err
	}
	return result, nil
}

func truncateDetails(msg string) string {
	if len(msg) > 255 {
		return msg[:255]
	}
	return msg
}

func (s *Service) revokeUpstream(ctx context.Context, projectID string, ds *models.DynamicSecret, lease *models.Lease) error {
	provider, err := s.deps.Providers.For(ds.Type())
	if err != nil {
		return err
	}
	inputs, err := s.decryptInputs(ctx, projectID, ds)
	if err != nil {
		return err
	}
	data, err := s.leaseData(ctx, projectID, lease)
	if err != nil {
		return err
	}
	_, err = provider.Revoke(ctx, providers.RevokeRequest{
		Inputs: inputs, EntityID: lease.ExternalEntityID(), ProjectID: projectID, LeaseData: data, Config: leaseConfig(lease),
	})
	return err
}

// recordRevocationResult tracks whether revocations of the dynamic secret are failing; errors are only logged.
func (s *Service) recordRevocationResult(ctx context.Context, ds *models.DynamicSecret, revoked bool) {
	if ds.RevocationFailing() == !revoked {
		return
	}
	if _, err := s.deps.Store.SetRevocationFailing(ctx, ds.ID(), !revoked); err != nil {
		s.logger.WarnContext(ctx, "Failed to record dynamic secret revocation result", "dynamicSecretId", ds.ID(), "error", err)
	}
}

// RenewLeaseInput extends a lease by TTL ("" for the default TTL).
type RenewLeaseInput struct {
	LeaseInput
	TTL string
}

// RenewLease extends the lease upstream and moves its scheduled revocation.
func (s *Service) RenewLease(ctx context.Context, actor *auth.Identity, in RenewLeaseInput) (*LeaseResult, error) {
	project, err := s.project(ctx, actor, in.ProjectSlug)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permissions.ProjectAbility(ctx, actor, project.ID)
	if err != nil {
		return nil, err
	}
	if err := s.requirePlan(ctx, actor.OrgID.String(), "Failed to renew lease due to plan restriction. Upgrade plan to create dynamic secret."); err != nil {
		return nil, err
	}
	folder, err := s.folderWithSlug(ctx, project.ID, in.Location)
	if err != nil {
		return nil, err
	}
	lease, ds, err := s.leaseInFolder(ctx, folder, in.LeaseID, true)
	if err != nil {
		return nil, err
	}
	if err := ability.Assert(ActionLease, in.Environment, in.Path, ds.Metadata()); err != nil {
		return nil, err
	}
	provider, err := s.deps.Providers.For(ds.Type())
	if err != nil {
		return nil, err
	}
	inputs, err := s.decryptInputs(ctx, project.ID, ds)
	if err != nil {
		return nil, err
	}
	ttl := in.TTL
	if ttl == "" {
		ttl = ds.DefaultTTL()
	}
	extension, err := models.MustParseTTL(ttl)
	if err != nil {
		return nil, err
	}
	var maxTTL *time.Duration
	if m := ds.MaxTTL(); m != nil && *m != "" {
		d, err := models.MustParseTTL(*m)
		if err != nil {
			return nil, err
		}
		maxTTL = &d
	}
	expireAt, withinMax := lease.RenewalExpiry(extension, maxTTL)
	if !withinMax {
		return nil, errutil.BadRequest("The requested renewal would exceed the maximum allowed lease duration. Please choose a shorter TTL")
	}
	entityID, err := provider.Renew(ctx, inputs, lease.ExternalEntityID(), expireAt, project.ID)
	if err != nil {
		return nil, err
	}
	for _, cancel := range []func(context.Context, uuid.UUID) error{s.deps.Revocations.Cancel, s.deps.Revocations.CancelRestored} {
		if err := cancel(ctx, lease.ID()); err != nil {
			return nil, err
		}
	}
	if err := s.deps.Revocations.Schedule(ctx, lease.ID(), ds.ID(), expireAt); err != nil {
		return nil, err
	}
	lease.Renew(expireAt, entityID)
	renewed, err := s.deps.Store.SaveLease(ctx, lease)
	if err != nil {
		return nil, err
	}
	return &LeaseResult{Lease: renewed, DynamicSecret: ds, ProjectID: project.ID, Environment: in.Environment, SecretPath: in.Path}, nil
}

// GetLease returns a lease with its dynamic secret.
func (s *Service) GetLease(ctx context.Context, actor *auth.Identity, in LeaseInput) (*LeaseResult, error) {
	project, err := s.project(ctx, actor, in.ProjectSlug)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permissions.ProjectAbility(ctx, actor, project.ID)
	if err != nil {
		return nil, err
	}
	folder, err := s.deps.Folders.FindByPath(ctx, project.ID, in.Environment, in.Path)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Folder with path '%s' not found", in.Path)
	}
	lease, ds, err := s.leaseInFolder(ctx, folder, in.LeaseID, false)
	if err != nil {
		return nil, err
	}
	if err := ability.Assert(ActionLease, in.Environment, in.Path, ds.Metadata()); err != nil {
		return nil, err
	}
	return &LeaseResult{Lease: lease, DynamicSecret: ds, ProjectID: project.ID, Environment: in.Environment, SecretPath: in.Path}, nil
}

// ListLeases returns the leases of a dynamic secret.
func (s *Service) ListLeases(ctx context.Context, actor *auth.Identity, in GetInput) (*Result, []*models.Lease, error) {
	project, err := s.project(ctx, actor, in.ProjectSlug)
	if err != nil {
		return nil, nil, err
	}
	ability, err := s.deps.Permissions.ProjectAbility(ctx, actor, project.ID)
	if err != nil {
		return nil, nil, err
	}
	folder, err := s.folderWithSlug(ctx, project.ID, in.Location)
	if err != nil {
		return nil, nil, err
	}
	ds, err := s.byName(ctx, folder, in.Name, errutil.NotFound("Dynamic secret with name '%s' in folder with path '%s' not found", in.Name, in.Path))
	if err != nil {
		return nil, nil, err
	}
	if err := ability.Assert(ActionLease, in.Environment, in.Path, ds.Metadata()); err != nil {
		return nil, nil, err
	}
	leases, err := s.deps.Store.ListLeases(ctx, ds.ID())
	if err != nil {
		return nil, nil, err
	}
	return &Result{DynamicSecret: ds, ProjectID: project.ID, Environment: in.Environment, SecretPath: in.Path}, leases, nil
}
