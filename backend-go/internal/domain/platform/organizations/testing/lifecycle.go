package organizationstest

import (
	"context"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func (f *FakeStore) Create(_ context.Context, org *models.Organization) (*models.View, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := org.Record()
	if _, exists := f.orgs[rec.ID]; exists {
		return nil, errutil.DatabaseErr("Failed to create organization")
	}
	enabled, disabled, lifetime := true, false, 2592000
	view := models.View{
		ID: rec.ID, Name: rec.Name, Slug: rec.Slug, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
		DefaultMembershipRole: "member", SsoMfaTrust: "none", ShouldUseNewPrivilegeSystem: rec.ShouldUseNewPrivilegeSystem,
		AuthEnforced: &disabled, ScimEnabled: &disabled, AllowSecretSharingOutsideOrganization: &enabled, McpEnabled: true,
		SecretsProductEnabled: &enabled, PkiProductEnabled: &enabled, KmsProductEnabled: &enabled,
		ScannerProductEnabled: &enabled, ShareSecretsProductEnabled: &enabled, MaxSharedSecretLifetime: &lifetime,
	}
	f.orgs[rec.ID] = view
	return &view, nil
}

func (f *FakeStore) UpdateSettings(_ context.Context, id uuid.UUID, patch *models.SettingsPatch) (*models.View, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if patch.Name == nil &&
		patch.Slug == nil &&
		patch.ScimEnabled == nil &&
		patch.DefaultMembershipRole == nil &&
		patch.EnforceMfa == nil &&
		patch.AllowSecretSharingOutsideOrganization == nil &&
		patch.UserTokenExpiration == nil &&
		patch.SecretsProductEnabled == nil &&
		patch.PkiProductEnabled == nil &&
		patch.KmsProductEnabled == nil &&
		patch.ScannerProductEnabled == nil &&
		patch.ShareSecretsProductEnabled == nil &&
		patch.MaxSharedSecretLifetime == nil &&
		patch.BlockDuplicateSecretSyncDestinations == nil &&
		patch.AllowCrossProjectSecretSharing == nil &&
		patch.RequireGatewayPools == nil &&
		patch.McpEnabled == nil &&
		patch.AllowedMfaMethods == nil && patch.MaxSharedSecretViewLimit == nil && patch.SecretShareBrandConfig == nil {
		return nil, errutil.DatabaseErr("Failed to update organization settings")
	}
	view, ok := f.orgs[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	if patch.Name != nil {
		view.Name = *patch.Name
	}
	if patch.Slug != nil {
		view.Slug = *patch.Slug
	}
	if patch.ScimEnabled != nil {
		view.ScimEnabled = patch.ScimEnabled
	}
	if patch.DefaultMembershipRole != nil {
		view.DefaultMembershipRole = *patch.DefaultMembershipRole
	}
	if patch.EnforceMfa != nil {
		view.EnforceMfa = *patch.EnforceMfa
	}
	if patch.AllowSecretSharingOutsideOrganization != nil {
		view.AllowSecretSharingOutsideOrganization = patch.AllowSecretSharingOutsideOrganization
	}
	if patch.UserTokenExpiration != nil {
		view.UserTokenExpiration = patch.UserTokenExpiration
	}
	if patch.SecretsProductEnabled != nil {
		view.SecretsProductEnabled = patch.SecretsProductEnabled
	}
	if patch.PkiProductEnabled != nil {
		view.PkiProductEnabled = patch.PkiProductEnabled
	}
	if patch.KmsProductEnabled != nil {
		view.KmsProductEnabled = patch.KmsProductEnabled
	}
	if patch.ScannerProductEnabled != nil {
		view.ScannerProductEnabled = patch.ScannerProductEnabled
	}
	if patch.ShareSecretsProductEnabled != nil {
		view.ShareSecretsProductEnabled = patch.ShareSecretsProductEnabled
	}
	if patch.MaxSharedSecretLifetime != nil {
		view.MaxSharedSecretLifetime = patch.MaxSharedSecretLifetime
	}
	if patch.BlockDuplicateSecretSyncDestinations != nil {
		view.BlockDuplicateSecretSyncDestinations = *patch.BlockDuplicateSecretSyncDestinations
	}
	if patch.AllowCrossProjectSecretSharing != nil {
		view.AllowCrossProjectSecretSharing = *patch.AllowCrossProjectSecretSharing
	}
	if patch.RequireGatewayPools != nil {
		view.RequireGatewayPools = *patch.RequireGatewayPools
	}
	if patch.McpEnabled != nil {
		view.McpEnabled = *patch.McpEnabled
	}
	if patch.AllowedMfaMethods != nil {
		view.AllowedMfaMethods = slices.Clone(patch.AllowedMfaMethods)
	}
	if patch.MaxSharedSecretViewLimit != nil {
		view.MaxSharedSecretViewLimit = *patch.MaxSharedSecretViewLimit
	}
	if patch.SecretShareBrandConfig != nil {
		view.SecretShareBrandConfig = nil
		if string(patch.SecretShareBrandConfig) != "null" {
			view.SecretShareBrandConfig = slices.Clone(patch.SecretShareBrandConfig)
		}
	}
	view.UpdatedAt = time.Now().UTC()
	f.orgs[id] = view
	return &view, nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.View, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	view, ok := f.orgs[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	for orgID := range f.orgs {
		candidate := f.orgs[orgID]
		if orgID == id || belongsTo(candidate.RootOrgID, id) || belongsTo(candidate.ParentOrgID, id) {
			delete(f.orgs, orgID)
			delete(f.ai, orgID)
		}
	}
	return &view, nil
}
