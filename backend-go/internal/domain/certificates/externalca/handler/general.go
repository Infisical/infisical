package handler

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// InternalCA is an internal CA already rendered in its API shape.
type InternalCA struct {
	ID   uuid.UUID
	JSON json.RawMessage
}

// InternalCAs lists the project's internal CAs readable by the actor, for the combined listing.
type InternalCAs interface {
	ListInternal(ctx context.Context, actor *auth.Identity, projectID string) ([]InternalCA, error)
}

type generalListReq struct {
	ProjectID    *string `query:"projectId"`
	EditableOnly *string `query:"editableOnly" validate:"omitempty,oneof=true false" doc:"When true, return only certificate authorities the caller has Admin or Operator on."`
}

type generalListRes struct {
	CertificateAuthorities []json.RawMessage `json:"certificateAuthorities"`
}

// RegisterGeneral mounts GET /api/v1/cert-manager/ca/, the listing of every CA type of the project.
func (h *Handler) RegisterGeneral(internal InternalCAs) func(r *route.Router) {
	return func(r *route.Router) {
		route.Register(r, route.Route[generalListReq, generalListRes]{
			Method: http.MethodGet, Path: "/", OperationID: "listCertificateAuthoritiesV1General",
			Tags: []string{"PKI Certificate Authorities"}, RateLimit: route.ReadLimit,
			Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
			Handler: func(ctx context.Context, req *generalListReq) (*generalListRes, error) {
				actor, err := auth.IdentityFromContext(ctx)
				if err != nil {
					return nil, err
				}
				projectID, err := h.activeProject(ctx, actor, req.ProjectID)
				if err != nil {
					return nil, err
				}
				internalCAs, err := internal.ListInternal(ctx, actor, projectID)
				if err != nil {
					return nil, err
				}
				type listed struct {
					id   uuid.UUID
					body json.RawMessage
				}
				all := make([]listed, 0, len(internalCAs))
				for _, ca := range internalCAs {
					all = append(all, listed{ca.ID, ca.JSON})
				}
				for _, typ := range models.GeneralListingOrder {
					cas, err := h.svc.List(ctx, actor, projectID, typ)
					if err != nil {
						return nil, err
					}
					for _, ca := range cas {
						body, err := json.Marshal(toCertificateAuthority(ca))
						if err != nil {
							return nil, errutil.InternalServer("Failed to list certificate authorities").WithErrf("externalca.RegisterGeneral: %w", err)
						}
						all = append(all, listed{ca.ID(), body})
					}
				}

				out := generalListRes{CertificateAuthorities: make([]json.RawMessage, 0, len(all))}
				ids := make([]string, 0, len(all))
				for _, ca := range all {
					if req.EditableOnly != nil && *req.EditableOnly == "true" {
						editable, err := h.svc.Editable(ctx, actor, projectID, ca.id)
						if err != nil {
							return nil, err
						}
						if !editable {
							continue
						}
					}
					out.CertificateAuthorities = append(out.CertificateAuthorities, ca.body)
					ids = append(ids, ca.id.String())
				}
				if err := h.audit.Record(ctx, actor, &AuditEvent{Type: AuditList, ProjectID: projectID, CAIDs: ids}); err != nil {
					return nil, err
				}
				return &out, nil
			},
		})
	}
}

type templatesReq struct {
	CAID uuid.UUID `path:"caId"`
}

type template struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

type templatesRes struct {
	Templates []template `json:"templates"`
}

// registerTemplates mounts GET /<type>/{caId}/templates for the AD CS types. AD CS (over a gateway) answers 501
// after the CA lookup and read check.
func (h *Handler) registerTemplates(r *route.Router, typ models.Type, operationID string) {
	route.Register(r, route.Route[templatesReq, templatesRes]{
		Method: http.MethodGet, Path: "/{caId}/templates", OperationID: operationID,
		Tags: []string{"PKI Certificate Authorities"}, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *templatesReq) (*templatesRes, error) {
			actor, err := h.actorWithProject(ctx)
			if err != nil {
				return nil, err
			}
			ca, templates, err := h.svc.Templates(ctx, actor, typ, req.CAID)
			if err != nil {
				return nil, err
			}
			out := templatesRes{Templates: make([]template, 0, len(templates))}
			for _, t := range templates {
				out.Templates = append(out.Templates, template{ID: t.ID, Name: t.Name, Description: t.Description})
			}
			if err := h.audit.Record(ctx, actor, &AuditEvent{Type: AuditAzureADCSTemplates, ProjectID: ca.ProjectID(), CAID: req.CAID, Amount: len(templates)}); err != nil {
				return nil, err
			}
			return &out, nil
		},
	})
}
