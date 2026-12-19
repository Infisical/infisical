import { index, rootRoute } from "@tanstack/virtual-file-routes";

import { v4Routes } from "./pages/v4/routes";

export const routes = rootRoute("root.tsx", [index("index.tsx"), ...v4Routes]);
