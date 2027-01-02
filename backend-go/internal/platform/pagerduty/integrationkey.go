// Package pagerduty holds what every PagerDuty Events API caller shares.
package pagerduty

import "regexp"

// IntegrationKeyError is the message shown when a routing key is not a PagerDuty integration key.
const IntegrationKeyError = "Integration key must be a 32-character hex string"

var integrationKeyPattern = regexp.MustCompile(`(?i)^[a-f0-9]{32}$`)

func IsIntegrationKey(key string) bool { return integrationKeyPattern.MatchString(key) }
