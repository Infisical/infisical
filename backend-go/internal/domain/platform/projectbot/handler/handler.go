package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectbot/models"
	"github.com/infisical/api/internal/domain/platform/projectbot/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct{ service *service.Service }

func New(svc *service.Service) *Handler { return &Handler{service: svc} }

type getRequest struct {
	ProjectID string `path:"projectId"`
}

type patchRequest struct {
	BotID string `path:"botId"`
	Body  activeBody
}

type activeBody struct {
	IsActive bool `json:"isActive"`
	BotKey   *struct {
		Nonce        string `json:"nonce,omitempty"`
		EncryptedKey string `json:"encryptedKey,omitempty"`
	} `json:"botKey,omitempty"`
	issues []errutil.Issue
}

func (b *activeBody) UnmarshalJSON(raw []byte) error {
	type body activeBody
	if err := json.Unmarshal(raw, (*body)(b)); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return err
	}
	if fields == nil {
		b.issues = []errutil.Issue{nullIssue("object")}
		return nil
	}
	switch string(fields["isActive"]) {
	case "null":
		b.issues = append(b.issues, nullIssue("boolean", "isActive"))
	case "":
		b.issues = append(b.issues, errutil.Issue{Code: "invalid_type", Message: "Required", Path: []any{"isActive"}})
	}
	if string(fields["botKey"]) == "null" {
		b.issues = append(b.issues, nullIssue("object", "botKey"))
	} else if len(fields["botKey"]) != 0 {
		var key map[string]json.RawMessage
		if err := json.Unmarshal(fields["botKey"], &key); err != nil {
			return err
		}
		for _, name := range []string{"nonce", "encryptedKey"} {
			if string(key[name]) == "null" {
				b.issues = append(b.issues, nullIssue("string", "botKey", name))
			}
		}
	}
	return nil
}

func nullIssue(expect string, path ...any) errutil.Issue {
	if path == nil {
		path = []any{}
	}
	return errutil.Issue{Code: "invalid_type", Message: "Expected " + expect + ", received null", Path: path}
}

type botResponse struct {
	Bot wireBot `json:"bot"`
}

type wireBot struct {
	ID                       uuid.UUID  `json:"id"`
	Name                     string     `json:"name"`
	IsActive                 bool       `json:"isActive"`
	PublicKey                string     `json:"publicKey"`
	EncryptedProjectKey      *string    `json:"encryptedProjectKey"`
	EncryptedProjectKeyNonce *string    `json:"encryptedProjectKeyNonce"`
	ProjectID                string     `json:"projectId"`
	SenderID                 *uuid.UUID `json:"senderId"`
	CreatedAt                string     `json:"createdAt" format:"date-time"`
	UpdatedAt                string     `json:"updatedAt" format:"date-time"`
}

func (h *Handler) Register(r *route.Router) {
	modes := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	route.Register(r, route.Route[getRequest, botResponse]{
		Method: http.MethodGet, Path: "/{projectId}", OperationID: "getProjectBot",
		Hidden: true, RateLimit: route.ReadLimit, Auth: modes, Handler: h.get,
	})
	route.Register(r, route.Route[patchRequest, botResponse]{
		Method: http.MethodPatch, Path: "/{botId}/active", OperationID: "updateProjectBotActiveState",
		Hidden: true, RateLimit: route.WriteLimit, Auth: modes, Validate: validatePatch, Handler: h.patch,
	})
}

func validatePatch(_ context.Context, req *patchRequest) error {
	if len(req.Body.issues) != 0 {
		return &errutil.ValidationError{Issues: req.Body.issues}
	}
	return nil
}

func (h *Handler) get(ctx context.Context, req *getRequest) (*botResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	bot, err := h.service.FindBotByProjectID(ctx, actor, service.FindBotInput{ProjectID: strings.TrimSpace(req.ProjectID)})
	if err != nil {
		return nil, err
	}
	return response(bot), nil
}

func (h *Handler) patch(ctx context.Context, req *patchRequest) (*botResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	var key models.ProjectKey
	if req.Body.BotKey != nil {
		key = models.ProjectKey{Ciphertext: strings.TrimSpace(req.Body.BotKey.EncryptedKey), Nonce: strings.TrimSpace(req.Body.BotKey.Nonce)}
	}
	bot, err := h.service.SetBotActiveState(ctx, actor, strings.TrimSpace(req.BotID), req.Body.IsActive, key)
	if err != nil {
		return nil, err
	}
	return response(bot), nil
}

func response(bot *models.Bot) *botResponse {
	const isoMillis = "2006-01-02T15:04:05.000Z"
	rec := bot.Record()
	return &botResponse{Bot: wireBot{
		ID: rec.ID, Name: rec.Name, IsActive: rec.Active, PublicKey: rec.PublicKey,
		EncryptedProjectKey: rec.Ciphertext, EncryptedProjectKeyNonce: rec.Nonce, ProjectID: rec.ProjectID, SenderID: rec.SenderID,
		CreatedAt: rec.CreatedAt.UTC().Format(isoMillis), UpdatedAt: rec.UpdatedAt.UTC().Format(isoMillis),
	}}
}
