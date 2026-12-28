package azure_test

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/fakes/azure"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/stretchr/testify/require"
)

const (
	keyVaultName = "kv1"
	keyName      = "infisical-kms"

	// All Key Vault says about a value it cannot wrap or unwrap.
	incorrectParameter = "The parameter is incorrect.\r\n"
)

type keyVault struct {
	fakes  *httptest.Server
	admin  string
	client string
	cp     *azure.VaultControlPlane
}

// newKeyVault serves the Key Vault fake to one client holding keyName in keyVaultName.
func newKeyVault(t *testing.T, clientID string) keyVault {
	t.Helper()
	fakes, admin := fakenet.ServeInProcess(t, azure.KeyVault)
	cp := azure.OpenKeyVault(t, admin, clientID)
	cp.Seed(t, azure.WithVaultKey(keyVaultName, keyName))
	return keyVault{fakes: fakes, admin: admin, client: clientID, cp: cp}
}

type keyAnswer struct {
	Kid   string `json:"kid"`
	Value string `json:"value"`
	Key   struct {
		Kid string `json:"kid"`
		N   string `json:"n"`
		E   string `json:"e"`
	} `json:"key"`
	Error struct {
		Code       string `json:"code"`
		Message    string `json:"message"`
		InnerError struct {
			Code string `json:"code"`
		} `json:"innererror"`
	} `json:"error"`
}

// call sends one request as the client and requires a JSON answer, which every Key
// Vault answer is.
func (kv keyVault) call(t *testing.T, method, path string, body any) (int, keyAnswer) {
	t.Helper()
	var payload bytes.Buffer
	if body != nil {
		require.NoError(t, json.NewEncoder(&payload).Encode(body))
	}
	if !strings.Contains(path, "api-version=") {
		path += "?api-version=7.4"
	}
	status, raw := send(t, kv.fakes, method, keyVaultName+".vault.azure.net", path, "azure-"+kv.client, &payload, "application/json")
	var out keyAnswer
	require.NoErrorf(t, json.Unmarshal(raw, &out), "answered %d with a body that is not JSON: %s", status, raw)
	return status, out
}

func (kv keyVault) operate(t *testing.T, path string, value []byte) (int, keyAnswer) {
	t.Helper()
	return kv.call(t, http.MethodPost, path, map[string]string{"alg": "RSA-OAEP-256", "value": base64.RawURLEncoding.EncodeToString(value)})
}

// wrap wraps with the key's current version and returns that version and the ciphertext.
func (kv keyVault) wrap(t *testing.T, plaintext []byte) (version string, ciphertext []byte) {
	t.Helper()
	status, out := kv.operate(t, "/keys/"+keyName+"/wrapkey", plaintext)
	require.Equalf(t, http.StatusOK, status, "wrapping: %+v", out.Error)
	ciphertext, err := base64.RawURLEncoding.DecodeString(out.Value)
	require.NoError(t, err)
	return out.Kid[strings.LastIndex(out.Kid, "/")+1:], ciphertext
}

func (kv keyVault) versions(t *testing.T, vault string) []string {
	t.Helper()
	var ids []string
	for _, v := range kv.cp.State(t).Vaults[vault].Keys[keyName].Versions {
		ids = append(ids, v.Version)
	}
	return ids
}

func decoded(t *testing.T, value string) []byte {
	t.Helper()
	raw, err := base64.RawURLEncoding.DecodeString(value)
	require.NoError(t, err)
	return raw
}

