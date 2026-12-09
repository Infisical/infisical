import * as React from "react";
import {
  type CipherLinkProps,
  type CipherRouter,
  CipherRouterProvider
} from "@infisical/cipher/lib/link";
import { createLink, type LinkOptions, useMatchRoute, useRouter } from "@tanstack/react-router";

declare module "@infisical/cipher/lib/link" {
  interface CipherRegister {
    link: LinkOptions;
  }
}

// An element that sets data-current owns its aria-current, so the router's active state cannot override it.
function RouterAnchor({
  ref,
  children,
  ...props
}: React.ComponentPropsWithoutRef<"a"> & {
  ref?: React.Ref<HTMLAnchorElement>;
  "data-current"?: boolean;
}) {
  let current = props["aria-current"];
  if ("data-current" in props) current = props["data-current"] ? "page" : undefined;
  return (
    <a ref={ref} {...props} aria-current={current}>
      {children}
    </a>
  );
}

const RouterLink = createLink(RouterAnchor) as unknown as React.ComponentType<
  LinkOptions & React.ComponentPropsWithRef<"a">
>;

const cipherRouter: CipherRouter = {
  Link: ({ link, ...props }: CipherLinkProps) => <RouterLink {...link} {...props} />,
  useLinkMatch: () => {
    const router = useRouter();
    const matchRoute = useMatchRoute();
    return (link) => {
      const target = link as Parameters<typeof matchRoute>[0];
      const exact = Boolean(matchRoute({ ...target, fuzzy: false }));
      if (!exact && (link.activeOptions?.exact || !matchRoute({ ...target, fuzzy: true })))
        return undefined;
      const { pathname, search } = (
        router as unknown as {
          buildLocation: (options: unknown) => { pathname: string; search?: object };
        }
      ).buildLocation(target);
      // A link matches when its search is a subset of the URL's, so two rows on one page, one
      // pinning a tab and one not, both match; the one that pins more is the closer match.
      return { exact, length: pathname.length + Object.keys(search ?? {}).length / 100 };
    };
  }
};

/** Wires TanStack Router into every Cipher link and the Sidebar's current-page match. */
export const V4RouterProvider = ({ children }: { children: React.ReactNode }) => (
  <CipherRouterProvider router={cipherRouter}>{children}</CipherRouterProvider>
);
