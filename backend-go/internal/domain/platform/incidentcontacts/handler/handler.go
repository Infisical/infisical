// Package handler serves the incident contact routes, mounted at /api/v1/organization.
package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/incidentcontacts/models"
	"github.com/infisical/api/internal/domain/platform/incidentcontacts/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	service *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{service: svc} }

type contact struct {
	ID        uuid.UUID `json:"id"`
	Email     string    `json:"email"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
	OrgID     uuid.UUID `json:"orgId"`
}

func toContact(c *models.Contact) contact {
	rec := c.Record()
	return contact{ID: rec.ID, Email: rec.Email, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, OrgID: rec.OrgID}
}

type listReq struct {
	OrganizationID string `path:"organizationId"`
}

type listRes struct {
	IncidentContactsOrg []contact `json:"incidentContactsOrg"`
}

type createReq struct {
	OrganizationID string `path:"organizationId"`
	Body           struct {
		Email string `json:"email" validate:"required,email,max=255"`
	}
}

type deleteReq struct {
	OrganizationID    string `path:"organizationId"`
	IncidentContactID string `path:"incidentContactId"`
}

type contactRes struct {
	IncidentContactsOrg contact `json:"incidentContactsOrg"`
}

// orgIDOf reads the organization id of the path. An id that is not a uuid names no organization the
// actor's token can be scoped to, so it gets the same refusal as another organization's id.
func orgIDOf(actor *auth.Identity, organizationID string) (uuid.UUID, error) {
	orgID, err := uuid.Parse(organizationID)
	if err != nil {
		return uuid.Nil, errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID)
	}
	return orgID, nil
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[listReq, listRes]{
		Method:      http.MethodGet,
		Path:        "/{organizationId}/incidentContactOrg",
		OperationID: "listOrganizationIncidentContacts",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			orgID, err := orgIDOf(actor, req.OrganizationID)
			if err != nil {
				return nil, err
			}
			contacts, err := h.service.List(ctx, actor, orgID)
			if err != nil {
				return nil, err
			}
			res := &listRes{IncidentContactsOrg: make([]contact, len(contacts))}
			for i, c := range contacts {
				res.IncidentContactsOrg[i] = toContact(c)
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[createReq, contactRes]{
		Method:      http.MethodPost,
		Path:        "/{organizationId}/incidentContactOrg",
		OperationID: "createOrganizationIncidentContact",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *createReq) (*contactRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			orgID, err := orgIDOf(actor, req.OrganizationID)
			if err != nil {
				return nil, err
			}
			created, err := h.service.Create(ctx, actor, orgID, req.Body.Email)
			if err != nil {
				return nil, err
			}
			return &contactRes{IncidentContactsOrg: toContact(created)}, nil
		},
	})

	route.Register(r, route.Route[deleteReq, contactRes]{
		Method:      http.MethodDelete,
		Path:        "/{organizationId}/incidentContactOrg/{incidentContactId}",
		OperationID: "deleteOrganizationIncidentContact",
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *deleteReq) (*contactRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			orgID, err := orgIDOf(actor, req.OrganizationID)
			if err != nil {
				return nil, err
			}
			deleted, err := h.service.Delete(ctx, actor, orgID, req.IncidentContactID)
			if err != nil {
				return nil, err
			}
			return &contactRes{IncidentContactsOrg: toContact(deleted)}, nil
		},
	})
}