func TestKeyVaultFake_WrapAndUnwrap(t *testing.T) {
	t.Run("should unwrap what it wrapped with the version the wrap named", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-wrap")
		plaintext := []byte("thirty-two bytes of a data key!!")
		version, ciphertext := kv.wrap(t, plaintext)

		// Action
		status, out := kv.operate(t, "/keys/"+keyName+"/"+version+"/unwrapkey", ciphertext)

		// Assert
		require.Equal(t, http.StatusOK, status)
		require.Equal(t, plaintext, decoded(t, out.Value))
		require.Equal(t, kv.versions(t, keyVaultName), []string{version})
		named := azure.VaultKeyDetail{Vault: keyVaultName, Name: keyName, Version: version}
		require.Equal(t, named, kv.cp.ExpectEvent[azure.VaultKeyWrapped](t, nil).VaultKeyDetail)
		require.Equal(t, named, kv.cp.ExpectEvent[azure.VaultKeyUnwrapped](t, nil).VaultKeyDetail)
	})

	t.Run("should unwrap a value encrypted with the public key it publishes", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-public")
		status, bundle := kv.call(t, http.MethodGet, "/keys/"+keyName, nil)
		require.Equal(t, http.StatusOK, status)
		public := &rsa.PublicKey{
			N: new(big.Int).SetBytes(decoded(t, bundle.Key.N)),
			E: int(new(big.Int).SetBytes(decoded(t, bundle.Key.E)).Int64()),
		}
		plaintext := []byte("encrypted outside the vault")
		ciphertext, err := rsa.EncryptOAEP(sha256.New(), rand.Reader, public, plaintext, nil)
		require.NoError(t, err)

		// Action
		status, out := kv.operate(t, strings.TrimPrefix(bundle.Key.Kid, "https://"+keyVaultName+".vault.azure.net")+"/unwrapkey", ciphertext)

		// Assert
		require.Equal(t, http.StatusOK, status)
		require.Equal(t, plaintext, decoded(t, out.Value))
	})

	t.Run("should open a ciphertext only with the version that wrapped it once the key is rotated", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-rotate")
		plaintext := []byte("wrapped before the rotation")
		first, ciphertext := kv.wrap(t, plaintext)
		kv.cp.Seed(t, azure.RotateVaultKey(keyVaultName, keyName))

		// Action
		current, refused := kv.operate(t, "/keys/"+keyName+"/unwrapkey", ciphertext)
		versioned, out := kv.operate(t, "/keys/"+keyName+"/"+first+"/unwrapkey", ciphertext)

		// Assert
		require.Equal(t, http.StatusBadRequest, current)
		require.Equal(t, "BadParameter", refused.Error.Code)
		require.Equal(t, incorrectParameter, refused.Error.Message)
		require.Empty(t, refused.Error.InnerError.Code)
		require.Equal(t, http.StatusOK, versioned)
		require.Equal(t, plaintext, decoded(t, out.Value))
	})

	t.Run("should wrap with the new version once the key is rotated", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-rotated-wrap")
		first, _ := kv.wrap(t, []byte("before"))
		kv.cp.Seed(t, azure.RotateVaultKey(keyVaultName, keyName))

		// Action
		second, _ := kv.wrap(t, []byte("after"))

		// Assert
		require.Equal(t, []string{first, second}, kv.versions(t, keyVaultName))
		require.NotEqual(t, first, second)
	})
}

