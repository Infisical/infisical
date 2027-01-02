// Package handler declares the audit log stream routes.
// Spec: backend/src/domains/platform/audit-log-storage/ee/router/{audit-log-stream-router,audit-log-stream-endpoints,audit-log-stream-schemas}.ts.
package handler

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Recorder writes the audit log of a changed stream.
type Recorder interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

// Sanitizer turns a provider's credentials into what a read shows: write-only values are dropped
// or masked.
type Sanitizer interface {
	Sanitize(credentials json.RawMessage) (any, error)
}

type Handler struct {
	streams    *service.Service
	sanitizers map[models.Provider]Sanitizer
	recorder   Recorder
}

func New(streams *service.Service, sanitizers map[models.Provider]Sanitizer, recorder Recorder) *Handler {
	return &Handler{streams: streams, sanitizers: sanitizers, recorder: recorder}
}

// providerRoutes is what differs between the providers' routes.
type providerRoutes struct {
	provider      models.Provider
	operationName string
	credentials   credentialsSchema
	// acceptsMode is false for Sumo Logic, whose update body has no streamMode.
	acceptsMode bool
}

var providers = []providerRoutes{
	{models.ProviderAzure, "Azure", azureSchema, true},
	{models.ProviderCustom, "Custom", customSchema, true},
	{models.ProviderDatadog, "Datadog", datadogSchema, true},
	{models.ProviderSplunk, "Splunk", splunkSchema, true},
	{models.ProviderCribl, "Cribl", criblSchema, true},
	{models.ProviderSumoLogic, "SumoLogic", sumoLogicSchema, false},
}

const jsTimestamp = "2006-01-02T15:04:05.000Z"

type streamItem struct {
	ID                string          `json:"id"`
	OrgID             string          `json:"orgId"`
	CreatedAt         string          `json:"createdAt"`
	UpdatedAt         string          `json:"updatedAt"`
	StreamMode        string          `json:"streamMode"`
	FailingSince      *string         `json:"failingSince"`
	LastDeliveryError *string         `json:"lastDeliveryError"`
	Filters           json.RawMessage `json:"filters"`
	Provider          string          `json:"provider"`
	Credentials       any             `json:"credentials"`
}

type streamRes struct {
	AuditLogStream streamItem `json:"auditLogStream"`
}

type listRes struct {
	AuditLogStreams []streamItem `json:"auditLogStreams"`
}

type optionItem struct {
	Name     string `json:"name"`
	Provider string `json:"provider"`
}

type optionsRes struct {
	ProviderOptions []optionItem `json:"providerOptions"`
}

type streamReq struct {
	LogStreamID uuid.UUID `path:"logStreamId"`
}

type createReq struct {
	Body struct {
		Credentials json.RawMessage `json:"credentials"`
		Filters     json.RawMessage `json:"filters"`
	}
}

type updateReq struct {
	LogStreamID uuid.UUID `path:"logStreamId"`
	Body        struct {
		Credentials json.RawMessage `json:"credentials"`
		StreamMode  *string         `json:"streamMode" enum:"single,batch"`
		Filters     json.RawMessage `json:"filters"`
	}
}

func (h *Handler) item(view *service.View) (streamItem, error) {
	stream := view.Stream
	credentials, err := h.sanitizers[stream.Provider()].Sanitize(view.Credentials)
	if err != nil {
		return streamItem{}, errutil.InternalServer("Failed to read audit log stream credentials").WithErr(err)
	}
	item := streamItem{
		ID: stream.ID().String(), OrgID: stream.OrgID().String(),
		CreatedAt: stream.CreatedAt().UTC().Format(jsTimestamp), UpdatedAt: stream.UpdatedAt().UTC().Format(jsTimestamp),
		StreamMode: string(stream.Mode()), LastDeliveryError: stream.LastDeliveryError(),
		Filters: stream.Filters().JSON(), Provider: string(stream.Provider()), Credentials: credentials,
	}
	if item.Filters == nil {
		item.Filters = json.RawMessage("null")
	}
	if failingSince := stream.FailingSince(); failingSince != nil {
		formatted := failingSince.UTC().Format(jsTimestamp)
		item.FailingSince = &formatted
	}
	return item, nil
}

func (h *Handler) changed(changed *service.Changed) (*streamRes, error) {
	item, err := h.item(&changed.View)
	if err != nil {
		return nil, err
	}
	return &streamRes{AuditLogStream: item}, nil
}

// Register registers the routes; prefix is /api/v1/audit-log-streams.
//
// TODO(port): auth - TS also accepts OAUTH on the read routes.
// TODO(port): telemetry - TS records AuditLogStreamCreated/Updated/Deleted product analytics.
func (h *Handler) Register(r *route.Router, prefix string) {
	modes := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"Audit Log Streams"}

	route.Register(r, route.Route[route.Empty, optionsRes]{
		Method: http.MethodGet, Path: prefix + "/options", OperationID: "listAuditLogStreamOptions", Tags: tags,
		RateLimit: route.ReadLimit, Auth: modes,
		Handler: func(context.Context, *route.Empty) (*optionsRes, error) {
			res := &optionsRes{ProviderOptions: []optionItem{}}
			for _, option := range h.streams.ProviderOptions() {
				res.ProviderOptions = append(res.ProviderOptions, optionItem{Name: option.Name, Provider: string(option.Provider)})
			}
			return res, nil
		},
	})
	route.Register(r, route.Route[route.Empty, listRes]{
		Method: http.MethodGet, Path: prefix, OperationID: "listAuditLogStreams", Tags: tags,
		RateLimit: route.ReadLimit, Auth: modes,
		Handler: func(ctx context.Context, _ *route.Empty) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			views, err := h.streams.List(ctx, actor)
			if err != nil {
				return nil, err
			}
			res := &listRes{AuditLogStreams: make([]streamItem, 0, len(views))}
			for _, view := range views {
				item, err := h.item(view)
				if err != nil {
					return nil, err
				}
				res.AuditLogStreams = append(res.AuditLogStreams, item)
			}
			return res, nil
		},
	})

	for _, p := range providers {
		h.registerProvider(r, prefix+"/"+string(p.provider), p, modes, tags)
	}
}

