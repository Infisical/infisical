package server

import (
	"context"
	"log/slog"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
)

// telemetryUsageState keeps the usage reports' state in Redis.
// TODO(port): keystore. The shared keystore has no primary-only read; GetItem stands in for it.
type telemetryUsageState struct{ keystore.KeyStore }

func (s telemetryUsageState) GetItemPrimary(ctx context.Context, key string) (string, error) {
	return s.GetItem(ctx, key)
}

const rootOrgID = `COALESCE(o."rootOrgId", o.id)::text`

// TODO(port): certificates. The cert manager domain owns these counts (getPkiUsageByRootOrg).
type telemetryPKIUsage struct{ db pg.DB }

// Code signing is licensed separately, so a signer's certificates are left out. A deleted
// certificate still counts while Infisical issued it and it has not expired.
const activeQuotaCertificates = `
	FROM certificates c
	JOIN projects p ON c."projectId" = p.id
	JOIN organizations o ON p."orgId" = o.id
	WHERE p."deleteAfter" IS NULL AND c."notAfter" > NOW() AND c.status <> 'revoked'
		AND (c."deletedAt" IS NULL OR c.source IS NULL OR c.source NOT IN ('imported', 'discovered'))
		AND NOT EXISTS (
			SELECT 1 FROM pki_signers s JOIN certificates sc ON sc.id = s."certificateId"
			WHERE sc."quotaKey" = c."quotaKey" AND s."projectId" = c."projectId")`

func (u telemetryPKIUsage) PKIUsageByRootOrg(ctx context.Context) ([]telemetryservice.PKIOrgUsage, error) {
	rows, err := u.db.Replica().Query(ctx, `
		WITH cas AS (
			SELECT `+rootOrgID+` AS root, COUNT(DISTINCT ca.id) AS cas, COUNT(DISTINCT ica."caId") AS internal
			FROM certificate_authorities ca
			JOIN projects p ON ca."projectId" = p.id
			JOIN organizations o ON p."orgId" = o.id
			LEFT JOIN internal_certificate_authorities ica ON ica."caId" = ca.id
			WHERE p."deleteAfter" IS NULL
			GROUP BY 1
		), certs AS (
			SELECT `+rootOrgID+` AS root, COUNT(DISTINCT c."quotaKey") AS active,
				COUNT(DISTINCT c."quotaKey") FILTER (WHERE c."hasWildcard") AS wildcard
			`+activeQuotaCertificates+`
			GROUP BY 1
		), cert_manager_orgs AS (
			SELECT DISTINCT `+rootOrgID+` AS root
			FROM projects p JOIN organizations o ON p."orgId" = o.id
			WHERE p.type = 'cert-manager' AND p."deleteAfter" IS NULL
		), roots AS (
			SELECT root FROM cert_manager_orgs UNION SELECT root FROM cas UNION SELECT root FROM certs
		)
		SELECT roots.root, COALESCE(cas.cas, 0), COALESCE(cas.internal, 0), COALESCE(certs.active, 0), COALESCE(certs.wildcard, 0)
		FROM roots LEFT JOIN cas USING (root) LEFT JOIN certs USING (root)`)
	if err != nil {
		return nil, errutil.DatabaseErr("Get PKI usage by root org").WithErrf("telemetryPKIUsage.PKIUsageByRootOrg: %w", err)
	}
	usage, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (telemetryservice.PKIOrgUsage, error) {
		var org telemetryservice.PKIOrgUsage
		err := row.Scan(&org.RootOrgID, &org.CAs, &org.InternalCAs, &org.ActiveCertificates, &org.WildcardCertificates)
		return org, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Get PKI usage by root org").WithErrf("telemetryPKIUsage.PKIUsageByRootOrg: %w", err)
	}
	return usage, nil
}

// TODO(port): pam. The PAM domain owns the account counts (getUsageByRootOrg) and the projects
// domain the member counts (countProjectIdentitiesByKind).
type telemetryPAMUsage struct{ db pg.DB }

