package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmip/service"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// kmipUser is the KMIP client a relayed request acts as, taken from the x-kmip-* headers.
type kmipUser struct {
	session service.Session
	name    string
}

// session resolves the KMIP client named in the request headers and checks the certificates the
// KMIP session presented. The caller (a KMIP server) supplies the client identity itself, so the
// client certificate's serial must belong to that client before the request may act as it.
func (h *Handler) session(ctx context.Context, actor *auth.Identity) (*kmipUser, error) {
	headers := route.Request(ctx).Header
	clientID := headers.Get("x-kmip-client-id")
	projectID := headers.Get("x-kmip-project-id")
	clientSerial := headers.Get("x-kmip-client-certificate-serial-number")
	serverSerial := headers.Get("x-kmip-server-certificate-serial-number")
	switch {
	case serverSerial == "":
		return nil, errutil.Forbidden("Missing server certificate serial number from request")
	case clientSerial == "":
		return nil, errutil.Forbidden("Missing client certificate serial number from request")
	case clientID == "":
		return nil, errutil.Forbidden("Missing client ID from request")
	case projectID == "":
		return nil, errutil.Forbidden("Missing project ID from request")
	}
	id, err := uuid.Parse(clientID)
	if err != nil {
		return nil, errutil.NotFound("KMIP client cannot be found.")
	}
	client, err := h.svc.FindClientForSession(ctx, projectID, id)
	if err != nil {
		return nil, err
	}
	if client == nil {
		return nil, errutil.NotFound("KMIP client cannot be found.")
	}
	if client.OrgID != actor.OrgID {
		return nil, errutil.Forbidden("Client specified in the request does not belong in the organization")
	}
	if err := h.svc.ValidateSessionCertificates(ctx, service.SessionCertificates{
		OrgID: actor.OrgID, ClientID: client.ID,
		ClientCertificateSerialNumber: clientSerial, ServerCertificateSerialNumber: serverSerial,
	}); err != nil {
		return nil, err
	}
	return &kmipUser{session: service.Session{ProjectID: projectID, ClientID: client.ID}, name: client.Name}, nil
}

// recordOperation writes the audit log of a KMIP operation with the KMIP client as the actor.
func (h *Handler) recordOperation(ctx context.Context, actor *auth.Identity, user *kmipUser, eventType auditlog.EventType, metadata any) error {
	return h.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{
		ProjectID: user.session.ProjectID,
		Actor: &auditlog.Actor{
			Type:     auditlog.ActorTypeKmipClient,
			Metadata: auditlog.KmipClientActorMetadata{ClientID: user.session.ClientID.String(), Name: user.name},
		},
		Event: auditlog.Event{Type: eventType, Metadata: metadata},
	})
}

// timestamp is a time in the JSON form of a JavaScript Date.
type timestamp time.Time

func (t timestamp) MarshalJSON() ([]byte, error) {
	return json.Marshal(time.Time(t).UTC().Format("2006-01-02T15:04:05.000Z"))
}

// metadata is a key's kmipMetadata object, null when it has none.
func metadata(raw []byte) json.RawMessage {
	if len(raw) == 0 {
		return json.RawMessage("null")
	}
	return raw
}

