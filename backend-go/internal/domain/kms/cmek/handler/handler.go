// Package handler exposes customer-managed keys over HTTP under /api/v1/kms.
// Spec: backend/src/server/routes/v1/cmek-router.ts.
package handler

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/cmek/models"
	"github.com/infisical/api/internal/domain/kms/cmek/service"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AuditLog records what was done to a key. A failure fails the request, as in the TS routes.
type AuditLog interface {
	RecordOrFail(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput) error
}

// Telemetry records product analytics events; it never fails or delays the request.
type Telemetry interface {
	Record(ctx context.Context, event string, properties map[string]any)
}

const (
	TelemetryCmekCreated = "CMEK Created"
	TelemetryCmekEncrypt = "CMEK Encrypt"
	TelemetryCmekDecrypt = "CMEK Decrypt"
)

type Handler struct {
	svc       *service.Service
	audit     AuditLog
	telemetry Telemetry
	siteURL   string
}

// New takes the instance's public URL (SITE_URL, possibly empty), which a key's jwksUrl is built from.
func New(svc *service.Service, audit AuditLog, telemetry Telemetry, siteURL string) *Handler {
	return &Handler{svc: svc, audit: audit, telemetry: telemetry, siteURL: siteURL}
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, eventType auditlog.EventType, metadata any) error {
	return h.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{
		ProjectID: projectID,
		Event:     auditlog.Event{Type: eventType, Metadata: metadata},
	})
}

// A base64 payload of the maximum size plus the JSON envelope exceeds the default 1 MiB body limit.
const payloadBodyLimitBytes = 2 * 1024 * 1024

// Short, so unpublishing a key reaches verifiers' caches within minutes.
const jwksCacheControl = "public, max-age=300"

