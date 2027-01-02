package service

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	// GatewayOfflineEvent keeps its pre-ADR name: stored alert rules match on it.
	GatewayOfflineEvent = "networking.gateway.offline"
	gatewayResourceType = "networking.gateway"
	// No event may name more gateways than PagerDuty takes in one run: a claimed gateway is not
	// alerted again this outage, and the engine drops targets past a channel's cap.
	gatewayOfflineBatchSize = 10
)

// OfflineEvents writes the offline alert event in the claim's transaction, so a claim and its event
// commit together.
type OfflineEvents interface {
	EmitGatewayOffline(ctx context.Context, tx *pgtx.Tx, event GatewayOfflineEventData) error
}

// GatewayOfflineEventData is the event payload alert rules read.
type GatewayOfflineEventData struct {
	ID           uuid.UUID           `json:"-"`
	OrgID        string              `json:"orgId"`
	ProjectID    *string             `json:"projectId"`
	ResourceType string              `json:"resourceType"`
	ResourceID   *string             `json:"resourceId"`
	TargetIDs    []string            `json:"targetIds"`
	Gateways     []OfflineGatewayRef `json:"gateways"`
}

// OfflineGatewayRef names one gateway in the offline event.
type OfflineGatewayRef struct {
	ID         string `json:"id"`
	LastSeenAt string `json:"lastSeenAt"`
}

// OrgAdmins lists the users an org's health alerts reach: admins on their own org membership that is
// not an invitation, ghosts left out.
type OrgAdmins interface {
	ListNotifiableAdminUserIDs(ctx context.Context, orgID string) ([]string, error)
}

// ServerAdmins lists the instance admins' emails, for instance relay alerts.
type ServerAdmins interface {
	ListServerAdminEmails(ctx context.Context) ([]string, error)
}

// HealthNotification is one in-app bell for one user.
type HealthNotification struct {
	UserID string
	OrgID  string
	Kind   HealthAlertKind
	Title  string
	Body   string
	Link   string
}

// HealthAlertKind is the in-app notification type of a health alert.
type HealthAlertKind string

const (
	HealthAlertGateway HealthAlertKind = "gateway-health-alert"
	HealthAlertRelay   HealthAlertKind = "relay-health-alert"
)

// HealthNotifier puts health alerts in the users' in-app inbox.
type HealthNotifier interface {
	NotifyUsers(ctx context.Context, notifications []HealthNotification) error
}

// HealthDeps lists what the health alert run needs.
type HealthDeps struct {
	Gateways     store.Gateways
	Relays       store.Relays
	Tx           pgtx.Runner[GatewayStores]
	Events       OfflineEvents
	Admins       OrgAdmins
	ServerAdmins ServerAdmins
	Notifier     HealthNotifier
	Mailer       mail.Mailer
	Now          func() time.Time
}

// HealthService raises offline gateway and stale relay alerts, run by the health-alert cron.
type HealthService struct {
	logger *slog.Logger
	deps   *HealthDeps
}

// NewHealthService builds the health alert service.
func NewHealthService(_ context.Context, logger *slog.Logger, deps *HealthDeps) *HealthService {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &HealthService{logger: logger, deps: deps}
}

// RunHealthChecks alerts on gateways then relays; a gateway failure skips the relay pass, as the
// legacy cron did.
func (s *HealthService) RunHealthChecks(ctx context.Context) error {
	if err := s.NotifyOfflineGateways(ctx); err != nil {
		return err
	}
	return s.NotifyStaleRelays(ctx)
}

// NotifyOfflineGateways claims due gateways in batches per org, emits one event per claimed batch
// with the claim, then sends the org's admins one in-app alert.
func (s *HealthService) NotifyOfflineGateways(ctx context.Context) error {
	due, err := s.deps.Gateways.ListOfflineDue(ctx)
	if err != nil {
		return err
	}
	if len(due) == 0 {
		return nil
	}
	ids := make([]string, len(due))
	for i, gateway := range due {
		ids[i] = gateway.ID
	}
	s.logger.WarnContext(ctx, "Found gateways that may be offline or unreachable. Sending notifications.", "gatewayIds", ids)

	orgIDs, byOrg := groupBy(due, func(c store.OfflineCandidate) string { return c.OrgID })
	for _, orgID := range orgIDs {
		var claimed []store.OfflineClaim
		for batch := range slices.Chunk(byOrg[orgID], gatewayOfflineBatchSize) {
			batchIDs := make([]string, len(batch))
			for i, candidate := range batch {
				batchIDs[i] = candidate.ID
			}
			got, err := s.claimAndEmit(ctx, orgID, batchIDs)
			if err != nil {
				s.logger.ErrorContext(ctx, fmt.Sprintf("Failed to raise gateway offline alerts for organization [orgId=%s]", orgID), "error", err)
				continue
			}
			claimed = append(claimed, got...)
		}
		if len(claimed) > 0 {
			s.notifyGatewayAdmins(ctx, orgID, claimed)
		}
	}
	return nil
}

// The claim re-checks due-ness on the primary, so overlapping runs or a lagging replica cannot
// alert twice. Event alerts are not deduplicated: never emit outside this claim.
func (s *HealthService) claimAndEmit(ctx context.Context, orgID string, gatewayIDs []string) ([]store.OfflineClaim, error) {
	var claimed []store.OfflineClaim
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st GatewayStores, tx *pgtx.Tx) error {
		var err error
		claimed, err = st.Gateways.ClaimOfflineAlerts(ctx, gatewayIDs)
		if err != nil || len(claimed) == 0 {
			return err
		}
		event := GatewayOfflineEventData{ID: uuid.New(), OrgID: orgID, ResourceType: gatewayResourceType}
		for _, gateway := range claimed {
			event.TargetIDs = append(event.TargetIDs, gateway.ID)
			event.Gateways = append(event.Gateways, OfflineGatewayRef{ID: gateway.ID, LastSeenAt: isoTime(gateway.LastSeenAt)})
		}
		return s.deps.Events.EmitGatewayOffline(ctx, tx, event)
	})
	return claimed, err
}