type (
	objectIDReq struct {
		Body struct {
			ID string `json:"id" validate:"required"`
		}
	}

	createObjectReq struct {
		Body struct {
			Algorithm string `json:"algorithm" validate:"required,oneof=aes-256-gcm aes-128-gcm" enum:"aes-256-gcm,aes-128-gcm"`
		}
	}

	// kmsKeyRes is the kms_keys row the TS route returns for a created object.
	kmsKeyRes struct {
		ID                   string          `json:"id"`
		Description          *string         `json:"description"`
		IsDisabled           bool            `json:"isDisabled"`
		IsReserved           bool            `json:"isReserved"`
		OrgID                string          `json:"orgId"`
		Name                 string          `json:"name"`
		CreatedAt            timestamp       `json:"createdAt"`
		UpdatedAt            timestamp       `json:"updatedAt"`
		ProjectID            *string         `json:"projectId"`
		KeyUsage             string          `json:"keyUsage"`
		KmipMetadata         json.RawMessage `json:"kmipMetadata"`
		IsExportable         bool            `json:"isExportable"`
		HasDeleteProtection  bool            `json:"hasDeleteProtection"`
		IsPublicKeyPublished bool            `json:"isPublicKeyPublished"`
	}

	getObjectRes struct {
		ID           string          `json:"id"`
		Value        string          `json:"value"`
		Algorithm    string          `json:"algorithm"`
		KmipMetadata json.RawMessage `json:"kmipMetadata"`
	}

	attributesRes struct {
		ID           string          `json:"id"`
		Algorithm    string          `json:"algorithm"`
		IsActive     bool            `json:"isActive"`
		CreatedAt    timestamp       `json:"createdAt"`
		UpdatedAt    timestamp       `json:"updatedAt"`
		KmipMetadata json.RawMessage `json:"kmipMetadata"`
	}

	idRes struct {
		ID string `json:"id"`
	}

	activateRes struct {
		ID       string `json:"id"`
		IsActive bool   `json:"isActive"`
	}

	revokeRes struct {
		ID        string    `json:"id"`
		UpdatedAt timestamp `json:"updatedAt"`
	}

	locatedObject struct {
		ID           string          `json:"id"`
		Name         string          `json:"name"`
		IsActive     bool            `json:"isActive"`
		Algorithm    string          `json:"algorithm"`
		CreatedAt    timestamp       `json:"createdAt"`
		UpdatedAt    timestamp       `json:"updatedAt"`
		KmipMetadata json.RawMessage `json:"kmipMetadata"`
	}

	locateRes struct {
		Objects []locatedObject `json:"objects"`
	}

	registerReq struct {
		Body struct {
			Key          string          `json:"key" validate:"required"`
			Name         string          `json:"name" validate:"required"`
			Algorithm    string          `json:"algorithm" validate:"required,oneof=aes-256-gcm aes-128-gcm" enum:"aes-256-gcm,aes-128-gcm"`
			KmipMetadata json.RawMessage `json:"kmipMetadata"`
		}
	}
)

func toKmsKeyRes(key *kmsmodels.KmsKeyDetails) *kmsKeyRes {
	return &kmsKeyRes{
		ID: key.ID.String(), Description: key.Description, IsDisabled: key.IsDisabled, IsReserved: key.IsReserved,
		OrgID: key.OrgID.String(), Name: key.Name, CreatedAt: timestamp(key.CreatedAt), UpdatedAt: timestamp(key.UpdatedAt),
		ProjectID: key.ProjectID, KeyUsage: string(key.KeyUsage), KmipMetadata: metadata(key.KmipMetadata),
		IsExportable: key.IsExportable, HasDeleteProtection: key.HasDeleteProtection, IsPublicKeyPublished: key.IsPublicKeyPublished,
	}
}

// operation declares one relayed KMIP operation: every one is a POST with the write limit, open to
// a machine identity (legacy servers) or a KMIP server's access token.
func operation[Req, Res any](h *Handler, r *route.Router, path, operationID, description string,
	run func(ctx context.Context, actor *auth.Identity, user *kmipUser, req *Req) (*Res, error),
) {
	route.Register(r, route.Route[Req, Res]{
		Method: http.MethodPost, Path: path, OperationID: operationID, Description: description,
		RateLimit: route.WriteLimit,
		Auth:      route.Auth(auth.AuthModeIdentityAccessToken, auth.AuthModeKmipServerAccessToken),
		Handler: func(ctx context.Context, req *Req) (*Res, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			user, err := h.session(ctx, actor)
			if err != nil {
				return nil, err
			}
			return run(ctx, actor, user, req)
		},
	})
}

