package provider

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"
)

func TestClientForRoutesOnlyGatewayConnectionsThroughTheGateway(t *testing.T) {
	direct, tunneled := &http.Client{}, &http.Client{}
	var asked string
	deps := &Deps{HTTPClient: direct, GatewayHTTPClient: func(_ context.Context, _ Connection, target string) (*http.Client, error) {
		asked = target
		return tunneled, nil
	}}
	if c, err := deps.ClientFor(context.Background(), Connection{}, "https://vault.internal:8200"); err != nil || c != direct || asked != "" {
		t.Fatalf("direct connection got %p %v (asked %q)", c, err, asked)
	}
	id := uuid.New()
	for _, conn := range []Connection{{GatewayID: &id}, {GatewayPoolID: &id}} {
		asked = ""
		if c, err := deps.ClientFor(context.Background(), conn, "https://vault.internal:8200"); err != nil || c != tunneled || asked != "https://vault.internal:8200" {
			t.Fatalf("gateway connection got %p %v (asked %q)", c, err, asked)
		}
	}
}
