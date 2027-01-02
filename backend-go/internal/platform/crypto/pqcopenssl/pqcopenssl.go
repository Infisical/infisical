// Package pqcopenssl runs post-quantum operations (ML-DSA, SLH-DSA, ML-KEM)
// through a dedicated OpenSSL 3.5+ binary. The binary is separate from the
// system OpenSSL because the FIPS image pins an older, validated build that
// has no PQC algorithms.
//
// Every call is bounded: at most maxConcurrent processes run at once, and a
// call gives up 30 seconds after it was made, whether it spent that time
// waiting for a slot or running.
package pqcopenssl

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	defaultBinPath = "/opt/openssl-pqc/bin/openssl"
	defaultLibPath = "/opt/openssl-pqc/lib64:/opt/openssl-pqc/lib"
	timeout        = 30 * time.Second
	maxConcurrent  = 16
)

var slots = make(chan struct{}, maxConcurrent)

// ExitError is a command that ran and exited non-zero.
type ExitError struct {
	Code   int
	Stderr string
}

func (e *ExitError) Error() string {
	return fmt.Sprintf("PQC OpenSSL command failed (exit %d): %s", e.Code, e.Stderr)
}

var errTimedOut = fmt.Errorf("PQC OpenSSL command timed out after %dms", timeout.Milliseconds())

var binPath = sync.OnceValue(func() string {
	if path := os.Getenv("PQC_OPENSSL_BIN_PATH"); path != "" {
		return path
	}
	return defaultBinPath
})

var libPath = sync.OnceValue(func() string {
	if path := os.Getenv("PQC_OPENSSL_LIB_PATH"); path != "" {
		return path
	}
	return defaultLibPath
})

// Key files go to RAM-backed storage when it is writable so private keys never reach a disk.
var tempRoot = sync.OnceValue(func() string {
	if unix.Access("/dev/shm", unix.W_OK|unix.X_OK) == nil {
		return "/dev/shm"
	}
	return os.TempDir()
})

// The system OpenSSL configuration and provider path would make the PQC
// binary load the FIPS provider built for a different OpenSSL version.
func environment() []string {
	env := make([]string, 0, len(os.Environ())+1)
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if name == "OPENSSL_CONF" || name == "OPENSSL_MODULES" || name == "LD_LIBRARY_PATH" {
			continue
		}
		env = append(env, entry)
	}
	libraries := libPath()
	if existing := os.Getenv("LD_LIBRARY_PATH"); existing != "" {
		libraries += ":" + existing
	}
	return append(env, "LD_LIBRARY_PATH="+libraries)
}

// withSlot runs fn once a process slot is free, under the call's deadline.
func withSlot[T any](ctx context.Context, fn func(ctx context.Context) (T, error)) (T, error) {
	var zero T
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	select {
	case slots <- struct{}{}:
	case <-ctx.Done():
		return zero, deadlineError(ctx)
	}
	defer func() { <-slots }()

	return fn(ctx)
}

func withTempDir[T any](ctx context.Context, fn func(ctx context.Context, dir string) (T, error)) (T, error) {
	return withSlot(ctx, func(ctx context.Context) (T, error) {
		var zero T
		dir, err := os.MkdirTemp(tempRoot(), "pqc-")
		if err != nil {
			return zero, fmt.Errorf("creating PQC temp dir: %w", err)
		}
		defer func() { _ = os.RemoveAll(dir) }() //nolint:errcheck // best effort: the directory holds nothing once the call returns
		return fn(ctx, dir)
	})
}

type result struct {
	stdout []byte
	stderr string
	code   int
}

