import { pool } from "../config/db.js";

export const ProductArrivalService = {
  async awaitingPhotos({ page = 1, query = "", locale = "uk" } = {}, db = pool) {
    const current = Number(page);
    if (!Number.isSafeInteger(current) || current < 1 || current > 100000) {
      const error = new Error("Некоректна сторінка"); error.statusCode = 400; throw error;
    }
    const language = ["uk", "ru", "en"].includes(locale) ? locale : "uk";
    const search = String(query || "").trim().slice(0, 100);
    const limit = 24;
    const scope = `FROM product_arrival_state arrival
      JOIN products p ON p.id=arrival.product_id
      LEFT JOIN product_translations translation ON translation.product_id=p.id AND translation.language_code=$1
      LEFT JOIN product_translations fallback ON fallback.product_id=p.id AND fallback.language_code='uk'
      WHERE arrival.received_at IS NOT NULL AND arrival.published_at IS NULL
        AND arrival.in_stock=TRUE AND p.is_active=TRUE
        AND maka_arrival_has_stock(p.id) AND NOT maka_arrival_has_photo(p.id)
        AND ($2::text='' OR POSITION(LOWER($2) IN LOWER(p.article))>0
          OR POSITION(LOWER($2) IN LOWER(COALESCE(translation.name,fallback.name,p.name)))>0)`;
    const parameters = [language, search];
    const [count, rows] = await Promise.all([
      db.query(`SELECT COUNT(*)::integer AS total ${scope}`, parameters),
      db.query(`SELECT p.id,p.article,COALESCE(NULLIF(translation.name,''),NULLIF(fallback.name,''),p.name) AS name,
        arrival.received_at,maka_arrival_stock_quantity(p.id) AS quantity ${scope}
        ORDER BY arrival.received_at DESC,p.id DESC LIMIT $3 OFFSET $4`, [...parameters, limit, (current - 1) * limit]),
    ]);
    const total = Number(count.rows[0]?.total || 0);
    return { products: rows.rows.map(row => ({ id: Number(row.id), article: row.article, name: row.name,
      quantity: Number(row.quantity), arrivedAt: new Date(row.received_at).toISOString() })),
      pagination: { page: current, pageSize: limit, total, pages: Math.max(1, Math.ceil(total / limit)) } };
  },
};
