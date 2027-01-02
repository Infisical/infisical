package handler

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	commitmodels "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type compareReq struct {
	CommitID     string `path:"commitId"`
	FolderID     string `query:"folderId" validate:"required"`
	DeepRollback string `query:"deepRollback" default:"false"`
	ProjectID    string `query:"projectId" validate:"required"`
}

type resourceChange struct {
	ID            uuid.UUID  `json:"id"`
	VersionID     uuid.UUID  `json:"versionId"`
	ChangeType    string     `json:"changeType"`
	CommitID      string     `json:"commitId"`
	CreatedAt     *time.Time `json:"createdAt,omitempty"`
	FromVersion   any        `json:"fromVersion,omitempty"`
	Type          string     `json:"type"`
	SecretKey     *string    `json:"secretKey,omitempty"`
	SecretVersion any        `json:"secretVersion,omitempty"`
	SecretID      *uuid.UUID `json:"secretId,omitempty"`
	FolderName    *string    `json:"folderName,omitempty"`
	FolderVersion any        `json:"folderVersion,omitempty"`
	Versions      any        `json:"versions,omitempty"`
}

type folderDiff struct {
	FolderID   uuid.UUID        `json:"folderId"`
	FolderName string           `json:"folderName"`
	FolderPath string           `json:"folderPath"`
	Changes    []resourceChange `json:"changes"`
}

type compareRes []folderDiff

func (h *Handler) registerCompare(r *route.Router) {
	route.Register(r, route.Route[compareReq, compareRes]{
		Method: http.MethodGet, Path: "/commits/{commitId}/compare", OperationID: "compareFolderCommit",
		Tags: pitTags, RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *compareReq) (*compareRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			commitID, folderID, deep := strings.TrimSpace(req.CommitID), strings.TrimSpace(req.FolderID), truthy(req.DeepRollback)
			cmp, err := h.svc.Compare(ctx, actor, service.CompareInput{
				ProjectID: req.ProjectID, CommitID: commitID, FolderID: folderID, DeepRollback: deep,
			})
			if err != nil {
				return nil, err
			}
			res := make(compareRes, 0, len(cmp.Diffs))
			for _, d := range cmp.Diffs {
				res = append(res, toFolderDiff(d))
			}
			h.audit.Record(ctx, actor, req.ProjectID, audit.EventTypePitCompareFolderStates, map[string]any{
				"targetCommitId": commitID, "folderId": folderID, "deepRollback": deep,
				"diffsCount": strconv.Itoa(len(res)), "environment": cmp.Environment, "folderPath": cmp.FolderPath,
			})
			return &res, nil
		},
	})
}

func toFolderDiff(d service.FolderDiff) folderDiff {
	out := folderDiff{FolderID: d.FolderID, FolderName: d.FolderName, FolderPath: d.FolderPath, Changes: make([]resourceChange, 0, len(d.Changes))}
	for _, ch := range d.Changes {
		out.Changes = append(out.Changes, toResourceChange(ch))
	}
	return out
}

// resourceVersion keeps the type the TS backend reports: text for checkpoint resources, a number for replayed ones.
func resourceVersion(r commitmodels.Resource) any {
	if r.VersionIsText {
		return strconv.Itoa(r.Version)
	}
	return r.Version
}

func toResourceChange(ch service.DiffDetail) resourceChange {
	r := ch.Resource
	out := resourceChange{
		ID: r.ID, VersionID: r.VersionID, ChangeType: string(ch.Type), CommitID: strconv.FormatInt(ch.CommitNumber, 10),
		CreatedAt: ch.CreatedAt, Type: string(r.Kind),
	}
	switch {
	case ch.Type == commitmodels.DiffDelete && ch.From != nil:
		out.FromVersion = ch.From.VersionID.String()
	case ch.Type == commitmodels.DiffUpdate && ch.From != nil:
		out.FromVersion = resourceVersion(*ch.From)
	}
	name, id := r.Name, r.ID
	switch r.Kind {
	case commitmodels.ResourceSecret:
		out.SecretKey, out.SecretVersion, out.SecretID = &name, resourceVersion(r), &id
		if ch.HasVersions {
			versions := make([]secretVersion, 0, len(ch.SecretVersions))
			for _, v := range ch.SecretVersions {
				versions = append(versions, toSecretVersion(v))
			}
			out.Versions = versions
		}
	case commitmodels.ResourceFolder:
		out.FolderName, out.FolderVersion = &name, resourceVersion(r)
		if ch.HasVersions {
			out.Versions = toFolderVersions(ch.FolderVersions)
		}
	}
	return out
}

// truthy reads a query flag like the TS booleanSchema: empty, "0" and "false" are false, anything else true.
func truthy(v string) bool {
	v = strings.TrimSpace(v)
	if v == "" || strings.EqualFold(v, "false") {
		return false
	}
	if n, err := strconv.ParseFloat(v, 64); err == nil && n == 0 {
		return false
	}
	return true
}
