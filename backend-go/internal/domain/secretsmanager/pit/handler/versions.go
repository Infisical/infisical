package handler

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

var versionTags = []string{"Secret Versions"}

const maxVersionsLimit = 1000

type listVersionsReq struct {
	SecretID string  `path:"secretId"`
	Offset   *string `query:"offset"`
	Limit    *string `query:"limit"`
}

type versionActor struct {
	ActorID      *string `json:"actorId"`
	ActorType    *string `json:"actorType"`
	Name         *string `json:"name"`
	MembershipID *string `json:"membershipId"`
	GroupID      *string `json:"groupId"`
}

type listedVersion struct {
	ID                       string        `json:"id"`
	LegacyID                 string        `json:"_id"`
	Workspace                string        `json:"workspace"`
	Environment              string        `json:"environment"`
	Version                  int           `json:"version"`
	Type                     string        `json:"type"`
	SecretKey                string        `json:"secretKey"`
	SecretValue              string        `json:"secretValue"`
	SecretComment            string        `json:"secretComment"`
	SecretReminderNote       *string       `json:"secretReminderNote"`
	SecretReminderRepeatDays *int          `json:"secretReminderRepeatDays"`
	SkipMultilineEncoding    *bool         `json:"skipMultilineEncoding"`
	CreatedAt                time.Time     `json:"createdAt"`
	UpdatedAt                time.Time     `json:"updatedAt"`
	Actor                    *versionActor `json:"actor,omitempty"`
	SecretValueHidden        bool          `json:"secretValueHidden"`
}

type listVersionsRes struct {
	SecretVersions []listedVersion `json:"secretVersions"`
}

type redactReq struct {
	VersionID string `path:"versionId"`
}

type versionRecord struct {
	ID                       uuid.UUID       `json:"id"`
	Version                  int             `json:"version"`
	Type                     string          `json:"type"`
	Key                      string          `json:"key"`
	ReminderNote             *string         `json:"reminderNote"`
	ReminderRepeatDays       *int            `json:"reminderRepeatDays"`
	SkipMultilineEncoding    *bool           `json:"skipMultilineEncoding"`
	Metadata                 json.RawMessage `json:"metadata"`
	SecretID                 uuid.UUID       `json:"secretId"`
	FolderID                 uuid.UUID       `json:"folderId"`
	UserID                   *uuid.UUID      `json:"userId"`
	CreatedAt                time.Time       `json:"createdAt"`
	UpdatedAt                time.Time       `json:"updatedAt"`
	UserActorID              *uuid.UUID      `json:"userActorId"`
	IdentityActorID          *uuid.UUID      `json:"identityActorId"`
	ActorType                *string         `json:"actorType"`
	ParentVersionID          *uuid.UUID      `json:"parentVersionId"`
	IsRedacted               bool            `json:"isRedacted"`
	RedactedAt               *time.Time      `json:"redactedAt"`
	RedactedByUserID         *uuid.UUID      `json:"redactedByUserId"`
	SecretValueBlindIndex    *string         `json:"secretValueBlindIndex"`
	SecretValueOrgBlindIndex *string         `json:"secretValueOrgBlindIndex"`
}

type redactRes struct {
	SecretVersion versionRecord `json:"secretVersion"`
}

// RegisterSecretVersionsV1 mounts the route; the caller supplies the
// /api/v1/secret/{secretId}/secret-versions prefix.
func (h *Handler) RegisterSecretVersionsV1(r *route.Router) {
	route.Register(r, route.Route[listVersionsReq, listVersionsRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listSecretVersionsById",
		Tags: versionTags, RateLimit: route.ReadLimit, Auth: userAuth,
		Validate: func(_ context.Context, req *listVersionsReq) error {
			var issues []errutil.Issue
			if _, ok := coerceNumber(req.Offset); !ok {
				issues = append(issues, errutil.InvalidType("number", "nan", "offset"))
			}
			if limit, ok := coerceNumber(req.Limit); !ok {
				issues = append(issues, errutil.InvalidType("number", "nan", "limit"))
			} else if limit > maxVersionsLimit {
				issues = append(issues, errutil.TooBig(errutil.SizeNumber, maxVersionsLimit, "", "limit"))
			}
			if len(issues) > 0 {
				return errutil.Issues(issues...)
			}
			return nil
		},
		Handler: func(ctx context.Context, req *listVersionsReq) (*listVersionsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			offset, _ := coerceNumber(req.Offset)
			limit, _ := coerceNumber(req.Limit)
			versions, err := h.svc.ListSecretVersions(ctx, actor, service.ListVersionsInput{
				SecretID: req.SecretID, Limit: int(limit), Offset: int(offset),
			})
			if err != nil {
				return nil, err
			}
			res := listVersionsRes{SecretVersions: make([]listedVersion, 0, len(versions))}
			for _, v := range versions {
				res.SecretVersions = append(res.SecretVersions, toListedVersion(v))
			}
			return &res, nil
		},
	})
}

