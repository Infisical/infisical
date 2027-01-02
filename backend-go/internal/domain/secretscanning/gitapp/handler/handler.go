// Package handler declares the legacy /api/v1/secret-scanning routes.
// Spec: backend/src/ee/routes/v1/secret-scanning-router.ts.
package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/gitapp/models"
	"github.com/infisical/api/internal/domain/secretscanning/gitapp/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type riskView struct {
	ID                         uuid.UUID `json:"id"`
	Description                *string   `json:"description"`
	StartLine                  *string   `json:"startLine"`
	EndLine                    *string   `json:"endLine"`
	StartColumn                *string   `json:"startColumn"`
	EndColumn                  *string   `json:"endColumn"`
	File                       *string   `json:"file"`
	SymlinkFile                *string   `json:"symlinkFile"`
	Commit                     *string   `json:"commit"`
	Entropy                    *string   `json:"entropy"`
	Author                     *string   `json:"author"`
	Email                      *string   `json:"email"`
	Date                       *string   `json:"date"`
	Message                    *string   `json:"message"`
	Tags                       []string  `json:"tags"`
	RuleID                     *string   `json:"ruleID"`
	Fingerprint                *string   `json:"fingerprint"`
	FingerPrintWithoutCommitID *string   `json:"fingerPrintWithoutCommitId"`
	IsFalsePositive            *bool     `json:"isFalsePositive"`
	IsResolved                 *bool     `json:"isResolved"`
	RiskOwner                  *string   `json:"riskOwner"`
	InstallationID             string    `json:"installationId"`
	RepositoryID               *string   `json:"repositoryId"`
	RepositoryLink             *string   `json:"repositoryLink"`
	RepositoryFullName         *string   `json:"repositoryFullName"`
	PusherName                 *string   `json:"pusherName"`
	PusherEmail                *string   `json:"pusherEmail"`
	Status                     *string   `json:"status"`
	OrgID                      uuid.UUID `json:"orgId"`
	CreatedAt                  time.Time `json:"createdAt"`
	UpdatedAt                  time.Time `json:"updatedAt"`
}

