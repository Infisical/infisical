// Package handler declares IaC management's HTTP routes (iac-router.ts, iac-executor-router.ts and the GitHub
// webhook router), mounted under /api/v1/iac.
package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/service"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Audit records audit log events.
type Audit interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

type Handler struct {
	svc           *service.Service
	audit         Audit
	writeError    func(http.ResponseWriter, *http.Request, error)
	webhookBodies webhookBodies
}

func New(svc *service.Service, audit Audit, writeError func(http.ResponseWriter, *http.Request, error)) *Handler {
	return &Handler{svc: svc, audit: audit, writeError: writeError}
}

var (
	iacAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	iacTags = []string{"Infrastructure Management"}
)

type (
	projectReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
	}
	stackReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
		StackID   string `path:"stackId" validate:"uuid"`
	}
	settingsRes struct {
		Settings Settings `json:"settings"`
	}
	updateSettingsReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
		Body      settingsBody
	}
	listStacksRes struct {
		Stacks []StackOverview `json:"stacks"`
	}
	stackRes struct {
		Stack Stack `json:"stack"`
	}
	createStackReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
		Body      stackBody
	}
	updateStackReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
		StackID   string `path:"stackId" validate:"uuid"`
		Body      stackBody
	}
	lockReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
		StackID   string `path:"stackId" validate:"uuid"`
		Body      struct {
			Reason string `json:"reason" validate:"max=512"`
		}
	}
	unlockReq struct {
		ProjectID string `path:"projectId" validate:"max=64"`
		StackID   string `path:"stackId" validate:"uuid"`
		Body      struct {
			Force bool `json:"force"`
		}
	}
	lockRes struct {
		Lock *Lock `json:"lock"`
	}
)

func (r stackReq) ref() store.StackRef {
	return store.StackRef{ProjectID: r.ProjectID, StackID: r.StackID}
}

// RegisterProjects registers the routes under /api/v1/iac/projects.
func (h *Handler) RegisterProjects(r *route.Router) {
	h.registerSettings(r)
	h.registerStacks(r)
	h.registerLocks(r)
	h.registerVariables(r)
	h.registerState(r)
	h.registerVcs(r)
	h.registerRunReads(r)
	h.registerRunActions(r)
	h.registerRunCreate(r)
}

func (h *Handler) registerSettings(r *route.Router) {
	route.Register(r, route.Route[projectReq, settingsRes]{
		Method: http.MethodGet, Path: "/{projectId}/settings",
		OperationID: "getIacSettings", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *projectReq) (*settingsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			settings, err := h.svc.GetProjectSettings(ctx, actor, req.ProjectID)
			if err != nil {
				return nil, err
			}
			return &settingsRes{Settings: toSettings(settings)}, nil
		},
	})

	route.Register(r, route.Route[updateSettingsReq, settingsRes]{
		Method: http.MethodPatch, Path: "/{projectId}/settings",
		OperationID: "updateIacSettings", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *updateSettingsReq) (*settingsRes, error) {
			executor, err := req.Body.executor()
			if err != nil {
				return nil, err
			}
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			settings, err := h.svc.UpdateExecutor(ctx, actor, req.ProjectID, executor)
			if err != nil {
				return nil, err
			}
			return &settingsRes{Settings: toSettings(settings)}, nil
		},
	})
}

