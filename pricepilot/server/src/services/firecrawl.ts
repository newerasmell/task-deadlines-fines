// Paid page reads through Firecrawl (market check, step 2). Every request
// is logged in FirecrawlCall and checked against our own monthly ceiling
// BEFORE it is sent, so a check can never spend past the cap — it stops
// with a clear message instead. The key only ever comes from the
// FIRECRAWL_API_KEY env var.
import { env } from "../lib/env";
import { sleep } from "../lib/httpClient";
import { MarketError } from "../lib/marketMatch";
import { prisma } from "../lib/prisma";

// Overridable only so tests can stand in for Firecrawl locally.
const ENDPOINT = process.env.FIRECRAWL_API_URL ?? "https://api.firecrawl.dev/v2/scrape";
export const RAW_PAGE_CREDITS = 1;
export const AI_PAGE_CREDITS = 5; // 1 + 4 for JSON (AI) extraction

export class FirecrawlCapError extends MarketError {}

function monthStart(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

export async function creditsUsedThisMonth(): Promise<number> {
  const sum = await prisma.firecrawlCall.aggregate({ where: { createdAt: { gte: monthStart() } }, _sum: { credits: true } });
  return sum._sum.credits ?? 0;
}

export async function firecrawlStatus() {
  const used = await creditsUsedThisMonth();
  return {
    configured: Boolean(env.firecrawlApiKey),
    used,
    cap: env.firecrawlMonthlyCredits,
    confirmAbove: env.firecrawlConfirmAbove,
  };
}

let lastCallAt = 0;

export interface PageRead {
  html: string | null;
  json: unknown;
  statusCode: number | null;
  credits: number;
}

/**
 * One page through Firecrawl: raw HTML (1 credit), or AI extraction with a
 * JSON schema (5 credits). `counter` gets the credits added as they're spent.
 */
export async function readPage(params: {
  url: string;
  storeId: string;
  sourceId: string;
  country?: string | null;
  ai?: { prompt: string; schema: object };
  counter: { credits: number };
}): Promise<PageRead> {
  const { url, storeId, sourceId, ai, counter } = params;
  if (!env.firecrawlApiKey) throw new MarketError("Няма ключ за Firecrawl (FIRECRAWL_API_KEY в Render).");
  const cost = ai ? AI_PAGE_CREDITS : RAW_PAGE_CREDITS;
  const used = await creditsUsedThisMonth();
  if (used + cost > env.firecrawlMonthlyCredits) {
    throw new FirecrawlCapError(`Месечният таван от ${env.firecrawlMonthlyCredits} кредита Firecrawl е достигнат (${used} използвани).`);
  }

  const wait = lastCallAt + env.firecrawlMinIntervalMs - Date.now();
  if (wait > 0) await sleep(wait);

  const body = {
    url,
    formats: ai ? [{ type: "json", prompt: ai.prompt, schema: ai.schema }] : ["rawHtml"],
    onlyMainContent: false,
    timeout: 60000,
    maxAge: 6 * 60 * 60 * 1000, // a page read in the last 6h is fine (and still 1 credit)
    ...(params.country && /^[A-Z]{2}$/.test(params.country) ? { location: { country: params.country } } : {}),
  };

  const send = async () => {
    lastCallAt = Date.now();
    return fetch(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.firecrawlApiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90000),
    });
  };

  let res: Response;
  try {
    res = await send();
    if (res.status === 429) {
      await sleep(30000); // our pace was too fast for the plan: once more after a pause
      res = await send();
    }
  } catch (err) {
    await prisma.firecrawlCall.create({ data: { storeId, sourceId, url, credits: 0, status: "error", error: "network" } });
    throw new MarketError(`Firecrawl не отговаря (${err instanceof Error ? err.name : "грешка"}).`);
  }

  const data = (await res.json().catch(() => null)) as {
    success?: boolean;
    error?: string;
    data?: { rawHtml?: string; json?: unknown; metadata?: { statusCode?: number } };
  } | null;

  if (!res.ok || !data?.success) {
    // Firecrawl doesn't bill a request it couldn't serve.
    const why =
      res.status === 401 ? "ключът не е валиден" : res.status === 402 ? "кредитите в Firecrawl са свършили" : data?.error ?? `HTTP ${res.status}`;
    await prisma.firecrawlCall.create({ data: { storeId, sourceId, url, credits: 0, status: "error", error: why.slice(0, 300) } });
    if (res.status === 401 || res.status === 402) throw new FirecrawlCapError(`Firecrawl: ${why}.`);
    throw new MarketError(`Firecrawl: ${why}.`);
  }

  const statusCode = data.data?.metadata?.statusCode ?? null;
  // A page the site blocked (401/403/429) isn't billed by Firecrawl.
  const credits = statusCode === 401 || statusCode === 403 || statusCode === 429 ? 0 : cost;
  await prisma.firecrawlCall.create({ data: { storeId, sourceId, url, credits, status: "ok" } });
  counter.credits += credits;
  if (statusCode === 401 || statusCode === 403 || statusCode === 429) {
    throw new MarketError(`Сайтът отказа достъп (HTTP ${statusCode}).`);
  }
  return { html: data.data?.rawHtml ?? null, json: data.data?.json ?? null, statusCode, credits };
}
