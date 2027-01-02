package auditlog

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/queue"
)

// CreateAuditLogDTO is an event recorded by code that names the organization or project itself
// instead of acting as an identity (createAuditLog in the TypeScript backend).
type CreateAuditLogDTO struct {
	Event         Event      `json:"event"`
	Actor         Actor      `json:"actor"`
	OrgID         *uuid.UUID `json:"orgId,omitempty"`
	ProjectID     *string    `json:"projectId,omitempty"`
	IPAddress     string     `json:"ipAddress,omitempty"`
	UserAgent     string     `json:"userAgent,omitempty"`
	UserAgentType string     `json:"userAgentType,omitempty"`
}

func (dto *CreateAuditLogDTO) orgID() string {
	if dto.OrgID == nil || *dto.OrgID == uuid.Nil {
		return ""
	}
	return dto.OrgID.String()
}

func (dto *CreateAuditLogDTO) projectID() string {
	if dto.ProjectID == nil {
		return ""
	}
	return *dto.ProjectID
}

// CreateAuditLog records an event under the DTO's organization, or its project's. Only a DTO
// naming neither is an error; a failure to buffer is logged and the event dropped.
func (s *Service) CreateAuditLog(ctx context.Context, dto *CreateAuditLogDTO) error {
	if s.deps.GenerationDisabled {
		return nil
	}
	// A universal-auth login can fail before the organization is known.
	if dto.Event.Type != EventTypeLoginIdentityUniversalAuth && dto.projectID() == "" && dto.orgID() == "" {
		return errutil.BadRequest("Must specify either project id or org id")
	}
	withPermission := *dto
	withPermission.Actor = dto.Actor.withPermission(PermissionMetadataFromContext(ctx))
	if err := s.pushToLog(ctx, &withPermission); err != nil {
		s.logger.ErrorContext(ctx, "audit-log: dropped audit log",
			slog.String("event", string(dto.Event.Type)), slog.String("orgId", dto.orgID()),
			slog.String("projectId", dto.projectID()), slog.Any("error", err))
	}
	return nil
}

func (s *Service) pushToLog(ctx context.Context, dto *CreateAuditLogDTO) error {
	orgID, projectID := dto.orgID(), dto.projectID()
	if orgID == "" && projectID == "" {
		s.logger.WarnContext(ctx, "audit-log: skipped audit log without organization or project", slog.String("event", string(dto.Event.Type)))
		return nil
	}
	var project *ProjectConfig
	if projectID != "" {
		found, err := s.deps.Source.Project(ctx, projectID)
		if err != nil {
			return err
		}
		// A project of another organization is treated as missing, so a wrong id cannot write
		// into another tenant's log.
		if found != nil && (orgID == "" || found.OrgID == orgID) {
			project = found
		}
		if project == nil && orgID == "" {
			s.logger.WarnContext(ctx, "audit-log: skipped audit log for unknown project", slog.String("event", string(dto.Event.Type)), slog.String("projectId", projectID))
			return nil
		}
	}
	if orgID == "" {
		orgID = project.OrgID
	}

	retentionDays, err := s.deps.Source.PlanRetentionDays(ctx, orgID)
	if err != nil {
		return err
	}
	in := &ResolvedInput{
		OrgID: orgID, ProjectID: projectID, Policy: Policy{RetentionDays: retentionDays},
		Event: dto.Event, Actor: dto.Actor,
		IPAddress: dto.IPAddress, UserAgent: dto.UserAgent, UserAgentType: dto.UserAgentType,
	}
	if project != nil {
		in.ProjectName = project.Name
		in.Policy.ProjectRetentionDays = project.RetentionDays
	}
	if NeedsEventClasses(dto.Event.Type) {
		in.Policy.EventClasses, err = s.eventClasses(ctx, orgID, projectID)
		if err != nil {
			return err
		}
	}
	return s.RecordResolved(ctx, in)
}

// CollapseKeyStore is the Redis state behind collapsed recording.
type CollapseKeyStore interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiryNX(ctx context.Context, key string, expiry time.Duration, value string) (bool, error)
	IncrementBy(ctx context.Context, key string, value int64) (int64, error)
	SetExpiry(ctx context.Context, key string, expiry time.Duration) (bool, error)
	DeleteItem(ctx context.Context, key string) (int64, error)
}

