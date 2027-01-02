package service

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	eventmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/validate"
)

// NewUser is a SCIM POST of a user: the identity provider's user name for the person and what it asserts about them.
type NewUser struct {
	ExternalID string
	Email      string
	FirstName  *string
	LastName   *string
	Active     bool
}

// Provisioning is the account, alias and invited org membership a SCIM user create writes.
type Provisioning struct {
	OrgID      uuid.UUID
	AliasType  models.AliasType
	ExternalID string
	// ExpectedAliasID is the alias the create found before its checks; nil when there was none.
	ExpectedAliasID *uuid.UUID
	Email           string
	FirstName       *string
	LastName        *string
	Active          bool
}

// ProvisionedAccount is the account and org membership a provisioning left, whether it made them or found them.
type ProvisionedAccount struct {
	UserID          uuid.UUID
	Username        string
	Email           *string
	FirstName       *string
	LastName        *string
	IsNewUser       bool
	IsNewMembership bool
	MembershipID    uuid.UUID
	IsActive        bool
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// ErrConcurrentProvisioning is an alias another request created or removed since the create looked it up.
var ErrConcurrentProvisioning = errors.New("alias changed during provisioning")

// ErrMembershipRemoved is a membership removed between its creation and the read that follows.
var ErrMembershipRemoved = errors.New("membership removed during provisioning")

// UserProvisioner creates the accounts and memberships SCIM provisions.
type UserProvisioner interface {
	// FindAliasID returns nil when the org has no alias of the type for the external id.
	FindAliasID(ctx context.Context, orgID uuid.UUID, aliasType models.AliasType, externalID string) (*uuid.UUID, error)
	// Provision links the person to an account (an aliased one, the one holding the email, or a new one) and invites
	// that account to the org unless it is already a member.
	Provision(ctx context.Context, in Provisioning) (*ProvisionedAccount, error)
}

// Usage reports an org's member count and usage meters to the license server after a member change.
type Usage interface {
	SyncSeats(ctx context.Context, orgID string)
	Emit(ctx context.Context, orgID string, meter licensemodels.Meter)
}

type Mailer interface {
	SendMail(ctx context.Context, message mail.Message) (mail.Result, error)
}

// CreateUser provisions the person's account and alias and invites them to the org. Someone already provisioned keeps
// the membership they have.
func (s *Service) CreateUser(ctx context.Context, orgID uuid.UUID, in NewUser) (*models.Member, error) {
	if in.Email == "" {
		return nil, &Refusal{Status: http.StatusBadRequest, Detail: "Invalid request. Missing email."}
	}
	email := validate.SanitizeEmail(in.Email)
	if err := validate.CheckEmail(email); err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}

	org, err := s.findUserOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if !org.SignsInWithSAMLOrOIDC {
		return nil, &Refusal{Status: http.StatusBadRequest, Detail: "Neither SAML or OIDC SSO is configured"}
	}

	aliasType := aliasTypeOf(org)
	aliasID, err := s.deps.Provisioner.FindAliasID(ctx, orgID, aliasType, in.ExternalID)
	if err != nil {
		return nil, err
	}
	if err := s.assertEmailDomainOwned(ctx, orgID, in.Email); err != nil {
		return nil, err
	}

	account, err := s.deps.Provisioner.Provision(ctx, Provisioning{
		OrgID: orgID, AliasType: aliasType, ExternalID: in.ExternalID, ExpectedAliasID: aliasID,
		Email: email, FirstName: in.FirstName, LastName: in.LastName, Active: in.Active,
	})
	switch {
	case errors.Is(err, ErrConcurrentProvisioning):
		return nil, errutil.Conflict("Another sign-in for this account completed at the same time. Please try signing in again.")
	case errors.Is(err, ErrMembershipRemoved):
		return nil, errutil.Conflict("The user's organization membership was removed while it was being provisioned. Please try again.")
	case err != nil:
		return nil, err
	}

	err = s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventCreateUser, map[string]any{
		"username":  in.ExternalID,
		"email":     stringOrEmpty(account.Email),
		"firstName": account.FirstName,
		"lastName":  account.LastName,
		"active":    account.IsActive,
	})
	if err != nil {
		return nil, err
	}
	s.deps.Usage.SyncSeats(ctx, orgID.String())

	if account.IsNewMembership && account.IsActive {
		_, err := s.deps.Mailer.SendMail(ctx, mail.Message{
			Recipients:  []string{in.Email},
			SubjectLine: "Infisical organization invitation",
			Template:    mail.TemplateScimUserProvisioned,
			Substitutions: map[string]any{
				"organizationName": org.Name,
				"callback_url":     fmt.Sprintf("%s/api/v1/sso/redirect/organizations/%s", s.deps.SiteURL, org.Slug),
			},
		})
		if err != nil {
			return nil, err
		}
	}

	externalID := in.ExternalID
	return &models.Member{
		MembershipID: account.MembershipID, UserID: account.UserID, Username: account.Username,
		ExternalID: &externalID, Email: account.Email, FirstName: account.FirstName, LastName: account.LastName,
		IsActive: account.IsActive, CreatedAt: account.CreatedAt, UpdatedAt: account.UpdatedAt,
	}, nil
}

func (s *Service) assertEmailDomainOwned(ctx context.Context, orgID uuid.UUID, email string) error {
	if _, domain, _ := strings.Cut(email, "@"); domain == "" {
		return &Refusal{Status: http.StatusForbidden, Detail: "Invalid email address"}
	}
	verified, err := s.emailDomainVerified(ctx, orgID, email)
	if err != nil {
		return err
	}
	if !verified {
		return &Refusal{Status: http.StatusForbidden, Detail: emailDomainNotAccepted}
	}
	return nil
}

func stringOrEmpty(text *string) string {
	if text == nil {
		return ""
	}
	return *text
}
