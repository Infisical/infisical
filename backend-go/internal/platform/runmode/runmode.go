// Package runmode parses INFISICAL_RUN_MODES: which responsibilities this
// process takes on, so API, general worker and secret scanning pods share one binary.
package runmode

import (
	"fmt"
	"strings"
)

const EnvVar = "INFISICAL_RUN_MODES"

const (
	API            = "api"
	GeneralWorkers = "general-workers"
	SecretScanning = "secret-scanning"
)

type Modes struct {
	API            bool
	GeneralWorkers bool
	SecretScanning bool
}

// All is the default when INFISICAL_RUN_MODES is unset.
func All() Modes { return Modes{API: true, GeneralWorkers: true, SecretScanning: true} }

// Parse reads the comma-separated value of INFISICAL_RUN_MODES.
func Parse(raw string) (Modes, error) {
	if strings.TrimSpace(raw) == "" {
		return All(), nil
	}
	var modes Modes
	named := 0
	for part := range strings.SplitSeq(raw, ",") {
		mode := strings.ToLower(strings.TrimSpace(part))
		if mode == "" {
			continue
		}
		named++
		switch mode {
		case API:
			modes.API = true
		case GeneralWorkers:
			modes.GeneralWorkers = true
		case SecretScanning:
			modes.SecretScanning = true
		default:
			return Modes{}, fmt.Errorf("%s must be a comma-separated list of: %s, %s, %s", EnvVar, API, GeneralWorkers, SecretScanning)
		}
	}
	if named == 0 {
		return Modes{}, fmt.Errorf("%s must name at least one run mode", EnvVar)
	}
	return modes, nil
}

// Workers reports whether any mode that consumes queues is on.
func (m Modes) Workers() bool { return m.GeneralWorkers || m.SecretScanning }
