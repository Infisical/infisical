package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	orghandler "github.com/infisical/api/internal/domain/platform/organizations/handler"
	orgmodels "github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/serveradmin/service"
	userhandler "github.com/infisical/api/internal/domain/platform/useraccount/handler"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	sessionhandler "github.com/infisical/api/internal/domain/platform/usersession/handler"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

type InstanceSetup interface {
	AdminSignUp(ctx context.Context, in *service.AdminSignUpInput) (*service.AdminSignUp, error)
	Bootstrap(ctx context.Context, in *service.BootstrapInput) (*service.Bootstrap, error)
}

// SetupTelemetry records who set the instance up and with which method.
type SetupTelemetry interface {
	InstanceSetUp(ctx context.Context, user *usermodels.User, org *orgmodels.Created, signupMethod string)
}

// Cookies decides how the new admin's session cookies are set.
type Cookies struct {
	Secure bool
	// IsCloud and SiteURL decide the auth origin domain cookie, which only a cloud deployment sets.
	IsCloud bool
	SiteURL string
}

type SetupHandler struct {
	setup     InstanceSetup
	telemetry SetupTelemetry
	cookies   Cookies
}

func NewSetup(setup InstanceSetup, telemetry SetupTelemetry, cookies Cookies) *SetupHandler {
	return &SetupHandler{setup: setup, telemetry: telemetry, cookies: cookies}
}

const setupTokenMaxLength = 32

type (
	adminSignUpReq struct {
		UserAgent string `header:"User-Agent"`
		Body      struct {
			Email            *string `json:"email" validate:"required"`
			Password         *string `json:"password" validate:"required"`
			FirstName        *string `json:"firstName" validate:"required"`
			LastName         *string `json:"lastName"`
			OrganizationName *string `json:"organizationName"`
			SetupToken       *string `json:"setupToken"`
		}
	}
	adminSignUpRes struct {
		Message      string                    `json:"message"`
		User         userhandler.SanitizedUser `json:"user"`
		Organization createdOrganization       `json:"organization"`
		Token        string                    `json:"token"`
		New          string                    `json:"new"`
	}
)

// createdOrganization is the full OrganizationsSchema row. A new organization has none of the
// trailing columns set besides its creator and value tracking.
type createdOrganization struct {
	orghandler.Organization
	CreatedByUserID                   *uuid.UUID `json:"createdByUserId"`
	OrgWideSecretValueTrackingEnabled bool       `json:"orgWideSecretValueTrackingEnabled"`
	KmsEncryptedDataKey               nodeBuffer `json:"kmsEncryptedDataKey"`
	GoogleSsoAuthLastUsed             *time.Time `json:"googleSsoAuthLastUsed"`
	DefaultCertManagerProjectID       *string    `json:"defaultCertManagerProjectId"`
	AIConnectionID                    *string    `json:"aiConnectionId"`
	AIModel                           *string    `json:"aiModel"`
}

func toCreatedOrganization(org *orgmodels.Created) createdOrganization {
	return createdOrganization{
		Organization: orghandler.ToOrganization(org.View), CreatedByUserID: org.CreatedByUserID,
		OrgWideSecretValueTrackingEnabled: org.OrgWideSecretValueTrackingEnabled,
	}
}

type (
	bootstrapReq struct {
		Body struct {
			Email        *string `json:"email" validate:"required"`
			Password     *string `json:"password" validate:"required"`
			Organization *string `json:"organization" validate:"required"`
			SetupToken   *string `json:"setupToken"`
		}
	}
	bootstrapUser struct {
		Username   string  `json:"username"`
		FirstName  *string `json:"firstName"`
		LastName   *string `json:"lastName"`
		Email      *string `json:"email"`
		ID         string  `json:"id"`
		SuperAdmin *bool   `json:"superAdmin"`
	}
	bootstrapOrganization struct {
		ID   uuid.UUID `json:"id"`
		Name string    `json:"name"`
		Slug string    `json:"slug"`
	}
	bootstrapIdentity struct {
		ID          string `json:"id"`
		Name        string `json:"name"`
		Credentials struct {
			Token string `json:"token"`
		} `json:"credentials"`
	}
	bootstrapRes struct {
		Message      string                `json:"message"`
		User         bootstrapUser         `json:"user"`
		Organization bootstrapOrganization `json:"organization"`
		Identity     bootstrapIdentity     `json:"identity"`
	}
)

// trimRequired applies z.string().trim().min(1).
func trimRequired(value *string, field string) []errutil.Issue {
	*value = strings.TrimSpace(*value)
	if *value == "" {
		return []errutil.Issue{errutil.TooSmall(errutil.SizeString, 1, "", field)}
	}
	return nil
}

func validateBootstrap(_ context.Context, req *bootstrapReq) error {
	body := &req.Body
	var issues []errutil.Issue
	if route.Validator().Var(*body.Email, "email") != nil {
		issues = append(issues, errutil.InvalidString("email", "email"))
	}
	issues = append(issues, trimRequired(body.Email, "email")...)
	issues = append(issues, trimRequired(body.Password, "password")...)
	issues = append(issues, trimRequired(body.Organization, "organization")...)
	issues = append(issues, trimSetupToken(body.SetupToken)...)
	if len(issues) > 0 {
		return &errutil.ValidationError{Issues: issues}
	}
	return nil
}

var isResourceName = validate.Characters(validate.AlphaNumeric, validate.Hyphen, validate.Underscore, validate.Spaces)

