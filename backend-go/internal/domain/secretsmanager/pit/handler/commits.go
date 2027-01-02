package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/fn"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Audit records a project audit log event.
type Audit interface {
	Record(ctx context.Context, actor *auth.Identity, projectID string, event audit.EventType, metadata map[string]any)
}

type Handler struct {
	svc   *service.Service
	audit Audit
}

func New(svc *service.Service, recorder Audit) *Handler { return &Handler{svc: svc, audit: recorder} }

type countReq struct {
	Environment string `query:"environment" validate:"required"`
	Path        string `query:"path" default:"/"`
	ProjectID   string `query:"projectId" validate:"required"`
}

type countRes struct {
	Count    int       `json:"count"`
	FolderID uuid.UUID `json:"folderId"`
}

type folderScopeReq struct {
	Environment string `query:"environment" validate:"required,min=1,max=255"`
	Path        string `query:"path" default:"/" validate:"max=6144"`
	ProjectID   string `query:"projectId" validate:"required,min=1,max=36"`
}

func (q folderScopeReq) ref() service.FolderRef {
	return service.FolderRef{ProjectID: q.ProjectID, Environment: q.Environment, Path: fn.RemoveTrailingSlash(q.Path)}
}

type listReq struct {
	folderScopeReq
	Offset    int    `query:"offset" default:"0" validate:"min=0"`
	Limit     int    `query:"limit" default:"20" validate:"min=1,max=100"`
	Search    string `query:"search" validate:"max=255" doc:"Match commits by message, commit ID prefix, author, or the key or name of any resource they changed."`
	Sort      string `query:"sort" default:"desc" enum:"asc,desc" validate:"oneof=asc desc"`
	ActorID   string `query:"actorId" validate:"omitempty,uuid" doc:"Only return commits made by the user or machine identity with this ID."`
	ActorType string `query:"actorType" validate:"omitempty,oneof=platform kmipClient user service identity scimClient acmeProfile acmeAccount estAccount scepAccount microsoftAutoenrollmentAccount unknownUser gateway relay kmipServer agentVaultProxy email totp webauthn" doc:"Only return commits made by this type of actor."`
}

type summary struct {
	SecretCount  int `json:"secretCount"`
	FolderCount  int `json:"folderCount"`
	AddedCount   int `json:"addedCount"`
	UpdatedCount int `json:"updatedCount"`
	DeletedCount int `json:"deletedCount"`
}

type commit struct {
	ID            uuid.UUID       `json:"id"`
	FolderID      uuid.UUID       `json:"folderId"`
	ActorType     string          `json:"actorType"`
	ActorMetadata json.RawMessage `json:"actorMetadata"`
	Message       *string         `json:"message"`
	CommitID      string          `json:"commitId"`
	CreatedAt     time.Time       `json:"createdAt"`
	EnvID         uuid.UUID       `json:"envId"`
	Summary       summary         `json:"summary"`
}

type listRes struct {
	Commits []commit `json:"commits"`
	Total   int      `json:"total"`
	HasMore bool     `json:"hasMore"`
}

type author struct {
	ActorID   *string `json:"actorId"`
	ActorType string  `json:"actorType"`
	Name      *string `json:"name"`
}

type authorsRes struct {
	Authors []author `json:"authors"`
}

func toCommit(c models.Commit) commit {
	s := models.Summarize(c.ChangeCounts)
	return commit{
		ID: c.ID, FolderID: c.FolderID, ActorType: c.ActorType, ActorMetadata: c.ActorMetadata, Message: c.Message,
		CommitID: strconv.FormatInt(c.CommitID, 10), CreatedAt: c.CreatedAt, EnvID: c.EnvID,
		Summary: summary{SecretCount: s.SecretCount, FolderCount: s.FolderCount, AddedCount: s.AddedCount, UpdatedCount: s.UpdatedCount, DeletedCount: s.DeletedCount},
	}
}

// filteredActorName labels an author filter from the page, whose commits all belong to that author.
func filteredActorName(commits []models.Commit) string {
	if len(commits) == 0 {
		return ""
	}
	var meta struct{ Name, Email string }
	if json.Unmarshal(commits[0].ActorMetadata, &meta) != nil {
		return ""
	}
	if meta.Email != "" {
		return meta.Email
	}
	return meta.Name
}

func (h *Handler) registerCommitHistory(r *route.Router) {
	route.Register(r, route.Route[countReq, countRes]{
		Method: http.MethodGet, Path: "/commits/count", OperationID: "getFolderCommitsCount", Tags: pitTags,
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *countReq) (*countRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			path := fn.RemoveTrailingSlash(req.Path)
			res, err := h.svc.Count(ctx, actor, service.FolderRef{ProjectID: req.ProjectID, Environment: req.Environment, Path: path})
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, req.ProjectID, audit.EventTypeGetProjectPitCommitCount, map[string]any{
				"environment": req.Environment, "path": path, "commitCount": strconv.Itoa(res.Count),
			})
			return &countRes{Count: res.Count, FolderID: res.FolderID}, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/commits", OperationID: "listFolderCommits", Tags: pitTags,
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ref := req.ref()
			page, err := h.svc.List(ctx, actor, ref, models.ListOptions{
				Offset: req.Offset, Limit: req.Limit, Search: req.Search, Sort: models.Sort(req.Sort), ActorID: req.ActorID, ActorType: req.ActorType,
			})
			if err != nil {
				return nil, err
			}
			metadata := map[string]any{
				"environment": ref.Environment, "path": ref.Path, "commitCount": strconv.Itoa(len(page.Commits)),
				"offset": strconv.Itoa(req.Offset), "limit": strconv.Itoa(req.Limit), "sort": req.Sort,
			}
			optional := map[string]string{"search": req.Search, "filteredActorId": req.ActorID, "filteredActorType": req.ActorType}
			if req.ActorID != "" {
				optional["filteredActorName"] = filteredActorName(page.Commits)
			}
			for k, v := range optional {
				if v != "" {
					metadata[k] = v
				}
			}
			h.audit.Record(ctx, actor, req.ProjectID, audit.EventTypeGetProjectPitCommits, metadata)
			res := &listRes{Commits: make([]commit, 0, len(page.Commits)), Total: page.Total, HasMore: page.HasMore}
			for _, c := range page.Commits {
				res.Commits = append(res.Commits, toCommit(c))
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[folderScopeReq, authorsRes]{
		Method: http.MethodGet, Path: "/commits/authors", OperationID: "listFolderCommitAuthors", Tags: pitTags,
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *folderScopeReq) (*authorsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ref := req.ref()
			authors, err := h.svc.Authors(ctx, actor, ref)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, req.ProjectID, audit.EventTypeGetProjectPitCommitAuthors, map[string]any{
				"environment": ref.Environment, "path": ref.Path, "authorCount": strconv.Itoa(len(authors)),
			})
			res := &authorsRes{Authors: make([]author, 0, len(authors))}
			for _, a := range authors {
				res.Authors = append(res.Authors, author{ActorID: a.ActorID, ActorType: a.ActorType, Name: a.Name})
			}
			return res, nil
		},
	})
}
