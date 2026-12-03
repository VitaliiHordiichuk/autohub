import { Router } from "express";

import {
  clearAccountRecentlyViewed,
  listAccountRecentlyViewed,
  listPublicRecentlyViewed,
  mergeAccountRecentlyViewed,
} from "../controllers/recently-viewed.controller.js";
import {
  optionalAuthSilent,
  requireAuth,
} from "../middleware/auth.middleware.js";

export const publicRecentlyViewedRouter = Router();
publicRecentlyViewedRouter.post("/", optionalAuthSilent, listPublicRecentlyViewed);

export const accountRecentlyViewedRouter = Router();
accountRecentlyViewedRouter.use(requireAuth);
accountRecentlyViewedRouter.get("/", listAccountRecentlyViewed);
accountRecentlyViewedRouter.put("/", mergeAccountRecentlyViewed);
accountRecentlyViewedRouter.delete("/", clearAccountRecentlyViewed);
