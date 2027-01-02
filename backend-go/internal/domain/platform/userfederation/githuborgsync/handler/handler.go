// Package handler exposes an org's GitHub organization sync config over HTTP.
// Spec: backend/src/domains/platform/user-federation/ee/router/github-org-sync-config-router.ts.
package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Telemetry records a product analytics event for the request's actor and org.
type Telemetry interface {
	Record(ctx context.Context, event string, properties map[string]any)
}

const (
	eventConfigured = "GitHub Org Sync Configured"
	eventUpdated    = "GitHub Org Sync Updated"
	eventDeleted    = "GitHub Org Sync Deleted"
)

type Handler struct {
	svc       *service.Service
	telemetry Telemetry
}

func New(svc *service.Service, telemetry Telemetry) *Handler {
	return &Handler{svc: svc, telemetry: telemetry}
}

// syncConfig is the wire shape: the config without its access token.
type syncConfig struct {
	ID            uuid.UUID `json:"id"`
	GithubOrgName string    `json:"githubOrgName"`
	IsActive      *bool     `json:"isActive"`
	OrgID         uuid.UUID `json:"orgId"`
	CreatedAt     time.Time `json:"createdAt"`
	UpdatedAt     time.Time `json:"updatedAt"`
}

type configRes struct {
	GithubOrgSyncConfig syncConfig `json:"githubOrgSyncConfig"`
}

func toRes(c *models.Config) *configRes {
	rec := c.Record()
	return &configRes{GithubOrgSyncConfig: syncConfig{
		ID: rec.ID, GithubOrgName: rec.GithubOrgName, IsActive: rec.IsActive, OrgID: rec.OrgID,
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
	}}
}

type (
	createReq struct {
		Body struct {
			GithubOrgName        *string `json:"githubOrgName" validate:"required"`
			GithubOrgAccessToken string  `json:"githubOrgAccessToken"`
			IsActive             bool    `json:"isActive"`
		}
	}
	updateReq struct {
		Body struct {
			GithubOrgName        *string `json:"githubOrgName"`
			GithubOrgAccessToken string  `json:"githubOrgAccessToken"`
			IsActive             *bool   `json:"isActive"`
		}
	}
	// syncAllRes is the shape of a finished sync; the route refuses before producing one.
	syncAllRes struct {
		TotalUsers         int      `json:"totalUsers"`
		Errors             []string `json:"errors"`
		CreatedTeams       []string `json:"createdTeams"`
		UpdatedTeams       []string `json:"updatedTeams"`
		RemovedMemberships int      `json:"removedMemberships"`
		SyncDuration       int64    `json:"syncDuration"`
	}
)

var orgNamePattern = regexp.MustCompile(`^[a-zA-Z0-9\-]+$`)

func validOrgName(name string) error {
	if !orgNamePattern.MatchString(name) {
		return errutil.Invalid("GitHub Org Name can only contain alpha-numeric,hyphen", "githubOrgName")
	}
	return nil
}

func validAccessToken(token string) error {
	if utf8.RuneCountInString(token) > 1000 {
		return errutil.Invalid("String must contain at most 1000 character(s)", "githubOrgAccessToken")
	}
	return nil
}

// Register mounts the routes; the caller supplies the /api/v1/github-org-sync-config prefix.
func (h *Handler) Register(r *route.Router) {
	tags := []string{"GitHub Org Sync"}

	route.Register(r, route.Route[createReq, configRes]{
		Method: http.MethodPost, Path: "/",
		OperationID: "createGithubOrgSyncConfig", Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *createReq) (*configRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			name, token := strings.TrimSpace(*req.Body.GithubOrgName), strings.TrimSpace(req.Body.GithubOrgAccessToken)
			if err := validOrgName(name); err != nil {
				return nil, err
			}
			if err := validAccessToken(token); err != nil {
				return nil, err
			}
			config, err := h.svc.CreateConfig(ctx, actor, service.CreateInput{GithubOrgName: name, AccessToken: token, IsActive: req.Body.IsActive})
			if err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, eventConfigured, map[string]any{"githubOrgName": name, "isActive": req.Body.IsActive})
			return toRes(config), nil
		},
	})

	route.Register(r, route.Route[updateReq, configRes]{
		Method: http.MethodPatch, Path: "/",
		OperationID: "updateGithubOrgSyncConfig", Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *updateReq) (*configRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in := service.UpdateInput{AccessToken: strings.TrimSpace(req.Body.GithubOrgAccessToken), IsActive: req.Body.IsActive}
			if req.Body.GithubOrgName != nil {
				in.GithubOrgName = strings.TrimSpace(*req.Body.GithubOrgName)
				if in.GithubOrgName == "" {
					return nil, errutil.Invalid("GitHub Org Name is required", "githubOrgName")
				}
				if err := validOrgName(in.GithubOrgName); err != nil {
					return nil, err
				}
			}
			if err := validAccessToken(in.AccessToken); err != nil {
				return nil, err
			}
			config, err := h.svc.UpdateConfig(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			properties := map[string]any{"githubOrgName": config.GithubOrgName()}
			if isActive := config.Record().IsActive; isActive != nil {
				properties["isActive"] = *isActive
			}
			h.telemetry.Record(ctx, eventUpdated, properties)
			return toRes(config), nil
		},
	})

	route.Register(r, route.Route[route.Empty, configRes]{
		Method: http.MethodDelete, Path: "/",
		OperationID: "deleteGithubOrgSyncConfig", Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, _ *route.Empty) (*configRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.DeleteConfig(ctx, actor)
			if err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, eventDeleted, map[string]any{"githubOrgName": config.GithubOrgName()})
			return toRes(config), nil
		},
	})

	route.Register(r, route.Route[route.Empty, configRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "getGithubOrgSyncConfig", Tags: tags, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, _ *route.Empty) (*configRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.GetConfig(ctx, actor)
			if err != nil {
				return nil, err
			}
			return toRes(config), nil
		},
	})

	route.Register(r, route.Route[route.Empty, syncAllRes]{
		Method: http.MethodPost, Path: "/sync-all-teams",
		OperationID: "syncAllGithubOrgTeams", Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, _ *route.Empty) (*syncAllRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return nil, h.svc.SyncAllTeams(ctx, actor)
		},
	})
}
