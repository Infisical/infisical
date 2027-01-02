// Package service streams project events to subscribers over server-sent events.
//
// A subscription is admitted when the actor may follow every event it
// registered for, the organization's plan includes event subscriptions and the
// project has a free connection slot (the cap is shared by every server through
// Redis). While it is open the service filters bus events for it, pings it,
// keeps its slot alive and re-checks its permission, closing it when the
// permission is gone or the slot was lost to another connection.
package service

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/projectevents/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/eventbus"
)

const (
	MaxConnectionsPerProject  = 100
	ConnectionTTL             = 180 * time.Second // must exceed two heartbeats
	heartbeatInterval         = 60 * time.Second
	pingInterval              = 15 * time.Second
	permissionRefreshInterval = 60 * time.Second
	// streamBuffer is how many frames may wait for a slow client before it is dropped.
	streamBuffer = 16

	projectTypeSecretManager = "secret-manager"
	subjectSecretEvents      = "secret-event-subscriptions"
)

var connectionCapMessage = fmt.Sprintf(
	"You have reached your maximum concurrent event subscriptions for this project. Your project supports %d concurrent event subscriptions.",
	MaxConnectionsPerProject,
)

// ConnectionSlotsKey is the Redis sorted set counting a project's open subscriptions.
func ConnectionSlotsKey(projectID string) string {
	return "project-sse-connection-slots:" + projectID
}

// Permission answers whether the actor may follow an event for an environment and secret path.
type Permission interface {
	CanSubscribe(event models.Event, environment, secretPath string) bool
}

// Permissions resolves the actor's current permission in a project; it fails
// when the actor has no access or their session is no longer allowed.
type Permissions interface {
	ProjectPermission(ctx context.Context, actor *auth.Identity, projectID string) (Permission, error)
}

type Plans interface {
	HasEventSubscriptions(ctx context.Context, orgID string) (bool, error)
}

type Environments interface {
	ProjectEnvironmentSlugs(ctx context.Context, projectID string) ([]string, error)
}

// Slots is a capped, expiring set of members shared between servers.
type Slots interface {
	// Claim adds or refreshes member and reports false when the set is full.
	Claim(ctx context.Context, key, member string, limit int, ttl time.Duration) (bool, error)
	Release(ctx context.Context, key, member string) error
}

type Bus interface {
	Publish(ctx context.Context, eventType eventbus.Type, payload any) error
	Subscribe(eventType eventbus.Type, fn eventbus.Subscriber) (unsubscribe func())
}

type Deps struct {
	Permissions  Permissions
	Plans        Plans
	Environments Environments
	Slots        Slots
	Bus          Bus
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
	now    func() time.Time

	mu      sync.Mutex
	streams map[string]*Stream

	stop chan struct{}
	done chan struct{}
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{
		logger:  logger.With(slog.String("service", "projectevents")),
		deps:    deps,
		now:     time.Now,
		streams: make(map[string]*Stream),
	}
}

// Publish tells every server that secrets changed in a project.
func (s *Service) Publish(ctx context.Context, payload *models.Payload) error {
	return s.deps.Bus.Publish(ctx, eventbus.ProjectEvents, payload)
}

