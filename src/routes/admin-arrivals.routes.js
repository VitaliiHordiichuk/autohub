import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.middleware.js";
import { ProductArrivalService } from "../services/ProductArrivalService.js";

export const adminArrivalsRouter = Router();
adminArrivalsRouter.use(requireAuth, requireRole("ADMIN"));
adminArrivalsRouter.get("/awaiting-photos", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const result = await ProductArrivalService.awaitingPhotos({ page: req.query.page, query: req.query.q, locale: req.query.locale });
    return res.json({ success: true, ...result });
  } catch (error) {
    const status = error.statusCode || (["42P01", "42883"].includes(error.code) ? 503 : 500);
    return res.status(status).json({ success: false, error: status === 400 ? error.message : "Не вдалося завантажити надходження" });
  }
});