func (u telemetryPAMUsage) PAMUsageByRootOrg(ctx context.Context) ([]telemetryservice.PAMOrgUsage, error) {
	failed := func(err error) error {
		return errutil.DatabaseErr("Get PAM usage by root org").WithErrf("telemetryPAMUsage.PAMUsageByRootOrg: %w", err)
	}
	db := u.db.Replica()
	byRoot := map[string]*telemetryservice.PAMOrgUsage{}
	var order []string

	// nextRotationAt is set only while an account rotates automatically.
	rows, err := db.Query(ctx, `
		SELECT `+rootOrgID+`, t.type, COUNT(*), COUNT(*) FILTER (WHERE a."nextRotationAt" IS NOT NULL)
		FROM pam_accounts a
		JOIN projects p ON a."projectId" = p.id
		JOIN organizations o ON p."orgId" = o.id
		JOIN pam_account_templates t ON a."templateId" = t.id
		WHERE p."deleteAfter" IS NULL
		GROUP BY 1, t.type`)
	if err != nil {
		return nil, failed(err)
	}
	var root, accountType string
	var accounts, rotating int
	_, err = pgx.ForEachRow(rows, []any{&root, &accountType, &accounts, &rotating}, func() error {
		org := byRoot[root]
		if org == nil {
			org = &telemetryservice.PAMOrgUsage{RootOrgID: root, AccountsByType: map[string]int{}}
			byRoot[root] = org
			order = append(order, root)
		}
		org.Accounts += accounts
		org.RotatingAccounts += rotating
		org.AccountsByType[accountType] = accounts
		return nil
	})
	if err != nil {
		return nil, failed(err)
	}

	// Joined through the session's project: a deleted account's sessions keep their users and
	// identities. A launch that failed before connecting has no startedAt and is not use.
	rows, err = db.Query(ctx, `
		SELECT `+rootOrgID+`, COUNT(DISTINCT s."accountId"), COUNT(DISTINCT s."userId"), COUNT(DISTINCT s."identityId")
		FROM pam_sessions s
		JOIN projects p ON s."projectId" = p.id
		JOIN organizations o ON p."orgId" = o.id
		WHERE p."deleteAfter" IS NULL AND s."startedAt" > NOW() - INTERVAL '30 days'
		GROUP BY 1`)
	if err != nil {
		return nil, failed(err)
	}
	var sessionAccounts, users, identities int
	_, err = pgx.ForEachRow(rows, []any{&root, &sessionAccounts, &users, &identities}, func() error {
		if org := byRoot[root]; org != nil {
			org.AccountsWithSessionsLast30Days, org.UsersWithSessionsLast30Days, org.IdentitiesWithSessionsLast30Days = sessionAccounts, users, identities
		}
		return nil
	})
	if err != nil {
		return nil, failed(err)
	}

	usage := make([]telemetryservice.PAMOrgUsage, len(order))
	for i, id := range order {
		usage[i] = *byRoot[id]
	}
	return usage, nil
}