// Subscribe opens a stream of the registered events for the actor.
func (s *Service) Subscribe(ctx context.Context, actor *auth.Identity, projectID string, register []models.Registration) (*Stream, error) {
	permission, err := s.deps.Permissions.ProjectPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := s.validateRegistrations(ctx, permission, projectID, register); err != nil {
		return nil, err
	}

	allowed, err := s.deps.Plans.HasEventSubscriptions(ctx, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	if !allowed {
		return nil, errutil.BadRequest("Event subscriptions are not available on your current plan. Please upgrade to access this feature.")
	}

	id := "sse-" + rand.Text()
	claimed, err := s.deps.Slots.Claim(ctx, ConnectionSlotsKey(projectID), id, MaxConnectionsPerProject, ConnectionTTL)
	if err != nil {
		return nil, errutil.InternalServer("Failed to open event subscription").WithErrf("claim SSE slot (project=%s): %w", projectID, err)
	}
	if !claimed {
		return nil, errutil.RateLimit("%s", connectionCapMessage)
	}

	stream := &Stream{
		id:         id,
		projectID:  projectID,
		actor:      actor,
		register:   register,
		permission: permission,
		chunks:     make(chan string, streamBuffer),
		service:    s,
	}
	stream.unsubscribe = s.deps.Bus.Subscribe(eventbus.ProjectEvents, func(_ context.Context, event eventbus.Event) error {
		var payload models.Payload
		if err := json.Unmarshal(event.Payload, &payload); err != nil {
			return fmt.Errorf("decode project event: %w", err)
		}
		stream.deliver(&payload, s.now())
		return nil
	})

	s.mu.Lock()
	s.streams[id] = stream
	s.mu.Unlock()
	return stream, nil
}

// validateRegistrations refuses a registration the actor may not follow. One
// that names no environment must be allowed in every environment of the project.
func (s *Service) validateRegistrations(ctx context.Context, permission Permission, projectID string, register []models.Registration) error {
	var environments []string
	for _, registration := range register {
		if registration.AllEnvironments() {
			var err error
			environments, err = s.deps.Environments.ProjectEnvironmentSlugs(ctx, projectID)
			if err != nil {
				return err
			}
			break
		}
	}

	for _, registration := range register {
		path := registration.PermissionPath()
		if !permission.CanSubscribe(registration.Event, registration.EnvironmentSlug, path) {
			return permissionDenied(registration.Event)
		}
		if !registration.AllEnvironments() {
			continue
		}
		for _, environment := range environments {
			if !permission.CanSubscribe(registration.Event, environment, path) {
				return permissionDenied(registration.Event)
			}
		}
	}
	return nil
}

func permissionDenied(event models.Event) error {
	return errutil.Forbidden("You are not allowed to %s on %s", SubscribeAction(event), subjectSecretEvents).WithName("PermissionDenied")
}

// SubscribeAction is the project permission action that allows following an event.
func SubscribeAction(event models.Event) string {
	switch event {
	case models.SecretCreate:
		return "subscribe-to-creation-events"
	case models.SecretUpdate:
		return "subscribe-to-update-events"
	case models.SecretDelete:
		return "subscribe-to-deletion-events"
	case models.SecretImportMutation:
		return "subscribe-to-import-mutation-events"
	default:
		return ""
	}
}

// Start runs the ping, slot heartbeat and permission refresh timers until Stop.
func (s *Service) Start(ctx context.Context) {
	s.stop = make(chan struct{})
	s.done = make(chan struct{})
	go func() {
		defer close(s.done)
		ping := time.NewTicker(pingInterval)
		heartbeat := time.NewTicker(heartbeatInterval)
		refresh := time.NewTicker(permissionRefreshInterval)
		defer ping.Stop()
		defer heartbeat.Stop()
		defer refresh.Stop()
		for {
			select {
			case <-s.stop:
				return
			case <-ping.C:
				s.pingStreams()
			case <-heartbeat.C:
				s.renewSlots(ctx)
			case <-refresh.C:
				s.refreshPermissions(ctx)
			}
		}
	}()
}

// Stop ends the timers and closes every open stream.
func (s *Service) Stop() {
	if s.stop != nil {
		close(s.stop)
		<-s.done
		s.stop = nil
	}
	for _, stream := range s.openStreams() {
		stream.Close()
	}
}

// ActiveConnections counts this server's open streams of an actor in a project.
func (s *Service) ActiveConnections(projectID string, actor *auth.Identity) int {
	count := 0
	for _, stream := range s.openStreams() {
		if stream.projectID == projectID && stream.actor.ActorID == actor.ActorID {
			count++
		}
	}
	return count
}

func (s *Service) openStreams() []*Stream {
	s.mu.Lock()
	defer s.mu.Unlock()
	streams := make([]*Stream, 0, len(s.streams))
	for _, stream := range s.streams {
		streams = append(streams, stream)
	}
	return streams
}

func (s *Service) pingStreams() {
	for _, stream := range s.openStreams() {
		stream.send(sseEvent{Type: "ping"})
	}
}

// renewSlots claims each stream's slot again rather than extending it, so a
// slot lost to a Redis outage or eviction is counted again, or the stream is
// closed when the project filled up meanwhile.
func (s *Service) renewSlots(ctx context.Context) {
	for _, stream := range s.openStreams() {
		claimed, err := s.deps.Slots.Claim(ctx, ConnectionSlotsKey(stream.projectID), stream.id, MaxConnectionsPerProject, ConnectionTTL)
		if err != nil {
			s.logger.ErrorContext(ctx, "Failed to renew SSE connection slot",
				slog.String("projectId", stream.projectID), slog.String("connectionId", stream.id), slog.Any("error", err))
			continue
		}
		if !claimed {
			stream.send(sseEvent{Type: "error", Data: errorData{Message: connectionCapMessage}})
			stream.Close()
		}
	}
}

func (s *Service) refreshPermissions(ctx context.Context) {
	for _, stream := range s.openStreams() {
		permission, err := s.deps.Permissions.ProjectPermission(ctx, stream.actor, stream.projectID)
		if err == nil {
			err = s.validateRegistrations(ctx, permission, stream.projectID, stream.register)
		}
		if err != nil {
			s.logger.ErrorContext(ctx, "Failed to refresh SSE client permission or permission revoked", slog.Any("error", err))
			stream.send(sseEvent{Type: "error", Data: errorData{Message: "Permission denied or refresh failed"}})
			stream.Close()
			continue
		}
		stream.setPermission(permission)
	}
}

// release forgets a closed stream and frees its slot. The request that opened
// the stream is usually gone by now, so it runs on its own short deadline.
func (s *Service) release(stream *Stream) {
	s.mu.Lock()
	delete(s.streams, stream.id)
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := s.deps.Slots.Release(ctx, ConnectionSlotsKey(stream.projectID), stream.id); err != nil {
		s.logger.ErrorContext(ctx, "Failed to remove SSE connection from keystore", slog.Any("error", err))
	}
}

// Stream is one open subscription.
type Stream struct {
	id          string
	projectID   string
	actor       *auth.Identity
	register    []models.Registration
	chunks      chan string
	unsubscribe func()
	service     *Service

	mu         sync.Mutex
	permission Permission
	closed     bool
}

func (st *Stream) ID() string { return st.id }

// Chunks yields SSE frames ready to write; it is closed when the stream ends.
func (st *Stream) Chunks() <-chan string { return st.chunks }

// Close ends the stream and frees its connection slot. It is safe to call more than once.
func (st *Stream) Close() {
	st.mu.Lock()
	if st.closed {
		st.mu.Unlock()
		return
	}
	st.closed = true
	close(st.chunks)
	st.mu.Unlock()

	st.unsubscribe()
	st.service.release(st)
}

func (st *Stream) setPermission(permission Permission) {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.permission = permission
}

func (st *Stream) deliver(payload *models.Payload, at time.Time) {
	if payload.ProjectID != st.projectID {
		return
	}
	st.mu.Lock()
	permission := st.permission
	st.mu.Unlock()

	wanted := false
	for _, registration := range st.register {
		if registration.Matches(payload) && permission.CanSubscribe(payload.Type, payload.Environment, payload.SecretPath) {
			wanted = true
			break
		}
	}
	if !wanted {
		return
	}
	st.send(sseEvent{
		ID:   strconv.FormatInt(at.UnixMilli(), 10),
		Type: string(payload.Type),
		Data: eventData{ProjectType: projectTypeSecretManager, Data: eventBody{EventType: payload.Type, Payload: clientPayload(payload)}},
	})
}

// send queues a frame; a client too slow to drain its buffer is disconnected.
func (st *Stream) send(event sseEvent) {
	st.mu.Lock()
	if st.closed {
		st.mu.Unlock()
		return
	}
	select {
	case st.chunks <- event.serialize():
		st.mu.Unlock()
	default:
		st.mu.Unlock()
		st.Close()
	}
}

type secretChange struct {
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
	SecretKey   string `json:"secretKey"`
}

type importChange struct {
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
}

func clientPayload(payload *models.Payload) any {
	if !payload.Type.CarriesSecretKeys() {
		return importChange{Environment: payload.Environment, SecretPath: payload.SecretPath}
	}
	changes := make([]secretChange, 0, len(payload.SecretKeys))
	for _, key := range payload.SecretKeys {
		changes = append(changes, secretChange{Environment: payload.Environment, SecretPath: payload.SecretPath, SecretKey: key})
	}
	return changes
}

type eventBody struct {
	EventType models.Event `json:"eventType"`
	Payload   any          `json:"payload"`
}

type eventData struct {
	ProjectType string    `json:"projectType"`
	Data        eventBody `json:"data"`
}

type errorData struct {
	Message string `json:"message"`
}

type sseEvent struct {
	ID   string
	Type string
	Data any
}

func (e sseEvent) serialize() string {
	frame := ""
	if e.ID != "" {
		frame += "id: " + e.ID + "\n"
	}
	if e.Type != "" {
		frame += "event: " + e.Type + "\n"
	}
	if e.Data != nil {
		// Data is always one of the structs above, which cannot fail to encode.
		if data, err := json.Marshal(e.Data); err == nil {
			frame += "data: " + string(data) + "\n"
		}
	}
	return frame + "\n"
}
