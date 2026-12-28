package azure

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/Infisical/infisical/tests/internal/id"
)

// Key Vault keys: reading an RSA key and wrapping and unwrapping with it, which is how an
// application holding the Key Vault Crypto Service Encryption User role uses a vault.
// Wrapping is real RSA-OAEP-256 under each version's own key pair.
//
// Confirmed against a real vault (api-version 7.4, Azure RBAC permission model), down to
// the status, the error code, the inner error code and the message:
//   - the routes and bodies; a request that names no version uses the key's current
//     (newest) version, and the kid in the response names the version that was used and
//     the key in the letter case it was created with, whatever case the request used;
//   - a response carries its value as base64url without padding, and a request may send
//     base64url or standard base64, padded or not;
//   - every version has its own key material, so a ciphertext opens only with the
//     version that wrapped it: a ciphertext from another version, an input of the wrong
//     size and a plaintext over 190 bytes (RSA-OAEP-256 under a 2048-bit key) all answer
//     400 BadParameter with the one text "The parameter is incorrect.";
//   - a disabled version refuses to wrap and to unwrap with 403 Forbidden / KeyDisabled,
//     and a disabled current version refuses a request that names no version instead of
//     falling back to an older enabled one;
//   - a version past its expiry refuses to wrap with 403 Forbidden / KeyExpired and
//     still unwraps;
//   - a key or a version the vault does not hold answers 404 KeyNotFound;
//   - an api-version Key Vault does not have answers 400 BadParameter.
//
// Modelled from Microsoft's documentation and never observed on a real vault, so a test
// that depends on one of these pins the fake rather than Azure:
//   - the ForbiddenByRbac refusal of a missing data action, its text naming the action,
//     and that it comes before the key is looked up;
//   - the 403 for a vault the client holds nothing in;
//   - a value that is empty, or not base64 of either alphabet, answering 400.
//
// Not modelled: key_ops is reported on the key and never narrowed (a real key that does
// not list wrapKey answers 403 Forbidden / KeyOperationForbidden), a version has no
// activation date (KeyNotYetValid), and there are no access policies, no vault firewall,
// no 429 with Retry-After and no x-ms-request-id header. RSA-OAEP and RSA1_5 are refused
// rather than modelled.

// The key data actions of the Key Vault Crypto Service Encryption User role, for
// DenyVaultAction and AllowVaultAction.
const (
	VaultKeysRead   = "keys/read"
	VaultKeysWrap   = "keys/wrap/action"
	VaultKeysUnwrap = "keys/unwrap/action"
)

const (
	vaultKeyBits     = 2048
	wrapAlgorithm    = "RSA-OAEP-256"
	oaepSHA256Margin = 2*sha256.Size + 2

	// Key Vault names this one as the latest in its refusal, though it takes newer ones.
	latestNamedAPIVersion = "7.6"
)

var (
	keyAPIVersions = []string{"7.0", "7.1", "7.2", "7.3", "7.4", "7.5", "7.6", "2025-07-01", "2026-04-01"}
	keyActions     = []string{VaultKeysRead, VaultKeysWrap, VaultKeysUnwrap}
	keyNamePattern = regexp.MustCompile(`^[0-9a-zA-Z-]{1,127}$`)
)

// VaultKey is a key object: its versions oldest first, the last one current.
type VaultKey struct {
	Versions []*VaultKeyVersion `json:"versions"`
}

// VaultKeyVersion is one version of an RSA key. Its key pair never leaves the fake.
type VaultKeyVersion struct {
	Version string   `json:"version"`
	Enabled bool     `json:"enabled"`
	KeyOps  []string `json:"keyOps"`
	Created int64    `json:"created"`
	Updated int64    `json:"updated"`

	// Expires is the unix time the version expires at, zero for never.
	Expires int64 `json:"expires,omitempty"`

	private *rsa.PrivateKey
}

type VaultKeyDetail struct {
	Vault   string `json:"vault"`
	Name    string `json:"name"`
	Version string `json:"version"`
}

