package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	commitmodels "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type commitChangesReq struct {
	CommitID  string `path:"commitId"`
	ProjectID string `query:"projectId" validate:"required"`
}

type metadataEntry struct {
	IsEncrypted bool   `json:"isEncrypted"`
	Key         string `json:"key"`
	Value       string `json:"value"`
}

type secretVersion struct {
	SecretKey             string          `json:"secretKey"`
	SecretComment         string          `json:"secretComment"`
	SkipMultilineEncoding *bool           `json:"skipMultilineEncoding"`
	Tags                  []string        `json:"tags"`
	Metadata              []metadataEntry `json:"metadata"`
	SecretValue           string          `json:"secretValue"`
	IsRedacted            bool            `json:"isRedacted"`
	RedactedAt            *time.Time      `json:"redactedAt"`
	RedactedByUserID      *uuid.UUID      `json:"redactedByUserId"`
}

type folderVersion struct {
	Version     string  `json:"version"`
	Name        string  `json:"name"`
	Description *string `json:"description"`
}

type commitChange struct {
	ID              uuid.UUID       `json:"id"`
	FolderCommitID  uuid.UUID       `json:"folderCommitId"`
	ChangeType      string          `json:"changeType"`
	IsUpdate        bool            `json:"isUpdate"`
	CreatedAt       time.Time       `json:"createdAt"`
	UpdatedAt       time.Time       `json:"updatedAt"`
	ActorMetadata   json.RawMessage `json:"actorMetadata"`
	ActorType       string          `json:"actorType"`
	Message         *string         `json:"message"`
	FolderID        uuid.UUID       `json:"folderId"`
	ResourceType    string          `json:"resourceType"`
	SecretVersionID *uuid.UUID      `json:"secretVersionId,omitempty"`
	SecretKey       *string         `json:"secretKey,omitempty"`
	SecretVersion   *string         `json:"secretVersion,omitempty"`
	SecretID        *uuid.UUID      `json:"secretId,omitempty"`
	FolderVersionID *uuid.UUID      `json:"folderVersionId,omitempty"`
	FolderName      *string         `json:"folderName,omitempty"`
	FolderChangeID  *uuid.UUID      `json:"folderChangeId,omitempty"`
	FolderVersion   *string         `json:"folderVersion,omitempty"`
	Versions        any             `json:"versions"`
}

type commitDetail struct {
	ID            uuid.UUID       `json:"id"`
	CommitID      string          `json:"commitId"`
	ActorMetadata json.RawMessage `json:"actorMetadata"`
	ActorType     string          `json:"actorType"`
	Message       *string         `json:"message"`
	FolderID      uuid.UUID       `json:"folderId"`
	EnvID         uuid.UUID       `json:"envId"`
	CreatedAt     time.Time       `json:"createdAt"`
	UpdatedAt     time.Time       `json:"updatedAt"`
	IsLatest      bool            `json:"isLatest"`
	Changes       []commitChange  `json:"changes"`
}

type commitChangesRes struct {
	Changes commitDetail `json:"changes"`
}

type stateReq struct {
	CommitID  string `path:"commitId"`
	FolderID  string `query:"folderId" validate:"required"`
	ProjectID string `query:"projectId" validate:"required"`
}

type stateResource struct {
	Type          string    `json:"type"`
	ID            uuid.UUID `json:"id"`
	VersionID     uuid.UUID `json:"versionId"`
	SecretKey     *string   `json:"secretKey,omitempty"`
	SecretVersion *int      `json:"secretVersion,omitempty"`
	FolderName    *string   `json:"folderName,omitempty"`
	FolderVersion *int      `json:"folderVersion,omitempty"`
}

type stateRes []stateResource

func (h *Handler) registerCommitReads(r *route.Router) {
	route.Register(r, route.Route[commitChangesReq, commitChangesRes]{
		Method: http.MethodGet, Path: "/commits/{commitId}/changes", OperationID: "getFolderCommitChanges",
		Tags: pitTags, RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *commitChangesReq) (*commitChangesRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			commitID := strings.TrimSpace(req.CommitID)
			detail, err := h.svc.CommitChanges(ctx, actor, req.ProjectID, commitID)
			if err != nil {
				return nil, err
			}
			res := &commitChangesRes{Changes: toCommitDetail(detail)}
			h.audit.Record(ctx, actor, req.ProjectID, audit.EventTypeGetProjectPitCommitChanges, map[string]any{
				"commitId": commitID, "changesCount": strconv.Itoa(len(res.Changes.Changes)),
			})
			return res, nil
		},
	})

	route.Register(r, route.Route[stateReq, stateRes]{
		Method: http.MethodGet, Path: "/commits/{commitId}", OperationID: "getFolderStateAtCommit",
		Tags: pitTags, RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *stateReq) (*stateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			commitID := strings.TrimSpace(req.CommitID)
			resources, err := h.svc.StateAt(ctx, actor, req.ProjectID, commitID)
			if err != nil {
				return nil, err
			}
			res := toState(resources)
			h.audit.Record(ctx, actor, req.ProjectID, audit.EventTypePitGetFolderState, map[string]any{
				"commitId": commitID, "folderId": req.FolderID, "resourceCount": strconv.Itoa(len(res)),
			})
			return &res, nil
		},
	})
}