type (
	keyIDReq struct {
		KeyID uuid.UUID `path:"keyId" doc:"The ID of the KMS key."`
	}

	createReq struct {
		Body struct {
			ProjectID            string  `json:"projectId" validate:"required" doc:"The ID of the project to create the key in."`
			Name                 string  `json:"name" doc:"The name of the key to create."`
			Description          *string `json:"description" doc:"An optional description of the key."`
			KeyUsage             *string `json:"keyUsage" enum:"encrypt-decrypt,sign-verify,generate-verify-mac,encapsulate-decapsulate" doc:"The type of key to create, either 'encrypt-decrypt', 'sign-verify', 'generate-verify-mac' or 'encapsulate-decapsulate'. If not specified, the key will be created as an 'encrypt-decrypt' key."`
			Algorithm            *string `json:"algorithm" doc:"The algorithm to use when performing cryptographic operations with the key."`
			EncryptionAlgorithm  *string `json:"encryptionAlgorithm"`
			IsExportable         *bool   `json:"isExportable" doc:"Whether the key material can be exported. Defaults to true."`
			HasDeleteProtection  *bool   `json:"hasDeleteProtection" doc:"Whether the key is protected from deletion. Defaults to false."`
			IsPublicKeyPublished *bool   `json:"isPublicKeyPublished" doc:"Whether the key's public key is served at its unauthenticated JWKS URL. Defaults to false."`
		}
	}

	updateReq struct {
		KeyID uuid.UUID `path:"keyId" doc:"The ID of the KMS key to update."`
		Body  struct {
			Name                 *string `json:"name" doc:"The updated name of this key."`
			IsDisabled           *bool   `json:"isDisabled" doc:"Enable or disable this key."`
			Description          *string `json:"description" doc:"The updated description of this key."`
			HasDeleteProtection  *bool   `json:"hasDeleteProtection" doc:"Whether the key is protected from deletion."`
			IsPublicKeyPublished *bool   `json:"isPublicKeyPublished" doc:"Whether the key's public key is served at its unauthenticated JWKS URL."`
		}
	}

	listReq struct {
		ProjectID      string `query:"projectId" validate:"required" doc:"The project ID to list keys from."`
		Offset         int    `query:"offset" default:"0" validate:"min=0" doc:"The offset to start from."`
		Limit          int    `query:"limit" default:"100" validate:"min=1,max=100" doc:"The number of keys to return."`
		OrderBy        string `query:"orderBy" default:"name" validate:"oneof=name" enum:"name" doc:"The column to order keys by."`
		OrderDirection string `query:"orderDirection" default:"asc" validate:"oneof=asc desc" enum:"asc,desc" doc:"The direction to order keys in."`
		Search         string `query:"search" doc:"The text string to filter key names by."`
	}
	listRes struct {
		Keys       []Key `json:"keys"`
		TotalCount int   `json:"totalCount"`
	}

	getByNameReq struct {
		KeyName   string `path:"keyName" doc:"The name of the KMS key to retrieve."`
		ProjectID string `query:"projectId" doc:"The ID of the project the key belongs to."`
	}

	encryptReq struct {
		KeyID uuid.UUID `path:"keyId" doc:"The ID of the key to encrypt the data with."`
		Body  struct {
			Plaintext string `json:"plaintext" validate:"required" doc:"The plaintext to be encrypted (base64 encoded)."`
		}
	}
	encryptRes struct {
		Ciphertext string `json:"ciphertext"`
	}
	decryptReq struct {
		KeyID uuid.UUID `path:"keyId" doc:"The ID of the key to decrypt the data with."`
		Body  struct {
			Ciphertext string `json:"ciphertext" validate:"required" doc:"The ciphertext to be decrypted (base64 encoded)."`
		}
	}
	decryptRes struct {
		Plaintext string `json:"plaintext"`
	}

	publicKeyRes struct {
		PublicKey string `json:"publicKey"`
	}
	privateKeyRes struct {
		PrivateKey string `json:"privateKey"`
	}

	importEntry struct {
		Name                string  `json:"name"`
		KeyUsage            string  `json:"keyUsage"`
		Algorithm           *string `json:"algorithm"`
		EncryptionAlgorithm *string `json:"encryptionAlgorithm"`
		KeyMaterial         string  `json:"keyMaterial"`
		IsExportable        *bool   `json:"isExportable"`
		HasDeleteProtection *bool   `json:"hasDeleteProtection"`
	}
	bulkImportReq struct {
		Body struct {
			ProjectID uuid.UUID     `json:"projectId"`
			Keys      []importEntry `json:"keys" validate:"min=1,max=100"`
		}
	}
	importedKey struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	importError struct {
		Name    string `json:"name"`
		Message string `json:"message"`
	}
	bulkImportRes struct {
		Keys   []importedKey `json:"keys"`
		Errors []importError `json:"errors"`
	}

	bulkExportReq struct {
		Body struct {
			KeyIDs []uuid.UUID `json:"keyIds" validate:"min=1,max=100" doc:"An array of KMS key IDs to export. Maximum 100 keys per request."`
		}
	}
	exportedKey struct {
		KeyID      string `json:"keyId"`
		Name       string `json:"name"`
		KeyUsage   string `json:"keyUsage"`
		Algorithm  string `json:"algorithm"`
		PrivateKey string `json:"privateKey"`
		PublicKey  string `json:"publicKey,omitempty"`
	}
	bulkExportRes struct {
		Keys []exportedKey `json:"keys"`
	}

	signingAlgorithmsRes struct {
		SigningAlgorithms []kmsmodels.SigningAlgorithm `json:"signingAlgorithms"`
	}
	signReq struct {
		KeyID uuid.UUID `path:"keyId" doc:"The ID of the key to sign the data with."`
		Body  struct {
			SigningAlgorithm string `json:"signingAlgorithm"`
			IsDigest         bool   `json:"isDigest" doc:"Whether the data is already digested or not."`
			Data             string `json:"data" validate:"required" doc:"The data in string format to be signed (base64 encoded)."`
		}
	}
	signRes struct {
		Signature        string                     `json:"signature"`
		KeyID            uuid.UUID                  `json:"keyId"`
		SigningAlgorithm kmsmodels.SigningAlgorithm `json:"signingAlgorithm"`
	}
	verifyReq struct {
		KeyID uuid.UUID `path:"keyId" doc:"The ID of the key to verify the data with."`
		Body  struct {
			IsDigest         bool   `json:"isDigest" doc:"Whether the data is already digested or not."`
			Data             string `json:"data" validate:"required" doc:"The data in string format to be verified (base64 encoded)."`
			Signature        string `json:"signature" validate:"required" doc:"The signature to be verified (base64 encoded)."`
			SigningAlgorithm string `json:"signingAlgorithm"`
		}
	}
	verifyRes struct {
		SignatureValid   bool                       `json:"signatureValid"`
		KeyID            uuid.UUID                  `json:"keyId"`
		SigningAlgorithm kmsmodels.SigningAlgorithm `json:"signingAlgorithm"`
	}

	generateMacReq struct {
		KeyID uuid.UUID `path:"keyId" doc:"The ID of the key to generate the MAC with."`
		Body  struct {
			Data string `json:"data" validate:"required" doc:"The data to generate a MAC for (base64 encoded)."`
		}
	}
	generateMacRes struct {
		Mac          string    `json:"mac"`
		KeyID        uuid.UUID `json:"keyId"`
		MacAlgorithm string    `json:"macAlgorithm"`
	}
	verifyMacReq struct {
		KeyID uuid.UUID `path:"keyId" doc:"The ID of the key to verify the MAC with."`
		Body  struct {
			Data string `json:"data" validate:"required" doc:"The data the MAC was generated for (base64 encoded)."`
			Mac  string `json:"mac" validate:"required" doc:"The MAC to verify (base64 encoded)."`
		}
	}
	verifyMacRes struct {
		MacValid     bool      `json:"macValid"`
		KeyID        uuid.UUID `json:"keyId"`
		MacAlgorithm string    `json:"macAlgorithm"`
	}

	encapsulateRes struct {
		Ciphertext   string    `json:"ciphertext"`
		SharedSecret string    `json:"sharedSecret"`
		KeyID        uuid.UUID `json:"keyId"`
		KemAlgorithm string    `json:"kemAlgorithm"`
	}
	decapsulateReq struct {
		KeyID uuid.UUID `path:"keyId" doc:"The ID of the key to decapsulate with."`
		Body  struct {
			Ciphertext string `json:"ciphertext" validate:"required" doc:"The ML-KEM ciphertext to decapsulate (base64 encoded)."`
		}
	}
	decapsulateRes struct {
		SharedSecret string    `json:"sharedSecret"`
		KeyID        uuid.UUID `json:"keyId"`
		KemAlgorithm string    `json:"kemAlgorithm"`
	}
	wrapKeyReq struct {
		KeyID uuid.UUID `path:"keyId" doc:"The ID of the key to wrap with."`
		Body  struct {
			Plaintext string `json:"plaintext" validate:"required" doc:"The key material to wrap (base64 encoded)."`
		}
	}
	wrapKeyRes struct {
		WrappedKey   string    `json:"wrappedKey"`
		KeyID        uuid.UUID `json:"keyId"`
		KemAlgorithm string    `json:"kemAlgorithm"`
	}
	unwrapKeyReq struct {
		KeyID uuid.UUID `path:"keyId" doc:"The ID of the key to unwrap with."`
		Body  struct {
			WrappedKey string `json:"wrappedKey" validate:"required" doc:"The wrapped key to unwrap (base64 encoded)."`
		}
	}
	unwrapKeyRes struct {
		Plaintext    string    `json:"plaintext"`
		KeyID        uuid.UUID `json:"keyId"`
		KemAlgorithm string    `json:"kemAlgorithm"`
	}
)

