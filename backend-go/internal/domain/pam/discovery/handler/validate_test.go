package handler

import (
	"errors"
	"testing"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func validationIssues(t *testing.T, err error) []errutil.Issue {
	t.Helper()
	var v *errutil.ValidationError
	if !errors.As(err, &v) {
		t.Fatalf("want a validation error, got %v", err)
	}
	return v.Issues
}

func TestValidateCreateTrimsNameAndPrefixesConfigurationIssues(t *testing.T) {
	req := &createReq{}
	req.Body.Name = "  prod-ad  "
	if name, err := validateCreate(models.TypeActiveDirectory, req); err != nil || name != "prod-ad" {
		t.Fatalf("got %q, %v", name, err)
	}
	req.Body.Name = "Bad Name"
	req.Body.Configuration = []byte(`{"winrmPort":70000}`)
	got := validationIssues(t, func() error { _, err := validateCreate(models.TypeActiveDirectory, req); return err }())
	if len(got) != 2 || got[0].Path[0] != "name" || got[1].Path[0] != "configuration" || got[1].Path[1] != "winrmPort" {
		t.Fatalf("got %+v", got)
	}
}

func TestValidateUpdateReadsNullableGateways(t *testing.T) {
	req := &updateReq{}
	req.Body.GatewayID = []byte(`null`)
	req.Body.GatewayPoolID = []byte(`"not-a-uuid"`)
	got := validationIssues(t, func() error { _, err := validateUpdate(models.TypeUnix, req); return err }())
	if len(got) != 1 || got[0].Path[0] != "gatewayPoolId" {
		t.Fatalf("got %+v", got)
	}
	req.Body.GatewayPoolID = nil
	in, err := validateUpdate(models.TypeUnix, req)
	if err != nil || in.Gateway == nil || in.Gateway.ID != nil || in.GatewayPool != nil || in.Configuration != nil {
		t.Fatalf("got %+v, %v", in, err)
	}
}