// trimResourceName applies GenericResourceNameSchema: trimmed, 1 to 64 characters of letters, digits,
// dashes, underscores and spaces.
func trimResourceName(name *string, path ...any) []errutil.Issue {
	if name == nil {
		return nil
	}
	*name = strings.TrimSpace(*name)
	var issues []errutil.Issue
	if len(*name) < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, "Name must be at least 1 character", path...))
	}
	if len(*name) > 64 {
		issues = append(issues, errutil.TooBig(errutil.SizeString, 64, "Name must be 64 or fewer characters", path...))
	}
	if !isResourceName(*name) {
		issues = append(issues, errutil.Custom("Name can only contain alphanumeric characters, dashes, underscores, and spaces", path...))
	}
	return issues
}

func trimSetupToken(token *string) []errutil.Issue {
	if token == nil {
		return nil
	}
	*token = strings.TrimSpace(*token)
	if len(*token) > setupTokenMaxLength {
		return []errutil.Issue{errutil.TooBig(errutil.SizeString, setupTokenMaxLength, "", "setupToken")}
	}
	return nil
}

func validateAdminSignUp(_ context.Context, req *adminSignUpReq) error {
	body := &req.Body
	var issues []errutil.Issue
	// Zod checks the address before trimming it.
	if route.Validator().Var(*body.Email, "email") != nil {
		issues = append(issues, errutil.InvalidString("email", "email"))
	}
	*body.Email = strings.TrimSpace(*body.Email)
	if err := validate.UserPasswordPolicy.Check(*body.Password, "password"); err != nil {
		issues = append(issues, err.(*errutil.ValidationError).Issues...) //nolint:errorlint // Check returns only this type
	}
	*body.FirstName = strings.TrimSpace(*body.FirstName)
	if *body.FirstName == "" {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, "", "firstName"))
	}
	if body.LastName != nil {
		*body.LastName = strings.TrimSpace(*body.LastName)
	}
	issues = append(issues, trimResourceName(body.OrganizationName, "organizationName")...)
	issues = append(issues, trimSetupToken(body.SetupToken)...)
	if len(issues) > 0 {
		return &errutil.ValidationError{Issues: issues}
	}
	return nil
}

func (h *SetupHandler) Register(r *route.Router) {
	route.Register(r, route.Route[adminSignUpReq, adminSignUpRes]{
		Method: http.MethodPost, Path: "/signup",
		OperationID: "adminSignUp", RateLimit: route.WriteLimit,
		Validate: validateAdminSignUp,
		Handler:  h.adminSignUp,
	})
	route.Register(r, route.Route[bootstrapReq, bootstrapRes]{
		Method: http.MethodPost, Path: "/bootstrap",
		OperationID: "adminBootstrap", RateLimit: route.WriteLimit,
		Validate: validateBootstrap,
		Handler:  h.bootstrap,
	})
}

func (h *SetupHandler) bootstrap(ctx context.Context, req *bootstrapReq) (*bootstrapRes, error) {
	body := req.Body
	result, err := h.setup.Bootstrap(ctx, &service.BootstrapInput{
		Email: *body.Email, Password: *body.Password, OrganizationName: *body.Organization, SetupToken: body.SetupToken,
	})
	if err != nil {
		return nil, err
	}
	h.telemetry.InstanceSetUp(ctx, result.User, result.Organization, "admin_bootstrap")

	user := result.User.Record()
	res := &bootstrapRes{
		Message: "Successfully bootstrapped instance",
		User: bootstrapUser{
			Username: user.Username, FirstName: user.FirstName, LastName: user.LastName, Email: user.Email,
			ID: user.ID, SuperAdmin: user.SuperAdmin,
		},
		Organization: bootstrapOrganization{ID: result.Organization.ID, Name: result.Organization.Name, Slug: result.Organization.Slug},
		Identity:     bootstrapIdentity{ID: result.Identity.ID, Name: result.Identity.Name},
	}
	res.Identity.Credentials.Token = result.Identity.Token
	return res, nil
}

func (h *SetupHandler) adminSignUp(ctx context.Context, req *adminSignUpReq) (*adminSignUpRes, error) {
	body := req.Body
	result, err := h.setup.AdminSignUp(ctx, &service.AdminSignUpInput{
		Email: *body.Email, Password: *body.Password, FirstName: *body.FirstName, LastName: body.LastName,
		OrganizationName: body.OrganizationName, SetupToken: body.SetupToken,
		IP: reqctx.ClientIP(ctx), UserAgent: req.UserAgent,
	})
	if err != nil {
		return nil, err
	}
	h.telemetry.InstanceSetUp(ctx, result.User, result.Organization, "admin_init")

	w := route.ResponseWriter(ctx)
	sessionhandler.SetRefreshTokenCookie(w, result.Tokens.Refresh, h.cookies.Secure)
	if h.cookies.IsCloud {
		sessionhandler.SetAuthOriginDomainCookie(w, h.cookies.SiteURL, h.cookies.Secure)
	}
	return &adminSignUpRes{
		Message:      "Successfully set up admin account",
		User:         userhandler.ToSanitizedUser(result.User),
		Organization: toCreatedOrganization(result.Organization),
		Token:        result.Tokens.Access,
		New:          "123",
	}, nil
}

// nodeBuffer encodes bytes the way Node's Buffer.toJSON does, which is what TS returns for bytea columns.
type nodeBuffer []byte

func (b nodeBuffer) MarshalJSON() ([]byte, error) {
	if b == nil {
		return []byte("null"), nil
	}
	data := make([]int, len(b))
	for i, v := range b {
		data[i] = int(v)
	}
	return json.Marshal(struct {
		Type string `json:"type"`
		Data []int  `json:"data"`
	}{"Buffer", data})
}
