package server

import (
	"context"
	"errors"
	"github.com/infisical/api/internal/platform/egress"
	"os"
	"time"

	"github.com/hibiken/asynq"

	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	licensepolicy "github.com/infisical/api/internal/domain/platform/license/policy"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	licensestore "github.com/infisical/api/internal/domain/platform/license/store"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/queue"
)

// Names other domains Resolve the License domain's services under.
const (
	licenseServiceName  = "platform/license"
	licenseMeteringName = "platform/license/metering"
	// The License Server client, for the Billing domain only.
	licenseServerName = "platform/license/server"
)

// Task names are frozen: pods of the previous release share these queues during a rolling deploy.
var (
	usageEventTask    = queue.NewTask[licenseservice.UsageEventJob]("usage-event")
	meteringEventTask = queue.NewTask[licenseservice.MeteringEventsJob]("metering-event")
)

const (
	usageDebounce          = 5 * time.Second
	instanceLicenseSyncGap = 10 * time.Minute
	usageFlushLockTTL      = time.Hour
)

func init() {
	RegisterDomain(Domain{
		Name: licenseServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			orgs := licenseOrgDirectory{db: w.Infra.DB}
			keyConfig := licensepolicy.ReadLicenseKeyConfig(cfg.LicenseKey, cfg.LicenseKeyOffline)
			serviceKey := os.Getenv("LICENSE_SERVER_V2_SERVICE_KEY")

			onlineKey := ""
			if keyConfig.IsOnline() {
				onlineKey = keyConfig.LicenseKey
			}
			client := licenseserver.New(w.Logger, licenseserver.Config{
				ServerURL: cfg.LicenseServerURL, ServiceKey: serviceKey, LicenseKey: onlineKey,
				Region: cfg.InternalRegion, IsOffline: keyConfig.IsOffline(), IsDevelopment: cfg.IsDevelopmentMode,
				Egress:        egress.Policy{AllowInternal: cfg.AllowInternalIPConnections || cfg.IsDevelopmentMode},
				InstanceOrgID: orgs.InstanceOrgID,
			})
			policy, err := licensepolicy.NewService(w.Logger, serviceKey != "", keyConfig, client)
			if err != nil {
				return err
			}
			instance := policy.ResolveInstanceEntitlements(ctx)
			w.Logger.InfoContext(ctx, "Instance type: "+string(instance.InstanceType()))

			license, metering, reporter := licenseservice.New(ctx, w.Logger, &licenseservice.Deps{
				Instance: instance, Policy: policy, Orgs: orgs, OrgCloser: client, UsageSink: client,
				Plans:       licensestore.NewPlanCache(w.Infra.KeyStore, time.Now),
				UsageReport: licensestore.NewUsageReportCache(w.Infra.KeyStore),
				Jobs:        licenseJobQueue{queue: w.Infra.Queue},
			})
			Provide(w, licenseServiceName, license)
			Provide(w, licenseMeteringName, metering)
			Provide(w, licenseServerName, client)

			if w.Infra.Queue != nil {
				queue.RegisterHandler(w.Infra.Queue, usageEventTask, reporter.HandleUsageEvent)
				queue.RegisterHandler(w.Infra.Queue, meteringEventTask, reporter.HandleMeteringEvents)
			}
			if cfg.IsProductionMode && policy.HasOnlineLicense() {
				w.Logger.InfoContext(ctx, "Setting up background sync process to refresh the instance license from License Server v2")
				go every(ctx, instanceLicenseSyncGap, func(ctx context.Context) {
					if err := license.RefreshInstanceEntitlements(ctx); err != nil {
						w.Logger.ErrorContext(ctx, "self-hosted-license-sync: failed", "error", err)
					}
				})
			}
			if !instance.IsCloud() && !policy.IsOffline() {
				go dailyAtMidnightUTC(ctx, func(ctx context.Context) {
					if oncePerRun(ctx, w.Infra.KeyStore, "license-usage-flush") {
						reporter.FlushInstanceUsage(ctx)
					}
				})
			}
			return nil
		},
	})
}

// licenseJobQueue puts the usage jobs on the shared queue.
type licenseJobQueue struct{ queue *queue.Service }

// A pending job for the same org and dimension absorbs this one: the worker counts when it runs,
// so one job after the debounce reports every write made meanwhile.
func (q licenseJobQueue) EnqueueUsageEvent(ctx context.Context, job licenseservice.UsageEventJob) error {
	err := queue.Enqueue(ctx, q.queue, usageEventTask, job,
		queue.WithProcessIn(usageDebounce), queue.WithMaxRetry(5), queue.WithUnique(usageDebounce))
	if errors.Is(err, asynq.ErrDuplicateTask) {
		return nil
	}
	return err
}

func (q licenseJobQueue) EnqueueMeteringEvents(ctx context.Context, job licenseservice.MeteringEventsJob) error {
	return queue.Enqueue(ctx, q.queue, meteringEventTask, job, queue.WithMaxRetry(10))
}

// every runs task on a fixed interval until ctx ends.
func every(ctx context.Context, interval time.Duration, task func(ctx context.Context)) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			task(ctx)
		}
	}
}

// dailyAtMidnightUTC runs task at 00:00 UTC ("0 0 * * *") until ctx ends.
func dailyAtMidnightUTC(ctx context.Context, task func(ctx context.Context)) {
	for {
		now := time.Now().UTC()
		next := time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, time.UTC)
		timer := time.NewTimer(next.Sub(now))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			task(ctx)
		}
	}
}

// oncePerRun lets one pod run a scheduled job: every pod's timer fires, the first to set the key wins.
func oncePerRun(ctx context.Context, keyStore keystore.KeyStore, job string) bool {
	acquired, err := keyStore.SetItemWithExpiryNX(ctx, "cron-run:"+job+":"+time.Now().UTC().Format("2006-01-02"), usageFlushLockTTL, "1")
	return err == nil && acquired
}
