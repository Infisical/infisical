package bootstrap

import (
	"errors"
	"slices"
	"strings"
)

// RunMode is one responsibility a process takes on; INFISICAL_RUN_MODES lists them.
type RunMode string

const (
	RunModeAPI            RunMode = "api"
	RunModeGeneralWorkers RunMode = "general-workers"
	RunModeSecretScanning RunMode = "secret-scanning"
)

// RunModes are the responsibilities of this process.
type RunModes []RunMode

var allRunModes = RunModes{RunModeAPI, RunModeGeneralWorkers, RunModeSecretScanning}

// ParseRunModes reads INFISICAL_RUN_MODES, a comma-separated list. Unset or blank means every mode.
func ParseRunModes(value string) (RunModes, error) {
	if strings.TrimSpace(value) == "" {
		return slices.Clone(allRunModes), nil
	}
	var modes RunModes
	for _, part := range strings.Split(value, ",") {
		mode := RunMode(strings.ToLower(strings.TrimSpace(part)))
		if mode == "" {
			continue
		}
		if !slices.Contains(allRunModes, mode) {
			return nil, errors.New("INFISICAL_RUN_MODES must be a comma-separated list of: api, general-workers, secret-scanning")
		}
		modes = append(modes, mode)
	}
	if len(modes) == 0 {
		return nil, errors.New("INFISICAL_RUN_MODES must name at least one run mode")
	}
	return modes, nil
}

// API reports whether this process serves the HTTP API and the frontend, and migrates the database.
func (m RunModes) API() bool { return slices.Contains(m, RunModeAPI) }

// Workers reports whether this process consumes queues. Which queues each worker
// mode consumes is decided where the handlers are registered.
func (m RunModes) Workers() bool {
	return slices.Contains(m, RunModeGeneralWorkers) || slices.Contains(m, RunModeSecretScanning)
}