func toRiskView(r *models.Risk) riskView {
	return riskView{
		ID: r.ID, Description: r.Description, StartLine: r.StartLine, EndLine: r.EndLine, StartColumn: r.StartColumn,
		EndColumn: r.EndColumn, File: r.File, SymlinkFile: r.SymlinkFile, Commit: r.Commit, Entropy: r.Entropy, Author: r.Author,
		Email: r.Email, Date: r.Date, Message: r.Message, Tags: r.Tags, RuleID: r.RuleID, Fingerprint: r.Fingerprint,
		FingerPrintWithoutCommitID: r.FingerPrintWithoutCommitID, IsFalsePositive: r.IsFalsePositive, IsResolved: r.IsResolved,
		RiskOwner: r.RiskOwner, InstallationID: r.InstallationID, RepositoryID: r.RepositoryID, RepositoryLink: r.RepositoryLink,
		RepositoryFullName: r.RepositoryFullName, PusherName: r.PusherName, PusherEmail: r.PusherEmail, Status: r.Status,
		OrgID: r.OrgID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

func toRiskViews(risks []models.Risk) []riskView {
	out := make([]riskView, len(risks))
	for i := range risks {
		out[i] = toRiskView(&risks[i])
	}
	return out
}

// orgIDOf turns a malformed organization id into the nil id, which the permission check refuses like any
// organization the actor is not scoped to.
func orgIDOf(raw string) uuid.UUID {
	id, _ := uuid.Parse(strings.TrimSpace(raw))
	return id
}

// repositoryNames splits the comma list; an empty value does not filter.
func repositoryNames(raw *string) []string {
	if raw == nil || *raw == "" {
		return nil
	}
	return strings.Split(*raw, ",")
}

type createSessionReq struct {
	Body struct {
		OrganizationID string `json:"organizationId" validate:"required"`
	}
}

type createSessionRes struct {
	SessionID  string `json:"sessionId"`
	GitAppSlug string `json:"gitAppSlug"`
}

type orgReq struct {
	OrganizationID string `path:"organizationId"`
}

type installationStatusRes struct {
	AppInstallationCompleted bool `json:"appInstallationCompleted"`
}

type exportRisksReq struct {
	OrganizationID  string  `path:"organizationId"`
	RepositoryNames *string `query:"repositoryNames"`
	ResolvedStatus  *string `query:"resolvedStatus" enum:"all,resolved,unresolved" validate:"omitempty,oneof=all resolved unresolved"`
}

type risksRes struct {
	Risks []riskView `json:"risks"`
}

type listRisksReq struct {
	OrganizationID  string  `path:"organizationId"`
	Offset          int     `query:"offset" default:"0" validate:"min=0"`
	Limit           int     `query:"limit" default:"100" validate:"min=1,max=20000"`
	OrderBy         string  `query:"orderBy" default:"createdAt" enum:"createdAt,name" validate:"oneof=createdAt name"`
	OrderDirection  string  `query:"orderDirection" default:"desc" enum:"asc,desc" validate:"oneof=asc desc"`
	RepositoryNames *string `query:"repositoryNames"`
	ResolvedStatus  *string `query:"resolvedStatus" enum:"all,resolved,unresolved" validate:"omitempty,oneof=all resolved unresolved"`
}

type listRisksRes struct {
	Risks      []riskView `json:"risks"`
	TotalCount int        `json:"totalCount"`
	Repos      []string   `json:"repos"`
}

type updateRiskStatusReq struct {
	OrganizationID string `path:"organizationId"`
	RiskID         string `path:"riskId"`
	Body           struct {
		Status models.RiskStatus `json:"status" validate:"required,oneof=RESOLVED_FALSE_POSITIVE RESOLVED_REVOKED RESOLVED_NOT_REVOKED UNRESOLVED" enum:"RESOLVED_FALSE_POSITIVE,RESOLVED_REVOKED,RESOLVED_NOT_REVOKED,UNRESOLVED"`
	}
}

func (h *Handler) Register(r *route.Router) {
	jwtOAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)

	route.Register(r, route.Route[createSessionReq, createSessionRes]{
		Method: http.MethodPost, Path: "/create-installation-session/organization",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *createSessionReq) (*createSessionRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			session, err := h.svc.CreateInstallationSession(ctx, actor, orgIDOf(req.Body.OrganizationID))
			if err != nil {
				return nil, err
			}
			return &createSessionRes{SessionID: session.SessionID, GitAppSlug: session.GitAppSlug}, nil
		},
	})

	route.Register(r, route.Route[orgReq, installationStatusRes]{
		Method: http.MethodGet, Path: "/installation-status/organization/{organizationId}",
		RateLimit: route.ReadLimit, Auth: jwtOAuth,
		Handler: func(ctx context.Context, req *orgReq) (*installationStatusRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			installed, err := h.svc.InstallationStatus(ctx, actor, orgIDOf(req.OrganizationID))
			if err != nil {
				return nil, err
			}
			return &installationStatusRes{AppInstallationCompleted: installed}, nil
		},
	})

	route.Register(r, route.Route[exportRisksReq, risksRes]{
		Method: http.MethodGet, Path: "/organization/{organizationId}/risks/export",
		RateLimit: route.ReadLimit, Auth: jwtOAuth,
		Handler: func(ctx context.Context, req *exportRisksReq) (*risksRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			risks, err := h.svc.ExportRisks(ctx, actor, orgIDOf(req.OrganizationID))
			if err != nil {
				return nil, err
			}
			return &risksRes{Risks: toRiskViews(risks)}, nil
		},
	})

	route.Register(r, route.Route[listRisksReq, listRisksRes]{
		Method: http.MethodGet, Path: "/organization/{organizationId}/risks",
		RateLimit: route.ReadLimit, Auth: jwtOAuth,
		Handler: func(ctx context.Context, req *listRisksReq) (*listRisksRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			filter := models.RiskFilter{Offset: req.Offset, Limit: req.Limit, OrderBy: req.OrderBy, Descending: req.OrderDirection == "desc",
				RepositoryNames: repositoryNames(req.RepositoryNames)}
			if req.ResolvedStatus != nil {
				filter.ResolvedStatus = models.ResolvedStatus(*req.ResolvedStatus)
			}
			page, err := h.svc.ListRisks(ctx, actor, orgIDOf(req.OrganizationID), filter)
			if err != nil {
				return nil, err
			}
			return &listRisksRes{Risks: toRiskViews(page.Risks), TotalCount: page.TotalCount, Repos: page.Repositories}, nil
		},
	})

	route.Register(r, route.Route[updateRiskStatusReq, riskView]{
		Method: http.MethodPost, Path: "/organization/{organizationId}/risks/{riskId}/status",
		RateLimit: route.WriteLimit, Auth: jwtOAuth,
		Handler: func(ctx context.Context, req *updateRiskStatusReq) (*riskView, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			risk, err := h.svc.UpdateRiskStatus(ctx, actor, orgIDOf(req.OrganizationID), strings.TrimSpace(req.RiskID), req.Body.Status)
			if err != nil {
				return nil, err
			}
			view := toRiskView(risk)
			return &view, nil
		},
	})
}