// coerceNumber reads a query value the way z.coerce.number() does: Number(value), refusing NaN.
func coerceNumber(raw *string) (float64, bool) {
	if raw == nil {
		return 0, false
	}
	v := strings.TrimSpace(*raw)
	if v == "" {
		return 0, true
	}
	n, err := strconv.ParseFloat(v, 64)
	if err != nil || math.IsNaN(n) {
		return 0, false
	}
	return n, true
}

func uuidString(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}

func toListedVersion(v service.ListedVersionView) listedVersion {
	out := listedVersion{
		ID: v.ID.String(), LegacyID: v.ID.String(), Workspace: v.ProjectID, Environment: v.Environment,
		Version: v.Version, Type: v.Type, SecretKey: v.Key, SecretValue: v.Value, SecretComment: v.Comment,
		SecretReminderNote: v.ReminderNote, SecretReminderRepeatDays: v.ReminderRepeatDays,
		SkipMultilineEncoding: v.SkipMultilineEncoding, CreatedAt: v.CreatedAt, UpdatedAt: v.UpdatedAt,
		SecretValueHidden: v.ValueHidden,
	}
	if v.ActorType != nil && *v.ActorType != "" {
		actorID := v.UserActorID
		if actorID == nil {
			actorID = v.IdentityActorID
		}
		name := v.IdentityActorName
		if name == nil || *name == "" {
			name = v.UserActorName
		}
		out.Actor = &versionActor{ActorID: uuidString(actorID), ActorType: v.ActorType, Name: name,
			MembershipID: uuidString(v.MembershipID), GroupID: uuidString(v.GroupID)}
	}
	return out
}

// RegisterSecretVersionsV2 mounts the route; the caller supplies the /api/v2/secret-versions prefix.
func (h *Handler) RegisterSecretVersionsV2(r *route.Router) {
	route.Register(r, route.Route[redactReq, redactRes]{
		Method: http.MethodDelete, Path: "/{versionId}/redact-value", OperationID: "redactSecretVersionValue",
		Tags: versionTags, RateLimit: route.WriteLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *redactReq) (*redactRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			redacted, err := h.svc.RedactSecretVersion(ctx, actor, req.VersionID)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, redacted.ProjectID, audit.EventTypeRedactSecretVersionValue, map[string]any{
				"environment": redacted.Environment, "secretPath": redacted.SecretPath, "secretId": redacted.SecretID.String(),
				"secretKey": redacted.SecretKey, "secretVersionId": redacted.Version.ID.String(), "secretVersion": redacted.Version.Version,
			})
			return &redactRes{SecretVersion: toVersionRecord(redacted.Version)}, nil
		},
	})
}

func toVersionRecord(v models.VersionRecord) versionRecord {
	metadata := json.RawMessage("null")
	if len(v.Metadata) > 0 {
		metadata = json.RawMessage(v.Metadata)
	}
	return versionRecord{
		ID: v.ID, Version: v.Version, Type: v.Type, Key: v.Key, ReminderNote: v.ReminderNote,
		ReminderRepeatDays: v.ReminderRepeatDays, SkipMultilineEncoding: v.SkipMultilineEncoding, Metadata: metadata,
		SecretID: v.SecretID, FolderID: v.FolderID, UserID: v.UserID, CreatedAt: v.CreatedAt, UpdatedAt: v.UpdatedAt,
		UserActorID: v.UserActorID, IdentityActorID: v.IdentityActorID, ActorType: v.ActorType,
		ParentVersionID: v.ParentVersionID, IsRedacted: v.IsRedacted, RedactedAt: v.RedactedAt,
		RedactedByUserID: v.RedactedByUserID, SecretValueBlindIndex: v.SecretValueBlindIndex,
		SecretValueOrgBlindIndex: v.SecretValueOrgBlindIndex,
	}
}