func TestKeyVaultFake_KeyVersionState(t *testing.T) {
	t.Run("should refuse to wrap and to unwrap with a disabled version", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-disabled")
		version, ciphertext := kv.wrap(t, []byte("wrapped while enabled"))
		kv.cp.Seed(t, azure.DisableVaultKeyVersion(keyVaultName, keyName, version))

		// Action
		wrapStatus, wrapped := kv.operate(t, "/keys/"+keyName+"/wrapkey", []byte("x"))
		unwrapStatus, unwrapped := kv.operate(t, "/keys/"+keyName+"/"+version+"/unwrapkey", ciphertext)

		// Assert
		require.Equal(t, http.StatusForbidden, wrapStatus)
		require.Equal(t, "Forbidden", wrapped.Error.Code)
		require.Equal(t, "KeyDisabled", wrapped.Error.InnerError.Code)
		require.Equal(t, "Operation wrapKey is not allowed on a disabled key.", wrapped.Error.Message)
		require.Equal(t, http.StatusForbidden, unwrapStatus)
		require.Equal(t, "Forbidden", unwrapped.Error.Code)
		require.Equal(t, "KeyDisabled", unwrapped.Error.InnerError.Code)
		require.Equal(t, "Operation unwrapKey is not allowed on a disabled key.", unwrapped.Error.Message)
	})

	t.Run("should refuse a wrap that names no version when the current version is disabled and an older one is not", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-no-fallback")
		kv.cp.Seed(t, azure.RotateVaultKey(keyVaultName, keyName))
		versions := kv.versions(t, keyVaultName)
		kv.cp.Seed(t, azure.DisableVaultKeyVersion(keyVaultName, keyName, versions[1]))

		// Action
		current, _ := kv.operate(t, "/keys/"+keyName+"/wrapkey", []byte("x"))
		older, _ := kv.operate(t, "/keys/"+keyName+"/"+versions[0]+"/wrapkey", []byte("x"))

		// Assert
		require.Equal(t, http.StatusForbidden, current)
		require.Equal(t, http.StatusOK, older)
	})

	t.Run("should refuse to wrap with an expired version and still unwrap with it", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-expired")
		plaintext := []byte("wrapped before the expiry")
		version, ciphertext := kv.wrap(t, plaintext)
		expiry := time.Now().Add(-time.Hour)
		kv.cp.Seed(t, azure.ExpireVaultKeyVersion(keyVaultName, keyName, version, expiry))

		// Action
		wrapStatus, wrapped := kv.operate(t, "/keys/"+keyName+"/wrapkey", []byte("x"))
		unwrapStatus, unwrapped := kv.operate(t, "/keys/"+keyName+"/"+version+"/unwrapkey", ciphertext)

		// Assert
		require.Equal(t, http.StatusForbidden, wrapStatus)
		require.Equal(t, "Forbidden", wrapped.Error.Code)
		require.Equal(t, "KeyExpired", wrapped.Error.InnerError.Code)
		require.Equal(t, "Operation wrapKey is not allowed on an expired key.", wrapped.Error.Message)
		require.Equal(t, http.StatusOK, unwrapStatus)
		require.Equal(t, plaintext, decoded(t, unwrapped.Value))
		require.Equal(t, expiry.Unix(), kv.cp.State(t).Vaults[keyVaultName].Keys[keyName].Versions[0].Expires)
	})
}

