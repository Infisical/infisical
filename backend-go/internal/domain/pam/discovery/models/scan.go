package models

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
)

// MaxScanDuration is the hard ceiling on one scan.
const MaxScanDuration = 45 * time.Minute

const (
	maxStoredMachineErrors = 500
	maxMachineErrorLength  = 1000
	maxMachineNameLength   = 255
)

// Account types a scan reconciles by machine rather than by the whole source.
const (
	AccountTypeWindowsAD = "windows-ad"
	AccountTypeWindows   = "windows"
	AccountTypePostgres  = "postgres"
	AccountTypeMsSQL     = "mssql"
)

// DiscoveredAccount is one account a provider found. Details holds the connection details and credentials an
// import turns into a PAM account; it is stored encrypted.
type DiscoveredAccount struct {
	AccountType string
	Name        string
	Fingerprint string
	Details     map[string]any
}

// MachineError is a machine a scan could not fully read.
type MachineError struct {
	Machine string `json:"machine"`
	Error   string `json:"error"`
}

// DiscoveredDependency is something on a machine that runs as an account; Fingerprint is the run-as account's.
type DiscoveredDependency struct {
	Fingerprint string
	Type        string
	Name        string
	Machine     string
	Data        map[string]any
}

func (d DiscoveredDependency) key() string {
	return dependencyKey(d.Fingerprint, d.Machine, d.Type, d.Name)
}

func dependencyKey(fingerprint, machine, kind, name string) string {
	return fingerprint + "\x00" + machine + "\x00" + kind + "\x00" + name
}

// ScanResult is what a provider returns. The machine lists name what the scan re-checked, so reconciliation only
// prunes rows on those machines.
type ScanResult struct {
	Accounts                  []DiscoveredAccount
	MachineErrors             []MachineError
	Dependencies              []DiscoveredDependency
	ScannedDependencyMachines []string
	ScannedAccountMachines    []string
}

// FingerprintLink maps a stored discovered account's fingerprint to its row and managed account.
type FingerprintLink struct {
	ID                uuid.UUID
	Fingerprint       string
	ImportedAccountID *uuid.UUID
	AccountType       string
}

// StoredDependency is a dependency row as a scan compares it.
type StoredDependency struct {
	ID                  uuid.UUID
	Fingerprint         string
	Machine             string
	Type                string
	Name                string
	AccountID           *uuid.UUID
	DiscoveredAccountID *uuid.UUID
}

func (d StoredDependency) key() string {
	return dependencyKey(d.Fingerprint, d.Machine, d.Type, d.Name)
}

func (d StoredDependency) owner() *uuid.UUID {
	if d.AccountID != nil {
		return d.AccountID
	}
	return d.DiscoveredAccountID
}

// AccountDependency is a dependency of a managed PAM account with its rotation state.
type AccountDependency struct {
	ID                           uuid.UUID
	Type                         string
	Name                         string
	Machine                      string
	Data                         json.RawMessage
	RotationStatus               *string
	LastRotatedAt                *time.Time
	EncryptedLastRotationMessage []byte
}

// RotationFailed says whether the dependency's last rotation failed and left a message.
func (d AccountDependency) RotationFailed() bool {
	return d.RotationStatus != nil && *d.RotationStatus == "failed" && len(d.EncryptedLastRotationMessage) > 0
}

// RunCompletion is what a successful scan records on its run. Nil counts mean the step did not run.
type RunCompletion struct {
	DiscoveredCount        int
	NewCount               int
	DependencyCount        *int
	NewDependencyCount     *int
	SkippedAccountCount    *int
	SkippedDependencyCount *int
	MachineErrors          []MachineError
	CompletedAt            time.Time
}

// BoundMachineErrors keeps the first 500 errors, truncated, and summarizes the rest in one entry.
func BoundMachineErrors(errs []MachineError) []MachineError {
	keep := min(len(errs), maxStoredMachineErrors)
	kept := make([]MachineError, 0, keep+1)
	for _, e := range errs[:keep] {
		kept = append(kept, MachineError{Machine: truncate(e.Machine, maxMachineNameLength), Error: truncate(e.Error, maxMachineErrorLength)})
	}
	if omitted := len(errs) - keep; omitted > 0 {
		kept = append(kept, MachineError{
			Machine: fmt.Sprintf("%d more machines", omitted),
			Error:   fmt.Sprintf("Not shown. A scan keeps the first %d machine errors.", maxStoredMachineErrors),
		})
	}
	return kept
}

// truncate cuts by code point: a split multi-byte character is invalid in jsonb.
func truncate(value string, limit int) string {
	if utf8.RuneCountInString(value) <= limit {
		return value
	}
	runes := []rune(value)
	return string(runes[:limit])
}

// CapAccounts keeps every account already stored and new ones only while the cap has room.
func CapAccounts(scanned []DiscoveredAccount, links []FingerprintLink, limit int) (kept []DiscoveredAccount, skipped int) {
	stored := make(map[string]bool, len(links))
	for _, l := range links {
		stored[l.Fingerprint] = true
	}
	room := max(limit-len(stored), 0)
	kept = make([]DiscoveredAccount, 0, len(scanned))
	for _, a := range scanned {
		if stored[a.Fingerprint] {
			kept = append(kept, a)
			continue
		}
		if room <= 0 {
			continue
		}
		room--
		kept = append(kept, a)
	}
	return kept, len(scanned) - len(kept)
}

