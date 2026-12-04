import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import { setWasmUrl } from "@lottiefiles/dotlottie-react";
import lottieWasmUrl from "@lottiefiles/dotlottie-web/dist/dotlottie-player.wasm?url";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createRouter,
  type ParsedLocation,
  RouterProvider,
  useRouterState
} from "@tanstack/react-router";
import NProgress from "nprogress";

import { registerAnalyticsRouteResolver } from "./components/analytics/posthog";
import { PageTitle } from "./components/PageTitle";
import { Loader } from "./components/v3/generic/Loader";
import { initializeTheme } from "./components/v3/platform/ThemeProvider";
import { captureFirstTouch } from "./helpers/firstTouch";
import { registerV4BridgeRouter } from "./helpers/v4Bridge";
import { watchV4Flags } from "./helpers/v4Flags";
import { queryClient } from "./hooks/api/reactQuery";
import { initializePlatform } from "./lib/fn/platform";
import { ErrorPage } from "./pages/public/ErrorPage/ErrorPage";
import { NotFoundPage } from "./pages/public/NotFoundPage/NotFoundPage";
// Import the generated route tree
import { routeTree } from "./routeTree.gen";

import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/400-italic.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-sans/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/400-italic.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "@xyflow/react/dist/style.css";
import "nprogress/nprogress.css";
import "@fortawesome/fontawesome-svg-core/styles.css";
import "./index.css";

import "./translation";
// don't want to use this?
// have a look at the Quick start guide
// for passing in lng and translations on init/

initializePlatform();
initializeTheme();
captureFirstTouch();

// Configure Lottie player to use local WASM file
setWasmUrl(lottieWasmUrl);

// Create a new router instance
NProgress.configure({ showSpinner: false });

window.addEventListener("vite:preloadError", async (event) => {
  event.preventDefault();
  // Get current count from session storage or initialize to 0
  const reloadCount = parseInt(sessionStorage.getItem("vitePreloadErrorCount") || "0", 10);

  // Check if we've already tried 3 times
  if (reloadCount >= 2) {
    console.warn("Vite preload has failed multiple times. Stopping automatic reload.");
    // Optionally show a user-facing message here
    return;
  }

  try {
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  } catch (cleanupError) {
    console.error(cleanupError);
  }
  //
  // Increment and save the counter
  sessionStorage.setItem("vitePreloadErrorCount", (reloadCount + 1).toString());

  console.log(`Reloading page (attempt ${reloadCount + 1} of 2)...`);
  window.location.reload(); // for example, refresh the page
});

const isV4Path = (pathname: string) => /^\/v4(?:\/|$)/.test(pathname);

// v4 routes lazy-load their own pending component, so this one is the Suspense fallback while that
// chunk arrives; on a v4 path it stays blank over the v4 ground index.html already painted.
const DefaultPendingPage = () => {
  const isV4 = useRouterState({ select: (state) => isV4Path(state.location.pathname) });
  if (isV4) return null;
  return (
    <div className="flex h-full w-full items-center justify-center bg-page [#root>&]:h-dvh">
      <PageTitle title="Loading" />
      <Loader variant="brand" className="h-32 w-32" label="Loading page" />
    </div>
  );
};

const router = createRouter({
  routeTree,
  context: { serverConfig: null, queryClient },
  defaultPendingComponent: DefaultPendingPage,
  defaultNotFoundComponent: NotFoundPage,
  defaultErrorComponent: ErrorPage
});
registerV4BridgeRouter(router);
watchV4Flags();
registerAnalyticsRouteResolver(
  (pathname) => router.getMatchedRoutes({ pathname } as ParsedLocation).foundRoute?.id
);

const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

router.subscribe("onBeforeLoad", ({ pathChanged, toLocation }) => {
  const isV4 = isV4Path(toLocation.pathname);
  const root = document.documentElement;
  root.toggleAttribute("data-v4", isV4);
  // index.html paints the v4 theme's ground on /v4 paths before any JavaScript runs; main's pages
  // paint their own, so the ground goes as soon as a navigation leaves /v4.
  if (!isV4) root.removeAttribute("data-v4-boot");
  if (pathChanged) {
    NProgress.configure({ trickle: !(isV4 && prefersReducedMotion.matches) });
    NProgress.start();
    const timer = setTimeout(() => {
      clearTimeout(timer);
      NProgress.done();
    }, 2000);
  }
});
router.subscribe("onLoad", () => NProgress.done());

// Register the router instance for type safety
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

const rootElement = document.getElementById("root")!;
if (!rootElement.innerHTML) {
  const root = ReactDOM.createRoot(rootElement);
  document.getElementById("initial-document-title")?.remove();
  root.render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>
  );
}