func TestKeyVaultFake_KeyRefusals(t *testing.T) {
	t.Run("should wrap 190 bytes and refuse 191", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-size")

		// Action
		fits, _ := kv.operate(t, "/keys/"+keyName+"/wrapkey", bytes.Repeat([]byte{7}, 190))
		tooLong, out := kv.operate(t, "/keys/"+keyName+"/wrapkey", bytes.Repeat([]byte{7}, 191))

		// Assert
		require.Equal(t, http.StatusOK, fits)
		require.Equal(t, http.StatusBadRequest, tooLong)
		require.Equal(t, "BadParameter", out.Error.Code)
		require.Equal(t, incorrectParameter, out.Error.Message)
	})

	t.Run("should refuse to unwrap a value that is not the size of the key's modulus", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-short")
		version, ciphertext := kv.wrap(t, []byte("x"))

		// Action
		status, out := kv.operate(t, "/keys/"+keyName+"/"+version+"/unwrapkey", ciphertext[1:])

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "BadParameter", out.Error.Code)
		require.Equal(t, incorrectParameter, out.Error.Message)
	})

	t.Run("should take a value in padded base64url and in standard base64 and answer in base64url without padding", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-padded")
		plaintext := []byte{0xfb, 0xef, 0xff, 0xfe}
		padded := base64.URLEncoding.EncodeToString(plaintext)
		standard := base64.StdEncoding.EncodeToString(plaintext)
		require.Equal(t, "--___g==", padded)
		require.Equal(t, "++///g==", standard)

		// Unwraps with the ciphertext in standard base64, which Key Vault takes as well.
		roundTrip := func(value string) (int, keyAnswer) {
			status, wrapped := kv.call(t, http.MethodPost, "/keys/"+keyName+"/wrapkey", map[string]string{"alg": "RSA-OAEP-256", "value": value})
			require.Equalf(t, http.StatusOK, status, "wrapping %q: %+v", value, wrapped.Error)
			ciphertext := base64.StdEncoding.EncodeToString(decoded(t, wrapped.Value))
			require.True(t, strings.HasSuffix(ciphertext, "="))
			return kv.call(t, http.MethodPost, strings.TrimPrefix(wrapped.Kid, "https://"+keyVaultName+".vault.azure.net")+"/unwrapkey",
				map[string]string{"alg": "RSA-OAEP-256", "value": ciphertext})
		}

		// Action
		paddedStatus, fromPadded := roundTrip(padded)
		standardStatus, fromStandard := roundTrip(standard)

		// Assert
		require.Equal(t, http.StatusOK, paddedStatus)
		require.Equal(t, "--___g", fromPadded.Value)
		require.Equal(t, http.StatusOK, standardStatus)
		require.Equal(t, "--___g", fromStandard.Value)
	})

	t.Run("should refuse a value that is not base64", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-not-base64")

		// Action
		status, out := kv.call(t, http.MethodPost, "/keys/"+keyName+"/wrapkey", map[string]string{"alg": "RSA-OAEP-256", "value": "not base64!"})

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "BadParameter", out.Error.Code)
	})

	t.Run("should refuse an algorithm other than RSA-OAEP-256", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-alg")

		// Action
		status, out := kv.call(t, http.MethodPost, "/keys/"+keyName+"/wrapkey", map[string]string{"alg": "RSA-OAEP", "value": "eA"})

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Contains(t, out.Error.Message, "RSA-OAEP-256")
	})

	t.Run("should answer 403 with the ForbiddenByRbac inner error naming the action when the role lacks it", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-denied")
		version, ciphertext := kv.wrap(t, []byte("x"))
		kv.cp.Seed(t, azure.DenyVaultAction(keyVaultName, azure.VaultKeysUnwrap))

		// Action
		unwrapStatus, out := kv.operate(t, "/keys/"+keyName+"/"+version+"/unwrapkey", ciphertext)
		wrapStatus, _ := kv.operate(t, "/keys/"+keyName+"/wrapkey", []byte("x"))

		// Assert
		require.Equal(t, http.StatusForbidden, unwrapStatus)
		require.Equal(t, "Forbidden", out.Error.Code)
		require.Equal(t, "ForbiddenByRbac", out.Error.InnerError.Code)
		require.Contains(t, out.Error.Message, "Action: 'Microsoft.KeyVault/vaults/keys/unwrap/action'")
		require.Equal(t, http.StatusOK, wrapStatus)
	})

	t.Run("should unwrap again once the role is given the action back", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-allowed")
		version, ciphertext := kv.wrap(t, []byte("x"))
		kv.cp.Seed(t, azure.DenyVaultAction(keyVaultName, azure.VaultKeysUnwrap))

		// Action
		kv.cp.Seed(t, azure.AllowVaultAction(keyVaultName, azure.VaultKeysUnwrap))

		// Assert
		status, _ := kv.operate(t, "/keys/"+keyName+"/"+version+"/unwrapkey", ciphertext)
		require.Equal(t, http.StatusOK, status)
		require.Empty(t, kv.cp.State(t).Vaults[keyVaultName].DeniedActions)
	})

	t.Run("should answer 404 KeyNotFound for a key and for a version the vault does not hold", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-missing")

		// Action
		keyStatus, key := kv.call(t, http.MethodGet, "/keys/another-key", nil)
		versionStatus, version := kv.operate(t, "/keys/"+keyName+"/"+strings.Repeat("0", 32)+"/unwrapkey", make([]byte, 256))

		// Assert
		require.Equal(t, http.StatusNotFound, keyStatus)
		require.Equal(t, "KeyNotFound", key.Error.Code)
		require.Equal(t, http.StatusNotFound, versionStatus)
		require.Equal(t, "KeyNotFound", version.Error.Code)
	})

	t.Run("should answer 400 naming the route for a key route it does not model", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-unmodelled")

		// Action
		listStatus, list := kv.call(t, http.MethodGet, "/keys", nil)
		encryptStatus, encrypt := kv.operate(t, "/keys/"+keyName+"/encrypt", []byte("x"))
		versionsStatus, versions := kv.call(t, http.MethodGet, "/keys/"+keyName+"/versions", nil)
		policyStatus, policy := kv.call(t, http.MethodGet, "/keys/"+keyName+"/rotationpolicy", nil)

		// Assert
		require.Equal(t, http.StatusBadRequest, listStatus)
		require.Contains(t, list.Error.Message, "GET /keys")
		require.Equal(t, http.StatusBadRequest, encryptStatus)
		require.Contains(t, encrypt.Error.Message, "POST /keys/"+keyName+"/encrypt")
		require.Equal(t, http.StatusBadRequest, versionsStatus)
		require.Contains(t, versions.Error.Message, "GET /keys/"+keyName+"/versions")
		require.Equal(t, http.StatusBadRequest, policyStatus)
		require.Contains(t, policy.Error.Message, "GET /keys/"+keyName+"/rotationpolicy")
	})

	t.Run("should refuse an api-version Key Vault does not have", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-api-version")

		// Action
		status, out := kv.call(t, http.MethodGet, "/keys/"+keyName+"?api-version=7.4.0", nil)

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "BadParameter", out.Error.Code)
		require.Equal(t, "The specified version (7.4.0) is not recognized. Consider using the latest supported version (7.6).", out.Error.Message)
	})
}

