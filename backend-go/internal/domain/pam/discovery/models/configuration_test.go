package models_test

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func issues(t *testing.T, err error) []errutil.Issue {
	t.Helper()
	var v *errutil.ValidationError
	if !errors.As(err, &v) {
		t.Fatalf("want a validation error, got %v", err)
	}
	return v.Issues
}

func TestActiveDirectoryDefaults(t *testing.T) {
	c, err := models.ParseConfiguration(models.TypeActiveDirectory, nil)
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	_ = json.Unmarshal(c.JSON(), &got)
	want := map[string]any{"scanLocalAccounts": true, "discoverDependencies": false, "winrmPort": float64(5985),
		"useWinrmHttps": false, "winrmRejectUnauthorized": true}
	if len(got) != len(want) {
		t.Fatalf("got %v", got)
	}
	for k, v := range want {
		if got[k] != v {
			t.Fatalf("%s = %v, want %v", k, got[k], v)
		}
	}
}

func TestActiveDirectoryCoercesPortAndTrimsCert(t *testing.T) {
	c, err := models.ParseConfiguration(models.TypeActiveDirectory, []byte(`{"winrmPort":"5986","winrmCaCert":"  pem  "}`))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(c.JSON()), `"winrmPort":5986`) || !strings.Contains(string(c.JSON()), `"winrmCaCert":"pem"`) {
		t.Fatalf("got %s", c.JSON())
	}
	for _, bad := range []string{`{"winrmPort":0}`, `{"winrmPort":65536}`, `{"winrmPort":1.5}`, `{"scanLocalAccounts":"yes"}`} {
		if _, err := models.ParseConfiguration(models.TypeActiveDirectory, []byte(bad)); err == nil {
			t.Fatalf("%s accepted", bad)
		}
	}
}

func TestDatabaseHostsRejectCIDRs(t *testing.T) {
	id := uuid.NewString()
	_, err := models.ParseConfiguration(models.TypePostgres, []byte(`{"hosts":["10.0.0.0/24"],"credentialAccountIds":["`+id+`"]}`))
	got := issues(t, err)
	if got[0].Message != "Each target must be a valid IPv4 address or hostname. CIDR ranges are not supported." || got[0].Path[0] != "hosts" {
		t.Fatalf("got %+v", got)
	}
	c, err := models.ParseConfiguration(models.TypeMsSQL, []byte(`{"hosts":[" sql.internal "],"credentialAccountIds":["`+id+`","`+id+`"]}`))
	if err != nil || !strings.Contains(string(c.JSON()), `"sql.internal"`) {
		t.Fatalf("got %s, %v", c.JSON(), err)
	}
	primary := uuid.New()
	if ids := c.CredentialAccountIDs(primary); len(ids) != 2 || ids[0] != primary {
		t.Fatalf("ids %v", ids)
	}
}

func TestMissingFieldsAreRequired(t *testing.T) {
	got := issues(t, func() error { _, err := models.ParseConfiguration(models.TypeUnix, []byte(`{}`)); return err }())
	if len(got) != 2 || got[0].Path[0] != "cidrRanges" || got[1].Path[0] != "credentialAccountIds" || got[0].Message != "Required" {
		t.Fatalf("got %+v", got)
	}
	got = issues(t, func() error {
		_, err := models.ParseConfiguration(models.TypeUnix, []byte(`{"cidrRanges":[],"credentialAccountIds":["nope"]}`))
		return err
	}())
	if len(got) != 2 || got[0].Code != "too_small" || got[1].Validation != "uuid" {
		t.Fatalf("got %+v", got)
	}
}

func TestUnixTargets(t *testing.T) {
	id := uuid.NewString()
	parse := func(targets string) error {
		_, err := models.ParseConfiguration(models.TypeUnix, []byte(`{"cidrRanges":`+targets+`,"credentialAccountIds":["`+id+`"]}`))
		return err
	}
	if err := parse(`["10.0.0.0/24","host-1.internal","10.0.1.5"]`); err != nil {
		t.Fatal(err)
	}
	if got := issues(t, parse(`["not a host"]`)); got[0].Message != "Each target must be a valid IPv4 address, IPv4 CIDR range, or hostname" {
		t.Fatalf("got %+v", got)
	}
	if got := issues(t, parse(`["10.0.0.0/8"]`)); got[0].Message != "Targets expand to more than 65536 hosts" {
		t.Fatalf("got %+v", got)
	}
}

func TestExpandTargets(t *testing.T) {
	hosts, err := models.ExpandTargets([]string{"10.0.0.0/30", "10.0.0.1", " ", "h.local", "10.0.0.8/31", "10.0.0.9/32"})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"10.0.0.1", "10.0.0.2", "h.local", "10.0.0.8", "10.0.0.9"}
	if strings.Join(hosts, ",") != strings.Join(want, ",") {
		t.Fatalf("got %v", hosts)
	}
	if _, err := models.ExpandTargets([]string{"fd00::/120"}); err == nil || !strings.Contains(err.Error(), "Only IPv4 CIDR ranges are supported: fd00::/120") {
		t.Fatalf("got %v", err)
	}
	if hosts, err := models.ExpandTargets([]string{"10.0.0.0/16"}); err != nil || len(hosts) != 65534 {
		t.Fatalf("got %d, %v", len(hosts), err)
	}
}
