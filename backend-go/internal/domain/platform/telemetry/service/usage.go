package service

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/infisical/api/internal/domain/platform/telemetry/models"
)

const (
	pamOrgUsageReportedOrgsKey     = "telemetry-pam-org-usage-reported-orgs"
	gatewayOrgUsageReportedOrgsKey = "telemetry-gateway-org-usage-reported-orgs"
	pamMemberCountConcurrency      = 5
)

// pamAccountTypes is every PAM account type. Each is written on every run, zero included, so a
// type an org stops using does not keep its last count.
// TODO(port): pam. Import the list from the PAM domain once it is ported.
var pamAccountTypes = []string{
	"ssh", "postgres", "cockroachdb", "mysql", "mssql", "oracledb", "mongodb", "redis", "snowflake",
	"clickhouse", "kubernetes", "aws-iam", "gcp-service-account", "azure-cli", "windows", "windows-ad",
}

// UsageState keeps the counters and the lists of orgs the usage reports track between runs.
type UsageState interface {
	GetItem(ctx context.Context, key string) (string, error)
	// GetItemPrimary reads from the Redis primary, so a lagging replica cannot hide an org.
	GetItemPrimary(ctx context.Context, key string) (string, error)
	SetItem(ctx context.Context, key, value string) error
	DeleteItem(ctx context.Context, key string) (int64, error)
}

// InstanceStats counts what a self-hosted instance holds.
type InstanceStats interface {
	InstanceStats(ctx context.Context) (*models.InstanceStats, error)
}

// PKIOrgUsage is one root org's certificate usage, sub-orgs included.
type PKIOrgUsage struct {
	RootOrgID            string
	CAs                  int
	InternalCAs          int
	ActiveCertificates   int
	WildcardCertificates int
}

type PKIUsage interface {
	PKIUsageByRootOrg(ctx context.Context) ([]PKIOrgUsage, error)
}

// PAMOrgUsage is one root org's PAM usage, sub-orgs included.
type PAMOrgUsage struct {
	RootOrgID                        string
	Accounts                         int
	AccountsByType                   map[string]int
	RotatingAccounts                 int
	AccountsWithSessionsLast30Days   int
	UsersWithSessionsLast30Days      int
	IdentitiesWithSessionsLast30Days int
}

type PAMUsage interface {
	// PAMUsageByRootOrg returns only root orgs with at least one account.
	PAMUsageByRootOrg(ctx context.Context) ([]PAMOrgUsage, error)
	// CountPAMMembers counts the users and identities PAM bills a root org for.
	CountPAMMembers(ctx context.Context, rootOrgID string) (users, identities int, err error)
}

// GatewayOrgUsage is one root org's gateways, sub-orgs included.
type GatewayOrgUsage struct {
	RootOrgID                        string
	Gateways                         int
	ReachableGateways                int
	DirectOnlyGateways               int
	RelayOnlyGateways                int
	DirectAndRelayGateways           int
	GatewaysWithUnreportedCLIVersion int
	GatewaysWithUnknownCLIVersion    int
	// OldestCLIVersion and NewestCLIVersion are nil when no gateway reported a release version.
	OldestCLIVersion *string
	NewestCLIVersion *string
}

type GatewayUsage interface {
	GatewayUsageByRootOrg(ctx context.Context) ([]GatewayOrgUsage, error)
}

// ReportInstanceStats sends a self-hosted instance's counts to PostHog and resets the secret
// counters it reported. Cloud and instances with telemetry disabled send nothing.
func (s *Service) ReportInstanceStats(ctx context.Context) error {
	if s.deps.Publisher == nil || s.deps.Config.IsCloud {
		return nil
	}
	instanceID, _ := s.deps.Instance.InstanceID(ctx)
	stats, err := s.deps.InstanceStats.InstanceStats(ctx)
	if err != nil {
		return fmt.Errorf("count instance stats: %w", err)
	}
	properties := stats.Properties()
	properties["numberOfSecretProcessed"] = s.counter(ctx, secretProcessedKey)
	properties["numberOfSecretOperationsMade"] = s.counter(ctx, secretOperationsKey)
	if s.deps.Config.PlatformVersion != "" {
		properties["infisicalVersion"] = s.deps.Config.PlatformVersion
	}

	s.deps.Publisher.Capture(string(models.EventTelemetryInstanceStats), instanceID, properties, nil)
	if _, err := s.deps.UsageState.DeleteItem(ctx, secretProcessedKey); err != nil {
		return fmt.Errorf("reset secret processed counter: %w", err)
	}
	if _, err := s.deps.UsageState.DeleteItem(ctx, secretOperationsKey); err != nil {
		return fmt.Errorf("reset secret operations counter: %w", err)
	}
	return nil
}