type VaultKeyWrapped struct{ VaultKeyDetail }
type VaultKeyUnwrapped struct{ VaultKeyDetail }

func (VaultKeyWrapped) EventName() string   { return "azure.vault-key-wrapped" }
func (VaultKeyUnwrapped) EventName() string { return "azure.vault-key-unwrapped" }

func vaultFragment(vault string, seed map[string]any) any {
	return map[string]any{"vaults": map[string]any{vault: seed}}
}

// WithVaultKey is a seed fragment creating an RSA 2048 key with one enabled version.
// A name the vault already holds, in any letter case, is left as it is.
func WithVaultKey(vault, name string) any {
	return vaultFragment(vault, map[string]any{"keys": map[string]any{name: map[string]any{}}})
}

// RotateVaultKey is a seed fragment adding a version with new key material, which
// becomes the key's current one.
func RotateVaultKey(vault, name string) any {
	return vaultFragment(vault, map[string]any{"rotateKeys": []string{name}})
}

// DisableVaultKeyVersion is a seed fragment disabling one version of a key.
func DisableVaultKeyVersion(vault, name, version string) any {
	return vaultFragment(vault, map[string]any{"keyVersions": map[string]any{name: map[string]any{version: map[string]any{"enabled": false}}}})
}

// ExpireVaultKeyVersion is a seed fragment setting when one version of a key expires.
func ExpireVaultKeyVersion(vault, name, version string, at time.Time) any {
	return vaultFragment(vault, map[string]any{"keyVersions": map[string]any{name: map[string]any{version: map[string]any{"expires": at.Unix()}}}})
}

// DenyVaultAction is a seed fragment taking a key data action, such as VaultKeysUnwrap,
// out of the client's role on the vault.
func DenyVaultAction(vault, action string) any {
	return vaultFragment(vault, map[string]any{"denyActions": []string{action}})
}

// AllowVaultAction is a seed fragment giving back an action DenyVaultAction took.
func AllowVaultAction(vault, action string) any {
	return vaultFragment(vault, map[string]any{"allowActions": []string{action}})
}

// CopyVaultKey is a seed fragment putting a key of one vault into another, as backing
// it up and restoring the backup there does: the same name, version ids and key
// material. The destination vault is created if the client has none by that name.
func CopyVaultKey(fromVault, toVault, name string) any {
	return map[string]any{"copyKeys": []keyCopy{{From: fromVault, To: toVault, Name: name}}}
}

type keyVersionSeed struct {
	Enabled *bool  `json:"enabled"`
	Expires *int64 `json:"expires"`
}

type keyCopy struct {
	From string `json:"from"`
	To   string `json:"to"`
	Name string `json:"name"`
}

func newKeyVersion() *VaultKeyVersion {
	private, err := rsa.GenerateKey(rand.Reader, vaultKeyBits)
	if err != nil {
		panic(err)
	}
	now := time.Now().Unix()
	return &VaultKeyVersion{
		Version: id.Hex(16),
		Enabled: true,
		KeyOps:  []string{"encrypt", "decrypt", "sign", "verify", "wrapKey", "unwrapKey"},
		Created: now,
		Updated: now,
		private: private,
	}
}

// key finds a key whatever the letter case it is asked for in, with the name it is
// stored under.
func (vault *Vault) key(name string) (string, *VaultKey) {
	if key, ok := vault.Keys[name]; ok {
		return name, key
	}
	for stored, key := range vault.Keys {
		if strings.EqualFold(stored, name) {
			return stored, key
		}
	}
	return "", nil
}

func (key *VaultKey) version(version string) *VaultKeyVersion {
	for _, kv := range key.Versions {
		if strings.EqualFold(kv.Version, version) {
			return kv
		}
	}
	return nil
}