const (
	// DefaultCollapseWindow is how long repeats of one event are folded into a single log.
	DefaultCollapseWindow = 60 * time.Second
	// The flush runs after the window key expired, so it only counts repeats from that window.
	collapseFlushGrace    = 2 * time.Second
	collapseFlushAttempts = 5
)

// Pods of the TypeScript backend share these keys.
func collapseWindowKey(collapseKey string) string { return "audit-log-collapse-window-" + collapseKey }
func collapseCountKey(collapseKey, windowStart string) string {
	return "audit-log-collapse-count-" + collapseKey + "-" + windowStart
}

// collapsedFlush is the delayed job that records how many repeats a window suppressed.
type collapsedFlush struct {
	CreateAuditLogDTO
	CollapseKey string `json:"collapseKey"`
	WindowStart string `json:"windowStart"`
	WindowEnd   string `json:"windowEnd"`
}

var taskCollapsedFlush = queue.NewTask[*collapsedFlush]("audit-log-collapsed-flush")

type flushScheduler interface {
	ScheduleFlush(ctx context.Context, flush *collapsedFlush, delay time.Duration) error
}

type queueFlushScheduler struct{ queue *queue.Service }

func (q queueFlushScheduler) ScheduleFlush(ctx context.Context, flush *collapsedFlush, delay time.Duration) error {
	return queue.Enqueue(ctx, q.queue, taskCollapsedFlush, flush, queue.WithProcessIn(delay), queue.WithMaxRetry(collapseFlushAttempts))
}

// CreateCollapsedAuditLog records the first event of a window and counts the repeats; when the
// window closes, one more log says how many were suppressed. keyParts identify what counts as a
// repeat (nil entries are kept, as JSON null). A zero window is DefaultCollapseWindow.
func (s *Service) CreateCollapsedAuditLog(ctx context.Context, dto *CreateAuditLogDTO, keyParts []any, window time.Duration) error {
	if s.deps.GenerationDisabled {
		return nil
	}
	if window == 0 {
		window = DefaultCollapseWindow
	}
	collapseKey, err := collapseKeyOf(dto.Event.Type, keyParts)
	if err != nil {
		return err
	}
	return s.collapse(ctx, dto, collapseKey, window, false)
}

// The counter is keyed by the window start, so a late flush never picks up the next window's repeats.
func (s *Service) collapse(ctx context.Context, dto *CreateAuditLogDTO, collapseKey string, window time.Duration, isRetry bool) error {
	windowKey := collapseWindowKey(collapseKey)
	start := s.now().UTC()
	windowStart := start.Format(isoMillis)
	acquired, err := s.deps.KeyStore.SetItemWithExpiryNX(ctx, windowKey, window, windowStart)
	if err != nil {
		return err
	}
	if !acquired {
		openWindowStart, err := s.deps.KeyStore.GetItem(ctx, windowKey)
		if err != nil {
			return err
		}
		if openWindowStart == "" {
			// The window closed between the two calls.
			if !isRetry {
				return s.collapse(ctx, dto, collapseKey, window, true)
			}
			return s.CreateAuditLog(ctx, dto)
		}
		countKey := collapseCountKey(collapseKey, openWindowStart)
		if _, err := s.deps.KeyStore.IncrementBy(ctx, countKey, 1); err != nil {
			return err
		}
		_, err = s.deps.KeyStore.SetExpiry(ctx, countKey, window*10)
		return err
	}

	if err := s.CreateAuditLog(ctx, dto); err != nil {
		return err
	}
	flush := &collapsedFlush{
		CreateAuditLogDTO: *dto, CollapseKey: collapseKey,
		WindowStart: windowStart, WindowEnd: start.Add(window).Format(isoMillis),
	}
	// The job has no request, so it carries the actor's permission attributes itself.
	flush.Actor = dto.Actor.withPermission(PermissionMetadataFromContext(ctx))
	if err := s.flushes.ScheduleFlush(ctx, flush, window+collapseFlushGrace); err != nil {
		if _, deleteErr := s.deps.KeyStore.DeleteItem(ctx, windowKey); deleteErr != nil {
			s.logger.WarnContext(ctx, "audit-log: failed to reopen collapse window", slog.Any("error", deleteErr))
		}
		return fmt.Errorf("schedule collapsed audit log flush: %w", err)
	}
	return nil
}

