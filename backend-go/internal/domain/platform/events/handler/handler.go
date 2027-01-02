// Package handler serves /api/v1/events: the server-sent-events stream a client
// opens to follow changes in a project.
//
// The stream itself (permission checks, per-project connection cap, filtering,
// pings) belongs to the project-events capability; this package only declares
// the route and copies what that capability emits to the HTTP response until
// the client disconnects or the connection reaches its maximum age.
package handler

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// ConnectionTimeout is how long one subscription may stay open; clients reconnect after it.
const ConnectionTimeout = time.Hour

// Registration is one event a client wants, optionally narrowed to an
// environment and a secret path glob.
type Registration struct {
	Event string
	// HasConditions is false when the client sent no conditions object.
	HasConditions   bool
	SecretPath      string
	EnvironmentSlug *string
}

// Stream is an open subscription. Chunks yields SSE frames ready to write and
// is closed when the subscription ends on the server side. Close releases the
// subscription and is safe to call more than once.
type Stream interface {
	Chunks() <-chan string
	Close()
}

// Subscriber opens a project-events stream for the actor, or rejects it.
type Subscriber interface {
	Subscribe(ctx context.Context, actor *auth.Identity, projectID string, register []Registration) (Stream, error)
}

type Handler struct {
	subscriber Subscriber
	timeout    time.Duration
}

func New(subscriber Subscriber) *Handler {
	return &Handler{subscriber: subscriber, timeout: ConnectionTimeout}
}

type conditionsBody struct {
	SecretPath      *string `json:"secretPath"`
	EnvironmentSlug *string `json:"environmentSlug"`
}

type registerBody struct {
	Event      string          `json:"event" validate:"required,oneof=secret:create secret:update secret:delete secret:import-mutation" enum:"secret:create,secret:update,secret:delete,secret:import-mutation"`
	Conditions *conditionsBody `json:"conditions"`
}

type subscribeReq struct {
	Body struct {
		ProjectID *string        `json:"projectId" validate:"required" doc:"The ID of the project to subscribe to events for."`
		Register  []registerBody `json:"register" validate:"required,min=1,max=10,dive"`
	}
}

// eventStream is the route's response: it writes the SSE headers and then the
// stream's frames, flushing each one.
type eventStream struct {
	stream  Stream
	timeout time.Duration
}

func (s *eventStream) Respond(w http.ResponseWriter, r *http.Request) error {
	defer s.stream.Close()

	controller := http.NewResponseController(w)
	// The server's write timeout is for ordinary responses; this one stays open.
	if err := controller.SetWriteDeadline(time.Time{}); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return err
	}

	header := w.Header()
	header.Set("Cache-Control", "no-cache")
	header.Set("Content-Type", "text/event-stream")
	header.Set("Connection", "keep-alive")
	header.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	if err := controller.Flush(); err != nil {
		return nil
	}

	expired := time.NewTimer(s.timeout)
	defer expired.Stop()
	for {
		select {
		case <-r.Context().Done():
			return nil
		case <-expired.C:
			return nil
		case chunk, open := <-s.stream.Chunks():
			if !open {
				return nil
			}
			// The status line is out, so a failed write can only mean the client left.
			if _, err := w.Write([]byte(chunk)); err != nil {
				return nil
			}
			if err := controller.Flush(); err != nil {
				return nil
			}
		}
	}
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[subscribeReq, eventStream]{
		Method:      http.MethodPost,
		Path:        "/subscribe/project-events",
		OperationID: "subscribeToProjectEvents",
		Description: "Subscribe to project events",
		Tags:        []string{"Event Subscriptions"},
		RateLimit:   route.ReadLimit,
		// TODO(port): auth — add the OAuth mode once platform/auth has it (TS: JWT, IDENTITY_ACCESS_TOKEN, OAUTH).
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *subscribeReq) (*eventStream, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			register := make([]Registration, 0, len(req.Body.Register))
			for _, entry := range req.Body.Register {
				registration := Registration{Event: entry.Event}
				if entry.Conditions != nil {
					registration.HasConditions = true
					registration.SecretPath = "/"
					if entry.Conditions.SecretPath != nil {
						registration.SecretPath = *entry.Conditions.SecretPath
					}
					registration.EnvironmentSlug = entry.Conditions.EnvironmentSlug
				}
				register = append(register, registration)
			}
			stream, err := h.subscriber.Subscribe(ctx, actor, strings.TrimSpace(*req.Body.ProjectID), register)
			if err != nil {
				return nil, err
			}
			return &eventStream{stream: stream, timeout: h.timeout}, nil
		},
	})
}
