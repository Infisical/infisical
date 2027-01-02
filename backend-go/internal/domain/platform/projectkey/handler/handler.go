package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/domain/platform/projectkey/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/requestid"
)

type Audit interface {
	Record(context.Context, *auth.Identity, *auditlog.RecordInput)
}

type Handler struct {
	service *service.Service
	audit   Audit
}

func New(svc *service.Service, audit Audit) *Handler { return &Handler{service: svc, audit: audit} }

type uploadRequest struct {
	ProjectID string `path:"workspaceId"`
	Body      uploadBody
}

type uploadBody struct {
	Key struct {
		EncryptedKey string `json:"encryptedKey"`
		Nonce        string `json:"nonce"`
		UserID       string `json:"userId"`
	} `json:"key"`
	issues []validationIssue
}

func (b *uploadBody) UnmarshalJSON(raw []byte) error {
	var values any
	if err := json.Unmarshal(raw, &values); err != nil {
		return err
	}
	b.issues = nil
	body, ok := values.(map[string]any)
	if !ok {
		b.issues = append(b.issues, typeIssue("object", values, true))
		return nil
	}
	key, present := body["key"]
	fields, ok := key.(map[string]any)
	if !ok {
		b.issues = append(b.issues, typeIssue("object", key, present, "key"))
		return nil
	}
	for _, field := range []struct {
		name string
		dest *string
	}{
		{"encryptedKey", &b.Key.EncryptedKey},
		{"nonce", &b.Key.Nonce},
		{"userId", &b.Key.UserID},
	} {
		value, present := fields[field.name]
		str, ok := value.(string)
		if !ok {
			b.issues = append(b.issues, typeIssue("string", value, present, "key", field.name))
			continue
		}
		*field.dest = strings.TrimSpace(str)
	}
	return nil
}

type validationIssue struct {
	Code     string   `json:"code"`
	Expected string   `json:"expected"`
	Received string   `json:"received"`
	Path     []string `json:"path"`
	Message  string   `json:"message"`
}

func typeIssue(expected string, value any, present bool, path ...string) validationIssue {
	if path == nil {
		path = []string{}
	}
	msg := "Required"
	received := "undefined"
	if present {
		switch value.(type) {
		case nil:
			received = "null"
		case bool:
			received = "boolean"
		case float64:
			received = "number"
		case []any:
			received = "array"
		case map[string]any:
			received = "object"
		default:
			received = "string"
		}
		msg = "Expected " + expected + ", received " + received
	}
	return validationIssue{Code: "invalid_type", Expected: expected, Received: received, Message: msg, Path: path}
}

type uploadResponse struct {
	Message string `json:"message"`
	issues  []validationIssue
}

func (res *uploadResponse) Respond(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if len(res.issues) != 0 {
		w.WriteHeader(http.StatusUnprocessableEntity)
		return json.NewEncoder(w).Encode(httpx.ErrorBody{
			ReqID: requestid.FromContext(r.Context()), StatusCode: http.StatusUnprocessableEntity,
			Error: "ValidationFailure", Message: res.issues,
		})
	}
	return json.NewEncoder(w).Encode(res)
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[uploadRequest, uploadResponse]{
		Method: http.MethodPost, Path: "/{workspaceId}/key", OperationID: "uploadProjectKey",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT), Handler: h.upload,
	})
}

func (h *Handler) upload(ctx context.Context, req *uploadRequest) (*uploadResponse, error) {
	if len(req.Body.issues) != 0 {
		return &uploadResponse{issues: req.Body.issues}, nil
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	projectID := strings.TrimSpace(req.ProjectID)
	if routeCtx := chi.RouteContext(ctx); routeCtx != nil {
		routeCtx.URLParams.Add("projectId", projectID)
	}
	if err := h.service.Upload(ctx, actor, service.UploadInput{
		ProjectID: projectID, ReceiverID: req.Body.Key.UserID,
		EncryptedKey: req.Body.Key.EncryptedKey, Nonce: req.Body.Key.Nonce,
	}); err != nil {
		return nil, err
	}
	return &uploadResponse{Message: "Successfully uploaded key to workspace"}, nil
}
