package microsoftteams

import (
	"context"
	"crypto/rsa"
	"encoding/base64"
	"errors"
	"log/slog"
	"math/big"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const botMetadata = "https://login.botframework.com/v1/.well-known/openidconfiguration"
const botIssuer = "https://api.botframework.com"
const installGreeting = "👋 Thanks for installing the Infisical app! You can now use the bot to send notifications to your selected teams."

type Account struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
}

type Activity struct {
	ID           string  `json:"id"`
	Type         string  `json:"type"`
	ChannelID    string  `json:"channelId"`
	ServiceURL   string  `json:"serviceUrl"`
	From         Account `json:"from"`
	Recipient    Account `json:"recipient"`
	Conversation struct {
		ID       string `json:"id"`
		TenantID string `json:"tenantId"`
		IsGroup  bool   `json:"isGroup,omitempty"`
	} `json:"conversation"`
	MembersAdded []Account `json:"membersAdded"`
}

type botKey struct {
	ID           string   `json:"kid"`
	Type         string   `json:"kty"`
	Modulus      string   `json:"n"`
	Exponent     string   `json:"e"`
	Endorsements []string `json:"endorsements"`
}

type Bot struct {
	client      *Client
	logger      *slog.Logger
	mu          sync.RWMutex
	credentials Credentials
	keyMu       sync.Mutex
	keys        []botKey
	keysFetched time.Time
}

func NewBot(client *Client, logger *slog.Logger) *Bot {
	return &Bot{client: client, logger: logger}
}

func (b *Bot) Initialize(credentials Credentials) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.credentials = credentials
}

func (b *Bot) IsInitialized() bool {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.credentials.AppID != ""
}

func (b *Bot) key(ctx context.Context, id, channelID string) (*rsa.PublicKey, error) {
	b.keyMu.Lock()
	defer b.keyMu.Unlock()
	age := b.client.now().Sub(b.keysFetched)
	index := slices.IndexFunc(b.keys, func(key botKey) bool { return key.ID == id })
	if age >= 24*time.Hour || (index < 0 && age >= 5*time.Minute) {
		var metadata struct {
			JWKSURI string `json:"jwks_uri"`
		}
		if err := b.client.request(ctx, http.MethodGet, botMetadata, "", "", nil, &metadata); err != nil {
			return nil, err
		}
		u, err := url.Parse(metadata.JWKSURI)
		if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil {
			return nil, errors.New("invalid Bot Framework JWKS endpoint")
		}
		var response struct {
			Keys []botKey `json:"keys"`
		}
		if err := b.client.request(ctx, http.MethodGet, u.String(), "", "", nil, &response); err != nil {
			return nil, err
		}
		b.keys, b.keysFetched = response.Keys, b.client.now()
		index = slices.IndexFunc(b.keys, func(key botKey) bool { return key.ID == id })
	}
	if index < 0 {
		return nil, errors.New("unknown Bot Framework signing key")
	}
	key := b.keys[index]
	if key.Type != "RSA" || (len(key.Endorsements) != 0 && !slices.Contains(key.Endorsements, channelID)) {
		return nil, errors.New("Bot Framework signing key is not valid for this channel")
	}
	n, nErr := base64.RawURLEncoding.DecodeString(key.Modulus)
	e, eErr := base64.RawURLEncoding.DecodeString(key.Exponent)
	exponent := new(big.Int).SetBytes(e)
	if nErr != nil || eErr != nil || len(n) == 0 || !exponent.IsInt64() || exponent.Int64() < 3 || exponent.Int64() > 1<<31-1 {
		return nil, errors.New("invalid Bot Framework signing key")
	}
	return &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(exponent.Int64())}, nil
}

func (b *Bot) authenticate(ctx context.Context, authorization, appID string, activity Activity) error {
	header := strings.Fields(authorization)
	if len(header) != 2 || !strings.EqualFold(header[0], "Bearer") {
		return errutil.Unauthorized("Unauthorized. Missing or invalid authorization header.")
	}
	var claims struct {
		jwt.RegisteredClaims
		ServiceURL string `json:"serviceurl"`
	}
	_, err := jwt.ParseWithClaims(header[1], &claims, func(token *jwt.Token) (any, error) {
		kid, _ := token.Header["kid"].(string)
		if kid == "" {
			return nil, errors.New("missing Bot Framework signing key ID")
		}
		return b.key(ctx, kid, activity.ChannelID)
	}, jwt.WithValidMethods([]string{"RS256", "RS384", "RS512"}), jwt.WithIssuer(botIssuer),
		jwt.WithAudience(appID), jwt.WithLeeway(5*time.Minute), jwt.WithTimeFunc(b.client.now))
	if err != nil {
		return errutil.Unauthorized("Unauthorized. Is not authenticated")
	}
	if activity.ServiceURL != "" && claims.ServiceURL != activity.ServiceURL {
		return errutil.Unauthorized("Unauthorized. ServiceUrl claim do not match.")
	}
	return nil
}

func (b *Bot) Process(ctx context.Context, authorization string, activity Activity, added func(context.Context, string) error) error {
	b.mu.RLock()
	credentials := b.credentials
	b.mu.RUnlock()
	if credentials.AppID == "" {
		return errutil.BadRequest("Unable to handle message endpoint because the Microsoft Teams bot is uninitialized")
	}
	if err := b.authenticate(ctx, authorization, credentials.AppID, activity); err != nil {
		return err
	}
	b.logger.InfoContext(ctx, "Processing Microsoft Teams activity", "type", activity.Type, "tenantId", activity.Conversation.TenantID)
	return b.handleActivity(ctx, activity, added, func() error {
		u, err := url.Parse(activity.ServiceURL)
		if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || activity.Conversation.ID == "" {
			return errutil.BadRequest("Invalid Microsoft Teams activity service URL or conversation")
		}
		token, err := b.client.IssueToken(ctx, credentials, "", models.MicrosoftTeamsTokenBotFramework)
		if err != nil {
			return err
		}
		return b.client.sendActivity(ctx, u.String(), token.AccessToken, activity.Conversation.ID, map[string]any{
			"type": "message", "text": installGreeting, "inputHint": "acceptingInput",
			"channelId": activity.ChannelID, "serviceUrl": activity.ServiceURL,
			"from": activity.Recipient, "recipient": activity.From, "conversation": activity.Conversation, "replyToId": activity.ID,
		})
	})
}

func (b *Bot) handleActivity(ctx context.Context, activity Activity, added func(context.Context, string) error, greet func() error) error {
	if activity.Type != "conversationUpdate" || activity.Conversation.TenantID == "" || activity.Recipient.ID == "" ||
		!slices.ContainsFunc(activity.MembersAdded, func(member Account) bool { return member.ID == activity.Recipient.ID }) {
		return nil
	}
	if err := added(ctx, activity.Conversation.TenantID); err != nil {
		b.logger.ErrorContext(ctx, "Failed to record Microsoft Teams bot installation", "tenantId", activity.Conversation.TenantID)
	}
	return greet()
}
