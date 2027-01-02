package service

import (
	"context"
	"fmt"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/iputil"
)

const (
	universalAuthMethod      = auth.IdentityAuthMethodUniversal
	universalAuthNotAttached = "The identity does not have universal auth"
)

// UniversalAuthSettings is what an attach or update asks for. A nil field takes
// its default on attach (the handler fills those in) and keeps its value on update.
type UniversalAuthSettings struct {
	IdentityID                        string
	TTL, MaxTTL, NumUsesLimit, Period *int64
	AccessTokenTrustedIPs             []string
	ClientSecretTrustedIPs            []string
	LockoutEnabled                    *bool
	LockoutThreshold                  *int64
	LockoutDurationSeconds            *int64
	LockoutCounterResetSeconds        *int64
}

// UniversalAuthConfig is a Universal Auth config with the org it was reached through.
type UniversalAuthConfig struct {
	UniversalAuth *models.UniversalAuth
	OrgID         string
}

func (s *UniversalAuth) change(managed *ManagedIdentity, actor *auth.Identity, kind AuthMethodChangeKind) AuthMethodChange {
	return AuthMethodChange{Managed: managed, Actor: actor, AuthMethod: universalAuthMethod, Kind: kind}
}

func (s *UniversalAuth) Attach(ctx context.Context, actor *auth.Identity, in UniversalAuthSettings) (*UniversalAuthConfig, error) {
	admin := s.deps.Admin
	managed, err := admin.AssertCanManage(ctx, actor, ManageCheck{
		IdentityID: in.IdentityID, Action: IdentityActionEditAuth,
		BoundaryMessage: "Failed to add universal auth to identity with more privileged role",
	})
	if err != nil {
		return nil, err
	}
	if managed.Has(universalAuthMethod) {
		return nil, errutil.BadRequest("Failed to add universal auth to already configured identity")
	}
	policy, err := admin.ValidatePolicy(ctx, PolicyInput{
		OrgID: managed.OrgID, TTL: in.TTL, MaxTTL: in.MaxTTL, NumUsesLimit: in.NumUsesLimit, Period: in.Period,
		TrustedIPs: in.AccessTokenTrustedIPs, TrustedIPsSubject: models.TrustedIPsSubjectServiceToken,
	})
	if err != nil {
		return nil, err
	}
	clientSecretIPs, err := admin.ParseTrustedIPs(ctx, managed.OrgID, in.ClientSecretTrustedIPs, models.TrustedIPsSubjectServiceToken)
	if err != nil {
		return nil, err
	}
	lockout := models.LockoutPolicyRecord{
		Enabled: in.LockoutEnabled == nil || *in.LockoutEnabled, Threshold: valueOr(in.LockoutThreshold),
		DurationSeconds: valueOr(in.LockoutDurationSeconds), CounterResetSeconds: valueOr(in.LockoutCounterResetSeconds),
	}
	universalAuth := models.NewUniversalAuth(in.IdentityID, policy, clientSecretIPs, lockout, s.deps.Now())
	var stored *models.UniversalAuth
	err = admin.RunChange(ctx, s.change(managed, actor, AuthMethodAdded), func(ctx context.Context, st Stores) (*ChangedCredential, error) {
		stored, err = st.UniversalAuths.Insert(ctx, universalAuth)
		return nil, err
	})
	if err != nil {
		return nil, err
	}
	return &UniversalAuthConfig{UniversalAuth: stored, OrgID: managed.OrgID}, nil
}

