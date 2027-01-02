package models

import (
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestNewRequiresExactlyOneRoute(t *testing.T) {
	gateway, pool := uuid.New(), uuid.New()
	for name, in := range map[string]NewInput{
		"neither": {},
		"both":    {GatewayID: &gateway, GatewayPoolID: &pool},
	} {
		if _, err := New(in); err == nil || err.Error() != "Exactly one of gatewayId or gatewayPoolId must be set." {
			t.Fatalf("%s: got %v", name, err)
		}
	}
	if _, err := New(NewInput{GatewayID: &gateway}); err != nil {
		t.Fatal(err)
	}
}

func TestRouteAfter(t *testing.T) {
	gateway, pool, other := uuid.New(), uuid.New(), uuid.New()
	c, _ := New(NewInput{GatewayID: &gateway})

	if g, p := c.RouteAfter(nil, nil); g == nil || *g != gateway || p != nil {
		t.Fatalf("no change: %v %v", g, p)
	}
	if g, p := c.RouteAfter(nil, &pool); g != nil || p == nil || *p != pool {
		t.Fatalf("to pool: %v %v", g, p)
	}
	if g, p := c.RouteAfter(&other, nil); g == nil || *g != other || p != nil {
		t.Fatalf("to other gateway: %v %v", g, p)
	}
	if !c.RoutesThrough(&gateway, nil) || c.RoutesThrough(&other, nil) || c.RoutesThrough(nil, &pool) {
		t.Fatal("RoutesThrough is wrong")
	}
	if err := c.Reroute(nil, nil); err == nil || c.GatewayID() == nil {
		t.Fatalf("Reroute to nothing must fail and change nothing: %v", err)
	}
}

func TestCredentials(t *testing.T) {
	prefix := "team-"
	creds, err := NewCredentials("slot", "1234", &prefix)
	if err != nil {
		t.Fatal(err)
	}
	plaintext, err := creds.Plaintext()
	if err != nil || string(plaintext) != `{"slotLabel":"slot","pin":"1234","keyNamePrefix":"team-"}` {
		t.Fatalf("plaintext: %s %v", plaintext, err)
	}
	back, err := CredentialsFromPlaintext([]byte(`{"slotLabel":"slot","pin":"1234"}`))
	if err != nil || back.SlotLabel != "slot" || back.Pin != "1234" || back.KeyNamePrefix != nil {
		t.Fatalf("round trip: %+v %v", back, err)
	}

	newPin := "9999"
	patched, err := creds.With(CredentialsPatch{Pin: &newPin})
	if err != nil || patched.Pin != "9999" || patched.SlotLabel != "slot" || *patched.KeyNamePrefix != "team-" {
		t.Fatalf("patched: %+v %v", patched, err)
	}

	empty := ""
	for name, build := range map[string]func() error{
		"empty slot":    func() error { _, err := NewCredentials("", "1", nil); return err },
		"long slot":     func() error { _, err := NewCredentials(strings.Repeat("a", 129), "1", nil); return err },
		"empty pin":     func() error { _, err := NewCredentials("s", "", nil); return err },
		"long pin":      func() error { _, err := NewCredentials("s", strings.Repeat("1", 513), nil); return err },
		"empty prefix":  func() error { _, err := NewCredentials("s", "1", &empty); return err },
		"patched empty": func() error { _, err := creds.With(CredentialsPatch{SlotLabel: &empty}); return err },
	} {
		if err := build(); err == nil || !strings.HasPrefix(err.Error(), "Invalid credentials: ") {
			t.Fatalf("%s: got %v", name, err)
		}
	}
}

func TestKeyLabel(t *testing.T) {
	if label, err := NewKeyLabel("  signing-key "); err != nil || label != "signing-key" {
		t.Fatalf("trim: %q %v", label, err)
	}
	for name, value := range map[string]string{
		"blank":          "   ",
		"too long":       strings.Repeat("a", 129),
		"too many bytes": strings.Repeat("é", 129),
	} {
		if _, err := NewKeyLabel(value); err == nil {
			t.Fatalf("%s: accepted", name)
		}
	}
	if _, err := NewKeyLabel(strings.Repeat("é", 128)); err != nil {
		t.Fatalf("128 two-byte characters is exactly 256 bytes: %v", err)
	}
}
