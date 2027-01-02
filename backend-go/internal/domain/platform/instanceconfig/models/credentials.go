package models

import "github.com/infisical/api/internal/platform/errutil"

// Cipher encrypts or decrypts with the instance root key.
type Cipher func(data []byte) ([]byte, error)

type SlackAppCredentials struct {
	ClientID      string
	ClientSecret  string
	SigningSecret string
}

// OrEnv fills each credential the admin has not stored from the process env.
func (c SlackAppCredentials) OrEnv(env SlackAppCredentials) SlackAppCredentials {
	if c.ClientID == "" {
		c.ClientID = env.ClientID
	}
	if c.ClientSecret == "" {
		c.ClientSecret = env.ClientSecret
	}
	if c.SigningSecret == "" {
		c.SigningSecret = env.SigningSecret
	}
	return c
}

type MicrosoftTeamsAppCredentials struct {
	AppID        string
	ClientSecret string
	BotID        string
}

func (c MicrosoftTeamsAppCredentials) IsComplete() bool {
	return c.AppID != "" && c.ClientSecret != "" && c.BotID != ""
}

type GitHubAppCredentials struct {
	ClientID     string
	ClientSecret string
	AppSlug      string
	AppID        string
	PrivateKey   string
}

// SlackCredentialsChange, MicrosoftTeamsCredentialsChange and GitHubAppCredentialsChange carry the
// values an admin submitted; a nil field keeps what is stored.
type SlackCredentialsChange struct {
	ClientID, ClientSecret, SigningSecret *string
}

type MicrosoftTeamsCredentialsChange struct {
	AppID, ClientSecret, BotID *string
}

type GitHubAppCredentialsChange struct {
	ClientID, ClientSecret, AppSlug, AppID, PrivateKey *string
}

func encryptIfGiven(label string, value *string, current []byte, clearable bool, encrypt Cipher) ([]byte, error) {
	if value == nil {
		return current, nil
	}
	if *value == "" && !clearable {
		return nil, errutil.BadRequest("%s cannot be empty. Slack and Microsoft Teams credentials can be changed but not cleared.", label)
	}
	return encrypt([]byte(*value))
}

func decryptText(cipherText []byte, decrypt Cipher) (string, error) {
	if cipherText == nil {
		return "", nil
	}
	plain, err := decrypt(cipherText)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}
