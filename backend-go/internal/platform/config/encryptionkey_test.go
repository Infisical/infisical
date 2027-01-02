package config

import (
	"bytes"
	"encoding/base64"
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/rootkey"
	"github.com/stretchr/testify/assert"
)

const legacyTextKey = "0123456789abcdef0123456789abcdef"

var base64Key = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{9}, 32))

func TestIsBase64EncryptionKey_AcceptsPadded256BitKey(t *testing.T) {
	assert.Len(t, base64Key, 44)
	assert.True(t, rootkey.IsBase64EncryptionKey(base64Key))
}

func TestIsBase64EncryptionKey_RefusesOtherFormats(t *testing.T) {
	rejected := map[string]string{
		"32 character key": legacyTextKey,
		"unpadded":         strings.TrimSuffix(base64Key, "="),
		"base64url":        base64.URLEncoding.EncodeToString(bytes.Repeat([]byte{251}, 32)),
		"wrong size":       base64.StdEncoding.EncodeToString(make([]byte, 16)),
		"line break":       base64Key[:20] + "\n" + base64Key[20:],
		"empty":            "",
	}
	for name, val := range rejected {
		assert.False(t, rootkey.IsBase64EncryptionKey(val), name)
	}
}

func TestLoad_MovesBase64EncryptionKeyToRootOutsideFIPS(t *testing.T) {
	cfg := mustLoad(t, map[string]string{"ENCRYPTION_KEY": base64Key})

	assert.Empty(t, cfg.EncryptionKey)
	assert.Equal(t, base64Key, cfg.RootEncryptionKey)
	assert.Equal(t, base64Key, cfg.Original().EncryptionKey)
	assert.Empty(t, cfg.Original().RootEncryptionKey)
}

func TestLoad_LeavesTextEncryptionKeyOutsideFIPS(t *testing.T) {
	cfg := mustLoad(t, map[string]string{"ENCRYPTION_KEY": legacyTextKey, "ROOT_ENCRYPTION_KEY": base64Key})

	assert.Equal(t, legacyTextKey, cfg.EncryptionKey)
	assert.Equal(t, base64Key, cfg.RootEncryptionKey)
}

func TestWithFIPS_AlwaysMovesEncryptionKeyToRoot(t *testing.T) {
	cases := []struct {
		name     string
		env      map[string]string
		wantRoot string
	}{
		{"base64 key", map[string]string{"ENCRYPTION_KEY": base64Key}, base64Key},
		{"text key", map[string]string{"ENCRYPTION_KEY": legacyTextKey}, legacyTextKey},
		{"text key replaces root", map[string]string{"ENCRYPTION_KEY": legacyTextKey, "ROOT_ENCRYPTION_KEY": base64Key}, legacyTextKey},
		{"only root set", map[string]string{"ENCRYPTION_KEY": "", "ROOT_ENCRYPTION_KEY": base64Key}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := mustLoad(t, tc.env)

			fips := cfg.WithFIPS(true)

			assert.Empty(t, fips.EncryptionKey)
			assert.Equal(t, tc.wantRoot, fips.RootEncryptionKey)
			assert.Equal(t, cfg.Original().EncryptionKey, fips.Original().EncryptionKey)
		})
	}
}

func TestWithFIPS_DisabledKeepsTheLoadedKeysAndDoesNotChangeTheReceiver(t *testing.T) {
	cfg := mustLoad(t, map[string]string{"ENCRYPTION_KEY": legacyTextKey})

	fips := cfg.WithFIPS(true)
	plain := fips.WithFIPS(false)

	assert.Equal(t, legacyTextKey, cfg.EncryptionKey)
	assert.Empty(t, cfg.RootEncryptionKey)
	assert.Equal(t, legacyTextKey, plain.EncryptionKey)
	assert.Empty(t, plain.RootEncryptionKey)
}
