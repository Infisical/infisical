package handler

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/domain/certificates/externalca/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type deprecatedListReq struct {
	ProjectID string `query:"projectId" validate:"required"`
}

type deprecatedGetReq struct {
	CAName    string `path:"caName"`
	ProjectID string `query:"projectId" validate:"required,uuid"`
}

type deprecatedCreateReq struct {
	Body struct {
		Name                 string          `json:"name"`
		ProjectID            string          `json:"projectId" validate:"required,uuid"`
		EnableDirectIssuance *bool           `json:"enableDirectIssuance" validate:"required"`
		Status               string          `json:"status" validate:"required,oneof=active disabled pending-certificate"`
		Configuration        json.RawMessage `json:"configuration" validate:"required"`
	}
}

type deprecatedUpdateReq struct {
	CAName string `path:"caName"`
	Body   struct {
		Name                 *string         `json:"name"`
		ProjectID            string          `json:"projectId" validate:"required,uuid"`
		EnableDirectIssuance *bool           `json:"enableDirectIssuance"`
		Status               *string         `json:"status" validate:"omitempty,oneof=active disabled pending-certificate"`
		Configuration        json.RawMessage `json:"configuration"`
	}
}

type deprecatedDeleteReq struct {
	CAName string `path:"caName"`
	Body   struct {
		ProjectID string `json:"projectId" validate:"required,uuid"`
	}
}

// RegisterDeprecatedType mounts the name-addressed /api/v1/pki/ca/<type> routes
// (deprecated-certificate-authority-routers). enableDirectIssuance is accepted and ignored, as in TS.
func (h *Handler) RegisterDeprecatedType(typ models.Type) func(r *route.Router) {
	return func(r *route.Router) {
		// TODO(port): oauth-server. The TS routes also accept OAuth tokens; the Go auth package has no OAuth mode yet.
		authModes := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
		tags := []string{"PKI Certificate Authorities"}

		route.Register(r, route.Route[deprecatedListReq, []certificateAuthority]{
			Method: http.MethodGet, Path: "/", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
			Handler: func(ctx context.Context, req *deprecatedListReq) (*[]certificateAuthority, error) {
				actor, err := h.actorInProject(ctx, req.ProjectID)
				if err != nil {
					return nil, err
				}
				cas, err := h.svc.List(ctx, actor, req.ProjectID, typ)
				if err != nil {
					return nil, err
				}
				out := make([]certificateAuthority, 0, len(cas))
				ids := make([]string, 0, len(cas))
				for _, ca := range cas {
					out = append(out, toCertificateAuthority(ca))
					ids = append(ids, ca.ID().String())
				}
				if err := h.audit.Record(ctx, actor, AuditEvent{Type: AuditList, ProjectID: req.ProjectID, CAIDs: ids}); err != nil {
					return nil, err
				}
				return &out, nil
			},
		})

		route.Register(r, route.Route[deprecatedGetReq, certificateAuthority]{
			Method: http.MethodGet, Path: "/{caName}", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
			Handler: func(ctx context.Context, req *deprecatedGetReq) (*certificateAuthority, error) {
				actor, err := h.actorInProject(ctx, req.ProjectID)
				if err != nil {
					return nil, err
				}
				ca, err := h.svc.GetByName(ctx, actor, typ, req.ProjectID, req.CAName)
				if err != nil {
					return nil, err
				}
				return h.respond(ctx, actor, AuditGet, ca)
			},
		})

		route.Register(r, route.Route[deprecatedCreateReq, certificateAuthority]{
			Method: http.MethodPost, Path: "/", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
			Handler: func(ctx context.Context, req *deprecatedCreateReq) (*certificateAuthority, error) {
				actor, err := h.actorInProject(ctx, req.Body.ProjectID)
				if err != nil {
					return nil, err
				}
				if err := models.ValidateName(req.Body.Name); err != nil {
					return nil, errutil.Invalid(err.Error(), "name")
				}
				in := service.CreateInput{
					Type: typ, ProjectID: req.Body.ProjectID, Name: req.Body.Name, Status: models.Status(req.Body.Status),
				}
				if in.ACME, in.AzureADCS, err = parseConfiguration(typ, req.Body.Configuration); err != nil {
					return nil, err
				}
				ca, err := h.svc.Create(ctx, actor, in)
				if err != nil {
					return nil, err
				}
				return h.respond(ctx, actor, AuditCreate, ca)
			},
		})

		route.Register(r, route.Route[deprecatedUpdateReq, certificateAuthority]{
			Method: http.MethodPatch, Path: "/{caName}", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
			Handler: func(ctx context.Context, req *deprecatedUpdateReq) (*certificateAuthority, error) {
				actor, err := h.actorInProject(ctx, req.Body.ProjectID)
				if err != nil {
					return nil, err
				}
				if req.Body.Name != nil {
					if err := models.ValidateName(*req.Body.Name); err != nil {
						return nil, errutil.Invalid(err.Error(), "name")
					}
				}
				in := service.UpdateInput{Type: typ, Changes: models.Changes{Name: req.Body.Name}}
				if req.Body.Status != nil {
					status := models.Status(*req.Body.Status)
					in.Changes.Status = &status
				}
				if len(req.Body.Configuration) > 0 && string(req.Body.Configuration) != "null" {
					if in.ACME, in.AzureADCS, err = parseConfiguration(typ, req.Body.Configuration); err != nil {
						return nil, err
					}
				}
				ca, err := h.svc.UpdateByName(ctx, actor, req.Body.ProjectID, req.CAName, in)
				if err != nil {
					return nil, err
				}
				return h.respond(ctx, actor, AuditUpdate, ca)
			},
		})

		route.Register(r, route.Route[deprecatedDeleteReq, certificateAuthority]{
			Method: http.MethodDelete, Path: "/{caName}", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
			Handler: func(ctx context.Context, req *deprecatedDeleteReq) (*certificateAuthority, error) {
				actor, err := h.actorInProject(ctx, req.Body.ProjectID)
				if err != nil {
					return nil, err
				}
				ca, err := h.svc.DeleteByName(ctx, actor, typ, req.Body.ProjectID, req.CAName)
				if err != nil {
					return nil, err
				}
				return h.respond(ctx, actor, AuditDelete, ca)
			},
		})
	}
}

// actorInProject runs the TS active-project check on the project the request names, which refuses a
// project outside the actor's organization.
func (h *Handler) actorInProject(ctx context.Context, projectID string) (*auth.Identity, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := h.activeProject(ctx, actor, &projectID); err != nil {
		return nil, err
	}
	return actor, nil
}
