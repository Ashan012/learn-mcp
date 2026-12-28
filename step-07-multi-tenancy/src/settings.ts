import { env } from "cloudflare:workers";
import { forTenant } from "./db";
import { tenantKey, type TenantContext } from "./tenant";

export const DEFAULT_SETTINGS = {
  currency: "PKR",
  fiscalYearStartMonth: 7,
  salesThreshold: 0,
};

export type CompanySettings = typeof DEFAULT_SETTINGS;

const CACHE_TTL_SECONDS = 60 * 60;

type SettingsRow = {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: string;
};

function fromRow(row: SettingsRow): CompanySettings {
  return {
    currency: row.currency,
    fiscalYearStartMonth: Number(row.fiscal_year_start_month),
    salesThreshold: Number(row.sales_threshold),
  };
}

function isSettings(value: unknown): value is CompanySettings {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<CompanySettings>;
  return (
    typeof candidate.currency === "string" &&
    typeof candidate.fiscalYearStartMonth === "number" &&
    typeof candidate.salesThreshold === "number"
  );
}

/**
 * Reads a company's settings, from the KV cache under org:<orgId>:settings
 * when present, otherwise from its own database. A company that has never
 * saved settings gets the defaults.
 */
export async function readSettings(ctx: TenantContext): Promise<CompanySettings> {
  const key = tenantKey(ctx, "settings");
  const cached = await env.SETTINGS_KV.get(key, "json");
  if (isSettings(cached)) return cached;

  const settings = await forTenant(ctx, async (client) => {
    const result = await client.query<SettingsRow>(
      `SELECT currency, fiscal_year_start_month, sales_threshold
       FROM public.company_settings WHERE org_id = $1`,
      [ctx.orgId],
    );
    return result.rows[0] ? fromRow(result.rows[0]) : { ...DEFAULT_SETTINGS };
  });

  await env.SETTINGS_KV.put(key, JSON.stringify(settings), {
    expirationTtl: CACHE_TTL_SECONDS,
  });
  return settings;
}

/**
 * Saves a company's settings in its own database and clears the cache entry,
 * so the next read sees the change at once.
 */
export async function writeSettings(
  ctx: TenantContext,
  patch: Partial<CompanySettings>,
): Promise<CompanySettings> {
  const current = await forTenant(ctx, async (client) => {
    const result = await client.query<SettingsRow>(
      `SELECT currency, fiscal_year_start_month, sales_threshold
       FROM public.company_settings WHERE org_id = $1`,
      [ctx.orgId],
    );
    return result.rows[0] ? fromRow(result.rows[0]) : { ...DEFAULT_SETTINGS };
  });

  const next: CompanySettings = { ...current, ...patch };

  await forTenant(ctx, async (client) => {
    await client.query(
      `INSERT INTO public.company_settings
         (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, now(), $5)
       ON CONFLICT (org_id) DO UPDATE SET
         currency = EXCLUDED.currency,
         fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
         sales_threshold = EXCLUDED.sales_threshold,
         updated_at = now(),
         updated_by = EXCLUDED.updated_by`,
      [
        ctx.orgId,
        next.currency,
        next.fiscalYearStartMonth,
        next.salesThreshold,
        ctx.userId,
      ],
    );
  });

  await env.SETTINGS_KV.delete(tenantKey(ctx, "settings"));
  return next;
}
