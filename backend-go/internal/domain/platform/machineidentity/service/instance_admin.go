package service

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/iputil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	instanceAdminIdentityName = "Instance Admin Identity"
	instanceAdminTokenName    = "Instance Admin Token"
	orgAdminRole              = "admin"
)

// InstanceAdminIdentities creates the machine identity an instance bootstrap hands back: an org admin
// with Token Auth and one token that never expires, usable from any address.
type InstanceAdminIdentities struct {
	tx           Tx
	memberships  IdentityMembershipWriter
	accessTokens *AccessTokens
	now          func() time.Time
}

func NewInstanceAdminIdentities(tx Tx, memberships IdentityMembershipWriter, accessTokens *AccessTokens) *InstanceAdminIdentities {
	return &InstanceAdminIdentities{tx: tx, memberships: memberships, accessTokens: accessTokens, now: time.Now}
}

type InstanceAdminIdentity struct {
	Identity    *models.Identity
	AccessToken string
}

// Create runs in the bootstrap's transaction, so a failed bootstrap leaves no identity behind.
func (s *InstanceAdminIdentities) Create(ctx context.Context, tx *pgtx.Tx, orgID string) (*InstanceAdminIdentity, error) {
	identity, err := models.NewIdentity(models.NewIdentityInput{Name: instanceAdminIdentityName, OrgID: orgID}, s.now())
	if err != nil {
		return nil, err
	}
	anyPrefix := 0
	policy := models.RestoreAccessTokenPolicy(models.AccessTokenPolicyRecord{TrustedIPs: []iputil.TrustedIP{
		{Type: iputil.IPv4, Prefix: &anyPrefix, IPAddress: "0.0.0.0"},
		{Type: iputil.IPv6, Prefix: &anyPrefix, IPAddress: "::"},
	}})
	var created *InstanceAdminIdentity
	err = s.tx.Within(tx).Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := st.Identities.Insert(ctx, identity); err != nil {
			return err
		}
		if err := s.memberships.AddOrgMemberIn(ctx, tx, orgID, identity.ID(), orgAdminRole, nil); err != nil {
			return err
		}
		if _, err := st.TokenAuths.Insert(ctx, models.NewTokenAuth(identity.ID(), policy, s.now())); err != nil {
			return err
		}
		name := instanceAdminTokenName
		issued, err := s.accessTokens.IssuePersisted(ctx, st, IssueInput{
			IdentityID: identity.ID(), IdentityName: identity.Name(), AuthMethod: tokenAuthMethod,
			OrgID: orgID, RootOrgID: orgID, ParentOrgID: orgID, SubOrganizationID: &orgID, Policy: policy,
		}, &name)
		if err != nil {
			return err
		}
		created = &InstanceAdminIdentity{Identity: identity, AccessToken: issued.AccessToken}
		return nil
	})
	return created, err
}
