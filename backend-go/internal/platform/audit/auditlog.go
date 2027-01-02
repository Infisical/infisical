package auditlog

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/queue"
)

// ProjectConfig is what recording needs to know about a project.
type ProjectConfig struct {
	OrgID         string
	Name          string
	RetentionDays *int
}

// RecordingSettings are an organization's (and project's) effective event-class switches.
type RecordingSettings struct {
	UsesNewPrivilegeSystem bool
	EventClasses           EventClassSwitches
}

// ConfigSource answers what the recorder does not own: the plan's retention, the project, and the
// event-class switches.
type ConfigSource interface {
	// PlanRetentionDays is nil when the plan keeps logs forever.
	PlanRetentionDays(ctx context.Context, orgID string) (*int, error)
	// Project returns nil when the project does not exist.
	Project(ctx context.Context, projectID string) (*ProjectConfig, error)
	// RecordingSettings returns nil when the settings cannot be read; every event is then recorded.
	RecordingSettings(ctx context.Context, orgID, projectID string) (*RecordingSettings, error)
}

type appender interface {
	Append(ctx context.Context, entry *Entry) error
}

// Deps are the service's dependencies.
type Deps struct {
	Buffer   appender
	Source   ConfigSource
	KeyStore CollapseKeyStore
	// Queue runs the delayed flush of collapsed repeats.
	Queue *queue.Service
	// GenerationDisabled is DISABLE_AUDIT_LOG_GENERATION: nothing is recorded.
	GenerationDisabled bool
	// TimeOrderedIDs gives entries UUIDv7 ids, which ClickHouse sorts and deduplicates on.
	TimeOrderedIDs bool
}

// Service records audit logs.
type Service struct {
	logger  *slog.Logger
	deps    *Deps
	flushes flushScheduler
	now     func() time.Time
}

func NewService(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	s := &Service{
		logger: logger.With(slog.String("service", "auditlog")),
		deps:   deps,
		now:    time.Now,
	}
	if deps.Queue != nil {
		s.flushes = queueFlushScheduler{queue: deps.Queue}
		queue.RegisterHandler(deps.Queue, taskCollapsedFlush, s.flushCollapsedRepeats)
	}
	return s
}

// RecordInput is one event to record for the acting identity.
type RecordInput struct {
	Event Event
	// ProjectID is set for a project event. A project outside the actor's organization is refused.
	ProjectID string
	// Actor overrides the actor built from the identity.
	Actor *Actor
	// IPAddress, UserAgent and UserAgentType override the identity's when set.
	IPAddress     string
	UserAgent     string
	UserAgentType string
}

// errRecordingRefused marks an event refused because its project is not in the actor's organization.
var errRecordingRefused = errors.New("audit-log: recording refused")

// Record writes an audit log at most once and never fails the caller: a failure is logged and the
// event is dropped. Call it after the transaction that did the work has committed.
func (s *Service) Record(ctx context.Context, actor *auth.Identity, in *RecordInput) {
	if err := s.RecordOrFail(ctx, actor, in); err != nil {
		reason := "ingest_stream_push_failed"
		if errors.Is(err, errRecordingRefused) {
			reason = "recording_refused"
		}
		s.logger.ErrorContext(ctx, "audit-log: dropped audit log",
			slog.String("event", string(in.Event.Type)), slog.String("reason", reason),
			slog.String("orgId", orgIDOf(actor)), slog.String("projectId", in.ProjectID), slog.Any("error", err))
	}
}