// flushCollapsedRepeats returns an error when buffering fails so the job retries instead of
// losing the window's repeats.
func (s *Service) flushCollapsedRepeats(ctx context.Context, flush *collapsedFlush) error {
	count, err := s.deps.KeyStore.GetItem(ctx, collapseCountKey(flush.CollapseKey, flush.WindowStart))
	if err != nil {
		return err
	}
	suppressedRepeats, _ := strconv.Atoi(count) //nolint:errcheck // an absent or unreadable counter means no repeats
	if suppressedRepeats == 0 {
		return nil
	}
	metadata, err := metadataAsMap(flush.Event.Metadata)
	if err != nil {
		return err
	}
	metadata["suppressedRepeats"] = suppressedRepeats
	metadata["suppressedFrom"] = flush.WindowStart
	metadata["suppressedUntil"] = flush.WindowEnd
	dto := flush.CreateAuditLogDTO
	dto.Event = Event{Type: flush.Event.Type, Metadata: metadata}
	return s.pushToLog(ctx, &dto)
}

func metadataAsMap(metadata any) (map[string]any, error) {
	encoded, err := json.Marshal(metadata)
	if err != nil {
		return nil, err
	}
	out := map[string]any{}
	if err := json.Unmarshal(encoded, &out); err != nil {
		return nil, fmt.Errorf("collapsed audit log metadata is not an object: %w", err)
	}
	return out, nil
}

// collapseKeyOf hashes [eventType, ...parts] the way generateCacheKeyFromData does in the
// TypeScript backend (SHA-256 of JSON.stringify, URL-safe base64 without padding), so both
// backends collapse into the same window during a rolling deploy.
func collapseKeyOf(eventType EventType, parts []any) (string, error) {
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(append([]any{string(eventType)}, parts...)); err != nil {
		return "", fmt.Errorf("encode collapse key: %w", err)
	}
	sum := sha256.Sum256(bytes.TrimSuffix(encoded.Bytes(), []byte("\n")))
	return base64.RawURLEncoding.EncodeToString(sum[:]), nil
}

// PermissionDeniedInput is a refused request to record.
type PermissionDeniedInput struct {
	OrgID         string
	ProjectID     string
	Metadata      PermissionDeniedEventMetadata
	Actor         Actor
	IPAddress     string
	UserAgent     string
	UserAgentType string
}

// RecordPermissionDenied records a permission denial, collapsing repeats of the same denial. It
// runs while an error response is being written, so it never fails: errors are logged.
func (s *Service) RecordPermissionDenied(ctx context.Context, in *PermissionDeniedInput) {
	if s.deps.GenerationDisabled {
		return
	}
	if err := s.recordPermissionDenied(ctx, in); err != nil {
		s.logger.WarnContext(ctx, "audit-log: failed to record permission denial",
			slog.String("orgId", in.OrgID), slog.Any("error", err))
	}
}

func (s *Service) recordPermissionDenied(ctx context.Context, in *PermissionDeniedInput) error {
	settings, err := s.deps.Source.RecordingSettings(ctx, in.OrgID, in.ProjectID)
	if err != nil {
		return err
	}
	if settings == nil || !settings.UsesNewPrivilegeSystem || !settings.EventClasses.Authorization {
		return nil
	}
	retentionDays, err := s.deps.Source.PlanRetentionDays(ctx, in.OrgID)
	if err != nil {
		return err
	}
	if !(Policy{RetentionDays: retentionDays}).KeepsLogs() {
		return nil
	}
	orgID, err := uuid.Parse(in.OrgID)
	if err != nil {
		return fmt.Errorf("permission denial organization id: %w", err)
	}
	dto := &CreateAuditLogDTO{
		Event: Event{Type: EventTypePermissionDenied, Metadata: in.Metadata},
		Actor: in.Actor, OrgID: &orgID,
		IPAddress: in.IPAddress, UserAgent: in.UserAgent, UserAgentType: in.UserAgentType,
	}
	if in.ProjectID != "" {
		dto.ProjectID = &in.ProjectID
	}
	keyParts := []any{
		in.OrgID, nullable(in.ProjectID), nullable(in.Actor.ID()),
		nullablePtr(in.Metadata.PermissionAction), nullablePtr(in.Metadata.PermissionSubject),
		nullablePtr(in.Metadata.Route), in.Metadata.Method,
	}
	return s.CreateCollapsedAuditLog(ctx, dto, keyParts, DefaultCollapseWindow)
}

func nullable(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func nullablePtr(value *string) any {
	if value == nil {
		return nil
	}
	return *value
}
