package handler

import (
	"context"
	"net/http"
	"strings"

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
}

// SetupTelemetry records who set the instance up and with which method.
type SetupTelemetry interface {
	InstanceSetUp(ctx context.Context, user *usermodels.User, org *orgmodels.View, signupMethod string)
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
			Email            *string `json:"email" validate:"required,email"`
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
		Organization orghandler.Organization   `json:"organization"`
		Token        string                    `json:"token"`
		New          string                    `json:"new"`
	}
)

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
	*body.Email = strings.TrimSpace(*body.Email)
	var issues []errutil.Issue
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
		Organization: orghandler.ToOrganization(*result.Organization),
		Token:        result.Tokens.Access,
		New:          "123",
	}, nil
}
