// Package scanner runs the Infisical CLI secret scanner, the same binary and arguments the TS backend runs.
// Spec: backend/src/ee/services/secret-scanning/secret-scanning-queue/secret-scanning-fns.ts.
package scanner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"
)

// findingsExitCode is what `infisical scan --exit-code=77` exits with when it found a secret.
const findingsExitCode = 77

type Config struct {
	Timeout       time.Duration
	MemoryLimitMB int
	CPUThreads    int
}

type Scanner struct {
	cfg Config
}

func New(cfg Config) *Scanner { return &Scanner{cfg: cfg} }

// ValidateConfig reports whether the scanner accepts content as its infisical-scan.toml, by scanning an empty
// file with it.
func (s *Scanner) ValidateConfig(ctx context.Context, content string) error {
	dir, err := os.MkdirTemp("", "infisical-scan-")
	if err != nil {
		return fmt.Errorf("scanner.ValidateConfig: %w", err)
	}
	defer os.RemoveAll(dir)

	configPath := filepath.Join(dir, "infisical-scan.toml")
	if err := os.WriteFile(configPath, []byte(content), 0o600); err != nil {
		return fmt.Errorf("scanner.ValidateConfig: %w", err)
	}
	_, err = s.ScanContent(ctx, "", configPath)
	return err
}

// Finding is one match from the scanner's JSON report.
type Finding map[string]any

// ScanContent scans text with the optional config file and returns the scanner's findings.
func (s *Scanner) ScanContent(ctx context.Context, text, configPath string) ([]Finding, error) {
	dir, err := os.MkdirTemp("", "infisical-scan-")
	if err != nil {
		return nil, fmt.Errorf("scanner.ScanContent: %w", err)
	}
	defer os.RemoveAll(dir)

	inputPath := filepath.Join(dir, "content.txt")
	reportPath := filepath.Join(dir, "findings.json")
	if err := os.WriteFile(inputPath, []byte(text), 0o600); err != nil {
		return nil, fmt.Errorf("scanner.ScanContent: %w", err)
	}
	args := []string{"scan", "--exit-code=" + strconv.Itoa(findingsExitCode), "--source", inputPath, "--no-git", "-r", reportPath}
	if configPath != "" {
		args = append(args, "-c", configPath)
	}
	if err := s.run(ctx, args); err != nil {
		return nil, err
	}
	report, err := os.ReadFile(reportPath)
	if err != nil {
		return nil, fmt.Errorf("scanner.ScanContent: reading report: %w", err)
	}
	var findings []Finding
	if err := json.Unmarshal(report, &findings); err != nil {
		return nil, fmt.Errorf("scanner.ScanContent: parsing report: %w", err)
	}
	return findings, nil
}

func (s *Scanner) run(ctx context.Context, args []string) error {
	if s.cfg.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, s.cfg.Timeout)
		defer cancel()
	}
	cmd := exec.CommandContext(ctx, "infisical", args...)
	cmd.Env = os.Environ()
	if s.cfg.MemoryLimitMB > 0 {
		cmd.Env = append(cmd.Env, fmt.Sprintf("GOMEMLIMIT=%dMiB", s.cfg.MemoryLimitMB))
	}
	if s.cfg.CPUThreads > 0 {
		cmd.Env = append(cmd.Env, fmt.Sprintf("GOMAXPROCS=%d", s.cfg.CPUThreads))
	}
	out, err := cmd.CombinedOutput()
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == findingsExitCode {
		return nil
	}
	if err != nil {
		return fmt.Errorf("scanner: infisical %v: %w: %s", args[0], err, truncate(out, 1024))
	}
	return nil
}

func truncate(b []byte, n int) string {
	if len(b) > n {
		b = b[:n]
	}
	return string(b)
}
