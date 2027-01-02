package models

import (
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/picomatch"
)

func pathMatches(eventPath, hookPath string) bool { return picomatch.IsMatch(eventPath, hookPath) }

// An access request's path is a glob, not a folder, so hook and event are both patterns. Disjointness
// is only proven when certain, so the event is delivered whenever overlap is possible.
func haveDisjointLiteralPrefixes(a, b string) bool { return casl.HaveDisjointLiteralPrefixes(a, b) }
