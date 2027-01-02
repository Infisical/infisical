// Package handler exposes saved hooks. Spec: backend/src/ee/routes/v1/agent-vault-routers/agent-vault-hook-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	avhandler "github.com/infisical/api/internal/domain/agentvault/agentvault/handler"
	"github.com/infisical/api/internal/domain/agentvault/hook/models"
	"github.com/infisical/api/internal/domain/agentvault/hook/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

// Projects resolves the project a request acts on.
type Projects interface {
	avhandler.ProjectResolver
	ResolveHookProject(ctx context.Context, actor *auth.Identity, hookID string) (string, error)
}

type Handler struct {
	svc      *service.Service
	projects Projects
	audit    AuditLog
}

func New(svc *service.Service, projects Projects, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, projects: projects, audit: auditLog}
}

var tags = []string{"Agent Vault Hooks"}

const noControlCharsMessage = "This can't contain line breaks or other control characters. Check for a stray newline if you pasted it."

var controlChars = regexp.MustCompile(`[\x00-\x1f\x7f]`)

type (
	serviceRefRes struct {
		ID          uuid.UUID `json:"id"`
		Name        string    `json:"name"`
		Type        string    `json:"type"`
		HostPattern *string   `json:"hostPattern"`
	}
	hookRes struct {
		ID          uuid.UUID       `json:"id"`
		ProjectID   string          `json:"projectId"`
		Name        string          `json:"name"`
		Description *string         `json:"description"`
		URL         string          `json:"url"`
		UsedBy      []serviceRefRes `json:"usedBy"`
		CreatedAt   time.Time       `json:"createdAt"`
		UpdatedAt   time.Time       `json:"updatedAt"`
	}
	oneRes struct {
		Hook hookRes `json:"hook"`
	}
	listRes struct {
		Hooks      []hookRes `json:"hooks"`
		TotalCount int       `json:"totalCount"`
	}

	createReq struct {
		Body struct {
			Name        *string `json:"name"`
			Description *string `json:"description"`
			URL         *string `json:"url"`
			Secret      *string `json:"secret"`
			ProjectID   *string `json:"projectId"`
		}
		fields models.Fields
	}
	listReq struct {
		ProjectID *string `query:"projectId"`
		Search    *string `query:"search"`
		Limit     int     `query:"limit" default:"20" validate:"min=1,max=100"`
		Offset    int     `query:"offset" default:"0" validate:"min=0,max=10000"`
	}
	byIDReq struct {
		HookID string `path:"hookId" validate:"uuid"`
	}
	updateReq struct {
		HookID string `path:"hookId" validate:"uuid"`
		Body   struct {
			Name        *string        `json:"name"`
			Description nullableString `json:"description"`
			URL         *string        `json:"url"`
			Secret      *string        `json:"secret"`
		}
		input service.UpdateInput
	}
)

// nullableString tells an absent description (keep it) from null (clear it).
type nullableString struct {
	Set, Null bool
	Value     string
}

func (n *nullableString) UnmarshalJSON(raw []byte) error {
	n.Set = true
	if string(raw) == "null" {
		n.Null = true
		return nil
	}
	return json.Unmarshal(raw, &n.Value)
}

func toRes(v *service.View) hookRes {
	refs := make([]serviceRefRes, len(v.UsedBy))
	for i, r := range v.UsedBy {
		refs[i] = serviceRefRes{ID: r.ID, Name: r.Name, Type: string(r.Type), HostPattern: r.HostPattern}
	}
	h := v.Hook
	return hookRes{
		ID: h.ID(), ProjectID: h.ProjectID(), Name: h.Name(), Description: h.Description(), URL: h.URL(), UsedBy: refs,
		CreatedAt: h.CreatedAt().UTC().Truncate(time.Millisecond), UpdatedAt: h.UpdatedAt().UTC().Truncate(time.Millisecond),
	}
}

func required(value *string, path string, issues *[]errutil.Issue) bool {
	if value == nil {
		*issues = append(*issues, errutil.Required("string", path))
		return false
	}
	return true
}

