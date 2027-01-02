// Package handler declares the audit log stream routes.
// Spec: backend/src/domains/platform/audit-log-storage/ee/router/{audit-log-stream-router,audit-log-stream-endpoints}.ts.
//
// TODO(port): audit-log - log streams (their store, delivery, outbox and providers) are not ported.
// Every route answers 501 so a client sees the gap instead of an empty list or a stream that never
// delivers.
package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// providers maps each provider's URL segment to its name in operation ids.
var providers = []struct{ segment, operationName string }{
	{"azure", "Azure"}, {"custom", "Custom"}, {"datadog", "Datadog"},
	{"splunk", "Splunk"}, {"cribl", "Cribl"}, {"sumo-logic", "SumoLogic"},
}

type streamReq struct {
	LogStreamID uuid.UUID `path:"logStreamId"`
}

func notImplemented[Req any](context.Context, *Req) (*route.Empty, error) {
	return nil, errutil.InternalServer("Audit log streams are not implemented in the Go backend yet").
		WithStatus(http.StatusNotImplemented).WithName("NotImplemented")
}

// Register registers the routes; prefix is /api/v1/audit-log-streams.
func Register(r *route.Router, prefix string) {
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"Audit Log Streams"}

	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: http.MethodGet, Path: prefix + "/options", OperationID: "listAuditLogStreamOptions", Tags: tags,
		RateLimit: route.ReadLimit, Auth: read, Handler: notImplemented[route.Empty],
	})
	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: http.MethodGet, Path: prefix, OperationID: "listAuditLogStreams", Tags: tags,
		RateLimit: route.ReadLimit, Auth: read, Handler: notImplemented[route.Empty],
	})

	for _, provider := range providers {
		prefix, name := prefix+"/"+provider.segment, provider.operationName
		route.Register(r, route.Route[streamReq, route.Empty]{
			Method: http.MethodGet, Path: prefix + "/{logStreamId}", OperationID: "get" + name + "AuditLogStream", Tags: tags,
			RateLimit: route.ReadLimit, Auth: read, Handler: notImplemented[streamReq],
		})
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: http.MethodPost, Path: prefix, OperationID: "create" + name + "AuditLogStream", Tags: tags,
			RateLimit: route.WriteLimit, Auth: write, Handler: notImplemented[route.Empty],
		})
		route.Register(r, route.Route[streamReq, route.Empty]{
			Method: http.MethodPatch, Path: prefix + "/{logStreamId}", OperationID: "update" + name + "AuditLogStream", Tags: tags,
			RateLimit: route.WriteLimit, Auth: write, Handler: notImplemented[streamReq],
		})
		route.Register(r, route.Route[streamReq, route.Empty]{
			Method: http.MethodDelete, Path: prefix + "/{logStreamId}", OperationID: "delete" + name + "AuditLogStream", Tags: tags,
			RateLimit: route.WriteLimit, Auth: write, Handler: notImplemented[streamReq],
		})
	}
}
