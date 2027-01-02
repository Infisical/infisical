package microsoftteams

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net/http"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/require"
)

func TestBotActivity(t *testing.T) {
	b := NewBot(nil, slog.New(slog.DiscardHandler))
	for _, test := range []struct {
		name, activityType, tenant, member string
		callbackErr                        error
		wantCalls                          int
	}{
		{"bot added", "conversationUpdate", "tenant", "bot", nil, 2},
		{"still greets when callback fails", "conversationUpdate", "tenant", "bot", errors.New("database unavailable"), 2},
		{"someone else added", "conversationUpdate", "tenant", "person", nil, 0},
		{"no tenant", "conversationUpdate", "", "bot", nil, 0},
		{"message", "message", "tenant", "bot", nil, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			activity := Activity{Type: test.activityType, Recipient: Account{ID: "bot"}, MembersAdded: []Account{{ID: test.member}}}
			activity.Conversation.TenantID = test.tenant
			var calls []string
			err := b.handleActivity(t.Context(), activity, func(_ context.Context, tenant string) error {
				require.Equal(t, test.tenant, tenant)
				calls = append(calls, "added")
				return test.callbackErr
			}, func() error {
				require.Equal(t, []string{"added"}, calls)
				calls = append(calls, "greet")
				return nil
			})
			require.NoError(t, err)
			require.Len(t, calls, test.wantCalls)
		})
	}
}

func TestBotVerifiesMicrosoftSignatureAndClaims(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	c := testClient(func(req *http.Request) (*http.Response, error) {
		if req.URL.String() == botMetadata {
			return respond(200, `{"jwks_uri":"https://login.botframework.com/keys"}`)
		}
		require.Equal(t, "https://login.botframework.com/keys", req.URL.String())
		return respond(200, fmt.Sprintf(`{"keys":[{"kid":"key","kty":"RSA","n":%q,"e":%q,"endorsements":["msteams"]}]}`,
			base64.RawURLEncoding.EncodeToString(key.N.Bytes()), base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes())))
	})
	b := NewBot(c, slog.New(slog.DiscardHandler))
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{"iss": botIssuer, "aud": "app", "serviceurl": "https://example.org", "exp": time.Now().Add(time.Hour).Unix()})
	token.Header["kid"] = "key"
	raw, err := token.SignedString(key)
	require.NoError(t, err)
	a := Activity{ChannelID: "msteams", ServiceURL: "https://example.org"}
	require.NoError(t, b.authenticate(t.Context(), "Bearer "+raw, "app", a))
	require.Error(t, b.authenticate(t.Context(), "Bearer "+raw, "other-app", a))
	require.Error(t, b.authenticate(t.Context(), "", "app", a))
	a.ServiceURL = "https://other.example.org"
	require.Error(t, b.authenticate(t.Context(), "Bearer "+raw, "app", a))
}