func validateCreate(_ context.Context, req *createReq) error {
	var issues []errutil.Issue
	b := &req.Body
	if required(b.Name, "name", &issues) {
		name, found := models.CheckName(*b.Name, "name")
		req.fields.Name, issues = name, append(issues, found...)
	}
	if b.Description != nil {
		description, found := models.CheckDescription(*b.Description, "description")
		req.fields.Description, issues = description, append(issues, found...)
	}
	if required(b.URL, "url", &issues) {
		url, found := models.CheckURL(*b.URL, "url")
		req.fields.URL, issues = url, append(issues, found...)
	}
	if required(b.Secret, "secret", &issues) {
		req.fields.Secret, issues = *b.Secret, append(issues, models.CheckSecret(*b.Secret, "secret")...)
	}
	issues = append(issues, avhandler.CheckProjectID(b.ProjectID, "projectId")...)
	return errutil.Issues(issues...)
}

func validateList(_ context.Context, req *listReq) error {
	var issues []errutil.Issue
	issues = append(issues, avhandler.CheckProjectID(req.ProjectID, "projectId")...)
	if req.Search != nil {
		search := strings.TrimSpace(*req.Search)
		req.Search = &search
		if len([]rune(search)) > 255 {
			issues = append(issues, errutil.TooBig(errutil.SizeString, 255, "", "search"))
		}
		if controlChars.MatchString(search) {
			issue := errutil.InvalidString("regex", "search")
			issue.Message = noControlCharsMessage
			issues = append(issues, issue)
		}
	}
	return errutil.Issues(issues...)
}

func validateUpdate(_ context.Context, req *updateReq) error {
	var issues []errutil.Issue
	b := &req.Body
	in := &req.input
	if b.Name != nil {
		name, found := models.CheckName(*b.Name, "name")
		in.Name, issues = &name, append(issues, found...)
	}
	if b.Description.Set {
		if b.Description.Null {
			in.ClearDescription = true
		} else {
			description, found := models.CheckDescription(b.Description.Value, "description")
			in.Description, in.ClearDescription, issues = description, description == nil, append(issues, found...)
		}
	}
	if b.URL != nil {
		url, found := models.CheckURL(*b.URL, "url")
		in.URL, issues = &url, append(issues, found...)
	}
	if b.Secret != nil {
		in.Secret, issues = b.Secret, append(issues, models.CheckSecret(*b.Secret, "secret")...)
	}
	if b.Name == nil && !b.Description.Set && b.URL == nil && b.Secret == nil {
		issues = append(issues, errutil.Custom("Provide at least one field to update."))
	}
	return errutil.Issues(issues...)
}

