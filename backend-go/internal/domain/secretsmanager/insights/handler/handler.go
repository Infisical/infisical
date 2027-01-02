// Package handler declares the /api/v1/insights dashboard routes; audit reports are in auditreport.
package handler

import (
	"context"
	"net/http"
	"strconv"
	"strings"

	"github.com/infisical/api/internal/domain/secretsmanager/insights/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// NotImplementedMessage answers the secret read activity routes until they are ported.
const NotImplementedMessage = "Secret read activity insights are not yet supported by this server"

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, audit: auditLog}
}

var (
	userAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	jwtOnly  = route.Auth(auth.AuthModeJWT)
)

func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, typ audit.EventType, metadata any) {
	h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{Type: typ, Metadata: metadata}})
}

// setCacheTTL tells the dashboard how fresh a cached answer is, as TypeScript does when any is left.
func setCacheTTL(ctx context.Context, remaining int64) {
	if w := route.ResponseWriter(ctx); w != nil && remaining > 0 {
		w.Header().Set("X-Cache-TTL", strconv.FormatInt(remaining, 10))
	}
}

type projectReq struct {
	ProjectID string `path:"projectId"`
}

type calendarReq struct {
	ProjectID string `path:"projectId"`
	Month     int    `query:"month" validate:"required,min=1,max=12"`
	Year      int    `query:"year" validate:"required,min=2000,max=2100"`
}

type authMethodsReq struct {
	ProjectID string `path:"projectId"`
	Days      int    `query:"days" default:"30" validate:"min=1,max=90"`
}

type summaryReq struct {
	ProjectID   string `path:"projectId"`
	StaleOffset int    `query:"staleSecretsOffset" default:"0" validate:"min=0,max=10000"`
	StaleLimit  int    `query:"staleSecretsLimit" default:"50" validate:"min=1,max=100"`
}

type projectsReq struct {
	Offset int `query:"offset" default:"0" validate:"min=0,max=10000"`
	Limit  int `query:"limit" default:"20" validate:"min=1,max=100"`
}

type searchReq struct {
	Body struct {
		SecretValue string `json:"secretValue" validate:"required,min=1"`
	}
}

type usageRes struct {
	UsageInsights service.UsageInsights `json:"usageInsights"`
}

type projectsRes struct {
	ProjectWarnings service.ProjectWarningsPage `json:"projectWarnings"`
}

type staticUsageRes struct {
	StaticSecretUsage service.StaticSecretsUsage `json:"staticSecretUsage"`
}

type searchRes struct {
	Secrets []service.OrgSecretLocation `json:"secrets"`
}

func (h *Handler) Register(r *route.Router) {
	h.registerOrg(r)
	h.registerProject(r)
	registerReadActivity(r)
}

func (h *Handler) registerOrg(r *route.Router) {
	route.Register(r, route.Route[route.Empty, usageRes]{
		Method: http.MethodGet, Path: "/secrets/summary", OperationID: "getSecretsSummary",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, _ *route.Empty) (*usageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			usage, err := h.svc.UsageInsights(ctx, actor)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, "", audit.EventTypeViewInsightsSecretsManagementUsage, audit.ViewSecretManagementInsightsUsageEventMetadata{
				ActiveLeases: usage.ActiveLeases, Users: usage.Users, Identities: usage.Identities})
			return &usageRes{UsageInsights: *usage}, nil
		},
	})

	route.Register(r, route.Route[projectsReq, projectsRes]{
		Method: http.MethodGet, Path: "/secrets/projects", OperationID: "getSecretsProjects",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *projectsReq) (*projectsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			page, err := h.svc.ProjectWarnings(ctx, actor, req.Offset, req.Limit)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, "", audit.EventTypeViewInsightsSecretsManagementProjectWarnings,
				audit.ViewSecretManagementInsightsProjectWarningsEventMetadata{TotalProjects: page.TotalProjects,
					ProjectsWithIssues: page.ProjectsWithIssues, Offset: req.Offset, Limit: req.Limit})
			return &projectsRes{ProjectWarnings: *page}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: http.MethodGet, Path: "/secrets/access-volume", OperationID: "getSecretsAccessVolume",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, _ *route.Empty) (*route.Empty, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return nil, h.svc.OrgAccessVolume(ctx, actor)
		},
	})

	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: http.MethodGet, Path: "/secrets/usage/auth-methods", OperationID: "getSecretsUsageAuthMethods",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, _ *route.Empty) (*route.Empty, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return nil, h.svc.OrgAuthMethodDistribution(ctx, actor)
		},
	})

	route.Register(r, route.Route[route.Empty, staticUsageRes]{
		Method: http.MethodGet, Path: "/secrets/usage/static-secrets", OperationID: "getStaticSecretsUsage",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, _ *route.Empty) (*staticUsageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			usage, err := h.svc.StaticSecretsUsage(ctx, actor)
			if err != nil {
				return nil, err
			}
			return &staticUsageRes{StaticSecretUsage: *usage}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, service.OrgDuplication]{
		Method: http.MethodGet, Path: "/secrets/secrets-duplication", OperationID: "getOrgInsightsSecretsDuplication",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, _ *route.Empty) (*service.OrgDuplication, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			result, remaining, err := h.svc.OrgSecretsDuplication(ctx, actor)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, "", audit.EventTypeViewInsightsOrgSecretsDuplication,
				audit.ViewInsightsOrgSecretsDuplicationEventMetadata{GroupCount: len(result.Groups)})
			setCacheTTL(ctx, remaining)
			return result, nil
		},
	})

	route.Register(r, route.Route[searchReq, searchRes]{
		Method: http.MethodPost, Path: "/secrets/search-by-value", OperationID: "searchOrgInsightsSecretsByValue",
		RateLimit: route.ReadLimit, Auth: jwtOnly,
		Handler: func(ctx context.Context, req *searchReq) (*searchRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			secrets, err := h.svc.SearchByValue(ctx, actor, req.Body.SecretValue)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, "", audit.EventTypeSearchSecretsByValue, audit.SearchSecretsByValueEventMetadata{MatchCount: len(secrets)})
			return &searchRes{Secrets: secrets}, nil
		},
	})
}