func (s *UniversalAuth) Update(ctx context.Context, actor *auth.Identity, in UniversalAuthSettings) (*UniversalAuthConfig, error) {
	admin := s.deps.Admin
	managed, err := admin.AssertCanManage(ctx, actor, ManageCheck{
		IdentityID: in.IdentityID, Action: IdentityActionEditAuth,
		BoundaryMessage: "Failed to update universal auth of identity with more privileged role",
	})
	if err != nil {
		return nil, err
	}
	// Read on the primary: the stored policy is the base the changes are applied over.
	universalAuth, err := s.findConfigRowFirst(ctx, managed, true)
	if err != nil {
		return nil, err
	}
	existing := universalAuth.Policy()
	policy, err := admin.ValidatePolicy(ctx, PolicyInput{
		OrgID: managed.OrgID, TTL: in.TTL, MaxTTL: in.MaxTTL, NumUsesLimit: in.NumUsesLimit, Period: in.Period,
		TrustedIPs: in.AccessTokenTrustedIPs, TrustedIPsSubject: models.TrustedIPsSubjectServiceToken, Existing: &existing,
	})
	if err != nil {
		return nil, err
	}
	changes := models.UniversalAuthChanges{
		LockoutEnabled: in.LockoutEnabled, LockoutThreshold: in.LockoutThreshold,
		LockoutDurationSeconds: in.LockoutDurationSeconds, LockoutCounterResetSeconds: in.LockoutCounterResetSeconds,
	}
	if in.ClientSecretTrustedIPs != nil {
		var clientSecretIPs []iputil.TrustedIP
		clientSecretIPs, err = admin.ParseTrustedIPs(ctx, managed.OrgID, in.ClientSecretTrustedIPs, models.TrustedIPsSubjectServiceToken)
		if err != nil {
			return nil, err
		}
		changes.ClientSecretTrustedIPs = &clientSecretIPs
	}
	universalAuth.Reconfigure(changes, policy)
	var stored *models.UniversalAuth
	err = admin.RunChange(ctx, s.change(managed, actor, AuthMethodUpdated), func(ctx context.Context, st Stores) (*ChangedCredential, error) {
		stored, err = st.UniversalAuths.Update(ctx, universalAuth)
		return nil, err
	})
	if err != nil {
		return nil, err
	}
	return &UniversalAuthConfig{UniversalAuth: stored, OrgID: managed.OrgID}, nil
}

func (s *UniversalAuth) Get(ctx context.Context, actor *auth.Identity, identityID string) (*UniversalAuthConfig, error) {
	managed, err := s.deps.Admin.AssertCanAccess(ctx, actor, identityID, IdentityActionRead, false)
	if err != nil {
		return nil, err
	}
	universalAuth, err := s.findConfigRowFirst(ctx, managed, false)
	if err != nil {
		return nil, err
	}
	return &UniversalAuthConfig{UniversalAuth: universalAuth, OrgID: managed.OrgID}, nil
}

// Revoke removes Universal Auth from the identity along with every token issued through it.
func (s *UniversalAuth) Revoke(ctx context.Context, actor *auth.Identity, identityID string) (*UniversalAuthConfig, error) {
	managed, err := s.deps.Admin.AssertCanManage(ctx, actor, ManageCheck{
		IdentityID: identityID, Action: IdentityActionRevokeAuth,
		BoundaryMessage: "Failed to revoke universal auth of identity with more privileged role",
	})
	if err != nil {
		return nil, err
	}
	if !managed.Has(universalAuthMethod) {
		return nil, errutil.BadRequest(universalAuthNotAttached)
	}
	var deleted *models.UniversalAuth
	err = s.deps.Admin.RunChange(ctx, s.change(managed, actor, AuthMethodRemoved), func(ctx context.Context, st Stores) (*ChangedCredential, error) {
		if deleted, err = st.UniversalAuths.DeleteByIdentityID(ctx, identityID); err != nil {
			return nil, err
		}
		if deleted == nil {
			return nil, errutil.BadRequest(universalAuthNotAttached)
		}
		return nil, nil //nolint:nilnil // no credential
	})
	if err != nil {
		return nil, err
	}
	return &UniversalAuthConfig{UniversalAuth: deleted, OrgID: managed.OrgID}, nil
}

type CreateClientSecretInput struct {
	IdentityID   string
	Description  string
	NumUsesLimit int64
	TTLSeconds   int64
}

// ManagedClientSecret is a client secret with the identity and org it was reached through.
type ManagedClientSecret struct {
	ClientSecret *models.ClientSecret
	IdentityID   string
	OrgID        string
	// Secret is set only when the client secret was just created.
	Secret string
}