func (s *Service) counter(ctx context.Context, key string) int64 {
	raw, err := s.deps.UsageState.GetItem(ctx, key)
	if err != nil {
		return 0
	}
	value, _ := strconv.ParseInt(raw, 10, 64)
	return value
}

// ReportPKIOrgUsage writes each root org's certificate counts on its PostHog group.
func (s *Service) ReportPKIOrgUsage(ctx context.Context) error {
	if s.deps.RangePublisher == nil {
		return nil
	}
	usage, err := s.deps.PKIUsage.PKIUsageByRootOrg(ctx)
	if err != nil {
		return fmt.Errorf("count PKI usage: %w", err)
	}
	countedAt := isoTimestamp(s.now())
	orgs := make([]OrgGroupProperties, len(usage))
	for i, org := range usage {
		orgs[i] = OrgGroupProperties{OrganizationID: org.RootOrgID, Properties: map[string]any{
			"pki_active_certificates":   org.ActiveCertificates,
			"pki_wildcard_certificates": org.WildcardCertificates,
			"pki_internal_cas":          org.InternalCAs,
			"pki_cas":                   org.CAs,
			"pki_usage_counted_at":      countedAt,
		}}
	}
	if err := s.SetOrgGroupProperties(ctx, orgs); err != nil {
		return err
	}
	s.logger.InfoContext(ctx, "telemetry: updated PKI org usage", slog.Int("orgCount", len(usage)))
	return nil
}

// ReportPAMOrgUsage writes each root org's PAM counts on its PostHog group. Cloud only.
func (s *Service) ReportPAMOrgUsage(ctx context.Context) error {
	if s.deps.RangePublisher == nil || !s.deps.Config.IsCloud {
		return nil
	}
	usage, err := s.deps.PAMUsage.PAMUsageByRootOrg(ctx)
	if err != nil {
		return fmt.Errorf("count PAM usage: %w", err)
	}
	members, err := s.countPAMMembers(ctx, usage)
	if err != nil {
		return fmt.Errorf("count PAM members: %w", err)
	}
	countedAt := isoTimestamp(s.now())
	orgs := make([]OrgGroupProperties, len(usage))
	for i, org := range usage {
		orgs[i] = OrgGroupProperties{OrganizationID: org.RootOrgID, Properties: pamOrgUsageProperties(org, members[i], countedAt)}
	}
	reported, dropped, err := s.reportOrgUsage(ctx, pamOrgUsageReportedOrgsKey, orgs, pamOrgUsageProperties(PAMOrgUsage{}, pamMembers{}, countedAt))
	if err != nil {
		return err
	}
	s.logger.InfoContext(ctx, "telemetry: updated PAM org usage", slog.Int("orgCount", reported), slog.Int("droppedOrgCount", dropped))
	return nil
}

type pamMembers struct{ users, identities int }

func (s *Service) countPAMMembers(ctx context.Context, usage []PAMOrgUsage) ([]pamMembers, error) {
	members := make([]pamMembers, len(usage))
	group, ctx := errgroup.WithContext(ctx)
	group.SetLimit(pamMemberCountConcurrency)
	for i, org := range usage {
		group.Go(func() error {
			users, identities, err := s.deps.PAMUsage.CountPAMMembers(ctx, org.RootOrgID)
			members[i] = pamMembers{users, identities}
			return err
		})
	}
	return members, group.Wait()
}

func pamOrgUsageProperties(org PAMOrgUsage, members pamMembers, countedAt string) map[string]any {
	properties := map[string]any{
		"pam_accounts":                     org.Accounts,
		"pam_accounts_rotating":            org.RotatingAccounts,
		"pam_accounts_with_sessions_30d":   org.AccountsWithSessionsLast30Days,
		"pam_member_users":                 members.users,
		"pam_member_identities":            members.identities,
		"pam_users_with_sessions_30d":      org.UsersWithSessionsLast30Days,
		"pam_identities_with_sessions_30d": org.IdentitiesWithSessionsLast30Days,
		"pam_usage_counted_at":             countedAt,
	}
	for _, accountType := range pamAccountTypes {
		properties["pam_accounts_"+strings.ReplaceAll(accountType, "-", "_")] = org.AccountsByType[accountType]
	}
	return properties
}