func (h *Handler) Register(r *route.Router) {
	anyActor := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

	route.Register(r, route.Route[createReq, oneRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createAgentVaultHook", Tags: tags,
		Description: "Save a hook in an Agent Vault project: a server of yours that the proxy asks before it sends a request. A hook does nothing until a service uses it; set it on a service with the service's `hook` field.",
		RateLimit:   route.WriteLimit, Auth: anyActor, Validate: validateCreate,
		Handler: func(ctx context.Context, req *createReq) (*oneRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := avhandler.RequestedProjectID(ctx, h.projects, actor, req.Body.ProjectID, avhandler.FromBody)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.Create(ctx, actor, projectID, req.fields)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{
				Type:     audit.EventTypeAgentVaultHookCreate,
				Metadata: audit.AgentVaultHookCreateEventMetadata{HookID: view.Hook.ID().String(), HookName: view.Hook.Name(), URL: view.Hook.URL()},
			}})
			return &oneRes{Hook: toRes(view)}, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listAgentVaultHooks", Tags: tags,
		Description: "List the saved hooks in an Agent Vault project, ordered by name. A hook's secret is never returned.",
		RateLimit:   route.ReadLimit, Auth: anyActor, Validate: validateList,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := avhandler.RequestedProjectID(ctx, h.projects, actor, req.ProjectID, avhandler.FromQuery)
			if err != nil {
				return nil, err
			}
			in := service.ListInput{Limit: req.Limit, Offset: req.Offset}
			if req.Search != nil {
				in.Search = *req.Search
			}
			views, total, err := h.svc.List(ctx, actor, projectID, in)
			if err != nil {
				return nil, err
			}
			out := &listRes{Hooks: make([]hookRes, len(views)), TotalCount: total}
			for i := range views {
				out.Hooks[i] = toRes(&views[i])
			}
			return out, nil
		},
	})

	byID := func(ctx context.Context, hookID string) (*auth.Identity, string, uuid.UUID, error) {
		actor, err := auth.IdentityFromContext(ctx)
		if err != nil {
			return nil, "", uuid.Nil, err
		}
		projectID, err := h.projects.ResolveHookProject(ctx, actor, hookID)
		if err != nil {
			return nil, "", uuid.Nil, err
		}
		return actor, projectID, uuid.MustParse(hookID), nil
	}

	route.Register(r, route.Route[byIDReq, oneRes]{
		Method: http.MethodGet, Path: "/{hookId}", OperationID: "getAgentVaultHook", Tags: tags,
		RateLimit: route.ReadLimit, Auth: anyActor,
		Handler: func(ctx context.Context, req *byIDReq) (*oneRes, error) {
			actor, projectID, id, err := byID(ctx, req.HookID)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.Get(ctx, actor, projectID, id)
			if err != nil {
				return nil, err
			}
			return &oneRes{Hook: toRes(view)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, oneRes]{
		Method: http.MethodPatch, Path: "/{hookId}", OperationID: "updateAgentVaultHook", Tags: tags,
		Description: "Update a saved hook. Fields left out keep their values, and leaving out `secret` keeps the saved one. Sessions whose services use the hook pick up the change on the proxy's next poll.",
		RateLimit:   route.WriteLimit, Auth: anyActor, Validate: validateUpdate,
		Handler: func(ctx context.Context, req *updateReq) (*oneRes, error) {
			actor, projectID, id, err := byID(ctx, req.HookID)
			if err != nil {
				return nil, err
			}
			view, secretReplaced, err := h.svc.Update(ctx, actor, projectID, id, req.input)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{
				Type: audit.EventTypeAgentVaultHookUpdate,
				Metadata: audit.AgentVaultHookUpdateEventMetadata{
					HookID: view.Hook.ID().String(), HookName: view.Hook.Name(), Name: req.input.Name, URL: req.input.URL, SecretReplaced: secretReplaced,
				},
			}})
			return &oneRes{Hook: toRes(view)}, nil
		},
	})

	route.Register(r, route.Route[byIDReq, oneRes]{
		Method: http.MethodDelete, Path: "/{hookId}", OperationID: "deleteAgentVaultHook", Tags: tags,
		Description: "Delete a saved hook, even while services use it. Those services stop being checked by it from the proxy's next poll, and the response lists them in `usedBy`.",
		RateLimit:   route.WriteLimit, Auth: anyActor,
		Handler: func(ctx context.Context, req *byIDReq) (*oneRes, error) {
			actor, projectID, id, err := byID(ctx, req.HookID)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.Delete(ctx, actor, projectID, id)
			if err != nil {
				return nil, err
			}
			services := make([]audit.AgentVaultHookDeleteEventMetadataServicesItem, len(view.UsedBy))
			for i, s := range view.UsedBy {
				services[i] = audit.AgentVaultHookDeleteEventMetadataServicesItem{ID: s.ID.String(), Name: s.Name}
			}
			h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{
				Type: audit.EventTypeAgentVaultHookDelete,
				Metadata: audit.AgentVaultHookDeleteEventMetadata{
					HookID: view.Hook.ID().String(), HookName: view.Hook.Name(), URL: view.Hook.URL(), Services: services,
				},
			}})
			return &oneRes{Hook: toRes(view)}, nil
		},
	})
}