// jwksRes is a key's published JWKS. It answers a matching If-None-Match with an empty 304.
type jwksRes struct {
	Keys []models.PublicJWK `json:"keys"`
}

func (res *jwksRes) Respond(w http.ResponseWriter, r *http.Request) error {
	body, err := json.Marshal(struct {
		Keys []models.PublicJWK `json:"keys"`
	}{res.Keys})
	if err != nil {
		return errutil.InternalServer("Failed to encode the JWKS").WithErr(err)
	}
	digest := sha256.Sum256(body)
	etag := `"` + base64.RawURLEncoding.EncodeToString(digest[:]) + `"`
	w.Header().Set("Cache-Control", jwksCacheControl)
	w.Header().Set("ETag", etag)
	for _, tag := range strings.Split(r.Header.Get("If-None-Match"), ",") {
		if strings.TrimSpace(tag) == etag {
			w.WriteHeader(http.StatusNotModified)
			return nil
		}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = w.Write(body)
	return nil
}

func deref(value *bool, fallback bool) bool {
	if value == nil {
		return fallback
	}
	return *value
}

// Register mounts the routes; the caller supplies the /api/v1/kms prefix.
func (h *Handler) Register(r *route.Router) {
	authed := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	keysTag := []string{"KMS Keys"}
	encryptionTag := []string{"KMS Encryption"}
	signingTag := []string{"KMS Signing"}
	kemTag := []string{"KMS Key Encapsulation"}

	route.Register(r, route.Route[createReq, keyRes]{
		Method: http.MethodPost, Path: "/keys",
		OperationID: "createKmsKey", Description: "Create KMS key", Tags: keysTag, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *createReq) (*keyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			name, err := keyName(req.Body.Name, "name")
			if err != nil {
				return nil, err
			}
			description, err := keyDescription(req.Body.Description)
			if err != nil {
				return nil, err
			}
			usage := kmsmodels.KeyUsageEncryptDecrypt
			if req.Body.KeyUsage != nil {
				if usage, err = keyUsage(*req.Body.KeyUsage, "keyUsage"); err != nil {
					return nil, err
				}
			}
			algorithm, err := keyAlgorithm(req.Body.Algorithm, req.Body.EncryptionAlgorithm)
			if err != nil {
				return nil, err
			}
			if algorithm == "" {
				algorithm = kmsmodels.AlgorithmAES256GCM
			}
			if allowed := models.AlgorithmsFor(usage); !slices.Contains(allowed, algorithm) {
				return nil, errutil.Invalid(fmt.Sprintf("algorithm must be a valid %s. Valid options are: %s", createAlgorithmKinds[usage], strings.Join(allowed, ", ")))
			}
			isExportable := deref(req.Body.IsExportable, true)
			hasDeleteProtection := deref(req.Body.HasDeleteProtection, false)
			isPublicKeyPublished := deref(req.Body.IsPublicKeyPublished, false)

			key, err := h.svc.Create(ctx, actor, service.CreateInput{
				ProjectID: req.Body.ProjectID, Name: name, Description: description, KeyUsage: usage, Algorithm: algorithm,
				IsExportable: isExportable, HasDeleteProtection: hasDeleteProtection, IsPublicKeyPublished: isPublicKeyPublished,
			})
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, req.Body.ProjectID, auditlog.EventTypeCreateCmek, auditlog.CreateCmekEventMetadata{
				KeyID: key.ID.String(), Name: name, Description: description, EncryptionAlgorithm: algorithm,
				IsExportable: &isExportable, HasDeleteProtection: &hasDeleteProtection, IsPublicKeyPublished: &isPublicKeyPublished,
			})
			if err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, TelemetryCmekCreated, map[string]any{
				"keyId": key.ID.String(), "projectId": req.Body.ProjectID, "encryptionAlgorithm": algorithm, "keyUsage": string(usage),
			})
			return &keyRes{Key: h.toKey(key)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, keyRes]{
		Method: http.MethodPatch, Path: "/keys/{keyId}",
		OperationID: "updateKmsKey", Description: "Update KMS key", Tags: keysTag, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *updateReq) (*keyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			body := req.Body
			changes := service.KeyChanges{
				IsDisabled: body.IsDisabled, HasDeleteProtection: body.HasDeleteProtection, IsPublicKeyPublished: body.IsPublicKeyPublished,
			}
			if body.Name != nil {
				name, err := keyName(*body.Name, "name")
				if err != nil {
					return nil, err
				}
				changes.Name = &name
			}
			if changes.Description, err = keyDescription(body.Description); err != nil {
				return nil, err
			}
			if changes == (service.KeyChanges{}) {
				return nil, errutil.Invalid("At least one field is required")
			}
			key, err := h.svc.Update(ctx, actor, req.KeyID, changes)
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, key.ProjectID, auditlog.EventTypeUpdateCmek, auditlog.UpdateCmekEventMetadata{
				KeyID: req.KeyID.String(), KeyName: key.Name, Name: changes.Name, Description: changes.Description,
				HasDeleteProtection: changes.HasDeleteProtection, IsPublicKeyPublished: changes.IsPublicKeyPublished,
			})
			if err != nil {
				return nil, err
			}
			return &keyRes{Key: h.toKey(key)}, nil
		},
	})

	route.Register(r, route.Route[keyIDReq, keyRes]{
		Method: http.MethodPost, Path: "/keys/{keyId}/rotate",
		OperationID: "rotateKmsKey", Tags: keysTag, RateLimit: route.WriteLimit, Auth: authed,
		Description: "Rotate KMS key. Generates new key material for the key and increments its version. Previous key material is retained so existing ciphertexts remain decryptable; new encrypt operations use the new version.",
		Handler: func(ctx context.Context, req *keyIDReq) (*keyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			key, err := h.svc.Rotate(ctx, actor, req.KeyID)
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, key.ProjectID, auditlog.EventTypeRotateCmek, auditlog.RotateCmekEventMetadata{
				KeyID: req.KeyID.String(), Version: key.Version,
			})
			if err != nil {
				return nil, err
			}
			return &keyRes{Key: h.toKey(key)}, nil
		},
	})

	route.Register(r, route.Route[keyIDReq, keyRes]{
		Method: http.MethodDelete, Path: "/keys/{keyId}",
		OperationID: "deleteKmsKey", Description: "Delete KMS key", Tags: keysTag, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *keyIDReq) (*keyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			key, err := h.svc.Delete(ctx, actor, req.KeyID)
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, key.ProjectID, auditlog.EventTypeDeleteCmek, auditlog.DeleteCmekEventMetadata{KeyID: req.KeyID.String()})
			if err != nil {
				return nil, err
			}
			return &keyRes{Key: h.toKey(key)}, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/keys",
		OperationID: "listKmsKeys", Description: "List KMS keys", Tags: keysTag, RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			keys, total, err := h.svc.List(ctx, actor, service.ListQuery{
				ProjectID: req.ProjectID, Offset: req.Offset, Limit: req.Limit,
				Descending: req.OrderDirection == "desc", Search: strings.TrimSpace(req.Search),
			})
			if err != nil {
				return nil, err
			}
			res := &listRes{Keys: make([]Key, len(keys)), TotalCount: total}
			ids := make([]string, len(keys))
			for i, key := range keys {
				res.Keys[i], ids[i] = h.toKey(key), key.ID.String()
			}
			if err := h.record(ctx, actor, req.ProjectID, auditlog.EventTypeGetCmeks, auditlog.GetCmeksEventMetadata{KeyIDs: ids}); err != nil {
				return nil, err
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[keyIDReq, keyRes]{
		Method: http.MethodGet, Path: "/keys/{keyId}",
		OperationID: "getKmsKeyById", Description: "Get KMS key by ID", Tags: keysTag, RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *keyIDReq) (*keyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			key, err := h.svc.Get(ctx, actor, req.KeyID)
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, key.ProjectID, auditlog.EventTypeGetCmek, auditlog.GetCmekEventMetadata{KeyID: key.ID.String()}); err != nil {
				return nil, err
			}
			return &keyRes{Key: h.toKey(key)}, nil
		},
	})

	route.Register(r, route.Route[getByNameReq, keyRes]{
		Method: http.MethodGet, Path: "/keys/key-name/{keyName}",
		OperationID: "getKmsKeyByName", Description: "Get KMS key by name", Tags: keysTag, RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *getByNameReq) (*keyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			name, err := slug(req.KeyName, "Key name", 64, "keyName")
			if err != nil {
				return nil, err
			}
			if req.ProjectID == "" {
				return nil, errutil.Invalid("Project ID is required", "projectId")
			}
			key, err := h.svc.GetByName(ctx, actor, req.ProjectID, name)
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, key.ProjectID, auditlog.EventTypeGetCmek, auditlog.GetCmekEventMetadata{KeyID: key.ID.String()}); err != nil {
				return nil, err
			}
			return &keyRes{Key: h.toKey(key)}, nil
		},
	})

	route.Register(r, route.Route[encryptReq, encryptRes]{
		Method: http.MethodPost, Path: "/keys/{keyId}/encrypt", MaxBodyBytes: payloadBodyLimitBytes,
		OperationID: "encryptWithKmsKey", Description: "Encrypt data with KMS key", Tags: encryptionTag, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *encryptReq) (*encryptRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			plaintext, err := decodeBase64(req.Body.Plaintext, "data", models.MaxPayloadBytes, "plaintext")
			if err != nil {
				return nil, err
			}
			ciphertext, projectID, err := h.svc.Encrypt(ctx, actor, req.KeyID, plaintext)
			if err != nil {
				return nil, err
			}
			keyID := req.KeyID.String()
			if err := h.record(ctx, actor, projectID, auditlog.EventTypeCmekEncrypt, auditlog.CmekEncryptEventMetadata{KeyID: keyID}); err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, TelemetryCmekEncrypt, map[string]any{"keyId": keyID, "projectId": projectID})
			return &encryptRes{Ciphertext: encode(ciphertext)}, nil
		},
	})

	route.Register(r, route.Route[decryptReq, decryptRes]{
		Method: http.MethodPost, Path: "/keys/{keyId}/decrypt", MaxBodyBytes: payloadBodyLimitBytes,
		OperationID: "decryptWithKmsKey", Description: "Decrypt data with KMS key", Tags: encryptionTag, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *decryptReq) (*decryptRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ciphertext, err := decodeBase64(req.Body.Ciphertext, "ciphertext", models.MaxCiphertextBytes, "ciphertext")
			if err != nil {
				return nil, err
			}
			plaintext, projectID, err := h.svc.Decrypt(ctx, actor, req.KeyID, ciphertext)
			if err != nil {
				return nil, err
			}
			keyID := req.KeyID.String()
			if err := h.record(ctx, actor, projectID, auditlog.EventTypeCmekDecrypt, auditlog.CmekDecryptEventMetadata{KeyID: keyID}); err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, TelemetryCmekDecrypt, map[string]any{"keyId": keyID, "projectId": projectID})
			return &decryptRes{Plaintext: encode(plaintext)}, nil
		},
	})

	route.Register(r, route.Route[keyIDReq, publicKeyRes]{
		Method: http.MethodGet, Path: "/keys/{keyId}/public-key",
		OperationID: "getKmsKeyPublicKey", Tags: signingTag, RateLimit: route.ReadLimit, Auth: authed,
		Description: "Get the public key for a KMS key that is used for signing and verifying data, or for key encapsulation. This endpoint is only available for asymmetric keys.",
		Handler: func(ctx context.Context, req *keyIDReq) (*publicKeyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			publicKey, key, err := h.svc.PublicKey(ctx, actor, req.KeyID)
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, key.ProjectID, auditlog.EventTypeCmekGetPublicKey, auditlog.CmekGetPublicKeyEventMetadata{
				KeyID: req.KeyID.String(), KeyName: key.Name,
			})
			if err != nil {
				return nil, err
			}
			return &publicKeyRes{PublicKey: encode(publicKey)}, nil
		},
	})

	route.Register(r, route.Route[keyIDReq, jwksRes]{
		Method: http.MethodGet, Path: "/keys/{keyId}/jwks.json",
		OperationID: "getKmsKeyPublicJwks", Tags: signingTag, RateLimit: ratelimit.PublicJwksLimit,
		Description: "Get the public key of a KMS key as a JSON Web Key Set. No authentication is required. The key must have public key publishing enabled.",
		Handler: func(ctx context.Context, req *keyIDReq) (*jwksRes, error) {
			jwks, err := h.svc.PublicJWKS(ctx, req.KeyID)
			if err != nil {
				return nil, err
			}
			return &jwksRes{Keys: jwks.Keys}, nil
		},
	})

	route.Register(r, route.Route[keyIDReq, privateKeyRes]{
		Method: http.MethodGet, Path: "/keys/{keyId}/private-key",
		OperationID: "getKmsKeyPrivateKey", Tags: keysTag, RateLimit: route.ReadLimit, Auth: authed,
		Description: "Get the private key or key material for a KMS key. The key must be exportable.",
		Handler: func(ctx context.Context, req *keyIDReq) (*privateKeyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			privateKey, key, err := h.svc.PrivateKey(ctx, actor, req.KeyID)
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, key.ProjectID, auditlog.EventTypeCmekGetPrivateKey, auditlog.CmekGetPrivateKeyEventMetadata{
				KeyID: req.KeyID.String(), KeyName: key.Name,
			})
			if err != nil {
				return nil, err
			}
			return &privateKeyRes{PrivateKey: encode(privateKey)}, nil
		},
	})

	route.Register(r, route.Route[bulkImportReq, bulkImportRes]{
		Method: http.MethodPost, Path: "/keys/bulk-import",
		OperationID: "bulkImportKmsKeys", Description: "Bulk import KMS keys", Tags: keysTag, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *bulkImportReq) (*bulkImportRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			entries := make([]service.ImportEntry, len(req.Body.Keys))
			for i, entry := range req.Body.Keys {
				if entries[i], err = toImportEntry(entry, i); err != nil {
					return nil, err
				}
			}
			projectID := req.Body.ProjectID.String()
			imported, failures, err := h.svc.BulkImport(ctx, actor, projectID, entries)
			if err != nil {
				return nil, err
			}
			res := &bulkImportRes{Keys: make([]importedKey, len(imported)), Errors: make([]importError, len(failures))}
			names, failedNames := make([]string, len(imported)), make([]string, len(failures))
			for i, key := range imported {
				res.Keys[i], names[i] = importedKey{ID: key.ID.String(), Name: key.Name}, key.Name
			}
			for i, failure := range failures {
				res.Errors[i], failedNames[i] = importError{Name: failure.Name, Message: failure.Message}, failure.Name
			}
			err = h.record(ctx, actor, projectID, auditlog.EventTypeCmekBulkImportKeys, auditlog.CmekBulkImportKeysEventMetadata{
				KeyNames: names, FailedKeyNames: failedNames, ProjectID: projectID,
			})
			if err != nil {
				return nil, err
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[bulkExportReq, bulkExportRes]{
		Method: http.MethodPost, Path: "/keys/bulk-export-private-keys",
		OperationID: "bulkExportKmsKeyPrivateKeys", Tags: keysTag, RateLimit: route.ReadLimit, Auth: authed,
		Description: "Bulk export the private keys or key material of KMS keys. Every key must be exportable and belong to the same project.",
		Handler: func(ctx context.Context, req *bulkExportReq) (*bulkExportRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			exported, projectID, err := h.svc.BulkExport(ctx, actor, req.Body.KeyIDs)
			if err != nil {
				return nil, err
			}
			res := &bulkExportRes{Keys: make([]exportedKey, len(exported))}
			audited := make([]auditlog.CmekBulkGetPrivateKeysEventMetadataKeysItem, len(exported))
			for i, item := range exported {
				res.Keys[i] = exportedKey{
					KeyID: item.Key.ID.String(), Name: item.Key.Name, KeyUsage: string(item.Key.KeyUsage), Algorithm: item.Key.Algorithm,
					PrivateKey: encode(item.PrivateKey), PublicKey: encode(item.PublicKey),
				}
				audited[i] = auditlog.CmekBulkGetPrivateKeysEventMetadataKeysItem{KeyID: item.Key.ID.String(), Name: item.Key.Name}
			}
			err = h.record(ctx, actor, projectID, auditlog.EventTypeCmekBulkExportPrivateKeys, auditlog.CmekBulkGetPrivateKeysEventMetadata{Keys: audited})
			if err != nil {
				return nil, err
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[keyIDReq, signingAlgorithmsRes]{
		Method: http.MethodGet, Path: "/keys/{keyId}/signing-algorithms",
		OperationID: "listKmsKeySigningAlgorithms", Description: "List all available signing algorithms for a KMS key", Tags: signingTag, RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *keyIDReq) (*signingAlgorithmsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			algorithms, key, err := h.svc.SigningAlgorithms(ctx, actor, req.KeyID)
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, key.ProjectID, auditlog.EventTypeCmekListSigningAlgorithms, auditlog.CmekListSigningAlgorithmsEventMetadata{KeyID: req.KeyID.String()})
			if err != nil {
				return nil, err
			}
			return &signingAlgorithmsRes{SigningAlgorithms: algorithms}, nil
		},
	})

	route.Register(r, route.Route[signReq, signRes]{
		Method: http.MethodPost, Path: "/keys/{keyId}/sign", MaxBodyBytes: payloadBodyLimitBytes,
		OperationID: "signWithKmsKey", Description: "Sign data with KMS key", Tags: signingTag, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *signReq) (*signRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			algorithm, err := signingAlgorithm(req.Body.SigningAlgorithm)
			if err != nil {
				return nil, err
			}
			data, err := decodeBase64(req.Body.Data, "data", models.MaxPayloadBytes, "data")
			if err != nil {
				return nil, err
			}
			signature, key, err := h.svc.Sign(ctx, actor, req.KeyID, data, algorithm, req.Body.IsDigest)
			if err != nil {
				return nil, err
			}
			res := &signRes{Signature: encode(signature), KeyID: key.ID, SigningAlgorithm: algorithm}
			err = h.record(ctx, actor, key.ProjectID, auditlog.EventTypeCmekSign, auditlog.CmekSignEventMetadata{
				KeyID: req.KeyID.String(), SigningAlgorithm: string(algorithm), Signature: res.Signature,
			})
			if err != nil {
				return nil, err
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[verifyReq, verifyRes]{
		Method: http.MethodPost, Path: "/keys/{keyId}/verify", MaxBodyBytes: payloadBodyLimitBytes,
		OperationID: "verifyWithKmsKey", Description: "Verify data signatures with KMS key", Tags: signingTag, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *verifyReq) (*verifyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			data, err := decodeBase64(req.Body.Data, "data", models.MaxPayloadBytes, "data")
			if err != nil {
				return nil, err
			}
			signature, err := decodeBase64(req.Body.Signature, "signature", models.MaxSignatureBytes, "signature")
			if err != nil {
				return nil, err
			}
			algorithm, err := signingAlgorithm(req.Body.SigningAlgorithm)
			if err != nil {
				return nil, err
			}
			valid, key, err := h.svc.Verify(ctx, actor, req.KeyID, data, signature, algorithm, req.Body.IsDigest)
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, key.ProjectID, auditlog.EventTypeCmekVerify, auditlog.CmekVerifyEventMetadata{
				KeyID: req.KeyID.String(), SignatureValid: valid, SigningAlgorithm: string(algorithm), Signature: req.Body.Signature,
			})
			if err != nil {
				return nil, err
			}
			return &verifyRes{SignatureValid: valid, KeyID: key.ID, SigningAlgorithm: algorithm}, nil
		},
	})

	route.Register(r, route.Route[generateMacReq, generateMacRes]{
		Method: http.MethodPost, Path: "/keys/{keyId}/generate-mac", MaxBodyBytes: payloadBodyLimitBytes,
		OperationID: "generateMacWithKmsKey", Description: "Generate a MAC (HMAC) for data with a KMS key", Tags: signingTag, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *generateMacReq) (*generateMacRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			data, err := decodeBase64(req.Body.Data, "data", models.MaxPayloadBytes, "data")
			if err != nil {
				return nil, err
			}
			result, err := h.svc.GenerateMac(ctx, actor, req.KeyID, data)
			if err != nil {
				return nil, err
			}
			res := &generateMacRes{Mac: encode(result.Mac), KeyID: result.Key.ID, MacAlgorithm: result.Algorithm}
			err = h.record(ctx, actor, result.Key.ProjectID, auditlog.EventTypeCmekGenerateMac, auditlog.CmekGenerateMacEventMetadata{
				KeyID: req.KeyID.String(), MacAlgorithm: result.Algorithm, Mac: res.Mac,
			})
			if err != nil {
				return nil, err
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[verifyMacReq, verifyMacRes]{
		Method: http.MethodPost, Path: "/keys/{keyId}/verify-mac", MaxBodyBytes: payloadBodyLimitBytes,
		OperationID: "verifyMacWithKmsKey", Description: "Verify a MAC (HMAC) for data with a KMS key", Tags: signingTag, RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *verifyMacReq) (*verifyMacRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			data, err := decodeBase64(req.Body.Data, "data", models.MaxPayloadBytes, "data")
			if err != nil {
				return nil, err
			}
			mac, err := decodeBase64(req.Body.Mac, "mac", models.MaxMacBytes, "mac")
			if err != nil {
				return nil, err
			}
			result, err := h.svc.VerifyMac(ctx, actor, req.KeyID, data, mac)
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, result.Key.ProjectID, auditlog.EventTypeCmekVerifyMac, auditlog.CmekVerifyMacEventMetadata{
				KeyID: req.KeyID.String(), MacAlgorithm: result.Algorithm, Mac: req.Body.Mac, MacValid: result.Valid,
			})
			if err != nil {
				return nil, err
			}
			return &verifyMacRes{MacValid: result.Valid, KeyID: result.Key.ID, MacAlgorithm: result.Algorithm}, nil
		},
	})

	route.Register(r, route.Route[keyIDReq, encapsulateRes]{
		Method: http.MethodPost, Path: "/keys/{keyId}/encapsulate",
		OperationID: "encapsulateWithKmsKey", Tags: kemTag, RateLimit: route.WriteLimit, Auth: authed,
		Description: "Generate a fresh shared secret and its ML-KEM ciphertext with an enabled encapsulate-decapsulate key. Requires the Encapsulate permission.",
		Handler: func(ctx context.Context, req *keyIDReq) (*encapsulateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.Encapsulate(ctx, actor, req.KeyID)
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, result.Key.ProjectID, auditlog.EventTypeCmekEncapsulate, auditlog.CmekEncapsulateEventMetadata{
				KeyID: req.KeyID.String(), KeyName: result.Key.Name, KemAlgorithm: result.Algorithm,
			})
			if err != nil {
				return nil, err
			}
			return &encapsulateRes{
				Ciphertext: encode(result.Ciphertext), SharedSecret: encode(result.SharedSecret),
				KeyID: result.Key.ID, KemAlgorithm: result.Algorithm,
			}, nil
		},
	})

	route.Register(r, route.Route[decapsulateReq, decapsulateRes]{
		Method: http.MethodPost, Path: "/keys/{keyId}/decapsulate",
		OperationID: "decapsulateWithKmsKey", Tags: kemTag, RateLimit: route.WriteLimit, Auth: authed,
		Description: "Decapsulate an ML-KEM ciphertext with an enabled encapsulate-decapsulate key. Requires the Decapsulate permission.",
		Handler: func(ctx context.Context, req *decapsulateReq) (*decapsulateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ciphertext, err := decodeBase64(req.Body.Ciphertext, "ciphertext", models.MaxKemCiphertextBytes, "ciphertext")
			if err != nil {
				return nil, err
			}
			result, err := h.svc.Decapsulate(ctx, actor, req.KeyID, ciphertext)
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, result.Key.ProjectID, auditlog.EventTypeCmekDecapsulate, auditlog.CmekDecapsulateEventMetadata{
				KeyID: req.KeyID.String(), KeyName: result.Key.Name, KemAlgorithm: result.Algorithm,
			})
			if err != nil {
				return nil, err
			}
			return &decapsulateRes{SharedSecret: encode(result.SharedSecret), KeyID: result.Key.ID, KemAlgorithm: result.Algorithm}, nil
		},
	})

	route.Register(r, route.Route[wrapKeyReq, wrapKeyRes]{
		Method: http.MethodPost, Path: "/keys/{keyId}/wrap-key",
		OperationID: "wrapKeyWithKmsKey", Tags: kemTag, RateLimit: route.WriteLimit, Auth: authed,
		Description: "Wrap key material with an enabled encapsulate-decapsulate key. Requires the Encapsulate permission.",
		Handler: func(ctx context.Context, req *wrapKeyReq) (*wrapKeyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			plaintext, err := decodeBase64(req.Body.Plaintext, "plaintext", kmsmodels.MaxKemWrapPlaintextBytes, "plaintext")
			if err != nil {
				return nil, err
			}
			if len(plaintext) == 0 {
				return nil, errutil.Invalid("plaintext cannot be empty", "plaintext")
			}
			result, err := h.svc.WrapKey(ctx, actor, req.KeyID, plaintext)
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, result.Key.ProjectID, auditlog.EventTypeCmekWrapKey, auditlog.CmekWrapKeyEventMetadata{
				KeyID: req.KeyID.String(), KeyName: result.Key.Name, KemAlgorithm: result.Algorithm,
			})
			if err != nil {
				return nil, err
			}
			return &wrapKeyRes{WrappedKey: encode(result.WrappedKey), KeyID: result.Key.ID, KemAlgorithm: result.Algorithm}, nil
		},
	})

	route.Register(r, route.Route[unwrapKeyReq, unwrapKeyRes]{
		Method: http.MethodPost, Path: "/keys/{keyId}/unwrap-key",
		OperationID: "unwrapKeyWithKmsKey", Tags: kemTag, RateLimit: route.WriteLimit, Auth: authed,
		Description: "Unwrap key material that was wrapped with this encapsulate-decapsulate key. Requires the Decapsulate permission.",
		Handler: func(ctx context.Context, req *unwrapKeyReq) (*unwrapKeyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			wrappedKey, err := decodeBase64(req.Body.WrappedKey, "wrappedKey", models.MaxKemWrappedKeyBytes, "wrappedKey")
			if err != nil {
				return nil, err
			}
			result, err := h.svc.UnwrapKey(ctx, actor, req.KeyID, wrappedKey)
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, result.Key.ProjectID, auditlog.EventTypeCmekUnwrapKey, auditlog.CmekUnwrapKeyEventMetadata{
				KeyID: req.KeyID.String(), KeyName: result.Key.Name, KemAlgorithm: result.Algorithm,
			})
			if err != nil {
				return nil, err
			}
			return &unwrapKeyRes{Plaintext: encode(result.Plaintext), KeyID: result.Key.ID, KemAlgorithm: result.Algorithm}, nil
		},
	})
}

