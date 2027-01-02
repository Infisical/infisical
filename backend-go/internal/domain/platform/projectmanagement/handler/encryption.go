package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/requestid"
)

type projectKMSRequest struct {
	ProjectID string `path:"projectId"`
}

type updateProjectKMSRequest struct {
	ProjectID string `path:"projectId"`
	Body      kmsUpdateBody
}

type loadProjectBackupRequest struct {
	ProjectID string `path:"projectId"`
	Body      kmsBackupBody
}

type kmsUpdateBody struct {
	KMS struct {
		Type string  `json:"type" enum:"internal,external"`
		ID   *string `json:"kmsId,omitempty"`
	} `json:"kms"`
	issue kmsIssue
}

type kmsBackupBody struct {
	Backup string `json:"backup"`
	issue  kmsIssue
}

type kmsIssue map[string]any

func badKMSBody(path []string, expected string, value json.RawMessage) kmsIssue {
	received := "undefined"
	if len(value) != 0 {
		switch value[0] {
		case 'n':
			received = "null"
		case '"':
			received = "string"
		case '[':
			received = "array"
		case '{':
			received = "object"
		case 't', 'f':
			received = "boolean"
		default:
			received = "number"
		}
	}
	message := "Expected " + expected + ", received " + received
	if received == "undefined" {
		message = "Required"
	}
	return kmsIssue{"code": "invalid_type", "expected": expected, "received": received, "message": message, "path": path}
}

