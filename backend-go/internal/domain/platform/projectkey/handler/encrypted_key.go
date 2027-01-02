package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type encryptedKeyRequest struct {
	ProjectID string `path:"workspaceId"`
}

type keySender struct {
	PublicKey string `json:"publicKey,omitempty"`
}

type encryptedKey struct {
	ID           uuid.UUID  `json:"id"`
	EncryptedKey string     `json:"encryptedKey"`
	Nonce        string     `json:"nonce"`
	ReceiverID   string     `json:"receiverId"`
	SenderID     *uuid.UUID `json:"senderId"`
	ProjectID    string     `json:"projectId"`
	CreatedAt    time.Time  `json:"createdAt"`
	UpdatedAt    time.Time  `json:"updatedAt"`
	Sender       keySender  `json:"sender"`
}

// encryptedKeyResponse writes an empty 200 body when the actor has no key, as Fastify does for
// an undefined handler result.
type encryptedKeyResponse struct{ key *encryptedKey }

func (res *encryptedKeyResponse) Respond(w http.ResponseWriter, _ *http.Request) error {
	if res.key == nil {
		w.WriteHeader(http.StatusOK)
		return nil
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	return json.NewEncoder(w).Encode(res.key)
}

// RegisterDeprecatedV2 mounts the routes relative to /api/v2/workspace.
// Spec: backend/src/server/routes/v2/deprecated-project-router.ts.
func (h *Handler) RegisterDeprecatedV2(r *route.Router) {
	route.Register(r, route.Route[encryptedKeyRequest, encryptedKeyResponse]{
		Method: http.MethodGet, Path: "/{workspaceId}/encrypted-key", Description: "Return encrypted project key",
		RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey, auth.AuthModeOAuth),
		Handler: h.getEncryptedKey,
	})
}

func (h *Handler) getEncryptedKey(ctx context.Context, req *encryptedKeyRequest) (*encryptedKeyResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	projectID := strings.TrimSpace(req.ProjectID)
	key, err := h.service.GetLatest(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	res := &encryptedKeyResponse{}
	var keyID string
	if key != nil {
		k := key.Record()
		keyID = k.ID.String()
		res.key = &encryptedKey{
			ID: k.ID, EncryptedKey: k.EncryptedKey, Nonce: k.Nonce, ReceiverID: k.ReceiverID, SenderID: k.SenderID,
			ProjectID: k.ProjectID, CreatedAt: k.CreatedAt, UpdatedAt: k.UpdatedAt, Sender: keySender{PublicKey: k.SenderPublicKey},
		}
	}
	h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: auditlog.Event{
		Type: auditlog.EventTypeGetProjectKey, Metadata: auditlog.GetProjectKeyEventMetadata{KeyID: keyID},
	}})
	return res, nil
}