func toCommitDetail(d *service.CommitDetail) commitDetail {
	out := commitDetail{
		ID: d.Commit.ID, CommitID: strconv.FormatInt(d.Commit.CommitID, 10), ActorMetadata: d.Commit.ActorMetadata,
		ActorType: d.Commit.ActorType, Message: d.Commit.Message, FolderID: d.Commit.FolderID, EnvID: d.Commit.EnvID,
		CreatedAt: d.Commit.CreatedAt, UpdatedAt: d.Commit.UpdatedAt, IsLatest: d.IsLatest, Changes: []commitChange{},
	}
	for _, ch := range d.Changes {
		out.Changes = append(out.Changes, toCommitChange(ch))
	}
	return out
}

func toCommitChange(ch service.ChangeDetail) commitChange {
	out := commitChange{
		ID: ch.ID, FolderCommitID: ch.FolderCommitID, ChangeType: string(ch.ChangeType), IsUpdate: ch.IsUpdate,
		CreatedAt: ch.CommitCreatedAt, UpdatedAt: ch.UpdatedAt, ActorMetadata: ch.ActorMetadata, ActorType: ch.ActorType,
		Message: ch.Message, FolderID: ch.FolderID,
	}
	if ch.Secret != nil {
		version := strconv.Itoa(ch.Secret.Version)
		out.ResourceType, out.SecretVersionID, out.SecretKey, out.SecretVersion, out.SecretID =
			"secret", ch.SecretVersionID, &ch.Secret.Key, &version, &ch.Secret.SecretID
		versions := make([]secretVersion, 0, len(ch.SecretVersions))
		for _, v := range ch.SecretVersions {
			versions = append(versions, toSecretVersion(v))
		}
		out.Versions = versions
		return out
	}
	out.ResourceType, out.FolderVersionID = "folder", ch.FolderVersionID
	if ch.Folder != nil {
		version := strconv.Itoa(ch.Folder.Version)
		out.FolderName, out.FolderChangeID, out.FolderVersion = &ch.Folder.Name, &ch.Folder.FolderID, &version
	}
	out.Versions = toFolderVersions(ch.FolderVersions)
	return out
}

func toFolderVersions(in []models.FolderVersion) []folderVersion {
	versions := make([]folderVersion, 0, len(in))
	for _, v := range in {
		fv := folderVersion{Version: "1", Name: v.Name, Description: v.Description}
		if v.Version != nil && *v.Version != 0 {
			fv.Version = strconv.Itoa(*v.Version)
		}
		versions = append(versions, fv)
	}
	return versions
}

func toSecretVersion(v service.SecretVersionView) secretVersion {
	metadata := make([]metadataEntry, 0, len(v.Metadata))
	for _, m := range v.Metadata {
		metadata = append(metadata, metadataEntry{IsEncrypted: m.IsEncrypted, Key: m.Key, Value: m.Value})
	}
	tags := v.TagSlugs
	if tags == nil {
		tags = []string{}
	}
	return secretVersion{
		SecretKey: v.Key, SecretComment: v.Comment, SkipMultilineEncoding: v.SkipMultilineEncoding, Tags: tags,
		Metadata: metadata, SecretValue: v.Value, IsRedacted: v.IsRedacted, RedactedAt: v.RedactedAt, RedactedByUserID: v.RedactedByUserID,
	}
}

func toState(resources []commitmodels.Resource) stateRes {
	out := make(stateRes, 0, len(resources))
	for _, r := range resources {
		item := stateResource{Type: string(r.Kind), ID: r.ID, VersionID: r.VersionID}
		name, version := r.Name, r.Version
		switch r.Kind {
		case commitmodels.ResourceSecret:
			item.SecretKey, item.SecretVersion = &name, &version
		case commitmodels.ResourceFolder:
			item.FolderName, item.FolderVersion = &name, &version
		}
		out = append(out, item)
	}
	return out
}