// ReportGatewayOrgUsage writes each root org's gateway counts on its PostHog group. Cloud only.
func (s *Service) ReportGatewayOrgUsage(ctx context.Context) error {
	if s.deps.RangePublisher == nil || !s.deps.Config.IsCloud {
		return nil
	}
	usage, err := s.deps.GatewayUsage.GatewayUsageByRootOrg(ctx)
	if err != nil {
		return fmt.Errorf("count gateway usage: %w", err)
	}
	countedAt := isoTimestamp(s.now())
	orgs := make([]OrgGroupProperties, len(usage))
	for i, org := range usage {
		orgs[i] = OrgGroupProperties{OrganizationID: org.RootOrgID, Properties: gatewayOrgUsageProperties(org, countedAt)}
	}
	reported, dropped, err := s.reportOrgUsage(ctx, gatewayOrgUsageReportedOrgsKey, orgs, gatewayOrgUsageProperties(GatewayOrgUsage{}, countedAt))
	if err != nil {
		return err
	}
	s.logger.InfoContext(ctx, "telemetry: updated gateway org usage", slog.Int("orgCount", reported), slog.Int("droppedOrgCount", dropped))
	return nil
}

func gatewayOrgUsageProperties(org GatewayOrgUsage, countedAt string) map[string]any {
	return map[string]any{
		"gateways":                        org.Gateways,
		"gateways_reachable":              org.ReachableGateways,
		"gateways_direct_only":            org.DirectOnlyGateways,
		"gateways_relay_only":             org.RelayOnlyGateways,
		"gateways_direct_and_relay":       org.DirectAndRelayGateways,
		"gateways_cli_version_unreported": org.GatewaysWithUnreportedCLIVersion,
		"gateways_cli_version_unknown":    org.GatewaysWithUnknownCLIVersion,
		"gateway_cli_version_oldest":      org.OldestCLIVersion,
		"gateway_cli_version_newest":      org.NewestCLIVersion,
		"gateway_usage_counted_at":        countedAt,
	}
}

// reportOrgUsage sends the orgs' properties and zeros for every org reported by the last run that
// is missing now, because PostHog keeps a group's properties until they are overwritten.
//
// Every org about to be sent is stored before sending: PostHog can accept one upload and refuse a
// later one, and the list may drop an org only once a run that sent its zeros succeeded.
func (s *Service) reportOrgUsage(ctx context.Context, reportedOrgsKey string, orgs []OrgGroupProperties, zeroProperties map[string]any) (reported, dropped int, err error) {
	current := make(map[string]bool, len(orgs))
	currentIDs := make([]string, 0, len(orgs))
	for _, org := range orgs {
		if !current[org.OrganizationID] {
			current[org.OrganizationID] = true
			currentIDs = append(currentIDs, org.OrganizationID)
		}
	}

	var previousIDs []string
	raw, err := s.deps.UsageState.GetItemPrimary(ctx, reportedOrgsKey)
	if err != nil {
		return 0, 0, fmt.Errorf("read reported orgs: %w", err)
	}
	if raw != "" {
		if err := json.Unmarshal([]byte(raw), &previousIDs); err != nil {
			return 0, 0, fmt.Errorf("decode reported orgs: %w", err)
		}
	}

	everyID := append([]string{}, previousIDs...)
	previous := make(map[string]bool, len(previousIDs))
	for _, id := range previousIDs {
		previous[id] = true
	}
	for _, id := range currentIDs {
		if !previous[id] {
			everyID = append(everyID, id)
		}
	}
	sent := append([]OrgGroupProperties{}, orgs...)
	for _, id := range previousIDs {
		if !current[id] {
			dropped++
			sent = append(sent, OrgGroupProperties{OrganizationID: id, Properties: zeroProperties})
		}
	}

	if err := s.saveReportedOrgs(ctx, reportedOrgsKey, everyID); err != nil {
		return 0, 0, err
	}
	if err := s.SetOrgGroupProperties(ctx, sent); err != nil {
		return 0, 0, err
	}
	if err := s.saveReportedOrgs(ctx, reportedOrgsKey, currentIDs); err != nil {
		return 0, 0, err
	}
	return len(currentIDs), dropped, nil
}

func (s *Service) saveReportedOrgs(ctx context.Context, key string, orgIDs []string) error {
	encoded, err := json.Marshal(orgIDs)
	if err != nil {
		return err
	}
	if err := s.deps.UsageState.SetItem(ctx, key, string(encoded)); err != nil {
		return fmt.Errorf("save reported orgs: %w", err)
	}
	return nil
}

// isoTimestamp formats a time the way JavaScript's Date.toISOString does.
func isoTimestamp(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }
