package casl

import "strings"

type segmentKind int

const (
	segmentLiteral segmentKind = iota
	segmentStar
	segmentGlobstar
)

type globSegment struct {
	kind  segmentKind
	value string
}

const segmentMetacharacters = `*?[]{}!()|\`

// parseGlobSegments splits a glob on "/" into literal, "*" and "**" segments. It returns false for
// any other glob syntax, which the subset check cannot reason about.
func parseGlobSegments(glob string) ([]globSegment, bool) {
	var segments []globSegment
	for _, part := range strings.Split(glob, "/") {
		switch {
		case part == "*":
			segments = append(segments, globSegment{kind: segmentStar})
		case part == "**":
			segments = append(segments, globSegment{kind: segmentGlobstar})
		case strings.ContainsAny(part, segmentMetacharacters):
			return nil, false
		default:
			segments = append(segments, globSegment{kind: segmentLiteral, value: part})
		}
	}
	return segments, true
}

func segmentsMatch(parent, subset []globSegment, pi, si int) bool {
	if pi >= len(parent) && si >= len(subset) {
		return true
	}
	if pi < len(parent) && parent[pi].kind == segmentGlobstar {
		if segmentsMatch(parent, subset, pi+1, si) {
			return true
		}
		return si < len(subset) && segmentsMatch(parent, subset, pi, si+1)
	}
	if pi >= len(parent) {
		return false
	}
	if si >= len(subset) {
		for _, segment := range parent[pi:] {
			if segment.kind != segmentGlobstar {
				return false
			}
		}
		return true
	}

	parentSegment, subsetSegment := parent[pi], subset[si]
	switch parentSegment.kind {
	case segmentStar:
		// picomatch's "*" never matches an empty segment ("/*" does not match "/").
		if subsetSegment.kind == segmentGlobstar || (subsetSegment.kind == segmentLiteral && subsetSegment.value == "") {
			return false
		}
		return segmentsMatch(parent, subset, pi+1, si+1)
	case segmentLiteral:
		if subsetSegment.kind != segmentLiteral || subsetSegment.value != parentSegment.value {
			return false
		}
		return segmentsMatch(parent, subset, pi+1, si+1)
	}
	return false
}

// IsGlobSubsetOfGlob reports whether every path subsetGlob matches is also matched by parentGlob. It
// only proves containment for literals, "*" and "**"; anything else answers false.
func IsGlobSubsetOfGlob(parentGlob, subsetGlob string) bool {
	if parentGlob == subsetGlob {
		return true
	}
	parentSegments, parentOK := parseGlobSegments(parentGlob)
	subsetSegments, subsetOK := parseGlobSegments(subsetGlob)
	if !parentOK || !subsetOK {
		return false
	}
	return segmentsMatch(parentSegments, subsetSegments, 0, 0)
}

// LiteralPrefix returns the static text of a glob, up to the first character picomatch may treat
// specially.
func LiteralPrefix(glob string) string {
	if i := strings.IndexAny(glob, "*?[{()@+!"); i >= 0 {
		return glob[:i]
	}
	return glob
}

// HaveDisjointLiteralPrefixes reports whether two globs can never match the same path, judged only by
// their literal prefixes. False means "cannot tell".
func HaveDisjointLiteralPrefixes(a, b string) bool {
	prefixA, prefixB := LiteralPrefix(a), LiteralPrefix(b)
	return !strings.HasPrefix(prefixA, prefixB) && !strings.HasPrefix(prefixB, prefixA)
}
