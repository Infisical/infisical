// Package models holds shared secrets: one-off links to a value encrypted with the instance root key,
// limited by expiry, view count, password and (for org-scoped shares) organization membership.
package models

import (
	"encoding/base64"
	"encoding/hex"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

type AccessType string

const (
	AccessAnyone       AccessType = "anyone"
	AccessOrganization AccessType = "organization"
)

type Type string

const (
	TypeShare   Type = "share"
	TypeRequest Type = "request"
)

const (
	MaxValueLength = 12_000
	MaxLifetime    = 30 * 24 * time.Hour
	MinLifetime    = 5 * time.Minute
)

const authRequiredMessage = "Authentication required to view this secret"

// Record is the stored shape of a shared secret; stores read and write it.
type Record struct {
	ID                  uuid.UUID
	Identifier          *string
	Name                *string
	Type                Type
	AccessType          AccessType
	EncryptedSecret     []byte
	PasswordHash        *string
	ExpiresAt           time.Time
	ExpiresAfterViews   *int
	LastViewedAt        *time.Time
	UserID              *uuid.UUID
	IdentityID          *uuid.UUID
	OrgID               *uuid.UUID
	AuthorizedEmails    []string
	AllowExternalEmails bool
	CreatedAt           time.Time
	UpdatedAt           time.Time
}

type SharedSecret struct{ rec Record }

func Restore(rec Record) *SharedSecret { return &SharedSecret{rec: rec} }

// Record returns a copy of the stored fields.
func (s *SharedSecret) Record() Record { return s.rec }

// IdentifierFromPublicID turns the base64url link id back into the stored hex identifier.
func IdentifierFromPublicID(publicID string) string {
	raw, _ := base64.RawURLEncoding.DecodeString(stripPadding(publicID))
	return hex.EncodeToString(raw)
}

func stripPadding(s string) string {
	for len(s) > 0 && s[len(s)-1] == '=' {
		s = s[:len(s)-1]
	}
	return s
}

// PublicID is the id clients see: the hex identifier re-encoded as base64url. Secret requests have no
// identifier and keep their row id.
func (s *SharedSecret) PublicID() (string, error) {
	if s.rec.Type == TypeRequest {
		return s.rec.ID.String(), nil
	}
	if s.rec.Identifier == nil || *s.rec.Identifier == "" {
		return "", errutil.BadRequest("Shared secret with ID %s has no identifier", s.rec.ID)
	}
	raw, err := hex.DecodeString(*s.rec.Identifier)
	if err != nil {
		return "", errutil.BadRequest("Shared secret with ID %s has no identifier", s.rec.ID)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func (s *SharedSecret) IsPasswordProtected() bool {
	return s.rec.PasswordHash != nil && *s.rec.PasswordHash != ""
}

func (s *SharedSecret) IsOrgScoped() bool { return s.rec.AccessType == AccessOrganization }

// AssertNotSpent reports an expired or exhausted link; the caller then scrubs the stored value.
func (s *SharedSecret) AssertNotSpent(now time.Time) error {
	if s.rec.ExpiresAt.Before(now) {
		return errutil.NotFound("The shared secret has expired")
	}
	if s.rec.ExpiresAfterViews != nil && *s.rec.ExpiresAfterViews == 0 {
		return errutil.NotFound("The shared secret has reached its view limit")
	}
	return nil
}

// IsAuthorizedEmail reports whether a viewer with the given email is on the recipient list; a share
// without a list admits everyone.
func (s *SharedSecret) IsAuthorizedEmail(viewerEmail string) bool {
	if len(s.rec.AuthorizedEmails) == 0 {
		return true
	}
	return viewerEmail != "" && slices.Contains(s.rec.AuthorizedEmails, viewerEmail)
}

// HasRecipientList reports whether the share is limited to named recipients.
func (s *SharedSecret) HasRecipientList() bool { return len(s.rec.AuthorizedEmails) > 0 }

// AssertViewer refuses a viewer who is not a recipient, unless external recipients may use the password.
func (s *SharedSecret) AssertViewer(isAuthorizedEmail, authenticated bool) error {
	if isAuthorizedEmail || (s.rec.AllowExternalEmails && s.IsPasswordProtected()) {
		return nil
	}
	if !authenticated {
		return errutil.Unauthorized(authRequiredMessage)
	}
	return errutil.Forbidden("You are not authorized to view this secret")
}

// AssertOwner refuses deleting a share the actor did not create or that belongs to another org.
func (s *SharedSecret) AssertOwner(userID, identityID *uuid.UUID, orgID uuid.UUID) error {
	switch {
	case userID != nil:
		if s.rec.UserID == nil || *s.rec.UserID != *userID {
			return errutil.Forbidden("User does not have permission to delete shared secret")
		}
	case identityID != nil:
		if s.rec.IdentityID == nil || *s.rec.IdentityID != *identityID {
			return errutil.Forbidden("Identity does not have permission to delete shared secret")
		}
	default:
		return errutil.Forbidden("User does not have permission to delete shared secret")
	}
	if s.rec.OrgID != nil && *s.rec.OrgID != orgID {
		return errutil.Forbidden("User does not have permission to delete shared secret")
	}
	return nil
}

// ValidateExpiry checks a requested expiry against the 5 minute to 30 day window.
func ValidateExpiry(expiresAt, now time.Time) error {
	if expiresAt.Before(now) {
		return errutil.BadRequest("Expiration date cannot be in the past")
	}
	lifetime := expiresAt.Sub(now)
	if lifetime > MaxLifetime {
		return errutil.BadRequest("Expiration date cannot be more than 30 days")
	}
	if lifetime+time.Second < MinLifetime {
		return errutil.BadRequest("Expiration time cannot be less than 5 mins")
	}
	return nil
}

// OrgPolicy is the root organization's sharing settings.
type OrgPolicy struct {
	RootOrgID           uuid.UUID
	AllowOutsideOrg     bool
	MaxLifetimeSeconds  *int
	MaxViewLimit        *int
	BrandPrimaryColor   *string
	BrandSecondaryColor *string
	HasBrandConfig      bool
}

const outsideOrgRefused = "Organization does not allow sharing secrets to members outside of this organization"

// CheckShare applies the organization's limits to a new share, in the order the API reports them.
func (p OrgPolicy) CheckShare(access AccessType, valueLength int, lifetime time.Duration, maxViews *int) error {
	if !p.AllowOutsideOrg && access == AccessAnyone {
		return errutil.BadRequest(outsideOrgRefused)
	}
	if valueLength > MaxValueLength {
		return errutil.BadRequest("Shared secret value is too long")
	}
	if p.MaxLifetimeSeconds != nil && *p.MaxLifetimeSeconds != 0 && lifetime.Seconds() > float64(*p.MaxLifetimeSeconds) {
		return errutil.BadRequest("Secret lifetime exceeds organization limit")
	}
	if p.MaxViewLimit != nil && *p.MaxViewLimit != 0 && (maxViews == nil || *maxViews > *p.MaxViewLimit) {
		return errutil.BadRequest("Secret max views parameter exceeds organization limit")
	}
	return nil
}

// SplitRecipients separates org members from outsiders and refuses outsiders the share cannot reach.
func (p OrgPolicy) SplitRecipients(access AccessType, emails []string, memberEmails map[string]bool) ([]string, error) {
	var members []string
	for _, email := range emails {
		switch {
		case memberEmails[email]:
			members = append(members, email)
		case access == AccessOrganization:
			return nil, errutil.BadRequest("Your access type does not allow sharing secrets to members outside of this organization")
		case !p.AllowOutsideOrg:
			return nil, errutil.BadRequest(outsideOrgRefused)
		}
	}
	return members, nil
}

// AssetType names an organization branding image.
type AssetType string

const (
	AssetBrandLogo    AssetType = "brand-logo"
	AssetBrandFavicon AssetType = "brand-favicon"
)

type Asset struct {
	ContentType string
	Data        []byte
}

// Branding is what the shared-secret page shows for an organization.
type Branding struct {
	HasLogo        bool
	HasFavicon     bool
	PrimaryColor   *string
	SecondaryColor *string
}
