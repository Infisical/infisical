//go:build !nofrontend

package webui

import "embed"

//go:embed all:dist
var embedded embed.FS