// CountPAMMembers counts the way PAM bills: direct and group members of the org tree's PAM
// projects. A pending group member holds no seat.
func (u telemetryPAMUsage) CountPAMMembers(ctx context.Context, rootOrgID string) (users, identities int, err error) {
	err = u.db.Replica().QueryRow(ctx, `
		WITH orgs AS (
			SELECT id FROM organizations WHERE id::text = @orgId OR "rootOrgId"::text = @orgId
		), pam_projects AS (
			SELECT id FROM projects WHERE type = 'pam' AND "deleteAfter" IS NULL AND "orgId" IN (SELECT id FROM orgs)
		), org_users AS (
			SELECT m."actorUserId" AS id FROM memberships m JOIN users u ON u.id = m."actorUserId"
			WHERE m.scope = 'organization' AND m."actorUserId" IS NOT NULL AND u."isGhost" = false AND u."isAccepted" = true
				AND m."scopeOrgId" IN (SELECT id FROM orgs)
		), org_identities AS (
			SELECT id FROM identities WHERE "orgId" IN (SELECT id FROM orgs)
		), members AS (
			SELECT 'u' AS kind, m."actorUserId" AS "entityId" FROM memberships m
			WHERE m.scope = 'project' AND m."actorUserId" IS NOT NULL
				AND m."scopeProjectId" IN (SELECT id FROM pam_projects) AND m."actorUserId" IN (SELECT id FROM org_users)
			UNION
			SELECT 'i', m."actorIdentityId" FROM memberships m
			WHERE m.scope = 'project' AND m."actorIdentityId" IS NOT NULL
				AND m."scopeProjectId" IN (SELECT id FROM pam_projects) AND m."actorIdentityId" IN (SELECT id FROM org_identities)
			UNION
			SELECT 'u', ugm."userId" FROM user_group_membership ugm JOIN memberships mg ON mg."actorGroupId" = ugm."groupId"
			WHERE mg.scope = 'project' AND ugm."isPending" = false
				AND mg."scopeProjectId" IN (SELECT id FROM pam_projects) AND ugm."userId" IN (SELECT id FROM org_users)
			UNION
			SELECT 'i', igm."identityId" FROM identity_group_membership igm JOIN memberships mg ON mg."actorGroupId" = igm."groupId"
			WHERE mg.scope = 'project'
				AND mg."scopeProjectId" IN (SELECT id FROM pam_projects) AND igm."identityId" IN (SELECT id FROM org_identities)
		)
		SELECT COUNT(*) FILTER (WHERE kind = 'u'), COUNT(*) FILTER (WHERE kind = 'i') FROM members`,
		pgx.NamedArgs{"orgId": rootOrgID}).Scan(&users, &identities)
	if err != nil {
		return 0, 0, errutil.DatabaseErr("CountProjectIdentitiesByKind").WithErrf("telemetryPAMUsage.CountPAMMembers(org=%s): %w", rootOrgID, err)
	}
	return users, identities, nil
}

// TODO(port): gateway. The gateway domain owns these counts (listUsageByRootOrg) and what makes
// a gateway reachable (buildGatewayReachableSql).
type telemetryGatewayUsage struct{ db pg.DB }

func (u telemetryGatewayUsage) GatewayUsageByRootOrg(ctx context.Context) ([]telemetryservice.GatewayOrgUsage, error) {
	rows, err := u.db.Replica().Query(ctx, `
		SELECT `+rootOrgID+`, COUNT(*),
			COUNT(*) FILTER (WHERE COALESCE(g."heartbeatTTL", 0) > 0 AND (
				(g."directAddress" IS NOT NULL AND g."directHeartbeat" IS NOT NULL
					AND g."directHeartbeat" + make_interval(secs => COALESCE(g."heartbeatTTL", 0) + 30) > NOW())
				OR (g."relayId" IS NOT NULL AND g.heartbeat IS NOT NULL
					AND g.heartbeat + make_interval(secs => COALESCE(g."heartbeatTTL", 0) + 30) > NOW()))),
			COUNT(*) FILTER (WHERE g."directAddress" IS NOT NULL AND g."relayId" IS NULL),
			COUNT(*) FILTER (WHERE g."directAddress" IS NULL AND g."relayId" IS NOT NULL),
			COUNT(*) FILTER (WHERE g."directAddress" IS NOT NULL AND g."relayId" IS NOT NULL),
			COUNT(*) FILTER (WHERE g."cliVersion" IS NULL AND g."cliVersionReportedAt" IS NOT NULL),
			COUNT(*) FILTER (WHERE g."cliVersion" IS NULL AND g."cliVersionReportedAt" IS NULL),
			COALESCE(array_agg(DISTINCT g."cliVersion") FILTER (WHERE g."cliVersion" IS NOT NULL), '{}')
		FROM gateways_v2 g JOIN organizations o ON g."orgId" = o.id
		GROUP BY 1`)
	if err != nil {
		return nil, errutil.DatabaseErr("ListGatewayUsageByRootOrg").WithErrf("telemetryGatewayUsage.GatewayUsageByRootOrg: %w", err)
	}
	usage, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (telemetryservice.GatewayOrgUsage, error) {
		var org telemetryservice.GatewayOrgUsage
		var versions []string
		err := row.Scan(&org.RootOrgID, &org.Gateways, &org.ReachableGateways, &org.DirectOnlyGateways, &org.RelayOnlyGateways,
			&org.DirectAndRelayGateways, &org.GatewaysWithUnreportedCLIVersion, &org.GatewaysWithUnknownCLIVersion, &versions)
		org.OldestCLIVersion, org.NewestCLIVersion = oldestAndNewestCLIRelease(versions)
		return org, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("ListGatewayUsageByRootOrg").WithErrf("telemetryGatewayUsage.GatewayUsageByRootOrg: %w", err)
	}
	return usage, nil
}