// run reports a non-zero exit in result.code; an error means the process
// could not be started, was killed, or ran out of time.
func run(ctx context.Context, stdin []byte, args ...string) (result, error) {
	if ctx.Err() != nil {
		return result{}, deadlineError(ctx)
	}

	cmd := exec.CommandContext(ctx, binPath(), args...)
	cmd.Env = environment()
	cmd.Stdin = bytes.NewReader(stdin)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	if ctx.Err() != nil {
		return result{}, deadlineError(ctx)
	}

	var exitErr *exec.ExitError
	switch {
	case err == nil:
		return result{stdout: stdout.Bytes(), stderr: stderr.String()}, nil
	case errors.As(err, &exitErr):
		if status, ok := exitErr.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			return result{}, fmt.Errorf("PQC OpenSSL command terminated by signal %s", status.Signal())
		}
		return result{stdout: stdout.Bytes(), stderr: stderr.String(), code: exitErr.ExitCode()}, nil
	default:
		return result{}, fmt.Errorf("Failed to spawn PQC OpenSSL at '%s': %w", binPath(), err) //nolint:staticcheck // message matches the TS backend's log text
	}
}

func runOrFail(ctx context.Context, stdin []byte, args ...string) ([]byte, error) {
	res, err := run(ctx, stdin, args...)
	if err != nil {
		return nil, err
	}
	if res.code != 0 {
		return nil, &ExitError{Code: res.code, Stderr: res.stderr}
	}
	return res.stdout, nil
}

func deadlineError(ctx context.Context) error {
	if errors.Is(ctx.Err(), context.Canceled) {
		return ctx.Err()
	}
	return errTimedOut
}

func writeFiles(dir string, files map[string][]byte) error {
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(dir, name), content, 0o600); err != nil {
			return fmt.Errorf("writing PQC temp file: %w", err)
		}
	}
	return nil
}

func contextArgs(contextString string) []string {
	if contextString == "" {
		return nil
	}
	return []string{"-pkeyopt", "context-string:" + contextString}
}

// GenerateKey returns a new PKCS#8 DER private key. algorithm is an OpenSSL
// name such as "ML-DSA-65" or "ML-KEM-768".
func GenerateKey(ctx context.Context, algorithm string) ([]byte, error) {
	return withSlot(ctx, func(ctx context.Context) ([]byte, error) {
		return runOrFail(ctx, nil, "genpkey", "-algorithm", algorithm, "-outform", "DER")
	})
}

// DerivePublicKey returns the SPKI DER public key of a PKCS#8 DER private key.
func DerivePublicKey(ctx context.Context, privateDER []byte) ([]byte, error) {
	return withSlot(ctx, func(ctx context.Context) ([]byte, error) {
		return runOrFail(ctx, privateDER, "pkey", "-inform", "DER", "-outform", "DER", "-pubout")
	})
}

// Sign signs data whole (the algorithms here hash internally). contextString
// is the optional FIPS 204/205 context; empty means none.
func Sign(ctx context.Context, privateDER, data []byte, contextString string) ([]byte, error) {
	return withTempDir(ctx, func(ctx context.Context, dir string) ([]byte, error) {
		if err := writeFiles(dir, map[string][]byte{"key.der": privateDER, "data.bin": data}); err != nil {
			return nil, err
		}
		args := slices.Concat(
			[]string{"pkeyutl", "-sign", "-inkey", filepath.Join(dir, "key.der"), "-keyform", "DER", "-in", filepath.Join(dir, "data.bin")},
			contextArgs(contextString),
		)
		return runOrFail(ctx, nil, args...)
	})
}

