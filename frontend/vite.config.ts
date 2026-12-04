import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { TanStackRouterVite } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, PluginOption } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import wasm from "vite-plugin-wasm";
import tsconfigPaths from "vite-tsconfig-paths";

import { trimLoadedPreloads, v4BundleFence } from "./scripts/v4-bundle-fence";

const virtualRouteFileChangeReloadPlugin: PluginOption = {
  name: "watch-config-restart",
  configureServer(server) {
    server.watcher.add("./src/routes.ts");
    server.watcher.on("change", (path) => {
      if (path.endsWith("src/routes.ts")) {
        console.log("Virtual route changed");
        server.restart();
      }
    });
  }
};

// Locale files keep fixed URLs and are served immutable, so their URL carries a content hash
// or browsers keep translations that predate newly added keys.
const hashLocales = () => {
  const localesDir = path.resolve(__dirname, "public/locales");
  const hash = createHash("sha256");
  readdirSync(localesDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .forEach((file) => {
      hash.update(path.relative(localesDir, file));
      hash.update(readFileSync(file));
    });
  return hash.digest("hex").slice(0, 12);
};

const reactScanPlugin = (enabled: boolean): PluginOption => ({
  name: "react-scan",
  apply: "serve",
  transformIndexHtml() {
    if (!enabled) return [];
    return [
      {
        tag: "script",
        attrs: { type: "module", src: "/src/dev/reactScan.ts" },
        injectTo: "head"
      }
    ];
  }
});

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd());
  const allowedHosts = env.VITE_ALLOWED_HOSTS?.split(",") ?? [];
  const version = (
    env.INFISICAL_PLATFORM_VERSION ||
    env.VITE_INFISICAL_PLATFORM_VERSION ||
    "0.0.1"
  ).replaceAll(".", "-");

  const preloads = trimLoadedPreloads();

  return {
    define: {
      INFISICAL_LOCALES_HASH: JSON.stringify(hashLocales())
    },
    server: {
      allowedHosts,
      host: true,
      port: 3000
      // proxy: {
      //   "/api": {
      //     target: "http://localhost:8080",
      //     changeOrigin: true,
      //     secure: false,
      //     ws: true
      //   }
      // }
    },
    build: {
      modulePreload: { resolveDependencies: preloads.resolveDependencies },
      target: ["es2020", "edge88", "firefox78", "chrome87", "safari14"],
      cssTarget: ["chrome109", "edge109", "firefox121", "safari16.4"],
      rolldownOptions: {
        output: {
          entryFileNames: `assets/[name]-${version}-[hash].js`,
          chunkFileNames: `assets/[name]-${version}-[hash].js`,
          assetFileNames: `assets/[name]-${version}-[hash].[ext]`,
          // recharts/d3 has circular dependencies so we ensure
          // they remain in the same chunk so that the import resolution
          // doesn't lead to uninitailized import sequences
          manualChunks(id) {
            if (
              id.includes("node_modules/recharts") ||
              id.includes("node_modules/d3-") ||
              id.includes("node_modules/victory-vendor")
            ) {
              return "recharts";
            }

            return undefined;
          }
        }
      }
    },
    optimizeDeps: {
      // Deps that the initial dependency scan can't reach: `react/jsx-runtime` is injected by the
      // JSX transform (the scanner reads pre-transform source), and the rest are only imported
      // from lazy route components. Discovering them mid-session re-runs optimizeDeps, which
      // rotates the ?v= hash on every /node_modules/.vite/deps URL and force-reloads the page.
      include: [
        "react/jsx-runtime",
        "crypto",
        "react-icons/bs",
        "react-icons/di",
        "react-icons/si",
        "react-icons/vsc",
        "@fortawesome/free-brands-svg-icons",
        "@fortawesome/free-regular-svg-icons"
      ]
    },
    experimental: {
      renderBuiltUrl(filename, { hostType }) {
        if (hostType === "js") {
          const fallback = 'function(f){ return "/" + f; }';
          const fn = `(typeof window.__toCdnUrl === "function" ? window.__toCdnUrl : ${fallback})`;
          return { runtime: `${fn}(${JSON.stringify(filename)})` };
        }
        return { relative: true };
      }
    },
    plugins: [
      tsconfigPaths(),
      nodePolyfills({
        globals: {
          Buffer: true
        }
      }),
      wasm(),
      TanStackRouterVite({
        virtualRouteConfig: "./src/routes.ts"
      }),
      react(),
      reactScanPlugin(env.VITE_REACT_SCAN === "true"),
      virtualRouteFileChangeReloadPlugin,
      v4BundleFence(),
      preloads.plugin
    ]
  };
});