func (vault *Vault) seedKeys(seed *vaultSeed) error {
	for name := range seed.Keys {
		if !keyNamePattern.MatchString(name) {
			return fmt.Errorf("key name %q is not 1 to 127 letters, digits and hyphens", name)
		}
		if _, held := vault.key(name); held != nil {
			continue
		}
		if vault.Keys == nil {
			vault.Keys = map[string]*VaultKey{}
		}
		vault.Keys[name] = &VaultKey{Versions: []*VaultKeyVersion{newKeyVersion()}}
	}
	for _, name := range seed.RotateKeys {
		_, key := vault.key(name)
		if key == nil {
			return fmt.Errorf("rotating key %q: the vault holds no such key", name)
		}
		key.Versions = append(key.Versions, newKeyVersion())
	}
	for name, versions := range seed.KeyVersions {
		_, key := vault.key(name)
		if key == nil {
			return fmt.Errorf("changing key %q: the vault holds no such key", name)
		}
		for version, change := range versions {
			kv := key.version(version)
			if kv == nil {
				return fmt.Errorf("changing key %q: it has no version %q", name, version)
			}
			if change.Enabled != nil {
				kv.Enabled = *change.Enabled
			}
			if change.Expires != nil {
				kv.Expires = *change.Expires
			}
			kv.Updated = time.Now().Unix()
		}
	}
	for _, action := range slices.Concat(seed.DenyActions, seed.AllowActions) {
		if !slices.Contains(keyActions, action) {
			return fmt.Errorf("action %q is not modelled: the key actions are %s", action, strings.Join(keyActions, ", "))
		}
	}
	for _, action := range seed.DenyActions {
		if !slices.Contains(vault.DeniedActions, action) {
			vault.DeniedActions = append(vault.DeniedActions, action)
		}
	}
	vault.DeniedActions = slices.DeleteFunc(vault.DeniedActions, func(denied string) bool {
		return slices.Contains(seed.AllowActions, denied)
	})
	return nil
}

func (v *Vaults) copyKey(c keyCopy) error {
	from, ok := v.Vaults[c.From]
	if !ok {
		return fmt.Errorf("copying key %q: the client has no vault %q", c.Name, c.From)
	}
	name, key := from.key(c.Name)
	if key == nil {
		return fmt.Errorf("copying key %q: vault %q holds no such key", c.Name, c.From)
	}
	to := v.ensureVault(c.To)
	if _, held := to.key(name); held != nil {
		return fmt.Errorf("copying key %q: vault %q already holds a key by that name", c.Name, c.To)
	}
	copied := &VaultKey{}
	for _, kv := range key.Versions {
		version := *kv
		version.KeyOps = slices.Clone(kv.KeyOps)
		copied.Versions = append(copied.Versions, &version)
	}
	if to.Keys == nil {
		to.Keys = map[string]*VaultKey{}
	}
	to.Keys[name] = copied
	return nil
}

func (v *Vaults) registerKeyRoutes() {
	v.mux.HandleFunc("GET /keys/{name}", keyRoute(v.getKey))
	v.mux.HandleFunc("GET /keys/{name}/{version}", keyRoute(v.getKey))
	v.mux.HandleFunc("POST /keys/{name}/wrapkey", keyRoute(v.wrapKey))
	v.mux.HandleFunc("POST /keys/{name}/{version}/wrapkey", keyRoute(v.wrapKey))
	v.mux.HandleFunc("POST /keys/{name}/unwrapkey", keyRoute(v.unwrapKey))
	v.mux.HandleFunc("POST /keys/{name}/{version}/unwrapkey", keyRoute(v.unwrapKey))
	// Sub-resources of a key that GET /keys/{name}/{version} would otherwise take for a
	// version and answer with KeyNotFound.
	v.mux.HandleFunc("GET /keys/{name}/versions", unmodelledKeyRoute)
	v.mux.HandleFunc("GET /keys/{name}/rotationpolicy", unmodelledKeyRoute)
	v.mux.HandleFunc("/keys", unmodelledKeyRoute)
	v.mux.HandleFunc("/keys/", unmodelledKeyRoute)
}

func keyRoute(handle http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if version := r.URL.Query().Get("api-version"); !slices.Contains(keyAPIVersions, version) {
			vaultError(w, http.StatusBadRequest, "BadParameter", "The specified version ("+version+") is not recognized. Consider using the latest supported version ("+latestNamedAPIVersion+").")
			return
		}
		handle(w, r)
	}
}