// Verify reports whether signature is valid for data. A signature that does
// not verify is (false, nil); any other failure (bad key, missing binary) is
// an error.
func Verify(ctx context.Context, publicDER, signature, data []byte, contextString string) (bool, error) {
	return withTempDir(ctx, func(ctx context.Context, dir string) (bool, error) {
		if err := writeFiles(dir, map[string][]byte{"pub.der": publicDER, "sig.bin": signature, "data.bin": data}); err != nil {
			return false, err
		}
		args := []string{
			"pkeyutl", "-verify", "-pubin", "-inkey", filepath.Join(dir, "pub.der"), "-keyform", "DER",
			"-sigfile", filepath.Join(dir, "sig.bin"), "-in", filepath.Join(dir, "data.bin"),
		}
		res, err := run(ctx, nil, append(args, contextArgs(contextString)...)...)
		if err != nil {
			return false, err
		}
		if res.code == 0 {
			return true, nil
		}
		if strings.Contains(res.stderr+" "+string(res.stdout), "Signature Verification Failure") {
			return false, nil
		}
		return false, fmt.Errorf("PQC OpenSSL verification failed (exit %d): %s", res.code, res.stderr)
	})
}

// Encapsulated is the output of a KEM encapsulation.
type Encapsulated struct {
	Ciphertext   []byte
	SharedSecret []byte
}

// Encapsulate generates a shared secret for an SPKI DER KEM public key.
func Encapsulate(ctx context.Context, publicDER []byte) (Encapsulated, error) {
	return withTempDir(ctx, func(ctx context.Context, dir string) (Encapsulated, error) {
		if err := writeFiles(dir, map[string][]byte{"pub.der": publicDER}); err != nil {
			return Encapsulated{}, err
		}
		ciphertextPath := filepath.Join(dir, "ct.bin")
		sharedSecret, err := runOrFail(ctx, nil,
			"pkeyutl", "-encap", "-pubin", "-inkey", filepath.Join(dir, "pub.der"), "-keyform", "DER", "-out", ciphertextPath, "-secret", "-")
		if err != nil {
			return Encapsulated{}, err
		}
		ciphertext, err := os.ReadFile(ciphertextPath)
		if err != nil {
			return Encapsulated{}, fmt.Errorf("reading KEM ciphertext: %w", err)
		}
		return Encapsulated{Ciphertext: ciphertext, SharedSecret: sharedSecret}, nil
	})
}

// Decapsulate recovers the shared secret from a KEM ciphertext.
func Decapsulate(ctx context.Context, privateDER, ciphertext []byte) ([]byte, error) {
	return withTempDir(ctx, func(ctx context.Context, dir string) ([]byte, error) {
		if err := writeFiles(dir, map[string][]byte{"key.der": privateDER}); err != nil {
			return nil, err
		}
		return runOrFail(ctx, ciphertext, "pkeyutl", "-decap", "-inkey", filepath.Join(dir, "key.der"), "-keyform", "DER")
	})
}

// Availability describes whether the binary can be used and, if not, why.
type Availability struct {
	Available bool
	// Version is the `openssl version` line when the binary runs.
	Version string
	// Reason is the operator-facing explanation when Available is false.
	Reason string
}

// Check probes the binary for ML-DSA and ML-KEM support. It never fails:
// without the binary PQC features are off and the rest of the server runs.
func Check(ctx context.Context) Availability {
	const notAvailable = "PQC OpenSSL binary not available. PQC certificate operations will not be available."

	version, err := withSlot(ctx, func(ctx context.Context) (result, error) { return run(ctx, nil, "version") })
	if err != nil {
		return Availability{Reason: notAvailable}
	}
	if version.code != 0 {
		return Availability{Reason: "PQC OpenSSL binary not found or failed to execute. PQC certificate operations will not be available."}
	}
	versionLine := strings.TrimSpace(string(version.stdout))

	for _, algorithm := range []string{"ML-DSA-44", "ML-KEM-512"} {
		_, err := GenerateKey(ctx, algorithm)
		var exitErr *ExitError
		if errors.As(err, &exitErr) {
			return Availability{
				Version: versionLine,
				Reason:  fmt.Sprintf("PQC OpenSSL (%s) does not support ML-DSA and ML-KEM. PQC operations will not be available.", versionLine),
			}
		}
		if err != nil {
			return Availability{Version: versionLine, Reason: notAvailable}
		}
	}
	return Availability{Available: true, Version: versionLine}
}