// RecordOrFail is Record for callers that must know the event was buffered.
func (s *Service) RecordOrFail(ctx context.Context, actor *auth.Identity, in *RecordInput) error {
	if s.deps.GenerationDisabled {
		return nil
	}
	orgID := orgIDOf(actor)
	retentionDays, err := s.deps.Source.PlanRetentionDays(ctx, orgID)
	if err != nil {
		return err
	}
	policy := Policy{RetentionDays: retentionDays}
	var projectName string
	if in.ProjectID != "" {
		project, err := s.deps.Source.Project(ctx, in.ProjectID)
		if err != nil {
			return err
		}
		if project == nil || project.OrgID != orgID {
			return errutil.NotFound("Project with ID '%s' not found in organization '%s'", in.ProjectID, orgID).WithErr(errRecordingRefused)
		}
		policy.ProjectRetentionDays = project.RetentionDays
		projectName = project.Name
	}
	if NeedsEventClasses(in.Event.Type) {
		policy.EventClasses, err = s.eventClasses(ctx, orgID, in.ProjectID)
		if err != nil {
			return err
		}
	}

	var recordedActor Actor
	if in.Actor != nil {
		recordedActor = *in.Actor
	} else {
		recordedActor, err = ActorFromIdentity(actor)
		if err != nil {
			return err
		}
		recordedActor = recordedActor.withPermission(PermissionMetadataFromContext(ctx))
	}
	entryInput := &NewEntryInput{
		OrgID: orgID, ProjectID: in.ProjectID, ProjectName: projectName,
		Actor: recordedActor, Event: in.Event,
		IPAddress: in.IPAddress, UserAgent: in.UserAgent, UserAgentType: in.UserAgentType,
		Policy: policy,
	}
	if actor != nil {
		entryInput.IPAddress = firstNonEmpty(in.IPAddress, actor.IPAddress)
		entryInput.UserAgent = firstNonEmpty(in.UserAgent, actor.UserAgent)
		entryInput.UserAgentType = firstNonEmpty(in.UserAgentType, actor.UserAgentType)
	}
	return s.append(ctx, entryInput)
}

// ResolvedInput is an event whose organization, project and policy the caller already resolved.
type ResolvedInput struct {
	OrgID         string
	ProjectID     string
	ProjectName   string
	Policy        Policy
	Event         Event
	Actor         Actor
	IPAddress     string
	UserAgent     string
	UserAgentType string
}

// RecordResolved buffers an event without looking anything up.
func (s *Service) RecordResolved(ctx context.Context, in *ResolvedInput) error {
	if s.deps.GenerationDisabled {
		return nil
	}
	return s.append(ctx, &NewEntryInput{
		OrgID: in.OrgID, ProjectID: in.ProjectID, ProjectName: in.ProjectName,
		Actor: in.Actor, Event: in.Event,
		IPAddress: in.IPAddress, UserAgent: in.UserAgent, UserAgentType: in.UserAgentType,
		Policy: in.Policy,
	})
}

func (s *Service) append(ctx context.Context, in *NewEntryInput) error {
	in.CreatedAt = s.now()
	id, err := s.nextID()
	if err != nil {
		return err
	}
	in.ID = id
	entry, err := NewEntry(in)
	if err != nil || entry == nil {
		return err
	}
	return s.deps.Buffer.Append(ctx, entry)
}

func (s *Service) nextID() (string, error) {
	if !s.deps.TimeOrderedIDs {
		return uuid.NewString(), nil
	}
	id, err := uuid.NewV7()
	if err != nil {
		return "", err
	}
	return id.String(), nil
}

func (s *Service) eventClasses(ctx context.Context, orgID, projectID string) (*EventClassSwitches, error) {
	settings, err := s.deps.Source.RecordingSettings(ctx, orgID, projectID)
	if err != nil || settings == nil {
		return nil, err
	}
	return &settings.EventClasses, nil
}

func orgIDOf(actor *auth.Identity) string {
	if actor == nil || actor.OrgID == uuid.Nil {
		return ""
	}
	return actor.OrgID.String()
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

type permissionMetadataKey struct{}

// WithPermissionMetadata attaches the actor's permission attributes in the project the request
// acts in, so events recorded later in the request carry them.
func WithPermissionMetadata(ctx context.Context, metadata map[string]any) context.Context {
	return context.WithValue(ctx, permissionMetadataKey{}, metadata)
}

func PermissionMetadataFromContext(ctx context.Context) map[string]any {
	metadata, _ := ctx.Value(permissionMetadataKey{}).(map[string]any) //nolint:errcheck // absent means no permission metadata
	return metadata
}
