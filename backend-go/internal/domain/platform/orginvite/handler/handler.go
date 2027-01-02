package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orginvite/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

type Invitations interface {
	Invite(context.Context, *auth.Identity, []string, string, []string, bool) (*models.Result, error)
	Resend(context.Context, *auth.Identity, string) (*models.Link, error)
	Verify(context.Context, string, string, string) (string, string, error)
}
type Audit interface {
	Record(context.Context, *auth.Identity, *audit.RecordInput)
}
type Rate interface {
	Check(context.Context, string, string) error
}
type Handler struct {
	svc   Invitations
	audit Audit
	rate  Rate
}

func New(svc Invitations, audits Audit, rate Rate) *Handler { return &Handler{svc, audits, rate} }

type signupReq struct {
	Body struct {
		Emails         []string `json:"inviteeEmails" validate:"required,max=100"`
		OrganizationID *string  `json:"organizationId" validate:"required"`
		Role           *string  `json:"organizationRoleSlug"`
		Projects       []string `json:"projectIds,omitempty" validate:"max=5"`
		PAM            bool     `json:"grantPamAccess,omitempty"`
	}
}
type link struct {
	Email string `json:"email"`
	URL   string `json:"link"`
}
type failures struct {
	Projects []string `json:"projectIds"`
	PAM      bool     `json:"pamAccess"`
}
type signupRes struct {
	Message  string    `json:"message"`
	Links    *[]link   `json:"completeInviteLinks,omitempty"`
	Failures *failures `json:"grantFailures,omitempty"`
}
type resendReq struct {
	Body struct {
		ID *string `json:"membershipId" validate:"required"`
	}
}
type resendRes struct {
	Token *link `json:"signupToken,omitempty"`
}
type verifyReq struct {
	Body struct {
		Email string  `json:"email" validate:"required"`
		Org   *string `json:"organizationId" validate:"required"`
		Code  *string `json:"code" validate:"required"`
	}
}
type verifyRes struct {
	Message string `json:"message"`
	Token   string `json:"token,omitempty"`
	Name    string `json:"organizationName"`
}

func (h *Handler) Register(r *route.Router) {
	jwt := route.Auth(auth.AuthModeJWT)
	route.Register(r, route.Route[signupReq, signupRes]{Method: http.MethodPost, Path: "/signup", OperationID: "inviteUsersToOrganization", Auth: jwt, Handler: h.signup})
	route.Register(r, route.Route[resendReq, resendRes]{Method: http.MethodPost, Path: "/signup-resend", OperationID: "resendOrganizationMemberInvitation", Auth: jwt, Handler: h.resend})
	route.Register(r, route.Route[verifyReq, verifyRes]{Method: http.MethodPost, Path: "/verify", OperationID: "verifyUserToOrganization", RateLimit: route.InviteUserLimit, Handler: h.verify})
}

var emailShape = regexp.MustCompile(`(?i)^[a-z0-9'+_.-]+$`)

func validEmail(v string) bool {
	local, domain, ok := strings.Cut(v, "@")
	if !ok || !validate.IsValidEmailDomain(domain) || local == "" || strings.HasPrefix(local, ".") || strings.HasPrefix(local, "_") || strings.Contains(local, "..") {
		return false
	}
	return emailShape.MatchString(local)
}
func (h *Handler) signup(ctx context.Context, req *signupReq) (*signupRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if err := h.rate.Check(ctx, "signup", reqctx.ClientIP(ctx)); err != nil {
		return nil, err
	}
	emails := make([]string, 0, len(req.Body.Emails))
	seen := make(map[string]bool)
	for _, raw := range req.Body.Emails {
		email := validate.SanitizeEmail(raw)
		if !validEmail(email) {
			return nil, errutil.Invalid("Invalid email", "inviteeEmails")
		}
		if !seen[email] {
			emails = append(emails, email)
			seen[email] = true
		}
	}
	role := orgpermission.RoleMember
	if req.Body.Role != nil {
		role = *req.Body.Role
	}
	for i, p := range req.Body.Projects {
		req.Body.Projects[i] = strings.TrimSpace(p)
	}
	result, err := h.svc.Invite(ctx, actor, emails, role, req.Body.Projects, req.Body.PAM)
	if err != nil {
		return nil, err
	}
	meta := audit.InviteOrgMembersEventMetadata{InviteeEmails: emails, OrganizationRoleSlug: role}
	for _, p := range result.Projects {
		meta.Projects = append(meta.Projects, audit.InviteOrgMembersEventMetadataProjectsItem{ID: p.ID, Name: p.Name})
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{Type: audit.EventTypeInviteOrgMembers, Metadata: &meta}})
	response := &signupRes{Message: "Send an invite link to " + strings.Join(emails, ", ")}
	if result.Links != nil {
		links := make([]link, 0, len(*result.Links))
		for _, l := range *result.Links {
			links = append(links, link{Email: l.Email, URL: l.URL})
		}
		response.Links = &links
	}
	if len(result.FailedProjects) > 0 || result.PAMFailed {
		response.Failures = &failures{Projects: result.FailedProjects, PAM: result.PAMFailed}
	}
	return response, nil
}
func (h *Handler) resend(ctx context.Context, req *resendReq) (*resendRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	key := strings.TrimSpace(*req.Body.ID)
	if key == "" {
		key = reqctx.ClientIP(ctx)
	}
	if len(key) > 100 {
		key = key[:100]
	}
	if err := h.rate.Check(ctx, "signup-resend", key); err != nil {
		return nil, err
	}
	l, err := h.svc.Resend(ctx, actor, *req.Body.ID)
	if err != nil {
		return nil, err
	}
	result := &resendRes{}
	if l != nil {
		result.Token = &link{Email: l.Email, URL: l.URL}
	}
	return result, nil
}
func (h *Handler) verify(ctx context.Context, req *verifyReq) (*verifyRes, error) {
	email := strings.TrimSpace(req.Body.Email)
	if !validEmail(email) {
		return nil, errutil.Invalid("Invalid email", "email")
	}
	if email != strings.ToLower(email) {
		return nil, errutil.Invalid("Email must be lowercase", "email")
	}
	name, token, err := h.svc.Verify(ctx, email, strings.TrimSpace(*req.Body.Org), strings.TrimSpace(*req.Body.Code))
	if err != nil {
		return nil, err
	}
	return &verifyRes{Message: "Successfully verified email", Token: token, Name: name}, nil
}
