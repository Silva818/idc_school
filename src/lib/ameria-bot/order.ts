import "server-only";

export const pilot = 53928252;
// Railway used crypto.randomUUID() (v4). New checkouts use a reserved
// application-specific UUIDv8 layout; no cutover time or historical backfill.
export const checkoutId = /^[a-f0-9]{8}-[a-f0-9]{4}-8b01-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

const studios = {
  light: "calisthenics_light",
  classic: "calisthenics_classic",
  pullups: "pullups_for_ladies",
  handstand: "handstand",
};

// Server allowlist for the existing bot menu. Never accept a client price.
const tariffs = {
  short1: { lessons: 1, EUR: 11, USD: 13 },
  short12: { lessons: 12, EUR: 108, USD: 132 },
  long12: { lessons: 12, EUR: 120, USD: 144 },
  long36: { lessons: 36, EUR: 288, USD: 360 },
};

function hasKey<T extends object>(obj: T, key: unknown): key is keyof T {
  return typeof key === "string" && Object.prototype.hasOwnProperty.call(obj, key);
}

export function parseOrder(body: Record<string, unknown>) {
  const { checkoutId: id, course, tariffId, currency, tgId, fullName, email } = body;
  if (Object.keys(body).some(k => !["checkoutId", "course", "tariffId", "currency", "tgId", "fullName", "email"].includes(k)) ||
      tgId !== pilot || typeof id !== "string" || !checkoutId.test(id) ||
      !hasKey(studios, course) || !hasKey(tariffs, tariffId) ||
      (currency !== "EUR" && currency !== "USD") ||
      typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      (fullName != null && (typeof fullName !== "string" || fullName.length > 200))) return null;

  const lessons = tariffs[tariffId].lessons;
  const sum = tariffs[tariffId][currency];
  return {
    id, tgid: tgId, email: email.trim().toLowerCase(), fi: fullName?.trim() || null,
    source_channel: "telegram_bot", payment_provider: "ameria", format: "ds",
    studio_slug: studios[course], course_name: `ds_${currency.toLowerCase()}_${course}`,
    tag: tariffId, tariff_label: `${lessons} lessons — ${sum} ${currency}`,
    locale: "ru", currency, sum, lessons, price_per_lesson: sum / lessons,
  } as const;
}

export type Order = NonNullable<ReturnType<typeof parseOrder>>;
export type Purchase = Order & {
  status: string;
  created_time: string;
  id_payment: string | null;
  paid_at: string | null;
  processed_at: string | null;
};
