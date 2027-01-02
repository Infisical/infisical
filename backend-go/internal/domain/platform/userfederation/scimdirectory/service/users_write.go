package service

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	eventmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/validate"
)

// UserAlias is the identity provider's handle on a user: its user name there and the emails it has asserted.
type UserAlias struct {
	ID         uuid.UUID
	ExternalID string
	Emails     []string
}

// ProvisionedUser is an org member as a SCIM user change reads it, with the aliases of the org's SSO type, oldest first.
type ProvisionedUser struct {
	MembershipID uuid.UUID
	UserID       uuid.UUID
	IsActive     bool
	CreatedAt    time.Time
	UpdatedAt    time.Time
	Email        *string
	Username     string
	FirstName    *string
	LastName     *string
	Aliases      []UserAlias
}

// UserChange is what one SCIM write stores for a member. A nil name part keeps the stored one; an empty NewEmail
// keeps the email; a nil ExternalID keeps the aliases' user name.
type UserChange struct {
	OrgID        uuid.UUID
	MembershipID uuid.UUID
	UserID       uuid.UUID
	// Deactivating is a member going from active to inactive, which must not leave the org without an admin.
	Deactivating bool
	Active       bool
	FirstName    *string
	LastName     *string
	NewEmail     string
	ExternalID   *string
	Aliases      []UserAlias
}

// ErrEmailTaken is an email change that lost a race with another account taking the address.
var ErrEmailTaken = errors.New("email taken")

// UserWriter reads and changes the members SCIM provisions.
type UserWriter interface {
	// FindProvisionedUser returns nil when the id is not a user membership of the org.
	FindProvisionedUser(ctx context.Context, orgID, membershipID uuid.UUID, aliasType models.AliasType) (*ProvisionedUser, error)
	// ChangeUser applies the change in one transaction.
	ChangeUser(ctx context.Context, change UserChange) error
	// FindUserIDByUsername returns nil when no account has the username.
	FindUserIDByUsername(ctx context.Context, username string) (*uuid.UUID, error)
	HasVerifiedEmailDomain(ctx context.Context, orgID uuid.UUID, domain string) (bool, error)
}

const emailDomainNotAccepted = "The email you attempted to login in with is not a part of the accepted domains of the selected organization. Please consult with your organization admin for further assistance."

func emailTaken(email string) error {
	return &Refusal{
		Status:   http.StatusConflict,
		Detail:   fmt.Sprintf("An Infisical account already exists for '%s'. Remove or merge that account before changing this user's email.", email),
		ScimType: "uniqueness",
	}
}

// findChangeTarget runs the lookups every user change shares, in the order that decides which refusal wins.
func (s *Service) findChangeTarget(ctx context.Context, orgID uuid.UUID, orgMembershipID string) (*Org, *ProvisionedUser, error) {
	org, err := s.deps.Organizations.FindScimOrg(ctx, orgID)
	if err != nil {
		return nil, nil, err
	}
	if org == nil || !org.SignsInWithSAMLOrOIDC {
		return nil, nil, &Refusal{Status: http.StatusBadRequest, Detail: "Neither SAML or OIDC SSO is configured"}
	}
	var user *ProvisionedUser
	if id, err := uuid.Parse(orgMembershipID); err == nil {
		if user, err = s.deps.Users.FindProvisionedUser(ctx, orgID, id, aliasTypeOf(org)); err != nil {
			return nil, nil, err
		}
	}
	if user == nil {
		return nil, nil, &Refusal{Status: http.StatusNotFound, Detail: "User not found"}
	}
	if err := assertEnabled(org); err != nil {
		return nil, nil, err
	}
	if len(user.Aliases) == 0 {
		return nil, nil, &Refusal{Status: http.StatusNotFound, Detail: "User alias not found"}
	}
	return org, user, nil
}

// emailDomainVerified is false, with no error, for an email the org has not verified the domain of.
func (s *Service) emailDomainVerified(ctx context.Context, orgID uuid.UUID, email string) (bool, error) {
	_, domain, found := strings.Cut(email, "@")
	if !found || domain == "" {
		return false, nil
	}
	return s.deps.Users.HasVerifiedEmailDomain(ctx, orgID, strings.TrimSpace(strings.ToLower(domain)))
}

func (s *Service) verifyEmailDomain(ctx context.Context, orgID uuid.UUID, email string) error {
	if _, domain, _ := strings.Cut(email, "@"); domain == "" {
		return errutil.BadRequest("Invalid email address")
	}
	verified, err := s.emailDomainVerified(ctx, orgID, email)
	if err != nil {
		return err
	}
	if !verified {
		return errutil.BadRequest(emailDomainNotAccepted)
	}
	return nil
}