// Best effort: a failed send is logged, not retried.
func (s *HealthService) notifyGatewayAdmins(ctx context.Context, orgID string, gateways []store.OfflineClaim) {
	adminIDs, err := s.deps.Admins.ListNotifiableAdminUserIDs(ctx, orgID)
	if err == nil && len(adminIDs) == 0 {
		s.logger.WarnContext(ctx, "Organization has no admins to notify about unhealthy gateway.", "orgId", orgID)
		return
	}
	if err == nil {
		names := make([]string, len(gateways))
		for i, gateway := range gateways {
			names[i] = `"` + gateway.Name + `"`
		}
		body := "The following gateway(s) in your organization may be offline or unreachable: " + strings.Join(names, ", ") + ". Please check their status."
		err = s.deps.Notifier.NotifyUsers(ctx, adminNotifications(adminIDs, orgID, HealthAlertGateway, "Gateway Health Alert", body))
	}
	if err != nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("Failed to send gateway health notifications for organization [orgId=%s]", orgID), "error", err)
	}
}

const instanceRelayGroup = "instance"

// NotifyStaleRelays mails the server admins about instance relays and sends org admins an in-app
// alert about org relays; relays are stamped only once their group was notified.
func (s *HealthService) NotifyStaleRelays(ctx context.Context) error {
	relays, err := s.deps.Relays.ListHeartbeatStale(ctx)
	if err != nil {
		return err
	}
	if len(relays) == 0 {
		return nil
	}
	ids := make([]string, len(relays))
	for i, relay := range relays {
		ids[i] = relay.ID()
	}
	s.logger.WarnContext(ctx, "Found relays with last heartbeat over an hour ago. Sending notifications.", "relayIds", ids)

	type staleRelay struct{ id, name, group string }
	stale := make([]staleRelay, len(relays))
	for i, relay := range relays {
		group := instanceRelayGroup
		if relay.OrgID() != nil {
			group = *relay.OrgID()
		}
		stale[i] = staleRelay{id: relay.ID(), name: relay.Name(), group: group}
	}
	groups, byGroup := groupBy(stale, func(r staleRelay) string { return r.group })
	for _, group := range groups {
		names := make([]string, len(byGroup[group]))
		groupIDs := make([]string, len(byGroup[group]))
		for i, relay := range byGroup[group] {
			names[i] = `"` + relay.name + `"`
			groupIDs[i] = relay.id
		}
		relayNames := strings.Join(names, ", ")
		var notified bool
		var err error
		if group == instanceRelayGroup {
			notified, err = s.notifyInstanceRelayAdmins(ctx, relayNames)
		} else {
			notified, err = s.notifyRelayAdmins(ctx, group, relayNames)
		}
		if err == nil && notified {
			err = s.deps.Relays.MarkHealthAlerted(ctx, groupIDs, s.deps.Now())
		}
		if err != nil {
			s.logger.ErrorContext(ctx, fmt.Sprintf("Failed to send relay health notifications for organization [orgId=%s]", group), "error", err)
		}
	}
	return nil
}

// Stamped even with no server admin to mail, as before.
func (s *HealthService) notifyInstanceRelayAdmins(ctx context.Context, relayNames string) (bool, error) {
	recipients, err := s.deps.ServerAdmins.ListServerAdminEmails(ctx)
	if err != nil {
		return false, err
	}
	if len(recipients) > 0 {
		if _, err := s.deps.Mailer.SendMail(ctx, mail.Message{
			Template:      mail.TemplateHealthAlert,
			SubjectLine:   "Relay Health Alert",
			Recipients:    recipients,
			Substitutions: map[string]string{"type": "instance-relay", "names": relayNames},
		}); err != nil {
			return false, err
		}
	}
	return true, nil
}

// An org with no admins is left unstamped, so its relays are alerted once it has one.
func (s *HealthService) notifyRelayAdmins(ctx context.Context, orgID, relayNames string) (bool, error) {
	adminIDs, err := s.deps.Admins.ListNotifiableAdminUserIDs(ctx, orgID)
	if err != nil || len(adminIDs) == 0 {
		return false, err
	}
	body := "The following relay(s) in your organization may be offline as they haven't reported a heartbeat in over an hour: " + relayNames + ". Please check their status."
	if err := s.deps.Notifier.NotifyUsers(ctx, adminNotifications(adminIDs, orgID, HealthAlertRelay, "Relay Health Alert", body)); err != nil {
		return false, err
	}
	return true, nil
}

func adminNotifications(userIDs []string, orgID string, kind HealthAlertKind, title, body string) []HealthNotification {
	out := make([]HealthNotification, len(userIDs))
	for i, userID := range userIDs {
		out[i] = HealthNotification{UserID: userID, OrgID: orgID, Kind: kind, Title: title, Body: body, Link: "/organizations/" + orgID + "/networking"}
	}
	return out
}

// groupBy keeps the order groups first appear in, as the TS Object.entries walk does.
func groupBy[T any](items []T, key func(T) string) ([]string, map[string][]T) {
	var order []string
	groups := map[string][]T{}
	for _, item := range items {
		k := key(item)
		if _, seen := groups[k]; !seen {
			order = append(order, k)
		}
		groups[k] = append(groups[k], item)
	}
	return order, groups
}

// isoTime matches Date.toISOString: UTC with millisecond precision.
func isoTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }
