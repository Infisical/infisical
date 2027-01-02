package server

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"go.opentelemetry.io/otel/attribute"

	"github.com/infisical/api/internal/platform/auth"
)

func TestKmipRequestAttributes(t *testing.T) {
	identityID := uuid.New()
	ctx := auth.WithIdentity(context.Background(), &auth.Identity{IdentityAuthInfo: &auth.AuthInfo{IdentityID: identityID, IdentityName: "kmip-machine"}})
	ctx = auth.WithHTTPInfo(ctx, &auth.HTTPInfo{IPAddress: "10.0.0.1", UserAgent: "pykmip"})

	assert.ElementsMatch(t, []attribute.KeyValue{
		attribute.String("infisical.identity.id", identityID.String()),
		attribute.String("infisical.identity.name", "kmip-machine"),
		attribute.String("user_agent.original", "pykmip"),
		attribute.String("client.address", "10.0.0.1"),
	}, kmipRequestAttributes(ctx))
	assert.Empty(t, kmipRequestAttributes(context.Background()))
}
