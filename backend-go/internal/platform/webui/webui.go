// Package webui serves the Vite build of the frontend from the binary, the way
// backend/src/server/plugins/serve-ui.ts serves it from disk.
//
// The build is copied into dist/ before `go build` (see backend-go/Dockerfile and
// `make frontend`). A binary built without it still serves /runtime-ui-env.js, and
// refuses to start in standalone mode. The `nofrontend` build tag leaves the build out
// of the binary altogether, for the API-only image.
package webui

import (
	"errors"
	"io/fs"
)

// ErrNoBuild means the binary was compiled without the frontend build.
var ErrNoBuild = errors.New("webui: the frontend build is not embedded in this binary (dist/index.html is missing); build with `make build-standalone` or use the image from backend-go/Dockerfile")

// Build is the embedded frontend build, rooted at the Vite output directory.
func Build() fs.FS {
	build, err := fs.Sub(embedded, "dist")
	if err != nil {
		panic(err) // "dist" is a valid path, so fs.Sub cannot fail
	}
	return build
}
