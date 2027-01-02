package models_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/deviceposture/models"
)

func TestView(t *testing.T) {
	now := time.Now()
	msg := "raw detail"
	completed := now.Add(-2 * time.Minute)
	cases := []struct {
		name        string
		r           models.Record
		wantStatus  models.Status
		wantMessage string
		showsMsg    bool
		validFor    int
	}{
		{name: "pending", r: models.Record{Status: models.StatusPending, ExpiresAt: now.Add(time.Minute)}, wantStatus: models.StatusPending},
		{name: "pending past expiry", r: models.Record{Status: models.StatusPending, ExpiresAt: now.Add(-time.Second)}, wantStatus: models.StatusExpired},
		{name: "passed", r: models.Record{Status: models.StatusPassed, CompletedAt: &completed, Message: &msg},
			wantStatus: models.StatusPassed, showsMsg: true, wantMessage: msg, validFor: 180},
		{name: "failed hides details", r: models.Record{Status: models.StatusFailed, Message: &msg,
			Checks: []models.CheckResult{{Check: "disk-encrypted"}}}, wantStatus: models.StatusFailed, showsMsg: true, wantMessage: models.FailedMessage},
		{name: "failed on another device", r: models.Record{Status: models.StatusFailed,
			Checks: []models.CheckResult{{Check: models.CheckApprovedDevice}}}, wantStatus: models.StatusFailed, showsMsg: true, wantMessage: models.WrongDeviceMessage},
		{name: "error", r: models.Record{Status: models.StatusError, Message: &msg}, wantStatus: models.StatusError, showsMsg: true, wantMessage: models.ErrorMessage},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			c.r.ID = uuid.New()
			v := models.Restore(&c.r).View(now)
			if v.Status != c.wantStatus || v.ShowsMessage != c.showsMsg {
				t.Fatalf("view = %+v", v)
			}
			if c.wantMessage != "" && (v.Message == nil || *v.Message != c.wantMessage) {
				t.Fatalf("message = %v", v.Message)
			}
			if c.validFor > 0 && (v.ValidForSeconds == nil || *v.ValidForSeconds < c.validFor-1 || *v.ValidForSeconds > c.validFor) {
				t.Fatalf("validFor = %v", v.ValidForSeconds)
			}
		})
	}
}
