package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/additionalprivilege/models"
	"github.com/infisical/api/internal/domain/platform/additionalprivilege/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/project"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type TargetBody struct {
	IdentityID  string `json:"identityId" validate:"required"`
	ProjectSlug string `json:"projectSlug" validate:"required"`
}

func (b TargetBody) target() service.Target {
	return service.Target{IdentityID: b.IdentityID, ProjectSlug: b.ProjectSlug}
}

type glob struct {
	Pattern string `json:"$glob" validate:"required"`
}

type conditions struct {
	Environment *string `json:"environment,omitempty"`
	SecretPath  *glob   `json:"secretPath,omitempty"`
}

type specificConditions struct {
	Environment *string `json:"environment" validate:"required"`
	SecretPath  *glob   `json:"secretPath,omitempty"`
}

type permission struct {
	Action     string      `json:"action" validate:"required,oneof=read create edit delete" enum:"read,create,edit,delete"`
	Subject    string      `json:"subject" validate:"required,oneof=role member groups settings integrations webhooks service-tokens environments tags audit-logs ip-allowlist workspace secrets secret-folders secret-imports dynamic-secrets secret-rollback secret-approval secret-approval-request secret-rotation commits identity certificate-authorities certificates certificate-templates pki-subscribers pki-alerts pki-collections certificate-inventory-views kms cmek secret-syncs secret-validation-rules pki-syncs pki-discovery pki-certificate-installations code-signers kmip secret-scanning-data-sources secret-scanning-findings secret-scanning-configs secret-event-subscriptions app-connections hsm-connectors certificate-profiles certificate-policies certificate-application approval-requests approval-request-grants project-folder-grant honey-tokens proxied-services agent-vault-access-bundles agent-vault-sessions agent-vault-proxies agent-vault-skills agent-vault-variables agent-vault-hooks iac-runs iac-variables iac-state iac-settings insights" enum:"role,member,groups,settings,integrations,webhooks,service-tokens,environments,tags,audit-logs,ip-allowlist,workspace,secrets,secret-folders,secret-imports,dynamic-secrets,secret-rollback,secret-approval,secret-approval-request,secret-rotation,commits,identity,certificate-authorities,certificates,certificate-templates,pki-subscribers,pki-alerts,pki-collections,certificate-inventory-views,kms,cmek,secret-syncs,secret-validation-rules,pki-syncs,pki-discovery,pki-certificate-installations,code-signers,kmip,secret-scanning-data-sources,secret-scanning-findings,secret-scanning-configs,secret-event-subscriptions,app-connections,hsm-connectors,certificate-profiles,certificate-policies,certificate-application,approval-requests,approval-request-grants,project-folder-grant,honey-tokens,proxied-services,agent-vault-access-bundles,agent-vault-sessions,agent-vault-proxies,agent-vault-skills,agent-vault-variables,agent-vault-hooks,iac-runs,iac-variables,iac-state,iac-settings,insights"`
	Conditions *conditions `json:"conditions,omitempty"`
}

type specificPermission struct {
	Actions    []string            `json:"actions" validate:"min=1,max=500,dive,oneof=read create edit delete"`
	Subject    string              `json:"subject" validate:"required,eq=secrets" enum:"secrets"`
	Conditions *specificConditions `json:"conditions" validate:"required"`
}

type PermissionInput struct {
	Permissions []permission        `json:"permissions,omitempty" validate:"max=500,dive"`
	Specific    *specificPermission `json:"privilegePermission,omitempty"`
}

func (p PermissionInput) rules() []models.Permission {
	if p.Specific != nil {
		out := make([]models.Permission, 0, len(p.Specific.Actions))
		for _, action := range p.Specific.Actions {
			c := p.Specific.Conditions
			out = append(out, toPermission(action, p.Specific.Subject, &conditions{Environment: c.Environment, SecretPath: c.SecretPath}))
		}
		return out
	}
	if p.Permissions == nil {
		return nil
	}
	out := make([]models.Permission, 0, len(p.Permissions))
	for _, rule := range p.Permissions {
		out = append(out, toPermission(rule.Action, rule.Subject, rule.Conditions))
	}
	return out
}
func toPermission(action, subject string, c *conditions) models.Permission {
	out := models.Permission{Action: action, Subject: subject, ConditionsPresent: c != nil}
	if c != nil {
		out.Environment = c.Environment
		if c.SecretPath != nil {
			out.SecretPathGlob = &c.SecretPath.Pattern
		}
	}
	return out
}

