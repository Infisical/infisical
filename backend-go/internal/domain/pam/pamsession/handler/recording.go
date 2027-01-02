package handler

import (
	"context"
	"encoding/base64"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// ActivityExports queues a stored chunk for export to the organization's log streams.
type ActivityExports interface {
	QueueChunkExport(ctx context.Context, orgID, sessionID uuid.UUID, chunkIndex int) error
}

const uploadTokenHeader = "x-gateway-upload-token"

type (
	presignPutReq struct {
		SessionID   string  `path:"sessionId" validate:"uuid" doc:"The ID of the session"`
		UploadToken *string `header:"x-gateway-upload-token"`
		Body        struct {
			ChunkIndex      int   `json:"chunkIndex" validate:"min=0,max=999999" doc:"Sequential chunk index"`
			CiphertextBytes int64 `json:"ciphertextBytes" validate:"required,min=1" doc:"Size of the encrypted chunk in bytes"`
			IsKeyframe      *bool `json:"isKeyframe" doc:"Whether this chunk is a keyframe"`
		}
	}
	presignPutRes struct {
		URL              string            `json:"url"`
		ObjectKey        string            `json:"objectKey"`
		Method           string            `json:"method" enum:"PUT"`
		Headers          map[string]string `json:"headers,omitempty"`
		ExpiresInSeconds int               `json:"expiresInSeconds"`
	}
	recordChunkReq struct {
		SessionID   string  `path:"sessionId" validate:"uuid" doc:"The ID of the session"`
		UploadToken *string `header:"x-gateway-upload-token"`
		Body        struct {
			ChunkIndex        int      `json:"chunkIndex" validate:"min=0,max=999999" doc:"Sequential chunk index"`
			StartElapsedMs    *float64 `json:"startElapsedMs" validate:"required,min=0,max=9007199254740991" doc:"Start time offset in milliseconds"`
			EndElapsedMs      *float64 `json:"endElapsedMs" validate:"required,min=0,max=9007199254740991" doc:"End time offset in milliseconds"`
			CiphertextSHA256  string   `json:"ciphertextSha256" validate:"max=64" doc:"SHA-256 hash of the ciphertext"`
			CiphertextBytes   int64    `json:"ciphertextBytes" validate:"required,min=1" doc:"Size of the encrypted chunk in bytes"`
			IV                string   `json:"iv" validate:"max=32" doc:"Initialization vector for decryption"`
			KeyframeObjectKey *string  `json:"keyframeObjectKey" validate:"omitempty,max=1024" doc:"Object key for the keyframe in storage"`
			KeyframeSizeBytes *int64   `json:"keyframeSizeBytes" validate:"omitempty,min=0,max=268435456" doc:"Size of the keyframe"`
			Ciphertext        *string  `json:"ciphertext" doc:"Base64-encoded ciphertext for inline storage"`
		}
	}
	recordChunkRes struct {
		OK             bool   `json:"ok"`
		StorageBackend string `json:"storageBackend"`
	}
	playbackChunk struct {
		ChunkIndex             int     `json:"chunkIndex"`
		StartElapsedMs         int64   `json:"startElapsedMs"`
		EndElapsedMs           int64   `json:"endElapsedMs"`
		StorageBackend         string  `json:"storageBackend" enum:"postgres,aws-s3,azure-blob"`
		ExternalChunkObjectKey *string `json:"externalChunkObjectKey"`
		CiphertextSHA256       string  `json:"ciphertextSha256"`
		CiphertextBytes        int64   `json:"ciphertextBytes"`
		IV                     string  `json:"iv"`
		PresignedGetURL        *string `json:"presignedGetUrl"`
	}
	playbackRes struct {
		SessionComplete   bool            `json:"sessionComplete"`
		SessionKey        string          `json:"sessionKey"`
		ProjectID         string          `json:"projectId"`
		StorageBackend    string          `json:"storageBackend"`
		PlaybackLinkError *string         `json:"playbackLinkError"`
		Chunks            []playbackChunk `json:"chunks"`
	}
	ciphertextReq struct {
		SessionID  string `path:"sessionId" validate:"uuid" doc:"The ID of the session"`
		ChunkIndex int    `path:"chunkIndex" validate:"min=0,max=999999" doc:"The chunk index to retrieve"`
	}
	backendsRes struct {
		Backends []string `json:"backends"`
	}
)

// ciphertextRes is the raw chunk, never cached by the browser.
type ciphertextRes struct{ body []byte }

func (c *ciphertextRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, err := w.Write(c.body)
	return err
}

// auditInvalidToken records a refused upload token against the org's PAM project.
func (h *Handler) auditInvalidToken(ctx context.Context, actor *auth.Identity, sessionID uuid.UUID, chunkIndex int) {
	projectID, err := h.svc.PamProjectID(ctx, actor)
	if err != nil {
		return
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{
		ProjectID: projectID,
		Event: audit.Event{Type: audit.EventTypePamSessionUploadTokenInvalid, Metadata: audit.PamSessionUploadTokenInvalidEventMetadata{
			SessionID: sessionID.String(), ChunkIndex: &chunkIndex,
		}},
	})
}

func (h *Handler) uploadToken(ctx context.Context, actor *auth.Identity, header *string, sessionID uuid.UUID, chunkIndex int) (string, error) {
	if header == nil || *header == "" {
		h.auditInvalidToken(ctx, actor, sessionID, chunkIndex)
		return "", errutil.BadRequest("Missing %s header: required for chunk upload", uploadTokenHeader)
	}
	return *header, nil
}

func (h *Handler) auditIfTokenRefused(ctx context.Context, actor *auth.Identity, err error, sessionID uuid.UUID, chunkIndex int) {
	if strings.Contains(err.Error(), service.InvalidUploadTokenMessage) {
		h.auditInvalidToken(ctx, actor, sessionID, chunkIndex)
	}
}

func (h *Handler) registerRecording(r *route.Router) {
	route.Register(r, route.Route[presignPutReq, presignPutRes]{
		Method: http.MethodPost, Path: "/{sessionId}/chunks/presigned-put", OperationID: "pamSessionChunkPresignedPut",
		Description: "Get a presigned URL for uploading a recording chunk directly to object storage",
		Tags:        []string{"PAM Sessions"}, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeGatewayAccessToken),
		Handler: func(ctx context.Context, req *presignPutReq) (*presignPutRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			sessionID := uuid.MustParse(req.SessionID)
			token, err := h.uploadToken(ctx, actor, req.UploadToken, sessionID, req.Body.ChunkIndex)
			if err != nil {
				return nil, err
			}
			put, err := h.svc.PresignChunkPut(ctx, actor, service.PresignPutInput{
				SessionID: sessionID, ChunkIndex: req.Body.ChunkIndex, CiphertextBytes: req.Body.CiphertextBytes,
				IsKeyframe: req.Body.IsKeyframe != nil && *req.Body.IsKeyframe, UploadToken: token,
			})
			if err != nil {
				h.auditIfTokenRefused(ctx, actor, err, sessionID, req.Body.ChunkIndex)
				return nil, err
			}
			return &presignPutRes{URL: put.URL, ObjectKey: put.ObjectKey, Method: http.MethodPut, Headers: put.Headers,
				ExpiresInSeconds: int(models.PresignedURLExpiry.Seconds())}, nil
		},
	})

	route.Register(r, route.Route[recordChunkReq, recordChunkRes]{
		Method: http.MethodPost, Path: "/{sessionId}/chunks", OperationID: "pamSessionRecordChunk",
		Description: "Record an encrypted session recording chunk",
		Tags:        []string{"PAM Sessions"}, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeGatewayAccessToken),
		Handler: func(ctx context.Context, req *recordChunkReq) (*recordChunkRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			body := req.Body
			sessionID := uuid.MustParse(req.SessionID)
			token, err := h.uploadToken(ctx, actor, req.UploadToken, sessionID, body.ChunkIndex)
			if err != nil {
				return nil, err
			}
			var ciphertext []byte
			if body.Ciphertext != nil && *body.Ciphertext != "" {
				if !service.IsBase64(*body.Ciphertext) {
					return nil, errutil.BadRequest("ciphertext must be valid base64")
				}
				ciphertext = models.DecodeLenientBase64(*body.Ciphertext)
			}
			recorded, err := h.svc.RecordChunk(ctx, actor, service.RecordChunkInput{
				SessionID: sessionID, ChunkIndex: body.ChunkIndex,
				StartElapsedMs: int64(*body.StartElapsedMs), EndElapsedMs: int64(*body.EndElapsedMs),
				CiphertextSHA256: body.CiphertextSHA256, CiphertextBytes: body.CiphertextBytes, IV: body.IV,
				KeyframeObjectKey: body.KeyframeObjectKey, KeyframeSizeBytes: body.KeyframeSizeBytes,
				Ciphertext: ciphertext, UploadToken: token,
			})
			if err != nil {
				h.auditIfTokenRefused(ctx, actor, err, sessionID, body.ChunkIndex)
				return nil, err
			}
			var accountID *string
			if recorded.AccountID != nil {
				id := recorded.AccountID.String()
				accountID = &id
			}
			h.audit.Record(ctx, actor, &audit.RecordInput{
				ProjectID: recorded.ProjectID,
				Event: audit.Event{Type: audit.EventTypePamSessionChunkUpload, Metadata: audit.PamSessionChunkUploadEventMetadata{
					SessionID: req.SessionID, AccountID: accountID, ChunkIndex: body.ChunkIndex,
					StorageBackend: string(recorded.StorageBackend), CiphertextBytes: int(body.CiphertextBytes),
				}},
			})
			if err := h.activity.QueueChunkExport(ctx, actor.OrgID, sessionID, body.ChunkIndex); err != nil {
				return nil, err
			}
			return &recordChunkRes{OK: true, StorageBackend: string(recorded.StorageBackend)}, nil
		},
	})

	route.Register(r, route.Route[sessionReq, playbackRes]{
		Method: http.MethodGet, Path: "/{sessionId}/playback", OperationID: "pamSessionPlayback",
		Description: "Get the recording chunks and session key to play back a session",
		Tags:        []string{"PAM Sessions"}, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *sessionReq) (*playbackRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			p, err := h.svc.Playback(ctx, actor, uuid.MustParse(req.SessionID))
			if err != nil {
				return nil, err
			}
			res := &playbackRes{SessionComplete: p.SessionComplete, SessionKey: p.SessionKey, ProjectID: p.ProjectID,
				StorageBackend: string(p.StorageBackend), PlaybackLinkError: p.PlaybackLinkError, Chunks: make([]playbackChunk, 0, len(p.Chunks))}
			for _, c := range p.Chunks {
				res.Chunks = append(res.Chunks, playbackChunk{
					ChunkIndex: c.Chunk.ChunkIndex, StartElapsedMs: c.Chunk.StartElapsedMs, EndElapsedMs: c.Chunk.EndElapsedMs,
					StorageBackend: string(c.Chunk.StorageBackend), ExternalChunkObjectKey: c.Chunk.ExternalChunkObjectKey,
					CiphertextSHA256: encodeBase64(c.Chunk.CiphertextSHA256), CiphertextBytes: c.Chunk.CiphertextBytes,
					IV: encodeBase64(c.Chunk.IV), PresignedGetURL: c.PresignedGetURL,
				})
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[ciphertextReq, ciphertextRes]{
		Method: http.MethodGet, Path: "/{sessionId}/chunks/{chunkIndex}/ciphertext", OperationID: "pamSessionChunkCiphertext",
		Description: "Get the ciphertext for a specific recording chunk",
		Tags:        []string{"PAM Sessions"}, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *ciphertextReq) (*ciphertextRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			body, err := h.svc.ChunkCiphertext(ctx, actor, uuid.MustParse(req.SessionID), req.ChunkIndex)
			if err != nil {
				return nil, err
			}
			return &ciphertextRes{body: body}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, backendsRes]{
		Method: http.MethodGet, Path: "/recording-storage-backends", OperationID: "pamSessionRecordingStorageBackends",
		Description: "List available recording storage backends",
		Tags:        []string{"PAM Sessions"}, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeGatewayAccessToken, auth.AuthModeOAuth),
		Handler: func(context.Context, *route.Empty) (*backendsRes, error) {
			res := &backendsRes{Backends: make([]string, 0, len(models.StorageBackends))}
			for _, b := range models.StorageBackends {
				res.Backends = append(res.Backends, string(b))
			}
			return res, nil
		},
	})
}

func encodeBase64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }
