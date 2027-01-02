package models_test

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
)

func TestSummarizeWithoutScans(t *testing.T) {
	s := models.Summarize(models.DataSource{}, nil, 3, 5)
	if s.LastScanStatus != nil || s.LastScannedAt != nil || s.UnresolvedFindings != nil || s.ResourceCount != 3 {
		t.Fatalf("summary = %+v", s)
	}
}

func TestSummarizeUsesLatestScanAndLatestStart(t *testing.T) {
	now := time.Now()
	started := now.Add(-time.Hour)
	msg := "queued"
	s := models.Summarize(models.DataSource{}, []models.Scan{
		{Status: "completed", CreatedAt: now.Add(-2 * time.Hour), StartedAt: &started},
		{Status: "queued", StatusMessage: &msg, CreatedAt: now},
	}, 1, 0)
	if *s.LastScanStatus != "queued" || *s.LastScanStatusMessage != "queued" || !s.LastScannedAt.Equal(started) || *s.UnresolvedFindings != 0 {
		t.Fatalf("summary = %+v", s)
	}
}

func TestResponseConfig(t *testing.T) {
	cases := []struct {
		t    models.Type
		raw  string
		want map[string]any
	}{
		{models.TypeGitHub, `{}`, map[string]any{"isScanMergeCommitsEnabled": true}},
		{models.TypeGitHub, `{"isScanMergeCommitsEnabled":false,"junk":1}`, map[string]any{"isScanMergeCommitsEnabled": false}},
		{models.TypeBitbucket, `{"workspaceSlug":"ws"}`, map[string]any{"isScanMergeCommitsEnabled": true, "workspaceSlug": "ws"}},
		{models.TypeGitLab, `{"scope":"group","groupId":4,"projectId":9}`, map[string]any{"isScanMergeCommitsEnabled": true, "scope": "group", "groupId": float64(4)}},
		{models.TypeGitLab, `{"scope":"project","projectId":9,"projectName":"p"}`, map[string]any{"isScanMergeCommitsEnabled": true, "scope": "project", "projectId": float64(9), "projectName": "p"}},
	}
	for _, tc := range cases {
		if got := models.ResponseConfig(tc.t, json.RawMessage(tc.raw)); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("ResponseConfig(%s, %s) = %v, want %v", tc.t, tc.raw, got, tc.want)
		}
	}
}
