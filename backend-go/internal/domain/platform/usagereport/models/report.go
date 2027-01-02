// Package models builds the signed usage report an offline instance hands to Infisical.
//
// An offline instance never reaches the License Server, so its usage is exported as a one-row CSV
// the operator sends by hand. The row is signed with the license ID so an edited file is detected.
package models

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"math"
	"strconv"
	"strings"
	"time"
)

// Count is one named bucket of a breakdown, such as an auth method and how many users have it.
type Count struct {
	Name  string
	Count int
}

// Usage is what the instance holds at the time of the report. Breakdowns keep the order the
// database returned them in, which is the column order of the report.
type Usage struct {
	TotalUsers int
	AdminUsers int
	// UsersByAuthMethod counts a user once per auth method they have.
	UsersByAuthMethod []Count

	TotalIdentities        int
	IdentitiesByAuthMethod []Count

	TotalProjects  int
	ProjectsByType []Count
	// SecretsPerProject holds the secret count of each secret-manager project that has secrets.
	SecretsPerProject []int

	TotalSecrets         int
	TotalSecretSyncs     int
	TotalDynamicSecrets  int
	TotalSecretRotations int
}

// AverageSecretsPerProject is rounded to two decimals; 0 when no project has secrets.
func (u *Usage) AverageSecretsPerProject() float64 {
	if len(u.SecretsPerProject) == 0 {
		return 0
	}
	total := 0
	for _, count := range u.SecretsPerProject {
		total += count
	}
	return math.Round(float64(total)/float64(len(u.SecretsPerProject))*100) / 100
}

// Report is a signed usage report.
type Report struct {
	csv       string
	signature string
	filename  string
}

// NewReport renders usage as CSV and signs it for the license.
func NewReport(usage *Usage, licenseID string, generatedAt time.Time) Report {
	headers := []string{
		"Total Users", "Admin Users", "Total Identities", "Total Projects", "Total Secrets", "Total Secret Syncs",
		"Total Dynamic Secrets", "Total Secret Rotations", "Avg Secrets Per Project",
	}
	row := []string{
		strconv.Itoa(usage.TotalUsers), strconv.Itoa(usage.AdminUsers), strconv.Itoa(usage.TotalIdentities),
		strconv.Itoa(usage.TotalProjects), strconv.Itoa(usage.TotalSecrets), strconv.Itoa(usage.TotalSecretSyncs),
		strconv.Itoa(usage.TotalDynamicSecrets), strconv.Itoa(usage.TotalSecretRotations),
		strconv.FormatFloat(usage.AverageSecretsPerProject(), 'f', -1, 64),
	}
	breakdowns := []struct {
		prefix string
		counts []Count
	}{
		{"Users Auth ", usage.UsersByAuthMethod},
		{"Identities Auth ", usage.IdentitiesByAuthMethod},
		{"Projects ", usage.ProjectsByType},
	}
	for _, breakdown := range breakdowns {
		for _, count := range breakdown.counts {
			headers = append(headers, breakdown.prefix+count.Name)
			row = append(row, strconv.Itoa(count.Count))
		}
	}

	// The signature covers the report as it reads without its own column.
	signature := Sign(strings.Join(headers, ",")+"\n"+strings.Join(row, ","), licenseID)
	headers = append(headers, "Signature")
	row = append(row, signature)

	return Report{
		csv:       strings.Join(headers, ",") + "\n" + strings.Join(row, ","),
		signature: signature,
		filename:  "infisical-usage-report-" + licenseID + "-" + generatedAt.UTC().Format("2006-01-02") + ".csv",
	}
}

func (r Report) CSV() string       { return r.csv }
func (r Report) Signature() string { return r.signature }
func (r Report) Filename() string  { return r.filename }

// Sign is HMAC-SHA256, keyed by the license ID, over the hex SHA-256 of the content. Infisical
// verifies reports with this exact construction, so it cannot change.
func Sign(content, licenseID string) string {
	digest := sha256.Sum256([]byte(content))
	mac := hmac.New(sha256.New, []byte(licenseID))
	mac.Write([]byte(hex.EncodeToString(digest[:])))
	return hex.EncodeToString(mac.Sum(nil))
}

// Verify reports whether signature is the one Sign gives for content.
func Verify(content, signature, licenseID string) bool {
	return hmac.Equal([]byte(signature), []byte(Sign(content, licenseID)))
}
