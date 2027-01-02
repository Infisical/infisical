package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type LiveProjects interface {
	ListLiveProjectIDs(context.Context, []string, pgtx.ReadFrom) (map[string]bool, error)
}
type SlackAccess interface {
	AssertCanRead(context.Context, *auth.Identity, string) error
}
type ScopeLimits interface {
	AlertsPerScope(context.Context, string) (*int, error)
}
type AlertAudit interface {
	Record(context.Context, *auth.Identity, AuditEvent) error
}
type AuditEvent struct {
	Type        string
	Alert       models.AlertRecord
	ChannelType models.ChannelType
}

const (
	AuditCreate = "create-alert"
	AuditUpdate = "update-alert"
	AuditDelete = "delete-alert"
	AuditTest   = "test-alert-channel"
)

type FilterValue struct {
	ID   string
	Name *string
}
type Filters map[string][]FilterValue
type TelemetryAction string
type TelemetryEvent struct {
	Event      string
	Properties map[string]any
}

func (s *Service) GetTelemetryEvent(action TelemetryAction, alert models.AlertRecord) *TelemetryEvent {
	if p := s.deps.Registry.Get(alert.ResourceType); p != nil && p.Telemetry != nil {
		return p.Telemetry(action, alert)
	}
	return nil
}

type Deps struct {
	Stores            store.Store
	Tx                pgtx.Runner[store.Store]
	Registry          *Registry
	Projects          LiveProjects
	Slack             SlackAccess
	Limits            ScopeLimits
	Ciphers           Ciphers
	Senders           map[models.ChannelType]Sender
	Grouping          GroupingPermission
	Domains           VerifiedDomains
	Principals        PrincipalScope
	Users             UserDirectory
	ProjectRecipients ProjectRecipients
	Audit             AlertAudit
	Cooldown          Cooldown
	SiteURL           string
	Now               func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   Deps
}

