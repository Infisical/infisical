package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauthtest "github.com/infisical/api/internal/domain/platform/resourceauth/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const testSecret = "resource-auth-test-secret"

func newService() (*Service, *resourceauthtest.FakeStores) {
	fake := resourceauthtest.NewFakeStores()
	svc := New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{
		Tx:               pgtx.NewInMemoryRunner(Stores{Bindings: fake.Bindings(), EnrollmentTokens: fake.EnrollmentTokens()}, fake.Snapshot),
		Bindings:         fake.Bindings(),
		EnrollmentTokens: fake.EnrollmentTokens(),
		IdentityNames:    fake.IdentityNames(),
		AuthSecret:       testSecret,
	})
	return svc, fake
}

func TestMintEnrollmentToken_ReplacesThePendingToken(t *testing.T) {
	svc, fake := newService()
	binding := fake.AddBinding(models.ResourceGateway, models.MethodToken, models.MethodConfig{})

	first, err := svc.MintEnrollmentToken(t.Context(), binding.Resource(), "org-1")
	if err != nil {
		t.Fatalf("MintEnrollmentToken: %v", err)
	}
	second, err := svc.MintEnrollmentToken(t.Context(), binding.Resource(), "org-1")
	if err != nil {
		t.Fatalf("MintEnrollmentToken: %v", err)
	}
	if second.TTL != 3600 || second.Token == first.Token || !second.ExpiresAt.Equal(second.CreatedAt.Add(models.EnrollmentTokenTTL)) {
		t.Fatalf("unexpected token %+v", second)
	}
	stored := fake.Tokens()
	if len(stored) != 1 || stored[0].ID != second.ID || stored[0].TokenHash != models.HashEnrollmentToken(second.Token) || stored[0].OrgID != "org-1" {
		t.Fatalf("stored %+v, want only the second token's hash", stored)
	}
}

func TestMintEnrollmentToken_RefusesOtherMethods(t *testing.T) {
	svc, fake := newService()
	tokenBound := fake.AddBinding(models.ResourceRelay, models.MethodToken, models.MethodConfig{})
	if _, err := svc.MintEnrollmentToken(t.Context(), tokenBound.Resource(), "org-1"); err != nil {
		t.Fatalf("MintEnrollmentToken: %v", err)
	}
	before := fake.Tokens()

	awsBound := fake.AddBinding(models.ResourceKmip, models.MethodAws, models.MethodConfig{Aws: models.NewAwsConfig("", "123456789012")})
	cases := []struct {
		resource models.ResourceRef
		message  string
	}{
		{awsBound.Resource(), "KMIP server is not configured for token authentication (current method: aws)"},
		{models.ResourceRef{Type: models.ResourceAgentVaultProxy, ID: "unbound"}, "Agent Vault proxy is not configured for token authentication (current method: none)"},
	}
	for _, tc := range cases {
		_, err := svc.MintEnrollmentToken(t.Context(), tc.resource, "org-1")
		var domainErr *errutil.Error
		if !errors.As(err, &domainErr) || domainErr.Status != 400 || domainErr.Message != tc.message {
			t.Fatalf("got %v, want 400 %q", err, tc.message)
		}
	}
	if after := fake.Tokens(); len(after) != 1 || after[0] != before[0] {
		t.Fatalf("tokens changed by a refused mint: %+v", after)
	}
}

func TestIssueAccessToken_ClaimsPerResourceType(t *testing.T) {
	svc, _ := newService()
	cases := []struct {
		resourceType models.ResourceType
		idClaim      string
		tokenType    string
	}{
		{models.ResourceGateway, "gatewayId", "gatewayAccessToken"},
		{models.ResourceRelay, "relayId", "relayAccessToken"},
		{models.ResourceKmip, "kmipServerId", "kmipServerAccessToken"},
		{models.ResourceAgentVaultProxy, "agentVaultProxyId", "agentVaultProxyAccessToken"},
	}
	for _, tc := range cases {
		signed, err := svc.IssueAccessToken(models.ResourceRef{Type: tc.resourceType, ID: "resource-1"}, "org-1", 4)
		if err != nil {
			t.Fatalf("IssueAccessToken(%s): %v", tc.resourceType, err)
		}
		claims := jwt.MapClaims{}
		if _, err := jwt.ParseWithClaims(signed, claims, func(*jwt.Token) (any, error) { return []byte(testSecret), nil }, jwt.WithValidMethods([]string{"HS256"})); err != nil {
			t.Fatalf("parse %s token: %v", tc.resourceType, err)
		}
		if claims[tc.idClaim] != "resource-1" || claims["orgId"] != "org-1" || claims["authTokenType"] != tc.tokenType || claims["tokenVersion"] != float64(4) {
			t.Fatalf("%s claims = %v", tc.resourceType, claims)
		}
		if _, hasExp := claims["exp"]; hasExp || len(claims) != 5 {
			t.Fatalf("%s claims = %v, want the four frozen claims plus iat and no exp", tc.resourceType, claims)
		}
	}
}

func TestIssueAccessToken_UnknownResourceType(t *testing.T) {
	svc, _ := newService()
	if _, err := svc.IssueAccessToken(models.ResourceRef{Type: "printer", ID: "x"}, "org", 0); err == nil {
		t.Fatal("want an error for an unknown resource type")
	}
}