func (h *Handler) registerStacks(r *route.Router) {
	route.Register(r, route.Route[projectReq, listStacksRes]{
		Method: http.MethodGet, Path: "/{projectId}/stacks",
		OperationID: "listIacStacks", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *projectReq) (*listStacksRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			stacks, err := h.svc.ListStacks(ctx, actor, req.ProjectID)
			if err != nil {
				return nil, err
			}
			res := &listStacksRes{Stacks: make([]StackOverview, len(stacks))}
			for i, overview := range stacks {
				res.Stacks[i] = StackOverview{Stack: toStack(overview.Stack)}
				if overview.LatestRun != nil {
					res.Stacks[i].LatestRun = toRun(overview.LatestRun)
				}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[createStackReq, stackRes]{
		Method: http.MethodPost, Path: "/{projectId}/stacks",
		OperationID: "createIacStack", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *createStackReq) (*stackRes, error) {
			attrs, err := req.Body.attributes(true)
			if err != nil {
				return nil, err
			}
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			stack, err := h.svc.CreateStack(ctx, actor, req.ProjectID, *attrs.Name, attrs)
			if err != nil {
				return nil, err
			}
			return &stackRes{Stack: toStack(stack)}, nil
		},
	})

	route.Register(r, route.Route[stackReq, stackRes]{
		Method: http.MethodGet, Path: "/{projectId}/stacks/{stackId}",
		OperationID: "getIacStack", Tags: iacTags, RateLimit: route.ReadLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *stackReq) (*stackRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			stack, err := h.svc.GetStack(ctx, actor, req.ref())
			if err != nil {
				return nil, err
			}
			return &stackRes{Stack: toStack(stack)}, nil
		},
	})

	route.Register(r, route.Route[updateStackReq, stackRes]{
		Method: http.MethodPatch, Path: "/{projectId}/stacks/{stackId}",
		OperationID: "updateIacStack", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *updateStackReq) (*stackRes, error) {
			attrs, err := req.Body.attributes(false)
			if err != nil {
				return nil, err
			}
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			stack, err := h.svc.UpdateStack(ctx, actor, store.StackRef{ProjectID: req.ProjectID, StackID: req.StackID}, attrs)
			if err != nil {
				return nil, err
			}
			return &stackRes{Stack: toStack(stack)}, nil
		},
	})

	route.Register(r, route.Route[stackReq, stackRes]{
		Method: http.MethodDelete, Path: "/{projectId}/stacks/{stackId}",
		OperationID: "deleteIacStack", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *stackReq) (*stackRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			deleted, err := h.svc.DeleteStack(ctx, actor, req.ref())
			if err != nil {
				return nil, err
			}
			stack := toStack(deleted.Stack)
			h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: req.ProjectID, Event: auditlog.Event{
				Type: auditlog.EventTypeIacStackDelete,
				Metadata: auditlog.IacStackDeleteEventMetadata{
					StackID: stack.ID, StackName: stack.Name, CurrentStateVersionID: stack.CurrentStateVersionID,
					CurrentStateVersion: deleted.DeletedStateVersion,
				},
			}})
			return &stackRes{Stack: stack}, nil
		},
	})
}

func (h *Handler) registerLocks(r *route.Router) {
	route.Register(r, route.Route[lockReq, lockRes]{
		Method: http.MethodPost, Path: "/{projectId}/stacks/{stackId}/state/lock",
		OperationID: "lockIacState", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *lockReq) (*lockRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			stack, err := h.svc.LockStack(ctx, actor, store.StackRef{ProjectID: req.ProjectID, StackID: req.StackID}, strings.TrimSpace(req.Body.Reason))
			if err != nil {
				return nil, err
			}
			return &lockRes{Lock: toLock(stack)}, nil
		},
	})

	route.Register(r, route.Route[unlockReq, lockRes]{
		Method: http.MethodPost, Path: "/{projectId}/stacks/{stackId}/state/unlock",
		OperationID: "unlockIacState", Tags: iacTags, RateLimit: route.WriteLimit, Auth: iacAuth,
		Handler: func(ctx context.Context, req *unlockReq) (*lockRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ref := store.StackRef{ProjectID: req.ProjectID, StackID: req.StackID}
			if !req.Body.Force {
				stack, err := h.svc.UnlockStack(ctx, actor, ref)
				if err != nil {
					return nil, err
				}
				return &lockRes{Lock: toLock(stack)}, nil
			}
			stack, _, err := h.svc.ForceUnlockStack(ctx, actor, ref)
			if err != nil {
				return nil, err
			}
			return &lockRes{Lock: toLock(stack)}, nil
		},
	})
}