func New(logger *slog.Logger, deps *Deps) *Service {
	options := *deps
	if options.Now == nil {
		options.Now = time.Now
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{logger: logger, deps: options}
}

type CreateInput struct {
	Name                    string
	Description             *string
	ResourceType, EventType string
	ProjectID, ResourceID   *string
	Condition               json.RawMessage
	Enabled                 *bool
	Channels                []ChannelInput
}
type UpdateInput struct {
	Name        *string
	Description **string
	Condition   json.RawMessage
	Enabled     *bool
	Channels    []ChannelInput
}
type ListInput struct {
	ResourceType          string
	ProjectID, ResourceID *string
	Enabled               *bool
}
type AlertView struct {
	models.AlertRecord
	Channels                     []ChannelView
	ResourceName                 *string
	LastRun                      *store.LatestRun
	Filters                      Filters
	HasResourceNames, HasLastRun bool
}

func filtersOf(ctx context.Context, p *Provider, scope models.Scope, alerts []models.AlertRecord) (map[string]Filters, error) {
	if p.Filters == nil || len(alerts) == 0 {
		return nil, nil
	}
	return p.Filters(ctx, scope, alerts)
}

func alertFilters(p *Provider, filters map[string]Filters, id string) Filters {
	if value, ok := filters[id]; ok {
		return value
	}
	if p.Filters != nil {
		return Filters{}
	}
	return nil
}

func scopeOf(r *models.AlertRecord) ResourceScope {
	return ResourceScope{Scope: r.Scope, ResourceID: r.ResourceID}
}
func upperFirst(s string) string {
	r, n := utf8.DecodeRuneInString(s)
	if n == 0 {
		return ""
	}
	return string(unicode.ToUpper(r)) + s[n:]
}
func alertNotFound(id string) error { return errutil.NotFound("Alert with ID '%s' not found", id) }
func changedAlert() error {
	return errutil.Conflict("This alert was changed while you were saving it. Reload and try again.")
}
func (s *Service) liveProjects(ctx context.Context, ids []string, source pgtx.ReadFrom) (map[string]bool, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	if s.deps.Projects == nil {
		return nil, errutil.NotImplemented("Live alert projects are not available")
	}
	return s.deps.Projects.ListLiveProjectIDs(ctx, ids, source)
}
func (s *Service) projectLive(ctx context.Context, id *string, source pgtx.ReadFrom) (bool, error) {
	if !present(id) {
		return true, nil
	}
	live, err := s.liveProjects(ctx, []string{*id}, source)
	return live[*id], err
}
func (s *Service) filterLive(ctx context.Context, alerts []*models.Alert, source pgtx.ReadFrom) ([]*models.Alert, error) {
	var ids []string
	for _, alert := range alerts {
		if project := alert.Record().ProjectID; present(project) {
			ids = appendUnique(ids, *project)
		}
	}
	live, err := s.liveProjects(ctx, ids, source)
	if err != nil {
		return nil, err
	}
	out := make([]*models.Alert, 0, len(alerts))
	for _, alert := range alerts {
		if project := alert.Record().ProjectID; !present(project) || live[*project] {
			out = append(out, alert)
		}
	}
	return out, nil
}
func (s *Service) find(ctx context.Context, actor *auth.Identity, id string, source pgtx.ReadFrom) (*models.Alert, *Provider, error) {
	a, err := s.deps.Stores.Alerts().Find(ctx, id, source)
	if err != nil {
		return nil, nil, err
	}
	if a == nil {
		return nil, nil, alertNotFound(id)
	}
	r := a.Record()
	live, err := s.projectLive(ctx, r.ProjectID, source)
	if err != nil {
		return nil, nil, err
	}
	if !live || r.OrgID != actor.OrgID.String() {
		return nil, nil, alertNotFound(id)
	}
	p, err := s.deps.Registry.Require(r.ResourceType)
	return a, p, err
}
func (s *Service) cipher(ctx context.Context, scope models.Scope) (Cipher, error) {
	if s.deps.Ciphers == nil {
		return nil, errutil.NotImplemented("Alert channel encryption is not available")
	}
	return s.deps.Ciphers.ForScope(ctx, scope)
}
func (s *Service) CountAlertsBySlackIntegration(ctx context.Context, actor *auth.Identity, id string) (int, error) {
	if s.deps.Slack == nil {
		return 0, errutil.NotImplemented("Slack integration permissions are not available")
	}
	if err := s.deps.Slack.AssertCanRead(ctx, actor, id); err != nil {
		return 0, err
	}
	refs, err := s.deps.Stores.Channels().ListAlertsByWorkflowIntegration(ctx, id, pgtx.Replica)
	if err != nil {
		return 0, err
	}
	var projects []string
	for _, ref := range refs {
		if present(ref.ProjectID) {
			projects = appendUnique(projects, *ref.ProjectID)
		}
	}
	live, err := s.liveProjects(ctx, projects, pgtx.Replica)
	if err != nil {
		return 0, err
	}
	seen := map[string]bool{}
	for _, ref := range refs {
		if !present(ref.ProjectID) || live[*ref.ProjectID] {
			seen[ref.AlertID] = true
		}
	}
	return len(seen), nil
}
func (s *Service) Audit(ctx context.Context, actor *auth.Identity, event AuditEvent) error {
	if s.deps.Audit == nil {
		return errutil.NotImplemented("Alert auditing is not available")
	}
	return s.deps.Audit.Record(ctx, actor, event)
}
func resourceName(ctx context.Context, p *Provider, r *models.AlertRecord) (*string, error) {
	if p.ResourceNames == nil || !present(r.ResourceID) {
		return nil, nil
	}
	names, err := p.ResourceNames(ctx, r.OrgID, []string{*r.ResourceID})
	if err != nil {
		return nil, err
	}
	if n, ok := names[*r.ResourceID]; ok {
		return &n, nil
	}
	return nil, nil
}
func (s *Service) view(ctx context.Context, p *Provider, a *models.Alert, cipher Cipher, channels []*models.Channel, last bool) (*AlertView, error) {
	channelViews, err := s.channelViews(channels, cipher)
	if err != nil {
		return nil, err
	}
	r := a.Record()
	name, err := resourceName(ctx, p, &r)
	if err != nil {
		return nil, err
	}
	filters, err := filtersOf(ctx, p, r.Scope, []models.AlertRecord{r})
	if err != nil {
		return nil, err
	}
	out := &AlertView{AlertRecord: r, Channels: channelViews, ResourceName: name, Filters: alertFilters(p, filters, r.ID), HasResourceNames: p.ResourceNames != nil, HasLastRun: p.IncludeLastRun}
	if last && p.IncludeLastRun {
		runs, err := s.deps.Stores.History().ListLatestRuns(ctx, []string{r.ID}, pgtx.Replica)
		if err != nil {
			return nil, err
		}
		if len(runs) > 0 && runs[0].TriggeredAt != nil {
			out.LastRun = &runs[0]
		}
	}
	return out, nil
}
func (s *Service) Get(ctx context.Context, actor *auth.Identity, id string) (*AlertView, error) {
	a, p, err := s.find(ctx, actor, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	r := a.Record()
	if err := p.permit(ctx, actor, models.PermissionRead, scopeOf(&r)); err != nil {
		return nil, err
	}
	channels, err := s.deps.Stores.Channels().ListByAlert(ctx, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	cipher, err := s.cipher(ctx, r.Scope)
	if err != nil {
		return nil, err
	}
	return s.view(ctx, p, a, cipher, channels, true)
}
func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) ([]AlertView, error) {
	p, err := s.deps.Registry.Require(in.ResourceType)
	if err != nil {
		return nil, err
	}
	scope, err := p.project(ctx, ResourceScope{Scope: models.Scope{OrgID: actor.OrgID.String(), ProjectID: in.ProjectID}, ResourceID: in.ResourceID})
	if err != nil {
		return nil, err
	}
	if err := p.permit(ctx, actor, models.PermissionRead, scope); err != nil {
		return nil, err
	}
	alerts, err := s.deps.Stores.Alerts().ListByScope(ctx, store.ScopeFilter{Scope: scope.Scope, ResourceType: in.ResourceType,
		ResourceID: in.ResourceID, ScopeWideOnly: in.ResourceID == nil && p.SupportsScopeWideAlerts, Enabled: in.Enabled}, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	alerts, err = s.filterLive(ctx, alerts, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	out := make([]AlertView, 0, len(alerts))
	if len(alerts) == 0 {
		return out, nil
	}
	ids := make([]string, 0, len(alerts))
	for _, a := range alerts {
		ids = append(ids, a.ID())
	}
	channels, err := s.deps.Stores.Channels().ListByAlerts(ctx, ids, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	cipher, err := s.cipher(ctx, scope.Scope)
	if err != nil {
		return nil, err
	}
	views, err := s.channelViews(channels, cipher)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]ChannelView, len(views))
	for _, v := range views {
		byID[v.ID] = v
	}
	var names map[string]string
	if p.ResourceNames != nil {
		var resources []string
		for _, a := range alerts {
			if id := a.Record().ResourceID; present(id) {
				resources = appendUnique(resources, *id)
			}
		}
		if len(resources) > 0 {
			names, err = p.ResourceNames(ctx, scope.OrgID, resources)
			if err != nil {
				return nil, err
			}
		}
	}
	latest := map[string]store.LatestRun{}
	if p.IncludeLastRun {
		runs, err := s.deps.Stores.History().ListLatestRuns(ctx, ids, pgtx.Replica)
		if err != nil {
			return nil, err
		}
		for _, run := range runs {
			if run.TriggeredAt != nil {
				latest[run.AlertID] = run
			}
		}
	}
	records := make([]models.AlertRecord, 0, len(alerts))
	for _, a := range alerts {
		records = append(records, a.Record())
	}
	filters, err := filtersOf(ctx, p, scope.Scope, records)
	if err != nil {
		return nil, err
	}
	for _, a := range alerts {
		r := a.Record()
		v := AlertView{AlertRecord: r, Channels: []ChannelView{}, Filters: alertFilters(p, filters, r.ID), HasResourceNames: p.ResourceNames != nil, HasLastRun: p.IncludeLastRun}
		for _, id := range r.ChannelIDs {
			if c, ok := byID[id]; ok {
				v.Channels = append(v.Channels, c)
			}
		}
		if present(r.ResourceID) {
			if name := strings.TrimSpace(names[*r.ResourceID]); name != "" {
				v.ResourceName = &name
			}
		}
		if run, ok := latest[r.ID]; ok {
			v.LastRun = &run
		}
		out = append(out, v)
	}
	return out, nil
}
