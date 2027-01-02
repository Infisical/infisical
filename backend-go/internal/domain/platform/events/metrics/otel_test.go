package metrics_test

import (
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/events/metrics"
	"github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/domain/platform/events/store"
)

func TestOtel_RecordsWhetherEnabledOrNot(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		recorder, err := metrics.NewOtel(enabled)
		if err != nil {
			t.Fatal(err)
		}
		if recorder.Enabled() != enabled {
			t.Fatalf("Enabled() = %v, want %v", recorder.Enabled(), enabled)
		}
		if err := recorder.RegisterOldestPendingGauge(); err != nil {
			t.Fatal(err)
		}
		recorder.RecordRejected("secret.created", models.RejectionInvalidEvent, "")
		recorder.RecordRejected("secret.created", models.RejectionDataRejected, "alerts")
		recorder.RecordLag("alerts", models.StatusDelivered, 3*time.Second)
		recorder.RecordExhausted("alerts", 2)
		recorder.RecordOldestPending([]store.PendingAge{{Consumer: "alerts", Age: time.Minute}})
		if err := recorder.Close(); err != nil {
			t.Fatal(err)
		}
		if err := recorder.Close(); err != nil {
			t.Fatal(err)
		}
	}
}