// resolveEmailChange returns the address the identity provider moves the member to, or "" when it asserts the
// one they have. Only an org that enforces SSO lets the identity provider own member emails.
func (s *Service) resolveEmailChange(ctx context.Context, org *Org, orgID uuid.UUID, user *ProvisionedUser, asserted string) (string, error) {
	if asserted == "" {
		return "", nil
	}
	newEmail := validate.SanitizeEmail(asserted)
	if (user.Email != nil && newEmail == *user.Email) || newEmail == user.Username {
		return "", nil
	}
	if !org.AuthEnforced {
		return "", &Refusal{Status: http.StatusBadRequest, Detail: "Email cannot be changed. Enable SSO enforcement for this organization to let your identity provider manage member email addresses."}
	}
	if validate.CheckEmail(newEmail) != nil {
		return "", &Refusal{Status: http.StatusBadRequest, Detail: fmt.Sprintf("'%s' is not a valid email address", asserted), ScimType: "invalidValue"}
	}
	verified, err := s.emailDomainVerified(ctx, orgID, newEmail)
	if err != nil {
		return "", err
	}
	if !verified {
		return "", &Refusal{Status: http.StatusBadRequest, Detail: fmt.Sprintf("'%s' is not on a verified email domain for this organization. Add and verify the domain in Infisical, then retry.", newEmail), ScimType: "invalidValue"}
	}
	owner, err := s.deps.Users.FindUserIDByUsername(ctx, newEmail)
	if err != nil {
		return "", err
	}
	if owner != nil && *owner != user.UserID {
		return "", emailTaken(newEmail)
	}
	return newEmail, nil
}

func (s *Service) changeUser(ctx context.Context, change UserChange) error {
	err := s.deps.Users.ChangeUser(ctx, change)
	if errors.Is(err, ErrEmailTaken) && change.NewEmail != "" {
		return emailTaken(change.NewEmail)
	}
	return err
}

// UserReplacement is a PUT of a SCIM user. Absent name parts keep the stored ones.
type UserReplacement struct {
	UserName  string
	FirstName *string
	LastName  *string
	Email     string
	Active    bool
}

func (s *Service) ReplaceUser(ctx context.Context, orgID uuid.UUID, orgMembershipID string, in UserReplacement) (*models.Member, error) {
	email := strings.ToLower(in.Email)
	org, user, err := s.findChangeTarget(ctx, orgID, orgMembershipID)
	if err != nil {
		return nil, err
	}
	newEmail, err := s.resolveEmailChange(ctx, org, orgID, user, email)
	if err != nil {
		return nil, err
	}
	if err := s.verifyEmailDomain(ctx, orgID, user.Username); err != nil {
		return nil, err
	}
	err = s.changeUser(ctx, UserChange{
		OrgID: orgID, MembershipID: user.MembershipID, UserID: user.UserID,
		Deactivating: user.IsActive && !in.Active, Active: in.Active,
		FirstName: in.FirstName, LastName: in.LastName, NewEmail: newEmail, ExternalID: &in.UserName, Aliases: user.Aliases,
	})
	if err != nil {
		return nil, err
	}

	event := map[string]any{"username": in.UserName, "active": in.Active}
	setIfPresent(event, "firstName", in.FirstName)
	setIfPresent(event, "lastName", in.LastName)
	if email != "" {
		event["email"] = email
	}
	if newEmail != "" {
		event["previousEmail"], event["newEmail"] = user.Username, newEmail
	}
	if previous := user.Aliases[0].ExternalID; previous != in.UserName {
		event["previousUserName"] = previous
	}
	if err := s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventReplaceUser, event); err != nil {
		return nil, err
	}

	stored := &models.Member{
		MembershipID: user.MembershipID, UserID: user.UserID, Username: user.Username, Email: user.Email,
		FirstName: orStored(in.FirstName, user.FirstName), LastName: orStored(in.LastName, user.LastName),
		IsActive: in.Active, CreatedAt: user.CreatedAt, UpdatedAt: user.UpdatedAt,
	}
	if in.UserName != "" {
		stored.ExternalID = &in.UserName
	}
	if newEmail != "" {
		stored.Email = &newEmail
	}
	return stored, nil
}

