// Package models holds the secret request and its rules.
// Spec: backend/src/services/secret-sharing/secret-sharing-service.ts (createSecretRequest,
// getSecretRequestById, setSecretRequestValue, revealSecretRequestValue) and
// backend/src/server/routes/v1/secret-requests-router.ts.
//
// A secret request is a row of secret_sharing with type "request": a user asks someone to send them a
// secret, the respondent sets the value once through a public link, and only the requester reveals it.
// The value is encrypted with the instance root key by the service; the model only holds ciphertext.
package models

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// AccessType decides who may open the request link.
type AccessType string

const (
	AccessAnyone       AccessType = "anyone"
	AccessOrganization AccessType = "organization"
)

// TypeRequest is the secret_sharing.type of a secret request; shared secrets use "share".
const TypeRequest = "request"

// notAllowed is the TS ForbiddenRequestError and UnauthorizedError message when only a name is given.
const notAllowed = "You are not allowed to access this resource"

// ErrNotMember is returned when the actor has no access to the request's organization.
func ErrNotMember() error {
	return errutil.Forbidden(notAllowed).WithName("User is not a part of the specified organization")
}

// ErrUnauthenticated is returned when an organization-only request is opened without signing in.
func ErrUnauthenticated() error { return errutil.Unauthorized(notAllowed) }

const (
	// MaxValueLength is the longest value a respondent may send.
	MaxValueLength = 12_000
	maxLifetime    = 30 * 24 * time.Hour
	minLifetime    = 5 * time.Minute
)

// Requester describes who asked for the secret, as shown on the public request page.
type Requester struct {
	OrganizationName string
	FirstName        *string
	LastName         *string
	Username         string
}

// Record is a secret_sharing row as stored. Stores build it from a row and pass it to Restore.
type Record struct {
	ID                  uuid.UUID
	EncryptedValue      *string
	IV                  *string
	Tag                 *string
	HashedHex           *string
	ExpiresAt           time.Time
	UserID              *uuid.UUID
	OrgID               *uuid.UUID
	CreatedAt           time.Time
	UpdatedAt           time.Time
	ExpiresAfterViews   *int
	AccessType          AccessType
	Name                *string
	LastViewedAt        *time.Time
	Password            *string
	EncryptedSecret     []byte
	Identifier          *string
	Type                string
	AuthorizedEmails    json.RawMessage
	IdentityID          *uuid.UUID
	AllowExternalEmails *bool
	// Requester is set only by lookups that join the organization and the requesting user.
	Requester *Requester
}

// Request is a secret request.
type Request struct {
	rec Record
}

// NewInput is what creating a request needs.
type NewInput struct {
	UserID     uuid.UUID
	OrgID      uuid.UUID
	Name       *string
	AccessType AccessType
	Lifetime   time.Duration
}

// New validates the lifetime and returns a request with no value that has not been stored yet.
func New(in NewInput, now time.Time) (*Request, error) {
	expiresAt := now.Add(in.Lifetime)
	if err := validateExpiry(expiresAt, now); err != nil {
		return nil, err
	}
	userID, orgID := in.UserID, in.OrgID
	return &Request{rec: Record{
		ID: uuid.New(), Type: TypeRequest, UserID: &userID, OrgID: &orgID, Name: in.Name,
		AccessType: in.AccessType, ExpiresAt: expiresAt,
	}}, nil
}

// validateExpiry is $validateSharedSecretExpiry, which allows one second of slack below the minimum.
func validateExpiry(expiresAt, now time.Time) error {
	if expiresAt.Before(now) {
		return errutil.BadRequest("Expiration date cannot be in the past")
	}
	lifetime := expiresAt.Sub(now)
	if lifetime > maxLifetime {
		return errutil.BadRequest("Expiration date cannot be more than 30 days")
	}
	if lifetime+time.Second < minLifetime {
		return errutil.BadRequest("Expiration time cannot be less than 5 mins")
	}
	return nil
}

// ValidateLifetime is the createSecretRequest body refinement on expiresIn, in milliseconds.
func ValidateLifetime(ms float64) []string {
	var issues []string
	if ms > float64(maxLifetime.Milliseconds()) {
		issues = append(issues, "Expiration time cannot exceed 30 days")
	}
	if ms < float64(minLifetime.Milliseconds()) {
		issues = append(issues, "Expiration time cannot be less than 5 minutes")
	}
	return issues
}

