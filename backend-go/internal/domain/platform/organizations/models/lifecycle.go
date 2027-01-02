package models

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/crypto/nanoid"
	"github.com/infisical/api/internal/platform/errutil"
)

var resourceName = regexp.MustCompile(`^[a-zA-Z0-9_\s-]+$`)

func ValidateName(name string) (string, error) {
	name = strings.TrimSpace(name)
	switch {
	case name == "":
		return "", errutil.Invalid("Name must be at least 1 character", "name")
	case len(utf16.Encode([]rune(name))) > 64:
		return "", errutil.Invalid("Name must be 64 or fewer characters", "name")
	case !resourceName.MatchString(name):
		return "", errutil.Invalid("Name can only contain alphanumeric characters, dashes, underscores, and spaces", "name")
	default:
		return name, nil
	}
}

func NewRootOrganization(name string, creatorID uuid.UUID, now time.Time) (*Organization, error) {
	name, err := ValidateName(name)
	if err != nil {
		return nil, err
	}
	return &Organization{record: Record{
		ID: uuid.New(), Name: name, Slug: accesscontrol.Slugify(name + "-" + nanoid.AlphaNumeric(4)),
		CreatedByUserID: &creatorID, OrgWideSecretValueTrackingEnabled: true, ShouldUseNewPrivilegeSystem: true,
		CreatedAt: now, UpdatedAt: now,
	}}, nil
}

type SettingsPatch struct {
	Name                                  *string
	Slug                                  *string
	ScimEnabled                           *bool
	DefaultMembershipRole                 *string
	EnforceMfa                            *bool
	AllowSecretSharingOutsideOrganization *bool
	UserTokenExpiration                   *string
	SecretsProductEnabled                 *bool
	PkiProductEnabled                     *bool
	KmsProductEnabled                     *bool
	ScannerProductEnabled                 *bool
	ShareSecretsProductEnabled            *bool
	MaxSharedSecretLifetime               *int
	BlockDuplicateSecretSyncDestinations  *bool
	AllowCrossProjectSecretSharing        *bool
	RequireGatewayPools                   *bool
	McpEnabled                            *bool
	AllowedMfaMethods                     []string
	MaxSharedSecretViewLimit              **int
	SecretShareBrandConfig                json.RawMessage
}

var (
	refreshDuration = regexp.MustCompile(`^\d+[mhdw]$`)
	hexColor        = regexp.MustCompile(`^#[0-9A-Fa-f]{6}$`)
)

func (p *SettingsPatch) Validate() error {
	if p.Name != nil {
		name, err := ValidateName(*p.Name)
		if err != nil {
			return err
		}
		p.Name = &name
	}
	if err := validateSlug(&p.Slug, "Slug", "slug"); err != nil {
		return err
	}
	if err := validateSlug(&p.DefaultMembershipRole, "Default Membership Role", "defaultMembershipRoleSlug"); err != nil {
		return err
	}
	if p.UserTokenExpiration != nil {
		v := *p.UserTokenExpiration
		if !refreshDuration.MatchString(v) {
			return errutil.Invalid("Must be a number followed by m, h, d, or w", "userTokenExpiration")
		}
		if strings.TrimLeft(v[:len(v)-1], "0") == "" {
			return errutil.Invalid("Duration value must be at least 1", "userTokenExpiration")
		}
	}
	if err := validateMfaMethods(p.AllowedMfaMethods); err != nil {
		return err
	}
	if p.MaxSharedSecretLifetime != nil {
		if *p.MaxSharedSecretLifetime < 300 {
			return errutil.Invalid("Max Shared Secret lifetime cannot be under 5 minutes", "maxSharedSecretLifetime")
		}
		if *p.MaxSharedSecretLifetime > 2592000 {
			return errutil.Invalid("Max Shared Secret lifetime cannot exceed 30 days", "maxSharedSecretLifetime")
		}
	}
	if p.MaxSharedSecretViewLimit != nil && *p.MaxSharedSecretViewLimit != nil {
		limit := **p.MaxSharedSecretViewLimit
		if limit < 1 {
			return errutil.Invalid("Max Shared Secret view count cannot be lower than 1", "maxSharedSecretViewLimit")
		}
		if limit > 1000 {
			return errutil.Invalid("Max Shared Secret view count cannot exceed 1000", "maxSharedSecretViewLimit")
		}
	}
	return p.validateBranding()
}

func validateSlug(value **string, label, field string) error {
	if *value == nil {
		return nil
	}
	slug := strings.TrimSpace(**value)
	switch {
	case slug == "":
		return errutil.Invalid(label+" field must be at least 1 lowercase character", field)
	case len(utf16.Encode([]rune(slug))) > 64:
		return errutil.Invalid(label+" field must be at most 64 lowercase characters", field)
	case accesscontrol.Slugify(slug) != slug:
		return errutil.Invalid(label+" field can only contain lowercase letters, numbers, and hyphens", field)
	}
	*value = &slug
	return nil
}

func validateMfaMethods(methods []string) error {
	if methods == nil {
		return nil
	}
	if len(methods) == 0 {
		return errutil.Invalid("Select at least one MFA method", "allowedMfaMethods")
	}
	if len(methods) > 3 {
		return errutil.Invalid("Array must contain at most 3 element(s)", "allowedMfaMethods")
	}
	for i, method := range methods {
		switch method {
		case "email", "totp", "webauthn":
		default:
			return errutil.Invalid("Invalid enum value. Expected 'email' | 'totp' | 'webauthn', received '"+method+"'", "allowedMfaMethods", i)
		}
		if slices.Contains(methods[:i], method) {
			return errutil.Invalid("MFA methods must not repeat", "allowedMfaMethods")
		}
	}
	return nil
}

func (p *SettingsPatch) validateBranding() error {
	if p.SecretShareBrandConfig == nil {
		return nil
	}
	var brand *struct {
		PrimaryColor   *string `json:"primaryColor,omitempty"`
		SecondaryColor *string `json:"secondaryColor,omitempty"`
	}
	if err := json.Unmarshal(p.SecretShareBrandConfig, &brand); err != nil {
		return errutil.Invalid("Invalid branding configuration", "secretShareBrandConfig")
	}
	if brand == nil {
		return nil
	}
	if brand.PrimaryColor != nil && *brand.PrimaryColor != "" && !hexColor.MatchString(*brand.PrimaryColor) {
		return errutil.Invalid("Primary color must be a valid hex color (e.g., #FF5733)", "secretShareBrandConfig", "primaryColor")
	}
	if brand.SecondaryColor != nil && *brand.SecondaryColor != "" && !hexColor.MatchString(*brand.SecondaryColor) {
		return errutil.Invalid("Secondary color must be a valid hex color (e.g., #FF5733)", "secretShareBrandConfig", "secondaryColor")
	}
	normalized, err := json.Marshal(brand)
	p.SecretShareBrandConfig = normalized
	return err
}
