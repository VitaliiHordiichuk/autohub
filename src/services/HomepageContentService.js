import { randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import { pool } from "../config/db.js";
import { CustomerPricingService } from "./CustomerPricingService.js";
import { OfferService } from "./OfferService.js";
import { ProductPlaceholderService } from "./ProductPlaceholderService.js";
import { PublicProductImageService } from "./PublicProductImageService.js";
import { publicProductName } from "./ProductNameService.js";
import { rotateHomepageFeatures } from "./HomepageFeatureRotation.js";

const IMAGE_FIELDS = ["desktop", "tablet", "mobile"];
const HOMEPAGE_TIME_ZONE = "Europe/Kyiv";
const BANNER_SELECTION_LOCK = 73100582;
const MIME_EXTENSIONS = new Map([
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
]);

function positiveId(value, label = "ідентифікатор") {
  const result = Number(value);
  if (!Number.isInteger(result) || result <= 0) {
    throw new Error(`Некоректний ${label}`);
  }
  return result;
}

function normalizeLocale(value) {
  const locale = String(value || "").toLowerCase();
  return ["uk", "en", "ru"].includes(locale) ? locale : "uk";
}

export function homepageDateInKyiv(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Некоректна дата головної сторінки");
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: HOMEPAGE_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function cleanText(value, label, maxLength) {
  const result = String(value || "").trim();
  if (!result) throw new Error(`Заповніть поле «${label}»`);
  if (result.length > maxLength) {
    throw new Error(`Поле «${label}» задовге`);
  }
  return result;
}

function optionalDate(value, label) {
  if (value === null || value === undefined || String(value).trim() === "") {
    return null;
  }
  const result = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result)) {
    throw new Error(`Поле «${label}» має бути датою у форматі РРРР-ММ-ДД`);
  }
  const parsed = new Date(`${result}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== result) {
    throw new Error(`Поле «${label}» містить некоректну дату`);
  }
  return result;
}

function optionalAnnualDate(value, label) {
  if (value === null || value === undefined || String(value).trim() === "") {
    return null;
  }
  const match = String(value).trim().match(/^(\d{1,2})\.(\d{1,2})$/);
  if (!match) {
    throw new Error(`Поле «${label}» має бути датою у форматі ДД.ММ`);
  }
  const day = match[1].padStart(2, "0");
  const month = match[2].padStart(2, "0");
  return optionalDate(`2000-${month}-${day}`, label);
}

function optionalBoolean(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("Некоректне логічне значення");
}

function storedDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    const year = String(value.getFullYear()).padStart(4, "0");
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return String(value).slice(0, 10);
}

function annualDisplayDate(value) {
  const date = storedDate(value);
  return date ? `${date.slice(8, 10)}.${date.slice(5, 7)}` : null;
}

function monthDayOrdinal(value) {
  const date = storedDate(value);
  if (!date) return null;
  const timestamp = Date.parse(`2000-${date.slice(5, 10)}T00:00:00Z`);
  return Number.isNaN(timestamp)
    ? null
    : Math.floor((timestamp - Date.parse("2000-01-01T00:00:00Z")) / 86_400_000);
}

function annualSegments(startsOn, endsOn) {
  const start = monthDayOrdinal(startsOn);
  const end = monthDayOrdinal(endsOn);
  if (start === null || end === null) return [];
  return start <= end ? [[start, end]] : [[start, 365], [0, end]];
}

export function annualDateIsWithin(displayDate, startsOn, endsOn) {
  const current = monthDayOrdinal(displayDate);
  if (current === null) return false;
  return annualSegments(startsOn, endsOn)
    .some(([start, end]) => start <= current && current <= end);
}

function annualPeriodsOverlap(firstStart, firstEnd, secondStart, secondEnd) {
  return annualSegments(firstStart, firstEnd).some(([firstFrom, firstTo]) =>
    annualSegments(secondStart, secondEnd).some(([secondFrom, secondTo]) =>
      firstFrom <= secondTo && secondFrom <= firstTo));
}

function bannerPeriod(data, current = null) {
  const currentRepeatsAnnually = Boolean(current?.repeats_annually);
  const hasPeriodChanges = [
    "scheduledDate",
    "startsOn",
    "endsOn",
    "annualStartsOn",
    "annualEndsOn",
    "repeatsAnnually",
  ].some((field) => data[field] !== undefined);

  if (!hasPeriodChanges) {
    return {
      startsOn: storedDate(current?.starts_on ?? current?.scheduled_date),
      endsOn: storedDate(current?.ends_on ?? current?.scheduled_date),
      repeatsAnnually: currentRepeatsAnnually,
    };
  }

  const repeatsAnnually = optionalBoolean(data.repeatsAnnually, currentRepeatsAnnually);
  if (repeatsAnnually) {
    const currentStartsOn = currentRepeatsAnnually
      ? annualDisplayDate(current?.starts_on ?? current?.scheduled_date)
      : null;
    const currentEndsOn = currentRepeatsAnnually
      ? annualDisplayDate(current?.ends_on ?? current?.scheduled_date)
      : null;
    const startsOn = optionalAnnualDate(
      data.annualStartsOn === undefined ? currentStartsOn : data.annualStartsOn,
      "Початок щорічного показу",
    );
    let endsOn = optionalAnnualDate(
      data.annualEndsOn === undefined ? currentEndsOn : data.annualEndsOn,
      "Кінець щорічного показу",
    );
    if (!startsOn && endsOn) {
      throw new Error("Спочатку вкажіть день початку щорічного показу");
    }
    if (!startsOn) {
      throw new Error("Вкажіть день і місяць щорічного показу");
    }
    endsOn ||= startsOn;
    return { startsOn, endsOn, repeatsAnnually: true };
  }

  const currentStartsOn = currentRepeatsAnnually
    ? null
    : storedDate(current?.starts_on ?? current?.scheduled_date);
  const currentEndsOn = currentRepeatsAnnually
    ? null
    : storedDate(current?.ends_on ?? current?.scheduled_date);
  let startsOn;
  let endsOn;

  if (data.startsOn === undefined && data.endsOn === undefined) {
    if (data.scheduledDate === undefined) {
      startsOn = currentStartsOn;
      endsOn = currentEndsOn;
    } else {
      const scheduledDate = optionalDate(data.scheduledDate, "Дата показу");
      startsOn = scheduledDate;
      endsOn = scheduledDate;
    }
  } else {
    startsOn = data.startsOn === undefined
      ? currentStartsOn
      : optionalDate(data.startsOn, "Початок показу");
    endsOn = data.endsOn === undefined
      ? (data.startsOn === undefined ? currentEndsOn : startsOn)
      : optionalDate(data.endsOn, "Кінець показу");
    if (startsOn && !endsOn) endsOn = startsOn;
  }

  if (!startsOn && endsOn) {
    throw new Error("Спочатку вкажіть дату початку показу");
  }
  if (startsOn && endsOn && startsOn > endsOn) {
    throw new Error("Дата завершення показу не може бути раніше дати початку");
  }
  return { startsOn, endsOn, repeatsAnnually: false };
}

async function readDailyBannerSelection(displayDate, db) {
  const result = await db.query(`
    SELECT selection.banner_id AS daily_banner_id,
      selection.selection_type AS daily_selection_type, banner.*
    FROM homepage_banner_daily_selections selection
    LEFT JOIN homepage_banners banner ON banner.id = selection.banner_id
    WHERE selection.display_date = $1::date`, [displayDate]);
  const row = result.rows[0];
  if (!row) return { exists: false, bannerId: null, selectionType: null, banner: null };
  return {
    exists: true,
    bannerId: row.daily_banner_id,
    selectionType: row.daily_selection_type,
    banner: row.daily_banner_id === null ? null : row,
  };
}

async function selectScheduledHomepageBanner(displayDate, db) {
  const scheduledResult = await db.query(`
    SELECT * FROM homepage_banners
    WHERE is_active = TRUE
      AND COALESCE(repeats_annually, FALSE) = FALSE
      AND starts_on IS NOT NULL
      AND ends_on IS NOT NULL
      AND starts_on <= $1::date
      AND ends_on >= $1::date
    ORDER BY starts_on DESC, ends_on ASC, updated_at DESC, id DESC
    LIMIT 1`, [displayDate]);
  if (scheduledResult.rows[0]) return scheduledResult.rows[0];

  const annualResult = await db.query(`
    SELECT * FROM homepage_banners
    WHERE is_active = TRUE
      AND repeats_annually = TRUE
      AND starts_on IS NOT NULL
      AND ends_on IS NOT NULL
    ORDER BY updated_at DESC, id DESC`, []);
  const annualBanner = annualResult.rows.find((row) =>
    annualDateIsWithin(displayDate, row.starts_on, row.ends_on));
  return annualBanner || null;
}

async function selectNextRotatingHomepageBanner(displayDate, db) {
  const result = await db.query(`
    WITH last_rotation AS (
      SELECT rotation_position
      FROM homepage_banner_daily_selections
      WHERE display_date < $1::date
        AND selection_type = 'ROTATION'
        AND rotation_position IS NOT NULL
      ORDER BY display_date DESC
      LIMIT 1
    )
    SELECT banner.*
    FROM homepage_banners banner
    CROSS JOIN (
      SELECT COALESCE((SELECT rotation_position FROM last_rotation), 0) AS last_id
    ) rotation
    WHERE banner.is_active = TRUE
      AND COALESCE(banner.repeats_annually, FALSE) = FALSE
      AND banner.starts_on IS NULL
      AND banner.ends_on IS NULL
    ORDER BY
      CASE WHEN banner.id > rotation.last_id THEN 0 ELSE 1 END,
      banner.id
    LIMIT 1`, [displayDate]);
  return result.rows[0] || null;
}

async function withBannerSelectionLock(db, work) {
  if (typeof db.connect !== "function") return work(db);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [BANNER_SELECTION_LOCK]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function dailySelectionIsCurrent(selection, scheduled, displayDate, db) {
  if (!selection.exists) return false;
  if (selection.selectionType === "EMPTY") {
    if (selection.banner || scheduled) return false;
    return !(await selectNextRotatingHomepageBanner(displayDate, db));
  }
  const banner = selection.banner;
  if (!banner || banner.is_active !== true) return false;
  if (scheduled) {
    return selection.selectionType === "SCHEDULED"
      && Number(banner.id) === Number(scheduled.id);
  }
  return selection.selectionType === "ROTATION"
    && !banner.starts_on && !banner.ends_on && !banner.repeats_annually;
}

export async function selectHomepageBanner(displayDate, db = pool) {
  const storedSelection = await readDailyBannerSelection(displayDate, db);
  if (storedSelection.exists) {
    const scheduled = await selectScheduledHomepageBanner(displayDate, db);
    if (await dailySelectionIsCurrent(storedSelection, scheduled, displayDate, db)) {
      return storedSelection.banner;
    }
  }

  return withBannerSelectionLock(db, async (client) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const selection = await readDailyBannerSelection(displayDate, client);
      const scheduled = await selectScheduledHomepageBanner(displayDate, client);
      if (await dailySelectionIsCurrent(selection, scheduled, displayDate, client)) {
        return selection.banner;
      }
      if (selection.exists) {
        await client.query(`
          DELETE FROM homepage_banner_daily_selections
          WHERE display_date = $1::date
            AND banner_id IS NOT DISTINCT FROM $2::bigint
            AND selection_type = $3`, [
          displayDate, selection.bannerId, selection.selectionType,
        ]);
      }
      const candidate = scheduled || await selectNextRotatingHomepageBanner(displayDate, client);
      const selectionType = scheduled ? "SCHEDULED" : candidate ? "ROTATION" : "EMPTY";
      const inserted = await client.query(`
        INSERT INTO homepage_banner_daily_selections(
          display_date, banner_id, selection_type, rotation_position
        )
        VALUES ($1::date, $2, $3, $4)
        ON CONFLICT (display_date) DO NOTHING
        RETURNING banner_id`, [
        displayDate,
        candidate?.id ?? null,
        selectionType,
        selectionType === "ROTATION" ? candidate.id : null,
      ]);
      if (inserted.rows[0]) return candidate;
    }
    throw new Error("Не вдалося погодити вибір банера на сьогодні");
  });
}

function bannerSelectionState(row) {
  if (!row) return null;
  const active = Boolean(row.is_active ?? row.isActive);
  const startsOn = storedDate(row.starts_on ?? row.startsOn ?? row.scheduled_date ?? row.scheduledDate);
  const endsOn = storedDate(row.ends_on ?? row.endsOn ?? row.scheduled_date ?? row.scheduledDate);
  const repeatsAnnually = Boolean(row.repeats_annually ?? row.repeatsAnnually);
  return {
    active,
    startsOn,
    endsOn,
    repeatsAnnually,
    kind: !active ? null : startsOn && endsOn ? "SCHEDULED" : "ROTATION",
  };
}

function scheduledOnDate(state, displayDate) {
  if (state?.kind !== "SCHEDULED") return false;
  return state.repeatsAnnually
    ? annualDateIsWithin(displayDate, state.startsOn, state.endsOn)
    : state.startsOn <= displayDate && displayDate <= state.endsOn;
}

async function invalidateAffectedDailySelections(beforeRow, afterRow, bannerId, db) {
  const before = bannerSelectionState(beforeRow);
  const after = bannerSelectionState(afterRow);
  if (before && after
    && before.active === after.active
    && before.startsOn === after.startsOn
    && before.endsOn === after.endsOn
    && before.repeatsAnnually === after.repeatsAnnually) return;

  const existing = await db.query(`
    SELECT display_date, banner_id, selection_type
    FROM homepage_banner_daily_selections
    WHERE display_date >= $1::date`, [homepageDateInKyiv()]);
  const affectedDates = existing.rows.filter((row) => {
    const date = storedDate(row.display_date);
    if (Number(row.banner_id) === Number(bannerId)) return true;
    if (scheduledOnDate(before, date) || scheduledOnDate(after, date)) return true;
    return after?.kind === "ROTATION" && before?.kind !== "ROTATION"
      && row.selection_type === "EMPTY";
  }).map((row) => storedDate(row.display_date));
  if (affectedDates.length) {
    await db.query(`DELETE FROM homepage_banner_daily_selections
      WHERE display_date = ANY($1::date[])`, [affectedDates]);
  }
}

function storageConfig() {
  const config = {
    endpoint: process.env.R2_ENDPOINT,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    bucket: process.env.R2_BUCKET,
    publicBaseUrl: String(process.env.R2_PUBLIC_BASE_URL || "").replace(/\/$/, ""),
  };
  if (Object.values(config).some((value) => !value)) {
    throw new Error("Сховище зображень ще не налаштоване. Перевірте R2-змінні середовища.");
  }
  return config;
}

function storageClient(config) {
  return new S3Client({
    region: "auto",
    endpoint: config.endpoint,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
}

async function uploadBannerImage(file, slot) {
  if (!file) throw new Error(`Завантажте зображення для ${slot}`);
  const extension = MIME_EXTENSIONS.get(file.mimetype);
  if (!extension) throw new Error("Банери підтримують формати JPG, PNG та WEBP");
  const config = storageConfig();
  const storageKey = `homepage/banners/${randomUUID()}-${slot}${extension}`;
  await storageClient(config).send(new PutObjectCommand({
    Bucket: config.bucket,
    Key: storageKey,
    Body: file.buffer,
    ContentType: file.mimetype,
    CacheControl: "public, max-age=31536000, immutable",
  }));
  return { storageKey, url: `${config.publicBaseUrl}/${storageKey}` };
}

async function removeStorageObjects(keys) {
  const storageKeys = [...new Set(keys.filter(Boolean))];
  if (!storageKeys.length) return;
  const config = storageConfig();
  const client = storageClient(config);
  await Promise.allSettled(storageKeys.map((key) => client.send(new DeleteObjectCommand({
    Bucket: config.bucket,
    Key: key,
  }))));
}

function filesBySlot(files = []) {
  return Object.fromEntries(IMAGE_FIELDS.map((slot) => [
    slot,
    files.find((file) => file.fieldname === `${slot}Image`) || null,
  ]));
}

function presentBanner(row, locale) {
  if (!row) return null;
  const english = locale === "en";
  const russian = locale === "ru";
  return {
    id: Number(row.id),
    scheduledDate: row.scheduled_date || null,
    startsOn: row.starts_on || row.scheduled_date || null,
    endsOn: row.ends_on || row.scheduled_date || null,
    repeatsAnnually: Boolean(row.repeats_annually),
    annualStartsOn: row.repeats_annually
      ? annualDisplayDate(row.starts_on || row.scheduled_date)
      : null,
    annualEndsOn: row.repeats_annually
      ? annualDisplayDate(row.ends_on || row.scheduled_date)
      : null,
    showDailyFactLabel: row.show_daily_fact_label !== false,
    title: english
      ? row.title_en
      : russian
        ? row.title_ru || row.title_uk
        : row.title_uk,
    description: english
      ? row.description_en
      : russian
        ? row.description_ru || row.description_uk
        : row.description_uk,
    images: {
      desktop: row.desktop_image_url,
      tablet: row.tablet_image_url,
      mobile: row.mobile_image_url,
    },
  };
}

function presentAdminBanner(row) {
  return {
    id: Number(row.id),
    scheduledDate: row.scheduled_date || null,
    startsOn: row.starts_on || row.scheduled_date || null,
    endsOn: row.ends_on || row.scheduled_date || null,
    repeatsAnnually: Boolean(row.repeats_annually),
    annualStartsOn: row.repeats_annually
      ? annualDisplayDate(row.starts_on || row.scheduled_date)
      : null,
    annualEndsOn: row.repeats_annually
      ? annualDisplayDate(row.ends_on || row.scheduled_date)
      : null,
    showDailyFactLabel: row.show_daily_fact_label !== false,
    titleUk: row.title_uk,
    descriptionUk: row.description_uk,
    titleEn: row.title_en,
    descriptionEn: row.description_en,
    titleRu: row.title_ru || row.title_uk,
    descriptionRu: row.description_ru || row.description_uk,
    images: {
      desktop: row.desktop_image_url,
      tablet: row.tablet_image_url,
      mobile: row.mobile_image_url,
    },
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function bannerValues(data, current = null) {
  const period = bannerPeriod(data, current);
  return {
    ...period,
    scheduledDate: !period.repeatsAnnually
      && period.startsOn
      && period.startsOn === period.endsOn
      ? period.startsOn
      : null,
    titleUk: data.titleUk === undefined
      ? current?.title_uk
      : cleanText(data.titleUk, "Заголовок українською", 180),
    descriptionUk: data.descriptionUk === undefined
      ? current?.description_uk
      : cleanText(data.descriptionUk, "Опис українською", 1200),
    titleEn: data.titleEn === undefined
      ? current?.title_en
      : cleanText(data.titleEn, "Заголовок англійською", 180),
    descriptionEn: data.descriptionEn === undefined
      ? current?.description_en
      : cleanText(data.descriptionEn, "Опис англійською", 1200),
    titleRu: data.titleRu === undefined
      ? current?.title_ru || current?.title_uk
      : cleanText(data.titleRu, "Заголовок російською", 180),
    descriptionRu: data.descriptionRu === undefined
      ? current?.description_ru || current?.description_uk
      : cleanText(data.descriptionRu, "Опис російською", 1200),
    showDailyFactLabel: optionalBoolean(
      data.showDailyFactLabel,
      current?.show_daily_fact_label === undefined
        ? true
        : Boolean(current.show_daily_fact_label),
    ),
    isActive: optionalBoolean(data.isActive, current ? Boolean(current.is_active) : true),
  };
}

async function ensureBannerPeriodAvailable(values, excludedId = null, db = pool) {
  if (!values.isActive || !values.startsOn || !values.endsOn) return;
  if (values.repeatsAnnually) {
    const result = await db.query(`
      SELECT id, starts_on, ends_on FROM homepage_banners
      WHERE is_active = TRUE
        AND repeats_annually = TRUE
        AND starts_on IS NOT NULL
        AND ends_on IS NOT NULL
        AND ($1::bigint IS NULL OR id <> $1::bigint)`, [excludedId]);
    const overlap = result.rows.some((row) => annualPeriodsOverlap(
      values.startsOn,
      values.endsOn,
      row.starts_on,
      row.ends_on,
    ));
    if (overlap) {
      throw new Error("Обраний щорічний період перетинається з іншим активним щорічним банером");
    }
    return;
  }
  const result = await db.query(`
    SELECT id FROM homepage_banners
    WHERE is_active = TRUE
      AND COALESCE(repeats_annually, FALSE) = FALSE
      AND starts_on IS NOT NULL
      AND ends_on IS NOT NULL
      AND starts_on <= $2::date
      AND ends_on >= $1::date
      AND ($3::bigint IS NULL OR id <> $3::bigint)
    LIMIT 1`, [values.startsOn, values.endsOn, excludedId]);
  if (result.rows[0]) {
    throw new Error("Обраний період перетинається з іншим активним банером");
  }
}

async function findProduct(article, db = pool) {
  const raw = cleanText(article, "Артикул", 120);
  const normalized = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const result = await db.query(`
    SELECT p.id, p.article, p.name
    FROM products p
    WHERE p.is_active = TRUE
      AND (
        UPPER(COALESCE(p.article_normalized, '')) = $1
        OR UPPER(REGEXP_REPLACE(p.article, '[^A-Za-z0-9]', '', 'g')) = $1
        OR UPPER(p.article) = UPPER($2)
      )
    ORDER BY CASE WHEN UPPER(p.article) = UPPER($2) THEN 0 ELSE 1 END, p.id
    LIMIT 1`, [normalized, raw]);
  if (!result.rows[0]) throw new Error("Товар із таким артикулом не знайдено");
  return result.rows[0];
}

function featureValues(data, current = null) {
  const featureType = String(data.featureType ?? current?.feature_type ?? "").toUpperCase();
  if (!new Set(["PROMOTION", "NEW"]).has(featureType)) {
    throw new Error("Оберіть тип «Акція» або «Новинка»");
  }
  const rawDiscount = data.discountPercent === undefined
    ? current?.discount_percent
    : data.discountPercent;
  const discount = rawDiscount === null || rawDiscount === undefined || rawDiscount === ""
    ? null
    : Number(rawDiscount);
  if (discount !== null && (!Number.isFinite(discount) || discount <= 0 || discount >= 100)) {
    throw new Error("Знижка має бути від 0,01% до 99,99%");
  }
  const sortOrder = Number(data.sortOrder ?? current?.sort_order ?? 100);
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 100000) {
    throw new Error("Порядок показу має бути цілим числом від 0 до 100000");
  }
  return {
    featureType,
    discountPercent: featureType === "PROMOTION" ? discount : null,
    startsOn: data.startsOn === undefined
      ? current?.starts_on ?? null
      : optionalDate(data.startsOn, "Початок показу"),
    endsOn: data.endsOn === undefined
      ? current?.ends_on ?? null
      : optionalDate(data.endsOn, "Кінець показу"),
    sortOrder,
    isPositionFixed: optionalBoolean(data.isPositionFixed, current?.is_position_fixed !== false),
    isActive: optionalBoolean(data.isActive, current ? Boolean(current.is_active) : true),
  };
}

function presentAdminFeature(row) {
  return {
    id: Number(row.id),
    featureType: row.feature_type,
    article: row.article,
    productName: row.name,
    imageUrl: row.image_url || row.image_variant?.url || null,
    discountPercent: row.discount_percent === null ? null : Number(row.discount_percent),
    startsOn: row.starts_on || null,
    endsOn: row.ends_on || null,
    sortOrder: Number(row.sort_order),
    isPositionFixed: row.is_position_fixed !== false,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function listFeatureRows(where, values, db = pool) {
  const result = await db.query(`
    SELECT f.*, p.article, p.article_normalized, p.name, p.primary_image_alias,
      COALESCE(b.name, pm.name) AS brand,
      (SELECT pt.name FROM product_translations pt
       WHERE pt.product_id = p.id AND pt.language_code = 'uk' LIMIT 1) AS name_uk,
      (SELECT pt.provider FROM product_translations pt
       WHERE pt.product_id = p.id AND pt.language_code = 'uk' LIMIT 1) AS name_uk_provider,
      (SELECT pt.name FROM product_translations pt
       WHERE pt.product_id = p.id AND pt.language_code = 'en' LIMIT 1) AS name_en,
      (SELECT pt.provider FROM product_translations pt
       WHERE pt.product_id = p.id AND pt.language_code = 'en' LIMIT 1) AS name_en_provider,
      (SELECT pt.name FROM product_translations pt
       WHERE pt.product_id = p.id AND pt.language_code = 'ru' LIMIT 1) AS name_ru,
      (SELECT pt.provider FROM product_translations pt
       WHERE pt.product_id = p.id AND pt.language_code = 'ru' LIMIT 1) AS name_ru_provider,
      CASE WHEN EXISTS (
        SELECT 1 FROM product_translations pt
        WHERE pt.product_id = p.id AND pt.provider = 'MANUAL' AND pt.name = p.name
      ) THEN 'MANUAL' ELSE NULL END AS name_provider,
      (SELECT ${PublicProductImageService.sql("pi")} FROM product_images pi WHERE pi.product_id = p.id
       ORDER BY pi.priority, pi.id LIMIT 1) AS image_variant
    FROM homepage_product_features f
    JOIN products p ON p.id = f.product_id
    LEFT JOIN brands b ON b.id = p.brand_id
    LEFT JOIN part_manufacturers pm ON pm.id = p.manufacturer_id
    ${where}
    ORDER BY f.sort_order, f.id`, values);
  return result.rows;
}

export const HomepageContentService = {
  async getPublic({
    locale: requestedLocale,
    userId = null,
    date = null,
    availabilityContext = null,
  } = {}, db = pool) {
    const locale = normalizeLocale(requestedLocale);
    const displayDate = optionalDate(date, "Дата") || homepageDateInKyiv();
    const [bannerRow, featureRows, pricingContext] = await Promise.all([
      selectHomepageBanner(displayDate, db),
      listFeatureRows(`WHERE f.is_active = TRUE
        AND p.is_active = TRUE
        AND (f.starts_on IS NULL OR f.starts_on <= $1::date)
        AND (f.ends_on IS NULL OR f.ends_on >= $1::date)`, [displayDate], db),
      CustomerPricingService.getContext(userId, db),
    ]);

    const offersByProductId = await OfferService.getOffersByProductIds(
      featureRows.map((row) => row.product_id),
      pricingContext,
      locale,
      availabilityContext,
    );
    const features = rotateHomepageFeatures(featureRows, displayDate).map((row) => {
      const offers = offersByProductId.get(Number(row.product_id)) || [];
      const availableOffer = offers
        .filter((item) => item.isAvailable && item.retailPrice !== null)
        .sort((first, second) => Number(first.retailPrice) - Number(second.retailPrice))[0] || null;
      const reservedOffer = offers
        .filter((item) => (
          item.availabilityStatus === "RESERVED"
          || item.availabilityStatus === "RESERVED_FOR_YOU"
        ) && item.retailPrice !== null)
        .sort((first, second) => Number(first.retailPrice) - Number(second.retailPrice))[0] || null;
      const offer = availableOffer || reservedOffer;
      const localizedName = row[`name_${locale}`] || row.name_uk || row.name;
      const localizedProvider = row[`name_${locale}`]
        ? row[`name_${locale}_provider`]
        : row.name_uk
          ? row.name_uk_provider
          : row.name_provider;
      const name = publicProductName(localizedName, localizedProvider);
      const image = ProductPlaceholderService.getProductImage({
        ...row,
        name,
        imageUrl: row.image_variant?.url || row.image_url,
        imageVariants: row.image_variant ? [row.image_variant] : [],
      });
      return {
        id: Number(row.id),
        featureType: row.feature_type,
        discountPercent: row.discount_percent === null ? null : Number(row.discount_percent),
        product: {
          id: Number(row.product_id),
          article: row.article,
          name,
          imageUrl: image.imageUrl,
          imageVariant: image.imageVariant,
          hasRealImage: image.hasRealImage,
          isPlaceholder: image.isPlaceholder,
        },
        offer: offer ? {
          id: offer.id,
          price: offer.retailPrice,
          sourceType: offer.sourceType,
          warehouseCity: offer.sourceType === "OWN_STOCK" ? offer.warehouseCity ?? null : null,
          isAvailable: offer.isAvailable,
          availabilityStatus: offer.availabilityStatus,
          reservationExpiresAt: offer.reservationExpiresAt,
        } : null,
      };
    });

    return {
      date: displayDate,
      locale,
      banner: presentBanner(bannerRow, locale),
      features,
    };
  },

  async listBanners(db = pool) {
    const result = await db.query(`SELECT * FROM homepage_banners
      ORDER BY repeats_annually DESC, starts_on DESC NULLS LAST,
        ends_on DESC NULLS LAST, updated_at DESC, id DESC`);
    return result.rows.map(presentAdminBanner);
  },

  async createBanner(data, files, userId, db = pool) {
    const values = bannerValues(data);
    await ensureBannerPeriodAvailable(values, null, db);
    const bySlot = filesBySlot(files);
    const uploaded = {};
    try {
      for (const slot of IMAGE_FIELDS) uploaded[slot] = await uploadBannerImage(bySlot[slot], slot);
      const result = await withBannerSelectionLock(db, async (client) => {
        await ensureBannerPeriodAvailable(values, null, client);
        const inserted = await client.query(`
        INSERT INTO homepage_banners(
          scheduled_date, starts_on, ends_on, repeats_annually,
          title_uk, description_uk, title_en, description_en,
          title_ru, description_ru,
          desktop_image_url, tablet_image_url, mobile_image_url,
          desktop_storage_key, tablet_storage_key, mobile_storage_key,
          is_active, show_daily_fact_label, created_by, updated_by
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$19)
        RETURNING *`, [
        values.scheduledDate, values.startsOn, values.endsOn, values.repeatsAnnually,
        values.titleUk, values.descriptionUk,
        values.titleEn, values.descriptionEn,
        values.titleRu, values.descriptionRu,
        uploaded.desktop.url, uploaded.tablet.url, uploaded.mobile.url,
        uploaded.desktop.storageKey, uploaded.tablet.storageKey, uploaded.mobile.storageKey,
        values.isActive, values.showDailyFactLabel, positiveId(userId, "користувач"),
        ]);
        await invalidateAffectedDailySelections(null, values, inserted.rows[0].id, client);
        return inserted;
      });
      return presentAdminBanner(result.rows[0]);
    } catch (error) {
      await removeStorageObjects(Object.values(uploaded).map((item) => item?.storageKey));
      throw error;
    }
  },

  async updateBanner(bannerId, data, files, userId, db = pool) {
    const id = positiveId(bannerId, "номер банера");
    const currentResult = await db.query("SELECT * FROM homepage_banners WHERE id = $1", [id]);
    const current = currentResult.rows[0];
    if (!current) throw new Error("Банер не знайдено");
    const values = bannerValues(data, current);
    await ensureBannerPeriodAvailable(values, id, db);
    const bySlot = filesBySlot(files);
    const uploaded = {};
    try {
      for (const slot of IMAGE_FIELDS) {
        if (bySlot[slot]) uploaded[slot] = await uploadBannerImage(bySlot[slot], slot);
      }
      const result = await withBannerSelectionLock(db, async (client) => {
        await ensureBannerPeriodAvailable(values, id, client);
        const updated = await client.query(`
        UPDATE homepage_banners SET
          scheduled_date=$2, starts_on=$3, ends_on=$4, repeats_annually=$5,
          title_uk=$6, description_uk=$7,
          title_en=$8, description_en=$9,
          title_ru=$10, description_ru=$11,
          desktop_image_url=$12, tablet_image_url=$13, mobile_image_url=$14,
          desktop_storage_key=$15, tablet_storage_key=$16, mobile_storage_key=$17,
          is_active=$18, show_daily_fact_label=$19,
          updated_by=$20, updated_at=CURRENT_TIMESTAMP
        WHERE id=$1 RETURNING *`, [
        id, values.scheduledDate, values.startsOn, values.endsOn, values.repeatsAnnually,
        values.titleUk, values.descriptionUk,
        values.titleEn, values.descriptionEn,
        values.titleRu, values.descriptionRu,
        uploaded.desktop?.url || current.desktop_image_url,
        uploaded.tablet?.url || current.tablet_image_url,
        uploaded.mobile?.url || current.mobile_image_url,
        uploaded.desktop?.storageKey || current.desktop_storage_key,
        uploaded.tablet?.storageKey || current.tablet_storage_key,
        uploaded.mobile?.storageKey || current.mobile_storage_key,
        values.isActive, values.showDailyFactLabel, positiveId(userId, "користувач"),
        ]);
        await invalidateAffectedDailySelections(current, values, id, client);
        return updated;
      });
      await removeStorageObjects(IMAGE_FIELDS
        .filter((slot) => uploaded[slot])
        .map((slot) => current[`${slot}_storage_key`]));
      return presentAdminBanner(result.rows[0]);
    } catch (error) {
      await removeStorageObjects(Object.values(uploaded).map((item) => item?.storageKey));
      throw error;
    }
  },

  async deleteBanner(bannerId, db = pool) {
    const id = positiveId(bannerId, "номер банера");
    const row = await withBannerSelectionLock(db, async (client) => {
      const current = (await client.query("SELECT * FROM homepage_banners WHERE id = $1", [id])).rows[0];
      if (!current) throw new Error("Банер не знайдено");
      await invalidateAffectedDailySelections(current, null, id, client);
      return (await client.query("DELETE FROM homepage_banners WHERE id=$1 RETURNING *", [id])).rows[0];
    });
    await removeStorageObjects(IMAGE_FIELDS.map((slot) => row[`${slot}_storage_key`]));
  },

  async listFeatures(db = pool) {
    return (await listFeatureRows("", [], db)).map(presentAdminFeature);
  },

  async createFeature(data, userId, db = pool) {
    const product = await findProduct(data.article, db);
    const values = featureValues(data);
    const result = await db.query(`
      INSERT INTO homepage_product_features(
        feature_type, product_id, discount_percent, starts_on, ends_on,
        sort_order, is_position_fixed, is_active, created_by, updated_by
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)
      RETURNING id`, [
      values.featureType, product.id, values.discountPercent, values.startsOn,
      values.endsOn, values.sortOrder, values.isPositionFixed, values.isActive,
      positiveId(userId, "користувач"),
    ]);
    const rows = await listFeatureRows("WHERE f.id=$1", [result.rows[0].id], db);
    return presentAdminFeature(rows[0]);
  },

  async updateFeature(featureId, data, userId, db = pool) {
    const id = positiveId(featureId, "номер добірки");
    const currentResult = await db.query("SELECT * FROM homepage_product_features WHERE id=$1", [id]);
    const current = currentResult.rows[0];
    if (!current) throw new Error("Елемент добірки не знайдено");
    const values = featureValues(data, current);
    const product = data.article === undefined
      ? { id: current.product_id }
      : await findProduct(data.article, db);
    await db.query(`UPDATE homepage_product_features SET
      feature_type=$2, product_id=$3, discount_percent=$4,
      starts_on=$5, ends_on=$6, sort_order=$7, is_position_fixed=$8, is_active=$9,
      updated_by=$10, updated_at=CURRENT_TIMESTAMP
      WHERE id=$1`, [
      id, values.featureType, product.id, values.discountPercent,
      values.startsOn, values.endsOn, values.sortOrder, values.isPositionFixed, values.isActive,
      positiveId(userId, "користувач"),
    ]);
    const rows = await listFeatureRows("WHERE f.id=$1", [id], db);
    return presentAdminFeature(rows[0]);
  },

  async deleteFeature(featureId, db = pool) {
    const result = await db.query("DELETE FROM homepage_product_features WHERE id=$1 RETURNING id", [
      positiveId(featureId, "номер добірки"),
    ]);
    if (!result.rows[0]) throw new Error("Елемент добірки не знайдено");
  },
};