type CreateBody struct {
	TargetBody
	PermissionInput
	Slug *string `json:"slug,omitempty" minLength:"1" maxLength:"60"`
}
type temporaryBody struct {
	CreateBody
	Mode     string    `json:"temporaryMode" validate:"required,eq=relative" enum:"relative"`
	Range    string    `json:"temporaryRange"`
	StartsAt time.Time `json:"temporaryAccessStartTime" validate:"required"`
}
type NamedBody struct {
	TargetBody
	Slug string `json:"privilegeSlug" validate:"required"`
}
type patchDetails struct {
	PermissionInput
	Slug      *string    `json:"slug,omitempty" minLength:"1" maxLength:"60"`
	Temporary *bool      `json:"isTemporary,omitempty"`
	Mode      *string    `json:"temporaryMode,omitempty" validate:"omitempty,eq=relative" enum:"relative"`
	Range     *string    `json:"temporaryRange,omitempty"`
	StartsAt  *time.Time `json:"temporaryAccessStartTime,omitempty"`
}
type patchBody struct {
	NamedBody
	Details *patchDetails `json:"privilegeDetails" validate:"required"`
}
type createReq struct{ Body CreateBody }
type temporaryReq struct{ Body temporaryBody }
type patchReq struct{ Body patchBody }
type deleteReq struct{ Body NamedBody }
type listReq struct {
	IdentityID  string `query:"identityId" validate:"required"`
	ProjectSlug string `query:"projectSlug" validate:"required"`
}

func (r listReq) target() service.Target {
	return service.Target{IdentityID: r.IdentityID, ProjectSlug: r.ProjectSlug}
}

type getReq struct {
	IdentityID  string `query:"identityId" validate:"required"`
	ProjectSlug string `query:"projectSlug" validate:"required"`
	Slug        string `path:"privilegeSlug" validate:"required"`
}

type wireRule struct {
	Action     []string       `json:"action"`
	Subject    string         `json:"subject,omitempty"`
	Conditions map[string]any `json:"conditions,omitempty"`
	Inverted   bool           `json:"inverted"`
}
type privilege struct {
	ID                  string     `json:"id"`
	Slug                string     `json:"slug"`
	ProjectMembershipID string     `json:"projectMembershipId"`
	IsTemporary         bool       `json:"isTemporary"`
	TemporaryMode       *string    `json:"temporaryMode"`
	TemporaryRange      *string    `json:"temporaryRange"`
	StartsAt            *string    `json:"temporaryAccessStartTime"`
	EndsAt              *string    `json:"temporaryAccessEndTime"`
	Permissions         []wireRule `json:"permissions"`
	CreatedAt           string     `json:"createdAt"`
	UpdatedAt           string     `json:"updatedAt"`
}
type response struct {
	Privilege privilege `json:"privilege"`
}
type listResponse struct {
	Privileges []privilege `json:"privileges"`
}

const isoMillis = "2006-01-02T15:04:05.000Z"

func formatTime(t *time.Time) *string {
	if t == nil {
		return nil
	}
	value := t.UTC().Format(isoMillis)
	return &value
}

func view(p *access.Privilege) (privilege, error) {
	record := p.Record()
	rules, err := p.Rules()
	if err != nil {
		return privilege{}, errutil.InternalServer("Failed to unpack privilege permissions").WithErr(err)
	}
	out := make([]wireRule, 0, len(rules))
	for _, rule := range rules {
		var subject string
		if len(rule.Subject) > 0 {
			subject = rule.Subject[0]
		}
		switch subject {
		case project.SubDynamicSecrets, project.SubSecretImports, project.SubSecretFolders:
			continue
		}
		out = append(out, wireRule{Action: rule.Action, Subject: subject, Conditions: rule.Conditions, Inverted: rule.Inverted})
	}
	return privilege{ID: record.ID.String(), Slug: record.Name, ProjectMembershipID: record.ProjectID,
		IsTemporary: record.IsTemporary, TemporaryMode: record.TemporaryMode, TemporaryRange: record.TemporaryRange,
		StartsAt: formatTime(record.StartsAt), EndsAt: formatTime(record.EndsAt), Permissions: out,
		CreatedAt: record.CreatedAt.UTC().Format(isoMillis), UpdatedAt: record.UpdatedAt.UTC().Format(isoMillis)}, nil
}
func single(p *access.Privilege, err error) (*response, error) {
	if err != nil {
		return nil, err
	}
	v, err := view(p)
	if err != nil {
		return nil, err
	}
	return &response{Privilege: v}, nil
}

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