func (h *Handler) registerProject(r *route.Router) {
	route.Register(r, route.Route[calendarReq, service.Calendar]{
		Method: http.MethodGet, Path: "/{projectId}/secrets/calendar", OperationID: "getInsightsCalendar",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *calendarReq) (*service.Calendar, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID := strings.TrimSpace(req.ProjectID)
			out, err := h.svc.Calendar(ctx, actor, projectID, req.Month, req.Year)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, projectID, audit.EventTypeViewInsightsSecretsManagementCalendar,
				audit.ViewSecretManagementInsightsCalendarEventMetadata{ProjectID: projectID, Month: req.Month, Year: req.Year})
			return out, nil
		},
	})

	route.Register(r, route.Route[projectReq, service.AccessVolume]{
		Method: http.MethodGet, Path: "/{projectId}/secrets/access-volume", OperationID: "getInsightsAccessVolume",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *projectReq) (*service.AccessVolume, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID := strings.TrimSpace(req.ProjectID)
			out, err := h.svc.AccessVolume(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, projectID, audit.EventTypeViewInsightsSecretsManagementAccessVolume,
				audit.ViewSecretManagementInsightsAccessVolumeEventMetadata{ProjectID: projectID})
			return out, nil
		},
	})

	route.Register(r, route.Route[authMethodsReq, service.AuthMethods]{
		Method: http.MethodGet, Path: "/{projectId}/usage/auth-methods", OperationID: "getInsightsAuthMethodDistribution",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *authMethodsReq) (*service.AuthMethods, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID := strings.TrimSpace(req.ProjectID)
			out, err := h.svc.AuthMethodDistribution(ctx, actor, projectID, req.Days)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, projectID, audit.EventTypeViewInsightsAuthMethods,
				audit.ViewInsightsAuthMethodsEventMetadata{ProjectID: projectID, Days: req.Days})
			return out, nil
		},
	})

	route.Register(r, route.Route[projectReq, service.ProjectDuplication]{
		Method: http.MethodGet, Path: "/{projectId}/secrets/secrets-duplication", OperationID: "getInsightsSecretsDuplication",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *projectReq) (*service.ProjectDuplication, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID := strings.TrimSpace(req.ProjectID)
			out, remaining, err := h.svc.SecretsDuplication(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, projectID, audit.EventTypeViewInsightsSecretsDuplication,
				audit.ViewInsightsSecretsDuplicationEventMetadata{ProjectID: projectID})
			setCacheTTL(ctx, remaining)
			return out, nil
		},
	})

	route.Register(r, route.Route[summaryReq, service.Summary]{
		Method: http.MethodGet, Path: "/{projectId}/secrets/summary", OperationID: "getInsightsSummary",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *summaryReq) (*service.Summary, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID := strings.TrimSpace(req.ProjectID)
			out, err := h.svc.Summary(ctx, actor, projectID, req.StaleOffset, req.StaleLimit)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, projectID, audit.EventTypeViewInsightsSecretsManagementSummary,
				audit.ViewSecretManagementInsightsSummaryEventMetadata{ProjectID: projectID})
			return out, nil
		},
	})

	route.Register(r, route.Route[projectReq, service.Counts]{
		Method: http.MethodGet, Path: "/{projectId}/secrets/counts", OperationID: "getInsightsCounts",
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *projectReq) (*service.Counts, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID := strings.TrimSpace(req.ProjectID)
			out, err := h.svc.Counts(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, projectID, audit.EventTypeViewInsightsSecretsManagementCounts,
				audit.ViewSecretManagementInsightsCountsEventMetadata{ProjectID: projectID})
			return out, nil
		},
	})
}

// TODO(port): secrets-dashboard - these routes read secretReadActivityService, which is not ported;
// they are declared with their TS method, path, operationId, auth and rate limit, and refuse with 501.
func registerReadActivity(r *route.Router) {
	for _, p := range []struct{ path, operationID string }{
		{"/{projectId}/secrets/unused-access", "getInsightsUnusedAccess"},
		{"/{projectId}/secrets/unused-access/{actorType}/{actorId}", "getInsightsUnusedAccessActor"},
		{"/{projectId}/secrets/read-activity/{secretName}", "getInsightsSecretReadActivity"},
	} {
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: http.MethodGet, Path: p.path, OperationID: p.operationID, RateLimit: route.ReadLimit, Auth: userAuth,
			Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
				return nil, errutil.NotImplemented(NotImplementedMessage)
			},
		})
	}
}