// PatchedUser is a member after a SCIM PATCH. Name parts are what the patch left, which JavaScript showed as
// "undefined" in the display name when a patch removed one.
type PatchedUser struct {
	Member    models.Member
	FirstName any
	LastName  any
}

func (s *Service) PatchUser(ctx context.Context, orgID uuid.UUID, orgMembershipID string, operations []models.PatchOperation) (*PatchedUser, error) {
	org, user, err := s.findChangeTarget(ctx, orgID, orgMembershipID)
	if err != nil {
		return nil, err
	}
	userName := user.Aliases[0].ExternalID
	resource := scimUserResource(user, userName)
	if err := models.ApplyPatch(resource, operations); err != nil {
		var patchErr *models.PatchError
		if errors.As(err, &patchErr) {
			return nil, &Refusal{Status: http.StatusBadRequest, Detail: patchErr.Message, ScimType: patchErr.ScimType}
		}
		return nil, err
	}

	newEmail, err := s.resolveEmailChange(ctx, org, orgID, user, assertedEmail(resource["emails"]))
	if err != nil {
		return nil, err
	}
	if err := s.verifyEmailDomain(ctx, orgID, user.Username); err != nil {
		return nil, err
	}

	name, _ := resource["name"].(map[string]any)
	firstName, lastName := name["givenName"], name["familyName"]
	active := isScimActive(resource["active"])
	err = s.changeUser(ctx, UserChange{
		OrgID: orgID, MembershipID: user.MembershipID, UserID: user.UserID,
		Deactivating: user.IsActive && !active, Active: active,
		FirstName: stringOrNil(firstName), LastName: stringOrNil(lastName), NewEmail: newEmail, Aliases: user.Aliases,
	})
	if err != nil {
		return nil, err
	}

	event := map[string]any{"active": resource["active"]}
	for key, value := range map[string]any{"firstName": firstName, "lastName": lastName, "email": resource["userName"]} {
		if value != nil {
			event[key] = value
		}
	}
	if newEmail != "" {
		event["previousEmail"], event["newEmail"] = user.Username, newEmail
	}
	if err := s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventUpdateUser, event); err != nil {
		return nil, err
	}

	stored := models.Member{
		MembershipID: user.MembershipID, UserID: user.UserID, ExternalID: &userName, Username: user.Username,
		Email: user.Email, FirstName: stringOrNil(firstName), LastName: stringOrNil(lastName), IsActive: active,
		CreatedAt: user.CreatedAt, UpdatedAt: time.Now(),
	}
	if newEmail != "" {
		stored.Email = &newEmail
	}
	return &PatchedUser{Member: stored, FirstName: firstName, LastName: lastName}, nil
}

func scimUserResource(user *ProvisionedUser, userName string) map[string]any {
	emails := []any{}
	if user.Email != nil && *user.Email != "" {
		emails = append(emails, map[string]any{"primary": true, "value": *user.Email, "type": "work"})
	}
	orEmpty := func(part *string) string {
		if part == nil {
			return ""
		}
		return *part
	}
	return map[string]any{
		"schemas":  []any{"urn:ietf:params:scim:schemas:core:2.0:User"},
		"id":       user.MembershipID.String(),
		"userName": userName,
		"name":     map[string]any{"givenName": orEmpty(user.FirstName), "middleName": nil, "familyName": orEmpty(user.LastName)},
		"emails":   emails,
		"active":   user.IsActive,
		"groups":   []any{},
		"meta":     map[string]any{"resourceType": "User"},
	}
}

// assertedEmail is the primary email after a patch, or the first one when none is primary.
func assertedEmail(emails any) string {
	list, _ := emails.([]any)
	var first map[string]any
	for i, entry := range list {
		email, _ := entry.(map[string]any)
		if i == 0 {
			first = email
		}
		if primary, _ := email["primary"].(bool); primary {
			value, _ := email["value"].(string)
			return value
		}
	}
	value, _ := first["value"].(string)
	return value
}

// isScimActive reads active the way identity providers send it: Entra ID sends the string "False".
func isScimActive(active any) bool {
	switch value := active.(type) {
	case bool:
		return value
	case string:
		return strings.EqualFold(value, "true")
	}
	return false
}

func stringOrNil(value any) *string {
	if text, ok := value.(string); ok {
		return &text
	}
	return nil
}

func orStored(given, stored *string) *string {
	if given != nil && *given != "" {
		return given
	}
	return stored
}

func setIfPresent(event map[string]any, key string, value *string) {
	if value != nil {
		event[key] = *value
	}
}