var cliReleaseVersion = regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)$`)

// oldestAndNewestCLIRelease orders reported versions ("0.43.131", "0.43.131-devel") by release
// number, so 0.43.9 is older than 0.43.131. A source build reports "devel" and is skipped.
func oldestAndNewestCLIRelease(versions []string) (oldest, newest *string) {
	type release struct {
		version string
		number  [3]int
	}
	var releases []release
	for _, version := range versions {
		base, _, _ := strings.Cut(version, "-")
		match := cliReleaseVersion.FindStringSubmatch(base)
		if match == nil {
			continue
		}
		entry := release{version: version}
		for i := range entry.number {
			entry.number[i], _ = strconv.Atoi(match[i+1])
		}
		releases = append(releases, entry)
	}
	if len(releases) == 0 {
		return nil, nil
	}
	slices.SortStableFunc(releases, func(a, b release) int { return slices.Compare(a.number[:], b.number[:]) })
	return &releases[0].version, &releases[len(releases)-1].version
}

// A fire's key outlives three days, so a pod restarted after a run does not run it again.
const dailyTelemetryRunTTL = 3 * 24 * time.Hour

// runDailyTelemetryCron runs the job every day at the given UTC hour until ctx ends. Every
// pod's timer fires; the first to take the fire's key runs it.
// TODO(port): queue-cron. Register with the shared cron manager once it exists.
func runDailyTelemetryCron(ctx context.Context, logger *slog.Logger, keyStore keystore.KeyStore, name string, hour int, timeout time.Duration, job func(context.Context) error) {
	for {
		now := time.Now().UTC()
		nextFire := time.Date(now.Year(), now.Month(), now.Day(), hour, 0, 0, 0, time.UTC)
		if !nextFire.After(now) {
			nextFire = nextFire.AddDate(0, 0, 1)
		}
		timer := time.NewTimer(time.Until(nextFire))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}

		acquired, err := keyStore.SetItemWithExpiryNX(ctx, "cron-run:"+name+":"+nextFire.Format(time.RFC3339), dailyTelemetryRunTTL, "1")
		if err != nil || !acquired {
			continue
		}
		runCtx, cancel := context.WithTimeout(ctx, timeout)
		if err := job(runCtx); err != nil {
			logger.ErrorContext(ctx, "Telemetry cron failed", slog.String("cron", name), slog.Any("error", err))
		}
		cancel()
	}
}

func startTelemetryUsageCrons(ctx context.Context, logger *slog.Logger, keyStore keystore.KeyStore, svc *telemetryservice.Service, isCloud bool) {
	const orgUsageTimeout = 15 * time.Minute
	if !isCloud {
		go runDailyTelemetryCron(ctx, logger, keyStore, "telemetry-instance-stats", 0, orgUsageTimeout, svc.ReportInstanceStats)
	}
	go runDailyTelemetryCron(ctx, logger, keyStore, "telemetry-pki-org-usage", 2, orgUsageTimeout, svc.ReportPKIOrgUsage)
	if isCloud {
		go runDailyTelemetryCron(ctx, logger, keyStore, "telemetry-pam-org-usage", 3, orgUsageTimeout, svc.ReportPAMOrgUsage)
		go runDailyTelemetryCron(ctx, logger, keyStore, "telemetry-gateway-org-usage", 4, orgUsageTimeout, svc.ReportGatewayOrgUsage)
	}
}