// unmodelledKeyRoute answers every key route the fake does not serve, such as listing
// keys or encrypt. The mux's own plain 404 would read to a client as a missing key.
func unmodelledKeyRoute(w http.ResponseWriter, r *http.Request) {
	vaultError(w, http.StatusBadRequest, "BadParameter", "The Key Vault fake does not model "+r.Method+" "+r.URL.Path+". It reads a key (GET /keys/{name} and /keys/{name}/{version}) and wraps and unwraps with one (POST .../wrapkey and .../unwrapkey).")
}

// keyVersion finds the version of a key a request addresses, the current one when it
// names none, once the client's role allows action. It answers the refusal itself.
func (v *Vaults) keyVersion(w http.ResponseWriter, r *http.Request, action string) (string, VaultKeyVersion, bool) {
	name := r.PathValue("name")
	v.mu.Lock()
	defer v.mu.Unlock()
	vault, ok := v.Vaults[vaultName(r)]
	if !ok {
		vaultError(w, http.StatusForbidden, "Forbidden", "The user, group or application does not have keys permissions on key vault '"+vaultName(r)+"'.")
		return "", VaultKeyVersion{}, false
	}
	if slices.Contains(vault.DeniedActions, action) {
		client, _ := clientOf(r)
		vaultInnerError(w, http.StatusForbidden, "Forbidden", "ForbiddenByRbac",
			"Caller is not authorized to perform action on resource.\r\n"+
				"If role assignments, deny assignments or role definitions were changed recently, please observe propagation time.\r\n"+
				"Caller: appid="+client+"\r\n"+
				"Action: 'Microsoft.KeyVault/vaults/"+action+"'\r\n"+
				"Resource: '/providers/microsoft.keyvault/vaults/"+vaultName(r)+"/keys/"+strings.ToLower(name)+"'\r\n"+
				"Assignment: (not found)\r\n"+
				"Vault: "+vaultName(r)+"\r\n")
		return "", VaultKeyVersion{}, false
	}
	stored, key := vault.key(name)
	if key == nil {
		keyNotFound(w, name)
		return "", VaultKeyVersion{}, false
	}
	kv := key.Versions[len(key.Versions)-1]
	if version := r.PathValue("version"); version != "" {
		if kv = key.version(version); kv == nil {
			keyNotFound(w, name+"/"+version)
			return "", VaultKeyVersion{}, false
		}
	}
	return stored, *kv, true
}

func keyNotFound(w http.ResponseWriter, ref string) {
	vaultError(w, http.StatusNotFound, "KeyNotFound", "A key with (name/id) "+ref+" was not found in this key vault. If you recently deleted this key you may be able to recover it using the correct recovery command. For help resolving this issue, please see https://go.microsoft.com/fwlink/?linkid=2125182")
}

func (kv VaultKeyVersion) kid(base, name string) string {
	return base + "/keys/" + name + "/" + kv.Version
}

func (kv VaultKeyVersion) expired() bool {
	return kv.Expires != 0 && kv.Expires <= time.Now().Unix()
}

func (v *Vaults) getKey(w http.ResponseWriter, r *http.Request) {
	name, kv, ok := v.keyVersion(w, r, VaultKeysRead)
	if !ok {
		return
	}
	attributes := map[string]any{"enabled": kv.Enabled, "created": kv.Created, "updated": kv.Updated}
	if kv.Expires != 0 {
		attributes["exp"] = kv.Expires
	}
	public := kv.private.PublicKey
	writeJSON(w, http.StatusOK, map[string]any{
		"key": map[string]any{
			"kid":     kv.kid(baseURL(r), name),
			"kty":     "RSA",
			"key_ops": kv.KeyOps,
			"n":       base64.RawURLEncoding.EncodeToString(public.N.Bytes()),
			"e":       base64.RawURLEncoding.EncodeToString(big.NewInt(int64(public.E)).Bytes()),
		},
		"attributes": attributes,
	})
}