func (b *kmsUpdateBody) UnmarshalJSON(data []byte) error {
	if len(data) == 0 || data[0] != '{' {
		b.issue = badKMSBody([]string{}, "object", data)
		return nil
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(data, &body); err != nil {
		return err
	}
	kms := body["kms"]
	if len(kms) == 0 || kms[0] != '{' {
		b.issue = badKMSBody([]string{"kms"}, "object", kms)
		return nil
	}
	var choice map[string]json.RawMessage
	if err := json.Unmarshal(kms, &choice); err != nil {
		return err
	}
	switch {
	case json.Unmarshal(choice["type"], &b.KMS.Type) != nil, b.KMS.Type != "internal" && b.KMS.Type != "external":
		b.issue = kmsIssue{"code": "invalid_union_discriminator", "options": []string{"internal", "external"},
			"message": "Invalid discriminator value. Expected 'internal' | 'external'", "path": []string{"kms", "type"}}
	case b.KMS.Type == "external":
		id := choice["kmsId"]
		if len(id) == 0 || id[0] != '"' {
			b.issue = badKMSBody([]string{"kms", "kmsId"}, "string", id)
			return nil
		}
		return json.Unmarshal(id, &b.KMS.ID)
	}
	return nil
}

func (b *kmsBackupBody) UnmarshalJSON(data []byte) error {
	if len(data) == 0 || data[0] != '{' {
		b.issue = badKMSBody([]string{}, "object", data)
		return nil
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(data, &body); err != nil {
		return err
	}
	backup := body["backup"]
	if len(backup) == 0 || backup[0] != '"' {
		b.issue = badKMSBody([]string{"backup"}, "string", backup)
		return nil
	}
	if err := json.Unmarshal(backup, &b.Backup); err != nil {
		return err
	}
	if b.Backup == "" {
		b.issue = kmsIssue{"code": "too_small", "minimum": 1, "type": "string", "inclusive": true, "exact": false,
			"message": "String must contain at least 1 character(s)", "path": []string{"backup"}}
	}
	return nil
}

type projectKMSResponse struct {
	SecretManagerKMSKey struct {
		ID         string `json:"id"`
		Name       string `json:"name"`
		IsExternal bool   `json:"isExternal"`
	} `json:"secretManagerKmsKey"`
	issue kmsIssue
}

func (res *projectKMSResponse) Respond(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if res.issue != nil {
		w.WriteHeader(http.StatusUnprocessableEntity)
		return json.NewEncoder(w).Encode(httpx.ErrorBody{
			ReqID: requestid.FromContext(r.Context()), StatusCode: http.StatusUnprocessableEntity,
			Error: "ValidationFailure", Message: []kmsIssue{res.issue},
		})
	}
	return json.NewEncoder(w).Encode(res)
}

func kmsResponse(key service.ProjectKMSKey) *projectKMSResponse {
	out := &projectKMSResponse{}
	out.SecretManagerKMSKey.ID = key.ID
	out.SecretManagerKMSKey.Name = key.Name
	out.SecretManagerKMSKey.IsExternal = key.IsExternal
	return out
}

type projectBackupResponse struct {
	SecretManager string `json:"secretManager"`
}

func (h *Handler) RegisterEncryption(r *route.Router) {
	const kms = "/{projectId}/kms"
	jwt := route.Auth(auth.AuthModeJWT)
	route.Register(r, route.Route[projectKMSRequest, projectKMSResponse]{
		Method: http.MethodGet, Path: kms, OperationID: "getProjectKmsKey",
		RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), Handler: h.getKMSKey,
	})
	route.Register(r, route.Route[updateProjectKMSRequest, projectKMSResponse]{
		Method: http.MethodPatch, Path: kms, OperationID: "updateProjectKmsKey",
		RateLimit: route.WriteLimit, Auth: jwt, Handler: h.updateKMSKey,
	})
	route.Register(r, route.Route[projectKMSRequest, projectBackupResponse]{
		Method: http.MethodGet, Path: kms + "/backup", OperationID: "getProjectKmsBackup",
		RateLimit: route.ReadLimit, Auth: jwt, Handler: h.getKMSBackup,
	})
	route.Register(r, route.Route[loadProjectBackupRequest, projectKMSResponse]{
		Method: http.MethodPost, Path: kms + "/backup", OperationID: "loadProjectKmsBackup",
		RateLimit: route.WriteLimit, Auth: jwt, Handler: h.loadKMSBackup,
	})
}

func (h *Handler) getKMSKey(ctx context.Context, req *projectKMSRequest) (*projectKMSResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	key, err := h.svc.GetKMSKey(ctx, actor, strings.TrimSpace(req.ProjectID))
	if err != nil {
		return nil, err
	}
	return kmsResponse(key), nil
}

func (h *Handler) updateKMSKey(ctx context.Context, req *updateProjectKMSRequest) (*projectKMSResponse, error) {
	if req.Body.issue != nil {
		return &projectKMSResponse{issue: req.Body.issue}, nil
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	id := strings.TrimSpace(req.ProjectID)
	key, err := h.svc.UpdateKMSKey(ctx, actor, id, req.Body.KMS.ID)
	if err != nil {
		return nil, err
	}
	h.record(ctx, actor, id, auditlog.EventTypeUpdateProjectKms, auditlog.UpdateProjectKmsEventMetadata{
		SecretManagerKmsKey: auditlog.UpdateProjectKmsEventMetadataSecretManagerKmsKey{ID: key.ID, Name: key.Name},
	})
	return kmsResponse(key), nil
}

func (h *Handler) getKMSBackup(ctx context.Context, req *projectKMSRequest) (*projectBackupResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	id := strings.TrimSpace(req.ProjectID)
	backup, err := h.svc.GetKMSBackup(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	h.record(ctx, actor, id, auditlog.EventTypeGetProjectKmsBackup, struct{}{})
	return &projectBackupResponse{SecretManager: backup}, nil
}

func (h *Handler) loadKMSBackup(ctx context.Context, req *loadProjectBackupRequest) (*projectKMSResponse, error) {
	if req.Body.issue != nil {
		return &projectKMSResponse{issue: req.Body.issue}, nil
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	id := strings.TrimSpace(req.ProjectID)
	key, err := h.svc.LoadKMSBackup(ctx, actor, id, req.Body.Backup)
	if err != nil {
		return nil, err
	}
	h.record(ctx, actor, id, auditlog.EventTypeLoadProjectKmsBackup, struct{}{})
	return kmsResponse(key), nil
}