func (s *UniversalAuth) CreateClientSecret(ctx context.Context, actor *auth.Identity, in CreateClientSecretInput) (*ManagedClientSecret, error) {
	managed, err := s.deps.Admin.AssertCanManage(ctx, actor, ManageCheck{
		IdentityID: in.IdentityID, Action: IdentityActionCreateToken,
		BoundaryMessage: "Failed to create client secret for identity with more privileged role",
	})
	if err != nil {
		return nil, err
	}
	universalAuth, err := s.findConfig(ctx, managed)
	if err != nil {
		return nil, err
	}
	clientSecret, secret, err := models.GenerateClientSecret(models.GenerateClientSecretInput{
		UniversalAuthID: universalAuth.ID(), Description: in.Description, NumUsesLimit: in.NumUsesLimit,
		TTLSeconds: in.TTLSeconds, SaltRounds: s.deps.SaltRounds,
	}, s.deps.Now())
	if err != nil {
		return nil, errutil.InternalServer("Failed to generate client secret").WithErr(err)
	}
	limits := s.deps.Limits.ResourceLimits(ctx, managed.OrgID)
	var stored *models.ClientSecret
	err = s.deps.Admin.RunChange(ctx, s.change(managed, actor, AuthMethodCredentialAdded), func(ctx context.Context, st Stores) (*ChangedCredential, error) {
		if limits.Max(licensemodels.ResourceUniversalAuthClientSecretsPerIdentity) != nil {
			used, err := st.ClientSecrets.CountLive(ctx, universalAuth.ID(), true)
			if err != nil {
				return nil, err
			}
			err = limits.AssertWithin(licensemodels.ResourceUniversalAuthClientSecretsPerIdentity, used, 1, func(limitMax int) string {
				return fmt.Sprintf("Machine identity '%s' already has the maximum of %d client secrets. Revoke client secrets you no longer use before creating another.", managed.Identity.Name(), limitMax)
			})
			if err != nil {
				return nil, err
			}
		}
		if stored, err = st.ClientSecrets.Insert(ctx, clientSecret); err != nil {
			return nil, err
		}
		return credentialOf(clientSecret), nil
	})
	if err != nil {
		return nil, err
	}
	return &ManagedClientSecret{ClientSecret: stored, IdentityID: in.IdentityID, OrgID: managed.OrgID, Secret: secret}, nil
}

func credentialOf(clientSecret *models.ClientSecret) *ChangedCredential {
	name := clientSecret.DisplayName()
	return &ChangedCredential{ID: clientSecret.ID(), Name: &name}
}

// ListClientSecrets lists the identity's client secrets that are not revoked.
func (s *UniversalAuth) ListClientSecrets(ctx context.Context, actor *auth.Identity, identityID string) ([]*models.ClientSecret, error) {
	managed, err := s.deps.Admin.AssertCanManage(ctx, actor, ManageCheck{
		IdentityID: identityID, Action: IdentityActionGetToken,
		BoundaryMessage:        "Failed to get identity client secret with more privileged role",
		SkipInstanceAdminGuard: true,
	})
	if err != nil {
		return nil, err
	}
	universalAuth, err := s.findConfig(ctx, managed)
	if err != nil {
		return nil, err
	}
	return s.deps.ClientSecrets.ListActive(ctx, universalAuth.ID(), nil, false)
}

func (s *UniversalAuth) GetClientSecret(ctx context.Context, actor *auth.Identity, identityID, clientSecretID string) (*ManagedClientSecret, error) {
	managed, err := s.deps.Admin.AssertCanManage(ctx, actor, ManageCheck{
		IdentityID: identityID, Action: IdentityActionGetToken,
		BoundaryMessage:        "Failed to read identity client secret of identity with more privileged role",
		SkipInstanceAdminGuard: true,
	})
	if err != nil {
		return nil, err
	}
	clientSecret, err := s.findClientSecret(ctx, managed, clientSecretID)
	if err != nil {
		return nil, err
	}
	return &ManagedClientSecret{ClientSecret: clientSecret, IdentityID: identityID, OrgID: managed.OrgID}, nil
}