// keyOperationValue reads the bytes a wrap or unwrap is asked to work on. Key Vault
// documents the value as base64url without padding and takes padding and the standard
// alphabet as well.
func keyOperationValue(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	var in struct {
		Alg   string `json:"alg"`
		Value string `json:"value"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		vaultError(w, http.StatusBadRequest, "BadParameter", "The request body is not valid JSON.")
		return nil, false
	}
	if in.Alg != wrapAlgorithm {
		vaultError(w, http.StatusBadRequest, "BadParameter", "The Key Vault fake wraps and unwraps with "+wrapAlgorithm+" only, and does not model '"+in.Alg+"'.")
		return nil, false
	}
	value, err := base64.RawURLEncoding.DecodeString(base64URLOf(in.Value))
	if err != nil {
		vaultError(w, http.StatusBadRequest, "BadParameter", "Property 'value' must be a base64url or base64 string.")
		return nil, false
	}
	return value, true
}

func base64URLOf(value string) string {
	return strings.NewReplacer("+", "-", "/", "_").Replace(strings.TrimRight(value, "="))
}

// incorrectParameter is the only thing Key Vault says about a value it cannot wrap or
// unwrap, whatever was wrong with it.
func incorrectParameter(w http.ResponseWriter) {
	vaultError(w, http.StatusBadRequest, "BadParameter", "The parameter is incorrect.\r\n")
}

func keyDisabled(w http.ResponseWriter, operation string) {
	vaultInnerError(w, http.StatusForbidden, "Forbidden", "KeyDisabled", "Operation "+operation+" is not allowed on a disabled key.")
}

func (v *Vaults) wrapKey(w http.ResponseWriter, r *http.Request) {
	name, kv, ok := v.keyVersion(w, r, VaultKeysWrap)
	if !ok {
		return
	}
	value, ok := keyOperationValue(w, r)
	if !ok {
		return
	}
	if !kv.Enabled {
		keyDisabled(w, "wrapKey")
		return
	}
	if kv.expired() {
		vaultInnerError(w, http.StatusForbidden, "Forbidden", "KeyExpired", "Operation wrapKey is not allowed on an expired key.")
		return
	}
	if len(value) == 0 || len(value) > kv.private.Size()-oaepSHA256Margin {
		incorrectParameter(w)
		return
	}
	wrapped, err := rsa.EncryptOAEP(sha256.New(), rand.Reader, &kv.private.PublicKey, value, nil)
	if err != nil {
		vaultError(w, http.StatusInternalServerError, "InternalServerError", err.Error())
		return
	}
	v.events.Publish(VaultKeyWrapped{VaultKeyDetail{Vault: vaultName(r), Name: name, Version: kv.Version}})
	writeJSON(w, http.StatusOK, map[string]any{"kid": kv.kid(baseURL(r), name), "value": base64.RawURLEncoding.EncodeToString(wrapped)})
}

func (v *Vaults) unwrapKey(w http.ResponseWriter, r *http.Request) {
	name, kv, ok := v.keyVersion(w, r, VaultKeysUnwrap)
	if !ok {
		return
	}
	value, ok := keyOperationValue(w, r)
	if !ok {
		return
	}
	if !kv.Enabled {
		keyDisabled(w, "unwrapKey")
		return
	}
	if len(value) != kv.private.Size() {
		incorrectParameter(w)
		return
	}
	unwrapped, err := rsa.DecryptOAEP(sha256.New(), nil, kv.private, value, nil)
	if err != nil {
		incorrectParameter(w)
		return
	}
	v.events.Publish(VaultKeyUnwrapped{VaultKeyDetail{Vault: vaultName(r), Name: name, Version: kv.Version}})
	writeJSON(w, http.StatusOK, map[string]any{"kid": kv.kid(baseURL(r), name), "value": base64.RawURLEncoding.EncodeToString(unwrapped)})
}

func vaultInnerError(w http.ResponseWriter, status int, code, inner, message string) {
	writeJSON(w, status, map[string]any{"error": map[string]any{"code": code, "message": message, "innererror": map[string]string{"code": inner}}})
}