// RegisterSpec mounts the relayed KMIP operations; the caller mounts it at /api/v1/kmip/spec.
func (h *Handler) RegisterSpec(r *route.Router) {
	operation(h, r, "/create", "kmipCreate", "KMIP endpoint for creating managed objects",
		func(ctx context.Context, actor *auth.Identity, user *kmipUser, req *createObjectReq) (*kmsKeyRes, error) {
			key, err := h.svc.KmipCreate(ctx, actor, user.session, req.Body.Algorithm)
			if err != nil {
				return nil, err
			}
			if err := h.recordOperation(ctx, actor, user, auditlog.EventTypeKmipOperationCreate, auditlog.KmipOperationCreateEventMetadata{
				ID: key.ID.String(), Algorithm: req.Body.Algorithm,
			}); err != nil {
				return nil, err
			}
			return toKmsKeyRes(key), nil
		})

	operation(h, r, "/get", "kmipGet", "KMIP endpoint for getting managed objects",
		func(ctx context.Context, actor *auth.Identity, user *kmipUser, req *objectIDReq) (*getObjectRes, error) {
			id, err := req.objectID()
			if err != nil {
				return nil, err
			}
			object, err := h.svc.KmipGet(ctx, actor, user.session, id)
			if err != nil {
				return nil, err
			}
			if err := h.recordOperation(ctx, actor, user, auditlog.EventTypeKmipOperationGet, auditlog.KmipOperationGetEventMetadata{ID: object.ID.String()}); err != nil {
				return nil, err
			}
			return &getObjectRes{ID: object.ID.String(), Value: object.Value, Algorithm: object.Algorithm, KmipMetadata: metadata(object.KmipMetadata)}, nil
		})

	operation(h, r, "/get-attributes", "kmipGetAttributes", "KMIP endpoint for getting attributes of managed object",
		func(ctx context.Context, actor *auth.Identity, user *kmipUser, req *objectIDReq) (*attributesRes, error) {
			id, err := req.objectID()
			if err != nil {
				return nil, err
			}
			object, err := h.svc.KmipGetAttributes(ctx, actor, user.session, id)
			if err != nil {
				return nil, err
			}
			if err := h.recordOperation(ctx, actor, user, auditlog.EventTypeKmipOperationGetAttributes, auditlog.KmipOperationGetAttributesEventMetadata{ID: object.ID.String()}); err != nil {
				return nil, err
			}
			return &attributesRes{
				ID: object.ID.String(), Algorithm: object.Algorithm, IsActive: object.IsActive,
				CreatedAt: timestamp(object.CreatedAt), UpdatedAt: timestamp(object.UpdatedAt), KmipMetadata: metadata(object.KmipMetadata),
			}, nil
		})

	operation(h, r, "/destroy", "kmipDestroy", "KMIP endpoint for destroying managed objects",
		func(ctx context.Context, actor *auth.Identity, user *kmipUser, req *objectIDReq) (*idRes, error) {
			id, err := req.objectID()
			if err != nil {
				return nil, err
			}
			object, err := h.svc.KmipDestroy(ctx, actor, user.session, id)
			if err != nil {
				return nil, err
			}
			if err := h.recordOperation(ctx, actor, user, auditlog.EventTypeKmipOperationDestroy, auditlog.KmipOperationDestroyEventMetadata{ID: object.ID.String()}); err != nil {
				return nil, err
			}
			return &idRes{ID: object.ID.String()}, nil
		})

	operation(h, r, "/activate", "kmipActivate", "KMIP endpoint for activating managed object",
		func(ctx context.Context, actor *auth.Identity, user *kmipUser, req *objectIDReq) (*activateRes, error) {
			id, err := req.objectID()
			if err != nil {
				return nil, err
			}
			object, err := h.svc.KmipActivate(ctx, actor, user.session, id)
			if err != nil {
				return nil, err
			}
			if err := h.recordOperation(ctx, actor, user, auditlog.EventTypeKmipOperationActivate, auditlog.KmipOperationActivateEventMetadata{ID: object.ID.String()}); err != nil {
				return nil, err
			}
			return &activateRes{ID: object.ID.String(), IsActive: object.IsActive}, nil
		})

	operation(h, r, "/revoke", "kmipRevoke", "KMIP endpoint for revoking managed object",
		func(ctx context.Context, actor *auth.Identity, user *kmipUser, req *objectIDReq) (*revokeRes, error) {
			id, err := req.objectID()
			if err != nil {
				return nil, err
			}
			object, err := h.svc.KmipRevoke(ctx, actor, user.session, id)
			if err != nil {
				return nil, err
			}
			if err := h.recordOperation(ctx, actor, user, auditlog.EventTypeKmipOperationRevoke, auditlog.KmipOperationRevokeEventMetadata{ID: object.ID.String()}); err != nil {
				return nil, err
			}
			return &revokeRes{ID: object.ID.String(), UpdatedAt: timestamp(object.UpdatedAt)}, nil
		})

	operation(h, r, "/locate", "kmipLocate", "KMIP endpoint for locating managed objects",
		func(ctx context.Context, actor *auth.Identity, user *kmipUser, _ *route.Empty) (*locateRes, error) {
			objects, err := h.svc.KmipLocate(ctx, actor, user.session)
			if err != nil {
				return nil, err
			}
			res := &locateRes{Objects: make([]locatedObject, len(objects))}
			ids := make([]string, len(objects))
			for i, object := range objects {
				ids[i] = object.ID.String()
				res.Objects[i] = locatedObject{
					ID: ids[i], Name: object.Name, IsActive: object.IsActive, Algorithm: object.Algorithm,
					CreatedAt: timestamp(object.CreatedAt), UpdatedAt: timestamp(object.UpdatedAt), KmipMetadata: metadata(object.KmipMetadata),
				}
			}
			if err := h.recordOperation(ctx, actor, user, auditlog.EventTypeKmipOperationLocate, auditlog.KmipOperationLocateEventMetadata{IDs: ids}); err != nil {
				return nil, err
			}
			return res, nil
		})

	operation(h, r, "/register", "kmipRegister", "KMIP endpoint for registering managed object",
		func(ctx context.Context, actor *auth.Identity, user *kmipUser, req *registerReq) (*idRes, error) {
			var kmipMetadata []byte
			if len(req.Body.KmipMetadata) > 0 && string(req.Body.KmipMetadata) != "null" {
				var object map[string]any
				if err := json.Unmarshal(req.Body.KmipMetadata, &object); err != nil {
					return nil, errutil.Invalid("Expected object", "kmipMetadata")
				}
				kmipMetadata = req.Body.KmipMetadata
			}
			key, err := h.svc.KmipRegister(ctx, actor, user.session, service.RegisterInput{
				Key: req.Body.Key, Name: req.Body.Name, Algorithm: req.Body.Algorithm, KmipMetadata: kmipMetadata,
			})
			if err != nil {
				return nil, err
			}
			if err := h.recordOperation(ctx, actor, user, auditlog.EventTypeKmipOperationRegister, auditlog.KmipOperationRegisterEventMetadata{
				ID: key.ID.String(), Algorithm: req.Body.Algorithm, Name: key.Name,
			}); err != nil {
				return nil, err
			}
			return &idRes{ID: key.ID.String()}, nil
		})
}

// objectID parses the body id the way the TS schema does, so a malformed one is a 422 on the id field.
func (r *objectIDReq) objectID() (uuid.UUID, error) {
	id, err := uuid.Parse(r.Body.ID)
	if err != nil {
		return uuid.Nil, errutil.Invalid("Invalid uuid", "id")
	}
	return id, nil
}
