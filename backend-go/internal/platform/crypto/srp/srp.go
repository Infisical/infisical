// Package srp is the server side of SRP-6a as the jsrp library implements it
// (4096-bit group, SHA-256), plus the client-side verifier derivation needed
// to provision accounts. Every value crosses the boundary as hex text because
// that is how salts, verifiers and ephemeral keys are stored and sent.
package srp

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"math/big"
)

const (
	groupBytes       = 4096 / 8
	ephemeralBytes   = 32
	saltBytes        = 32
	groupGenerator   = 5
	groupModulus4096 = "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3BE39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A92108011A723C12A787E6D788719A10BDBA5B2699C327186AF4E23C1A946834B6150BDA2583E9CA2AD44CE8DBBBC2DB04DE8EF92E8EFC141FBECAA6287C59474E6BC05D99B2964FA090C3A2233BA186515BE7ED1F612970CEE2D7AFB81BDD762170481CD0069127D5B05AA993B4EA988D8FDDC186FFB7DC90A6C08F4DF435C934063199FFFFFFFFFFFFFFFF"
)

var (
	modulusN   = mustParseHex(groupModulus4096)
	generatorG = big.NewInt(groupGenerator)
	// k = H(pad(N) || pad(g))
	multiplierK = hashToInt(padToGroup(modulusN), padToGroup(generatorG))
)

var ErrInvalidClientPublicKey = errors.New("Invalid A value, abort") //nolint:staticcheck // message matches the TS backend

// ServerKey is the server's ephemeral key pair for one login attempt.
type ServerKey struct {
	PublicKey  string
	PrivateKey string
}

// GenerateServerKey draws a random ephemeral b and returns B = k*v + g^b mod N.
func GenerateServerKey(verifierHex string) (ServerKey, error) {
	b := make([]byte, ephemeralBytes)
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(b)
	return serverKeyFromPrivate(new(big.Int).SetBytes(b), verifierHex), nil
}

func serverKeyFromPrivate(b *big.Int, verifierHex string) ServerKey {
	return ServerKey{
		PublicKey:  hex.EncodeToString(serverPublic(b, decodeHexInt(verifierHex))),
		PrivateKey: intToHex(b),
	}
}

// CheckClientProof recomputes the session key from the stored verifier, the
// server's ephemeral private key and the client's public key A, and reports
// whether the client's proof M1 = H(A || B || K) matches.
func CheckClientProof(verifierHex, serverPrivateKeyHex, clientPublicKeyHex, clientProofHex string) (bool, error) {
	v := decodeHexInt(verifierHex)
	b := decodeHexInt(serverPrivateKeyHex)
	serverPublicBytes := serverPublic(b, v)

	// A is hashed exactly as the client sent it, without padding to the group size.
	clientPublicBytes := decodeHexLenient(clientPublicKeyHex)
	a := new(big.Int).SetBytes(clientPublicBytes)
	if new(big.Int).Mod(a, modulusN).Sign() == 0 {
		return false, ErrInvalidClientPublicKey
	}

	u := hashToInt(clientPublicBytes, serverPublicBytes)

	// S = (A * v^u)^b mod N
	s := new(big.Int).Exp(v, u, modulusN)
	s.Mul(s, a)
	s.Exp(s, b, modulusN)

	sessionKey := sha256.Sum256(padToGroup(s))
	expected := hashBytes(clientPublicBytes, serverPublicBytes, sessionKey[:])

	return hex.EncodeToString(expected) == hex.EncodeToString(decodeHexLenient(clientProofHex)), nil
}

// Verifier is what a client registers: a random salt and v = g^x mod N.
type Verifier struct {
	Salt     string
	Verifier string
}

// GenerateVerifier derives a verifier for a new random salt.
func GenerateVerifier(username, password string) Verifier {
	salt := make([]byte, saltBytes)
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(salt)
	return verifierForSalt(username, password, salt)
}

func verifierForSalt(username, password string, salt []byte) Verifier {
	// x = H(salt || H(username ":" password))
	identity := hashBytes([]byte(username), []byte(":"), []byte(password))
	x := hashToInt(salt, identity)
	v := new(big.Int).Exp(generatorG, x, modulusN)
	return Verifier{Salt: hex.EncodeToString(salt), Verifier: hex.EncodeToString(padToGroup(v))}
}

func serverPublic(b, v *big.Int) []byte {
	public := new(big.Int).Mul(multiplierK, v)
	public.Add(public, new(big.Int).Exp(generatorG, b, modulusN))
	public.Mod(public, modulusN)
	return padToGroup(public)
}

func hashBytes(parts ...[]byte) []byte {
	h := sha256.New()
	for _, part := range parts {
		h.Write(part)
	}
	return h.Sum(nil)
}

func hashToInt(parts ...[]byte) *big.Int {
	return new(big.Int).SetBytes(hashBytes(parts...))
}

func padToGroup(n *big.Int) []byte {
	return n.FillBytes(make([]byte, groupBytes))
}

// intToHex renders n with an even number of digits, as jsrp does.
func intToHex(n *big.Int) string {
	text := n.Text(16)
	if len(text)%2 == 1 {
		text = "0" + text
	}
	return text
}

func decodeHexInt(s string) *big.Int {
	return new(big.Int).SetBytes(decodeHexLenient(s))
}

// decodeHexLenient decodes like Node's Buffer.from(s, "hex"): it stops at the
// first pair that is not two hex digits and ignores a trailing odd digit.
func decodeHexLenient(s string) []byte {
	out := make([]byte, 0, len(s)/2)
	for i := 0; i+1 < len(s); i += 2 {
		b, err := hex.DecodeString(s[i : i+2])
		if err != nil {
			break
		}
		out = append(out, b[0])
	}
	return out
}

func mustParseHex(s string) *big.Int {
	n, ok := new(big.Int).SetString(s, 16)
	if !ok {
		panic("srp: invalid group modulus")
	}
	return n
}