// toImportEntry validates one entry of a bulk import; index places its issues in the request body.
func toImportEntry(entry importEntry, index int) (service.ImportEntry, error) {
	var none service.ImportEntry
	name, err := keyName(entry.Name, "keys", index, "name")
	if err != nil {
		return none, err
	}
	usage, err := keyUsage(entry.KeyUsage, "keys", index, "keyUsage")
	if err != nil {
		return none, err
	}
	algorithm, err := keyAlgorithm(entry.Algorithm, entry.EncryptionAlgorithm)
	if err != nil {
		return none, err
	}
	if algorithm == "" {
		return none, errutil.Invalid("algorithm is required", "keys", index, "algorithm")
	}
	if !slices.Contains(models.AlgorithmsFor(usage), algorithm) {
		return none, errutil.Invalid("algorithm must be "+importAlgorithmKinds[usage], "keys", index)
	}
	if entry.KeyMaterial == "" {
		return none, errutil.Invalid("String must contain at least 1 character(s)", "keys", index, "keyMaterial")
	}
	material, err := base64.StdEncoding.Strict().DecodeString(entry.KeyMaterial)
	if err != nil {
		return none, errutil.Invalid("keyMaterial must be base64 encoded", "keys", index, "keyMaterial")
	}
	return service.ImportEntry{
		Name: name, KeyUsage: usage, Algorithm: algorithm, Material: material,
		IsExportable: deref(entry.IsExportable, true), HasDeleteProtection: deref(entry.HasDeleteProtection, false),
	}, nil
}