// Restore rebuilds a request from stored data.
func Restore(rec Record) *Request { return &Request{rec: rec} }

// Record returns the stored form.
func (r *Request) Record() Record { return r.rec }

func (r *Request) ID() uuid.UUID { return r.rec.ID }

// OrgID is the organization that owns the request, or nil.
func (r *Request) OrgID() *uuid.UUID { return r.rec.OrgID }

func (r *Request) Name() *string { return r.rec.Name }

func (r *Request) EncryptedSecret() []byte { return r.rec.EncryptedSecret }

// RequesterUsername is the username of the requesting user; empty when the lookup did not join it.
func (r *Request) RequesterUsername() string {
	if r.rec.Requester == nil {
		return ""
	}
	return r.rec.Requester.Username
}

// HasValue reports whether the respondent already sent the secret.
func (r *Request) HasValue() bool { return len(r.rec.EncryptedSecret) > 0 }

// Expired reports whether the link stopped accepting values.
func (r *Request) Expired(now time.Time) bool { return r.rec.ExpiresAt.Before(now) }

// RequiresOrgMember reports whether only members of the owning organization may open the link.
// A request without an organization cannot be opened that way.
func (r *Request) RequiresOrgMember() (bool, error) {
	if r.rec.AccessType != AccessOrganization {
		return false, nil
	}
	if r.rec.OrgID == nil {
		return true, errutil.BadRequest("No organization ID present on secret request")
	}
	return true, nil
}

// CheckValue refuses a value the request cannot take, in the order the TS service checks.
func (r *Request) CheckValue(value string, now time.Time) error {
	if r.HasValue() {
		return errutil.BadRequest("Secret request already has a value set")
	}
	if len(value) > MaxValueLength {
		return errutil.BadRequest("Shared secret value is too long")
	}
	if r.Expired(now) {
		return errutil.Forbidden("Access denied: Secret request has expired")
	}
	return nil
}

// CheckReveal refuses anyone but the requester, from the organization the request belongs to.
func (r *Request) CheckReveal(actorID, orgID uuid.UUID) error {
	if r.rec.UserID == nil || *r.rec.UserID != actorID || r.rec.OrgID == nil || *r.rec.OrgID != orgID {
		return errutil.Forbidden(notAllowed).WithName("User does not have permission to access this secret request")
	}
	if !r.HasValue() {
		return errutil.BadRequest("Secret request has no value set")
	}
	return nil
}

// Owner is the principal deleting or listing requests.
type Owner struct {
	IsIdentity bool
	ID         uuid.UUID
}

// CheckDelete refuses a principal other than the creator, or one acting from another organization.
func (r *Request) CheckDelete(owner Owner, orgID uuid.UUID) error {
	if owner.IsIdentity {
		if r.rec.IdentityID == nil || *r.rec.IdentityID != owner.ID {
			return errutil.Forbidden("Identity does not have permission to delete shared secret")
		}
	} else if r.rec.UserID == nil || *r.rec.UserID != owner.ID {
		return errutil.Forbidden("User does not have permission to delete shared secret")
	}
	if r.rec.OrgID != nil && *r.rec.OrgID != orgID {
		return errutil.Forbidden("User does not have permission to delete shared secret")
	}
	return nil
}

// PublicID is the ID the TS service returns for a secret_sharing row: a request keeps its row ID, a shared
// secret is addressed by its identifier in base64url.
func (r *Request) PublicID() (string, error) {
	if r.rec.Type == TypeRequest {
		return r.rec.ID.String(), nil
	}
	if r.rec.Identifier == nil || *r.rec.Identifier == "" {
		return "", errutil.BadRequest("Shared secret with ID %s has no identifier", r.rec.ID)
	}
	raw, err := hex.DecodeString(*r.rec.Identifier)
	if err != nil {
		return "", errutil.BadRequest("Shared secret with ID %s has no identifier", r.rec.ID)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

// Branding is the organization's secret-share branding shown on the public request page.
type Branding struct {
	HasLogo        bool
	HasFavicon     bool
	PrimaryColor   *string
	SecondaryColor *string
}

// AssetType names a branding image.
type AssetType string

const (
	AssetBrandLogo    AssetType = "brand-logo"
	AssetBrandFavicon AssetType = "brand-favicon"
)

// Asset is a stored branding image.
type Asset struct {
	ContentType string
	Data        []byte
}
