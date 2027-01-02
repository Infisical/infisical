package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type messageRes struct {
	Message string `json:"message"`
}

type removeCertificatesReq struct {
	PkiSyncID string `path:"pkiSyncId"`
	Body      struct {
		RemovalOptions json.RawMessage `json:"removalOptions"`
	}
}

// triggerSyncID parses the path id; TS takes any string and the lookup then misses.
func triggerSyncID(raw string) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if err != nil {
		return uuid.Nil, errutil.NotFound("PKI sync not found")
	}
	return id, nil
}

func (h *Handler) registerTriggers(r *route.Router, o models.Option, withIDs operationIDs) {
	name := opName(o.Destination)
	trigger := func(run func(ctx context.Context, actor *auth.Identity, id uuid.UUID) (string, error)) func(context.Context, *syncIDReq) (*messageRes, error) {
		return func(ctx context.Context, req *syncIDReq) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			id, err := triggerSyncID(req.PkiSyncID)
			if err != nil {
				return nil, err
			}
			message, err := run(ctx, actor, id)
			if err != nil {
				return nil, err
			}
			return &messageRes{Message: message}, nil
		}
	}
	route.Register(r, route.Route[syncIDReq, messageRes]{
		Method: http.MethodPost, Path: "/{pkiSyncId}/sync", OperationID: withIDs.id("sync" + name + "PkiSync"), Tags: tags,
		Description: "Trigger a sync for the specified " + o.Name + " PKI Sync.", RateLimit: route.WriteLimit, Auth: allModes,
		Handler: trigger(h.svc.TriggerSync),
	})
	if o.CanImportCertificates {
		route.Register(r, route.Route[syncIDReq, messageRes]{
			Method: http.MethodPost, Path: "/{pkiSyncId}/import", OperationID: withIDs.id("import" + name + "PkiSyncCertificates"), Tags: tags,
			Description: "Import certificates from the specified " + o.Name + " PKI Sync destination.", RateLimit: route.WriteLimit, Auth: allModes,
			Handler: trigger(h.svc.TriggerImport),
		})
	}
	if !o.CanRemoveCertificates {
		return
	}
	route.Register(r, route.Route[removeCertificatesReq, messageRes]{
		Method: http.MethodPost, Path: "/{pkiSyncId}/remove-certificates", OperationID: withIDs.id("remove" + name + "PkiSyncCertificates"), Tags: tags,
		Description: "Remove certificates from the specified " + o.Name + " PKI Sync destination.", RateLimit: route.WriteLimit, Auth: allModes,
		Handler: func(ctx context.Context, req *removeCertificatesReq) (*messageRes, error) {
			if jsTruthy(req.Body.RemovalOptions) {
				return nil, errutil.BadRequest("%s PKI syncs don't accept removal options.", o.Name)
			}
			return trigger(h.svc.TriggerRemove)(ctx, &syncIDReq{PkiSyncID: req.PkiSyncID})
		},
	})
}

// jsTruthy reports whether a JSON value is truthy in JavaScript, as the TS handler's check is.
func jsTruthy(raw json.RawMessage) bool {
	switch v := strings.TrimSpace(string(raw)); v {
	case "", "null", "false", "0", "-0", `""`:
		return false
	default:
		var n float64
		if json.Unmarshal(raw, &n) == nil {
			return n != 0
		}
		return true
	}
}
