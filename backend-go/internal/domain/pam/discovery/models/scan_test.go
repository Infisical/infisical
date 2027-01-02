package models_test

import (
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
)

func TestBoundMachineErrorsKeepsTheFirst500AndSummarizesTheRest(t *testing.T) {
	errs := make([]models.MachineError, 502)
	for i := range errs {
		errs[i] = models.MachineError{Machine: "host", Error: strings.Repeat("é", 1200)}
	}
	bounded := models.BoundMachineErrors(errs)
	if len(bounded) != 501 {
		t.Fatalf("len: %d", len(bounded))
	}
	if n := len([]rune(bounded[0].Error)); n != 1000 {
		t.Fatalf("error must be cut at 1000 code points, got %d", n)
	}
	if last := bounded[500]; last.Machine != "2 more machines" || last.Error != "Not shown. A scan keeps the first 500 machine errors." {
		t.Fatalf("summary: %+v", last)
	}
}

func TestGoneAccountsOnlyCountsRecheckedMachines(t *testing.T) {
	links := []models.FingerprintLink{
		{Fingerprint: "corp:alice", AccountType: models.AccountTypeWindowsAD},
		{Fingerprint: "db:5432:app", AccountType: models.AccountTypePostgres},
		{Fingerprint: "other:5432:app", AccountType: models.AccountTypePostgres},
		{Fingerprint: "corp:guid:admin", AccountType: models.AccountTypeWindows},
		{Fingerprint: "host:root", AccountType: "ssh"},
	}
	gone := models.GoneAccounts(links, nil, []string{"db:5432", "corp:guid"})
	got := map[string]bool{}
	for _, g := range gone {
		got[g.Fingerprint] = true
	}
	if len(got) != 3 || !got["corp:alice"] || !got["db:5432:app"] || !got["corp:guid:admin"] {
		t.Fatalf("gone: %v", got)
	}
}
