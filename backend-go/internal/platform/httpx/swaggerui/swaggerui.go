// Package swaggerui serves the Swagger UI page the TS backend serves through
// @fastify/swagger-ui: the index page at the docs prefix, its assets under
// <prefix>/static and the generated swagger-initializer.js that points the UI
// at <prefix>/json.
//
// The files under static/ are the assets of @fastify/swagger-ui 6.1.2, unmodified.
package swaggerui

import (
	"embed"
	"encoding/base64"
	"fmt"
	"io/fs"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
)

//go:embed static
var assets embed.FS

const staticPrefix = "/static"

// The page links its assets by absolute path: the server strips trailing
// slashes, so a relative link could resolve against the parent of the prefix.
func indexHTML(prefix string) string {
	static := prefix + staticPrefix
	return `<!-- HTML for static distribution bundle build -->
      <!DOCTYPE html>
      <html lang="en">
      <head>
      <meta charset="UTF-8">
      <title>Swagger UI</title>
      <link rel="stylesheet" type="text/css" href="` + static + `/swagger-ui.css" />
      <link rel="stylesheet" type="text/css" href="` + static + `/index.css" />
      <link rel="icon" type="image/png" href="` + static + `/favicon-32x32.png" sizes="32x32" />
      <link rel="icon" type="image/png" href="` + static + `/favicon-16x16.png" sizes="16x16" />
      </head>

      <body>
      <div id="swagger-ui"></div>
      <script src="` + static + `/swagger-ui-bundle.js" charset="UTF-8"> </script>
      <script src="` + static + `/swagger-ui-standalone-preset.js" charset="UTF-8"> </script>
      <script src="` + static + `/swagger-initializer.js" charset="UTF-8"> </script>
      </body>
      </html>
      `
}

// initializer is lib/swagger-initializer.js of @fastify/swagger-ui rendered
// with the options the TS backend passes: no uiConfig, no validator, the default logo.
func initializer(logo []byte) string {
	logoData := "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString(logo)
	return fmt.Sprintf(`window.onload = function () {
    function waitForElement(selector) {
      return new Promise(resolve => {
          if (document.querySelector(selector)) {
              return resolve(document.querySelector(selector));
          }

          const observer = new MutationObserver(mutations => {
              if (document.querySelector(selector)) {
                  observer.disconnect();
                  resolve(document.querySelector(selector));
              }
          });

          observer.observe(document.body, {
              childList: true,
              subtree: true
          });
      });
    }
    function resolveUrl(url) {
      let currentHref = window.location.href;
      currentHref = currentHref.split('#', 1)[0];
      currentHref = currentHref.endsWith('/') ? currentHref : currentHref + '/';
      const anchor = document.createElement('a');
      anchor.href = currentHref + url;
      return anchor.href
    }

    const config = {}
    const resConfig = Object.assign({}, {
      dom_id: '#swagger-ui',
      deepLinking: true,
      presets: [
        SwaggerUIBundle.presets.apis,
        SwaggerUIStandalonePreset
      ],
      plugins: [
        SwaggerUIBundle.plugins.DownloadUrl
      ],
      layout: "StandaloneLayout",
      validatorUrl: null,
    }, config, {
      url: resolveUrl('./json'),
      oauth2RedirectUrl: resolveUrl('./static/oauth2-redirect.html')
    });

    const ui = SwaggerUIBundle(resConfig)

    if (resConfig.layout === 'StandaloneLayout') {
      // Replace the logo
      waitForElement('#swagger-ui > section > div.topbar > div > div > a').then((link) => {
        const img = document.createElement('img')
        img.height = 40
        img.src = '%s'
        img.href = resolveUrl('/')
        link.innerHTML = ''
        link.appendChild(img)
      })
    }

    ui.initOAuth(undefined)
  }`, logoData)
}

// Mount serves the UI under prefix (for example "/api/docs").
func Mount(mux chi.Router, prefix string) error {
	static, err := fs.Sub(assets, "static")
	if err != nil {
		return err
	}
	logo, err := fs.ReadFile(static, "logo.svg")
	if err != nil {
		return err
	}
	index := []byte(indexHTML(prefix))
	initializerJS := []byte(initializer(logo))

	mux.Get(prefix, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(index)
	})
	mux.Get(prefix+staticPrefix+"/index.html", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, prefix+"/", http.StatusFound)
	})
	mux.Get(prefix+staticPrefix+"/swagger-initializer.js", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		_, _ = w.Write(initializerJS)
	})
	files := http.StripPrefix(prefix+staticPrefix+"/", http.FileServerFS(static))
	mux.Get(prefix+staticPrefix+"/*", func(w http.ResponseWriter, r *http.Request) {
		// A directory listing is not an asset.
		if name := chi.URLParam(r, "*"); name == "" || strings.HasSuffix(name, "/") {
			http.NotFound(w, r)
			return
		}
		files.ServeHTTP(w, r)
	})
	return nil
}