// CapDependencies keeps known dependencies and adds new ones only while their run-as account is under the cap.
// A stored dependency this scan prunes does not count against the cap.
func CapDependencies(scanned []DiscoveredDependency, stored []StoredDependency, scannedMachines []string, links []FingerprintLink, limit int) (kept []DiscoveredDependency, skipped int) {
	scannedKeys := make(map[string]bool, len(scanned))
	for _, d := range scanned {
		scannedKeys[d.key()] = true
	}
	machines := make(map[string]bool, len(scannedMachines))
	for _, m := range scannedMachines {
		machines[m] = true
	}
	sourceAccounts := map[uuid.UUID]bool{}
	for _, l := range links {
		sourceAccounts[l.ID] = true
		if l.ImportedAccountID != nil {
			sourceAccounts[*l.ImportedAccountID] = true
		}
	}
	storedKeys := make(map[string]bool, len(stored))
	perAccount := map[string]int{}
	for _, d := range stored {
		storedKeys[d.key()] = true
		owner := d.owner()
		prunedThisScan := machines[d.Machine] && !scannedKeys[d.key()] && owner != nil && sourceAccounts[*owner]
		if !prunedThisScan {
			perAccount[d.Fingerprint]++
		}
	}
	kept = make([]DiscoveredDependency, 0, len(scanned))
	for _, d := range scanned {
		if storedKeys[d.key()] {
			kept = append(kept, d)
			continue
		}
		if perAccount[d.Fingerprint] >= limit {
			continue
		}
		perAccount[d.Fingerprint]++
		kept = append(kept, d)
	}
	return kept, len(scanned) - len(kept)
}

// GoneAccounts are the stored accounts a re-checked scope no longer returned. Domain accounts are re-checked by
// every scan; machine-local and database accounts only when their machine (the first two fingerprint segments,
// `domain:computerGUID` or `host:port`) was scanned.
func GoneAccounts(links []FingerprintLink, seen []DiscoveredAccount, scannedMachines []string) []FingerprintLink {
	seenFingerprints := make(map[string]bool, len(seen))
	for _, a := range seen {
		seenFingerprints[a.Fingerprint] = true
	}
	machines := make(map[string]bool, len(scannedMachines))
	for _, m := range scannedMachines {
		machines[m] = true
	}
	var gone []FingerprintLink
	for _, l := range links {
		if seenFingerprints[l.Fingerprint] {
			continue
		}
		switch l.AccountType {
		case AccountTypeWindowsAD:
			gone = append(gone, l)
		case AccountTypeWindows, AccountTypePostgres, AccountTypeMsSQL:
			if machines[machineKey(l.Fingerprint)] {
				gone = append(gone, l)
			}
		}
	}
	return gone
}

func machineKey(fingerprint string) string {
	parts := strings.Split(fingerprint, ":")
	if len(parts) > 2 {
		parts = parts[:2]
	}
	return strings.Join(parts, ":")
}

// IsDue says whether a scheduled source should scan now: it never ran, or its window has passed since the last run.
func (s *Source) IsDue(now time.Time) bool {
	var window time.Duration
	switch s.rec.Schedule {
	case ScheduleDaily:
		window = 24 * time.Hour
	case ScheduleWeekly:
		window = 7 * 24 * time.Hour
	case ScheduleManual:
		return false
	default:
		return false
	}
	return s.rec.LastRunAt == nil || now.Sub(*s.rec.LastRunAt) >= window
}

// ProjectID is the PAM project the source belongs to.
func (s *Source) ProjectID() string { return s.rec.ProjectID }

// GatewayPoolID is the pool the source scans through, when it has one.
func (s *Source) GatewayPoolID() *uuid.UUID { return s.rec.GatewayPoolID }

// SealedAccount is a discovered account with its details already encrypted under the project key.
type SealedAccount struct {
	AccountType      string
	Name             string
	Fingerprint      string
	EncryptedDetails []byte
}

// DependencyUpsert anchors a dependency to exactly one of a managed account or a staged discovered account.
type DependencyUpsert struct {
	ProjectID           string
	Dependency          DiscoveredDependency
	AccountID           *uuid.UUID
	DiscoveredAccountID *uuid.UUID
}

// DependencyPruneScope limits a prune to one source's accounts on the machines its scan re-checked.
type DependencyPruneScope struct {
	ProjectID            string
	AccountIDs           []uuid.UUID
	DiscoveredAccountIDs []uuid.UUID
	ScannedMachines      []string
	KeepIDs              []uuid.UUID
}

// IsEmpty says whether the prune could not match any row.
func (p DependencyPruneScope) IsEmpty() bool {
	return len(p.ScannedMachines) == 0 || (len(p.AccountIDs) == 0 && len(p.DiscoveredAccountIDs) == 0)
}