func TestKeyVaultFake_KeyLookup(t *testing.T) {
	t.Run("should find a key asked for in another letter case and name it as stored", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-case")
		kv.cp.Seed(t, azure.WithVaultKey(keyVaultName, "Mixed-Case-Key"))

		// Action
		status, out := kv.operate(t, "/keys/mixed-case-key/wrapkey", []byte("x"))

		// Assert
		require.Equal(t, http.StatusOK, status)
		version := kv.cp.State(t).Vaults[keyVaultName].Keys["Mixed-Case-Key"].Versions[0].Version
		require.Equal(t, "https://"+keyVaultName+".vault.azure.net/keys/Mixed-Case-Key/"+version, out.Kid)
	})

	t.Run("should refuse another client the vault and its key", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-owner")
		version, ciphertext := kv.wrap(t, []byte("the owner's"))
		other := keyVault{fakes: kv.fakes, client: "client-other"}

		// Action
		readStatus, _ := other.call(t, http.MethodGet, "/keys/"+keyName, nil)
		unwrapStatus, out := other.operate(t, "/keys/"+keyName+"/"+version+"/unwrapkey", ciphertext)

		// Assert
		require.Equal(t, http.StatusForbidden, readStatus)
		require.Equal(t, http.StatusForbidden, unwrapStatus)
		require.Empty(t, out.Value)
	})
}

