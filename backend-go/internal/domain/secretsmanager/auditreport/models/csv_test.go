package models_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/models"
)

func TestTableCSV(t *testing.T) {
	n := 3
	table := models.Table{
		Columns: []string{"secretKey", "ipAddress", "groupId", "count"},
		Rows: []map[string]any{
			{"secretKey": "=SUM(A1)", "ipAddress": "1.2.3.4", "groupId": 1, "count": &n},
			{"secretKey": `a,"b"`, "ipAddress": nil, "groupId": 2, "count": (*int)(nil)},
		},
	}
	want := "Secret Key,IP Address,Group ID,Count\r\n'=SUM(A1),1.2.3.4,1,3\r\n\"a,\"\"b\"\"\",,2,"
	if got := string(table.CSV()); got != want {
		t.Fatalf("CSV = %q, want %q", got, want)
	}
}

func TestFileName(t *testing.T) {
	for label, want := range map[string]string{
		"Stale Secrets":                       "stale-secrets.csv",
		"Auth Methods (Past 7 Days)":          "auth-methods-past-7-days.csv",
		"Static Secret Usage (Past 12 Weeks)": "static-secret-usage-past-12-weeks.csv",
	} {
		if got := models.FileName(label); got != want {
			t.Fatalf("FileName(%q) = %q, want %q", label, got, want)
		}
	}
}

func TestDeliveredStatus(t *testing.T) {
	if models.DeliveredStatus([]models.ResultEntry{{Truncated: false}}) != models.StatusCompleted ||
		models.DeliveredStatus([]models.ResultEntry{{}, {Truncated: true}}) != models.StatusPartial {
		t.Fatal("DeliveredStatus")
	}
}