func (h *Handler) registerProvider(r *route.Router, prefix string, p providerRoutes, modes route.AuthSpec, tags []string) {
	route.Register(r, route.Route[streamReq, streamRes]{
		Method: http.MethodGet, Path: prefix + "/{logStreamId}", OperationID: "get" + p.operationName + "AuditLogStream", Tags: tags,
		RateLimit: route.ReadLimit, Auth: modes,
		Handler: func(ctx context.Context, req *streamReq) (*streamRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			view, err := h.streams.Get(ctx, actor, req.LogStreamID, p.provider)
			if err != nil {
				return nil, err
			}
			item, err := h.item(view)
			if err != nil {
				return nil, err
			}
			return &streamRes{AuditLogStream: item}, nil
		},
	})

	route.Register(r, route.Route[createReq, streamRes]{
		Method: http.MethodPost, Path: prefix, OperationID: "create" + p.operationName + "AuditLogStream", Tags: tags,
		RateLimit: route.WriteLimit, Auth: modes,
		Handler: func(ctx context.Context, req *createReq) (*streamRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			credentials, filters, err := parseBody(p.credentials, req.Body.Credentials, req.Body.Filters)
			if err != nil {
				return nil, err
			}
			in := &service.CreateInput{Provider: p.provider, Credentials: credentials}
			if filters != nil {
				in.Filters = *filters
			}
			changed, err := h.streams.Create(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeCreateAuditLogStream,
				Metadata: auditlog.CreateAuditLogStreamEventMetadata{
					LogStreamID: changed.Stream.ID().String(), Provider: string(p.provider), DestinationHost: changed.DestinationHost,
					Filters: createdFilters(changed.Stream.Filters()),
				},
			}})
			return h.changed(changed)
		},
	})

	route.Register(r, route.Route[updateReq, streamRes]{
		Method: http.MethodPatch, Path: prefix + "/{logStreamId}", OperationID: "update" + p.operationName + "AuditLogStream", Tags: tags,
		RateLimit: route.WriteLimit, Auth: modes,
		Handler: func(ctx context.Context, req *updateReq) (*streamRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			credentials, filters, err := parseBody(p.credentials, req.Body.Credentials, req.Body.Filters)
			if err != nil {
				return nil, err
			}
			in := &service.UpdateInput{ID: req.LogStreamID, Provider: p.provider, Credentials: credentials, Filters: filters}
			if p.acceptsMode && req.Body.StreamMode != nil {
				in.Mode = models.Mode(*req.Body.StreamMode)
				if in.Mode != models.ModeSingle && in.Mode != models.ModeBatch {
					return nil, &errutil.ValidationError{Issues: []errutil.Issue{{
						Code:    "invalid_enum_value",
						Message: "Invalid enum value. Expected 'single' | 'batch', received '" + *req.Body.StreamMode + "'",
						Path:    []any{"streamMode"},
					}}}
				}
			}
			changed, err := h.streams.Update(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeUpdateAuditLogStream,
				Metadata: auditlog.UpdateAuditLogStreamEventMetadata{
					LogStreamID: changed.Stream.ID().String(), Provider: string(p.provider), DestinationHost: changed.DestinationHost,
					Filters: updatedFilters(changed.Stream.Filters()),
				},
			}})
			return h.changed(changed)
		},
	})

	route.Register(r, route.Route[streamReq, streamRes]{
		Method: http.MethodDelete, Path: prefix + "/{logStreamId}", OperationID: "delete" + p.operationName + "AuditLogStream", Tags: tags,
		RateLimit: route.WriteLimit, Auth: modes,
		Handler: func(ctx context.Context, req *streamReq) (*streamRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			changed, err := h.streams.Delete(ctx, actor, req.LogStreamID, p.provider)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeDeleteAuditLogStream,
				Metadata: auditlog.DeleteAuditLogStreamEventMetadata{
					LogStreamID: changed.Stream.ID().String(), Provider: string(p.provider), DestinationHost: changed.DestinationHost,
				},
			}})
			return h.changed(changed)
		},
	})
}

func productNames(filters models.Filters) []string {
	products := filters.Products()
	names := make([]string, 0, len(products))
	for _, product := range products {
		names = append(names, string(product))
	}
	return names
}

func createdFilters(filters models.Filters) *auditlog.CreateAuditLogStreamEventMetadataFilters {
	if filters.JSON() == nil {
		return nil
	}
	out := &auditlog.CreateAuditLogStreamEventMetadataFilters{Products: productNames(filters)}
	if activity := filters.SessionActivity(); activity != nil {
		out.PamSessionActivity = &auditlog.CreateAuditLogStreamEventMetadataFiltersPamSessionActivity{IncludeOutput: activity.IncludeOutput}
	}
	return out
}

func updatedFilters(filters models.Filters) *auditlog.UpdateAuditLogStreamEventMetadataFilters {
	if filters.JSON() == nil {
		return nil
	}
	out := &auditlog.UpdateAuditLogStreamEventMetadataFilters{Products: productNames(filters)}
	if activity := filters.SessionActivity(); activity != nil {
		out.PamSessionActivity = &auditlog.UpdateAuditLogStreamEventMetadataFiltersPamSessionActivity{IncludeOutput: activity.IncludeOutput}
	}
	return out
}