func TestKeyVaultFake_KeySeed(t *testing.T) {
	t.Run("should keep a vault's certificates when a key is seeded into it", func(t *testing.T) {
		// Setup
		fakes, admin := fakenet.ServeInProcess(t, azure.KeyVault)
		cp := azure.OpenKeyVault(t, admin, "client-merge")
		cp.Seed(t, azure.WithVault(keyVaultName))
		code := vaultCall(t, fakes, "client-merge", "POST", "/certificates/web/import?api-version=7.4", importBody(t, true))
		require.Equal(t, http.StatusOK, code)

		// Action
		cp.Seed(t, azure.WithVaultKey(keyVaultName, keyName))

		// Assert
		vault := cp.State(t).Vaults[keyVaultName]
		require.Contains(t, vault.Certificates, "web")
		require.Len(t, vault.Keys[keyName].Versions, 1)
	})

	t.Run("should keep a key's version when the key is seeded again", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-reseed")
		version, ciphertext := kv.wrap(t, []byte("x"))

		// Action
		kv.cp.Seed(t, azure.WithVaultKey(keyVaultName, keyName), azure.WithVaultKey(keyVaultName, strings.ToUpper(keyName)))

		// Assert
		require.Equal(t, []string{version}, kv.versions(t, keyVaultName))
		require.Len(t, kv.cp.State(t).Vaults[keyVaultName].Keys, 1)
		status, _ := kv.operate(t, "/keys/"+keyName+"/"+version+"/unwrapkey", ciphertext)
		require.Equal(t, http.StatusOK, status)
	})

	t.Run("should show a version's id and state and none of its key material", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-state")

		// Action
		res, err := http.Get(kv.admin + fakenet.AdminPrefix + "/scopes/" + url.PathEscape(azure.KeyVault.Host()) + "/" + kv.client + "/state")
		require.NoError(t, err)
		defer func() { _ = res.Body.Close() }()
		var state struct {
			Vaults map[string]struct {
				Keys map[string]struct {
					Versions []map[string]any `json:"versions"`
				} `json:"keys"`
			} `json:"vaults"`
		}
		require.NoError(t, json.NewDecoder(res.Body).Decode(&state))

		// Assert
		versions := state.Vaults[keyVaultName].Keys[keyName].Versions
		require.Len(t, versions, 1)
		require.Len(t, versions[0]["version"], 32)
		fields := make([]string, 0, len(versions[0]))
		for field := range versions[0] {
			fields = append(fields, field)
		}
		require.ElementsMatch(t, []string{"version", "enabled", "keyOps", "created", "updated"}, fields)
	})

	t.Run("should give a key copied into another vault the same versions and key material", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-copy")
		first, ciphertext := kv.wrap(t, []byte("wrapped in the first vault"))
		kv.cp.Seed(t, azure.RotateVaultKey(keyVaultName, keyName))

		// Action
		kv.cp.Seed(t, azure.CopyVaultKey(keyVaultName, "kv2", keyName))

		// Assert
		require.Equal(t, kv.versions(t, keyVaultName), kv.versions(t, "kv2"))
		payload, err := json.Marshal(map[string]string{"alg": "RSA-OAEP-256", "value": base64.RawURLEncoding.EncodeToString(ciphertext)})
		require.NoError(t, err)
		status, raw := send(t, kv.fakes, http.MethodPost, "kv2.vault.azure.net", "/keys/"+keyName+"/"+first+"/unwrapkey?api-version=7.4",
			"azure-"+kv.client, bytes.NewReader(payload), "application/json")
		require.Equalf(t, http.StatusOK, status, "%s", raw)
		var out keyAnswer
		require.NoError(t, json.Unmarshal(raw, &out))
		require.Equal(t, []byte("wrapped in the first vault"), decoded(t, out.Value))
	})

	t.Run("should refuse a seed field it does not know instead of dropping it", func(t *testing.T) {
		// Setup
		kv := newKeyVault(t, "client-unknown-field")
		seed := `{"vaults":{"` + keyVaultName + `":{"secrets":{"db-password":{}}}}}`

		// Action
		res, err := http.Post(kv.admin+fakenet.AdminPrefix+"/scopes/"+url.PathEscape(azure.KeyVault.Host())+"/"+kv.client+"/seed",
			"application/json", strings.NewReader(seed))
		require.NoError(t, err)
		defer func() { _ = res.Body.Close() }()

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode)
	})
}

func TestEntraFake_ClientSecret(t *testing.T) {
	t.Run("should refuse a wrong client secret the way Entra words it, with the trace lines and ids", func(t *testing.T) {
		// Setup
		fakes, admin := fakenet.ServeInProcess(t, azure.Service)
		azure.Open(t, admin, "tenant-secret").RegisterSecret(t, appID, "the-right-secret")
		form := url.Values{
			"grant_type": {"client_credentials"}, "scope": {"https://vault.azure.net/.default"},
			"client_id": {appID}, "client_secret": {"a-wrong-secret"},
		}

		// Action
		status, raw := send(t, fakes, http.MethodPost, loginHost, "/tenant-secret/oauth2/v2.0/token", "",
			strings.NewReader(form.Encode()), "application/x-www-form-urlencoded")

		// Assert
		require.Equal(t, http.StatusUnauthorized, status)
		var out struct {
			Error            string `json:"error"`
			ErrorDescription string `json:"error_description"`
			ErrorCodes       []int  `json:"error_codes"`
			TraceID          string `json:"trace_id"`
			CorrelationID    string `json:"correlation_id"`
		}
		require.NoError(t, json.Unmarshal(raw, &out))
		require.Equal(t, "invalid_client", out.Error)
		require.Equal(t, []int{7000215}, out.ErrorCodes)
		lines := strings.Split(out.ErrorDescription, "\r\n")
		require.Len(t, lines, 4)
		require.True(t, strings.HasPrefix(lines[0], "AADSTS7000215: Invalid client secret provided."))
		require.Equal(t, "Trace ID: "+out.TraceID, lines[1])
		require.Equal(t, "Correlation ID: "+out.CorrelationID, lines[2])
	})
}