func (s *UniversalAuth) RevokeClientSecret(ctx context.Context, actor *auth.Identity, identityID, clientSecretID string) (*ManagedClientSecret, error) {
	managed, err := s.deps.Admin.AssertCanManage(ctx, actor, ManageCheck{
		IdentityID: identityID, Action: IdentityActionDeleteToken,
		BoundaryMessage: "Failed to revoke identity client secret with more privileged role",
	})
	if err != nil {
		return nil, err
	}
	clientSecret, err := s.findClientSecret(ctx, managed, clientSecretID)
	if err != nil {
		return nil, err
	}
	// The marker goes in before the secret is flagged: if the flag fails, its tokens are already refused and a
	// retry flags it again; the other way round would leave a flagged secret whose tokens still authenticate.
	if err := s.deps.AccessTokens.RevokeAllForClientSecret(ctx, identityID, clientSecretID); err != nil {
		return nil, err
	}
	clientSecret.Revoke()
	var stored *models.ClientSecret
	err = s.deps.Admin.RunChange(ctx, s.change(managed, actor, AuthMethodCredentialRevoked), func(ctx context.Context, st Stores) (*ChangedCredential, error) {
		if stored, err = st.ClientSecrets.Update(ctx, clientSecret); err != nil {
			return nil, err
		}
		if stored == nil {
			return nil, identityNotFound(identityID)
		}
		return credentialOf(clientSecret), nil
	})
	if err != nil {
		return nil, err
	}
	return &ManagedClientSecret{ClientSecret: stored, IdentityID: identityID, OrgID: managed.OrgID}, nil
}

// ClearedLockouts is how many locked-out client IDs of the identity were released.
type ClearedLockouts struct {
	Deleted    int
	IdentityID string
	OrgID      string
}

func (s *UniversalAuth) ClearLockouts(ctx context.Context, actor *auth.Identity, identityID string) (*ClearedLockouts, error) {
	managed, err := s.deps.Admin.AssertCanAccess(ctx, actor, identityID, IdentityActionEdit, true)
	if err != nil {
		return nil, err
	}
	if !managed.Has(universalAuthMethod) {
		return nil, errutil.BadRequest(universalAuthNotAttached)
	}
	deleted, err := s.deps.Lockouts.ClearForAuthMethod(ctx, identityID, universalAuthMethod)
	if err != nil {
		return nil, err
	}
	return &ClearedLockouts{Deleted: deleted, IdentityID: identityID, OrgID: managed.OrgID}, nil
}

func identityNotFound(identityID string) error {
	return errutil.NotFound("Failed to find identity with ID %s", identityID)
}

func (s *UniversalAuth) findConfig(ctx context.Context, managed *ManagedIdentity) (*models.UniversalAuth, error) {
	if !managed.Has(universalAuthMethod) {
		return nil, errutil.BadRequest(universalAuthNotAttached)
	}
	return s.loadConfig(ctx, managed, false)
}

// findConfigRowFirst looks the row up before checking the identity's auth methods, so a missing
// config is a 404 for get and update and a 400 everywhere else, as clients of those routes expect.
func (s *UniversalAuth) findConfigRowFirst(ctx context.Context, managed *ManagedIdentity, primary bool) (*models.UniversalAuth, error) {
	universalAuth, err := s.loadConfig(ctx, managed, primary)
	if err != nil {
		return nil, err
	}
	if !managed.Has(universalAuthMethod) {
		return nil, errutil.BadRequest(universalAuthNotAttached)
	}
	return universalAuth, nil
}

func (s *UniversalAuth) loadConfig(ctx context.Context, managed *ManagedIdentity, primary bool) (*models.UniversalAuth, error) {
	find := s.deps.UniversalAuths.FindByIdentityID
	if primary {
		find = s.deps.UniversalAuths.FindByIdentityIDOnPrimary
	}
	universalAuth, err := find(ctx, managed.Identity.ID())
	if err != nil {
		return nil, err
	}
	if universalAuth == nil {
		return nil, errutil.NotFound("Failed to find universal auth for identity with ID %s", managed.Identity.ID())
	}
	return universalAuth, nil
}

func (s *UniversalAuth) findClientSecret(ctx context.Context, managed *ManagedIdentity, clientSecretID string) (*models.ClientSecret, error) {
	universalAuth, err := s.findConfig(ctx, managed)
	if err != nil {
		return nil, err
	}
	clientSecret, err := s.deps.ClientSecrets.FindByID(ctx, clientSecretID, universalAuth.ID(), false)
	if err != nil {
		return nil, err
	}
	if clientSecret == nil {
		return nil, identityNotFound(managed.Identity.ID())
	}
	return clientSecret, nil
}