func validateSlug(slug *string, path ...any) error {
	if slug == nil {
		return nil
	}
	*slug = strings.TrimSpace(*slug)
	switch {
	case len(*slug) == 0:
		return errutil.Invalid("Slug field must be at least 1 lowercase character", path...)
	case len(*slug) > 60:
		return errutil.Invalid("Slug field must be at most 60 lowercase characters", path...)
	case !slugPattern.MatchString(*slug):
		return errutil.Invalid("Slug field can only contain lowercase letters, numbers, and hyphens", path...)
	}
	return nil
}
func validateRange(value string, path ...any) error {
	if d, ok := access.ParseRange(value); !ok || d <= 0 {
		return errutil.Invalid("Temporary range must be a positive number", path...)
	}
	return nil
}

func (h *Handler) Register(r *route.Router) {
	tags := []string{"Identity Specific Privileges"}
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	route.Register(r, route.Route[createReq, response]{
		Method: http.MethodPost, Path: "/permanent", OperationID: "createIdentityProjectPermanentPrivilegeV1", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Description: "Create a permanent or a non expiry specific privilege for identity.",
		Validate:    func(_ context.Context, req *createReq) error { return validateSlug(req.Body.Slug, "slug") },
		Handler: func(ctx context.Context, req *createReq) (*response, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			name := ""
			if req.Body.Slug != nil {
				name = *req.Body.Slug
			}
			return single(h.svc.Create(ctx, actor, req.Body.target(), name, req.Body.rules(), access.TemporaryInput{}))
		},
	})
	route.Register(r, route.Route[temporaryReq, response]{
		Method: http.MethodPost, Path: "/temporary", OperationID: "createIdentityProjectTemporaryPrivilegeV1", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Description: "Create a temporary or a expiring specific privilege for identity.",
		Validate: func(_ context.Context, req *temporaryReq) error {
			if err := validateSlug(req.Body.Slug, "slug"); err != nil {
				return err
			}
			return validateRange(req.Body.Range, "temporaryRange")
		},
		Handler: func(ctx context.Context, req *temporaryReq) (*response, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			name := ""
			if req.Body.Slug != nil {
				name = *req.Body.Slug
			}
			startsAt := req.Body.StartsAt.Truncate(time.Millisecond)
			return single(h.svc.Create(ctx, actor, req.Body.target(), name, req.Body.rules(), access.TemporaryInput{IsTemporary: true, Range: req.Body.Range, StartsAt: &startsAt}))
		},
	})
	route.Register(r, route.Route[patchReq, response]{
		Method: http.MethodPatch, Path: "/", OperationID: "updateIdentityProjectAdditionalPrivilegeV1", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Description: "Update a specific privilege of an identity.",
		Validate: func(_ context.Context, req *patchReq) error {
			if err := validateSlug(req.Body.Details.Slug, "privilegeDetails", "slug"); err != nil {
				return err
			}
			if req.Body.Details.Range != nil {
				return validateRange(*req.Body.Details.Range, "privilegeDetails", "temporaryRange")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *patchReq) (*response, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			d := req.Body.Details
			if d.StartsAt != nil {
				startsAt := d.StartsAt.Truncate(time.Millisecond)
				d.StartsAt = &startsAt
			}
			return single(h.svc.Change(ctx, actor, req.Body.target(), req.Body.Slug, d.rules(), access.PrivilegeChanges{
				IsTemporary: d.Temporary, Range: d.Range, StartsAt: d.StartsAt,
			}))
		},
	})
	route.Register(r, route.Route[deleteReq, response]{
		Method: http.MethodDelete, Path: "/", OperationID: "deleteIdentityProjectAdditionalPrivilegeV1", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Description: "Delete a specific privilege of an identity.",
		Handler: func(ctx context.Context, req *deleteReq) (*response, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return single(h.svc.Delete(ctx, actor, req.Body.target(), req.Body.Slug))
		},
	})
	route.Register(r, route.Route[getReq, response]{
		Method: http.MethodGet, Path: "/{privilegeSlug}", OperationID: "getIdentityProjectAdditionalPrivilegeBySlugV1", Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Description: "Retrieve details of a specific privilege by privilege slug.",
		Handler: func(ctx context.Context, req *getReq) (*response, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return single(h.svc.Get(ctx, actor, service.Target{IdentityID: req.IdentityID, ProjectSlug: req.ProjectSlug}, req.Slug))
		},
	})
	route.Register(r, route.Route[listReq, listResponse]{
		Method: http.MethodGet, Path: "/", OperationID: "listIdentityProjectAdditionalPrivilegesV1", Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Description: "List of a specific privilege of an identity in a project.",
		Handler: func(ctx context.Context, req *listReq) (*listResponse, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			rows, err := h.svc.List(ctx, actor, req.target())
			if err != nil {
				return nil, err
			}
			out := make([]privilege, 0, len(rows))
			for _, p := range rows {
				v, err := view(p)
				if err != nil {
					return nil, err
				}
				out = append(out, v)
			}
			return &listResponse{Privileges: out}, nil
		},
	})
}
