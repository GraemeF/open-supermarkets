import axios, { AxiosInstance, AxiosResponse } from 'axios';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import {
  GroceryProvider, Product, Basket, BasketItem, DeliverySlot, Order, OrderedProduct, PlacedOrder, PlacedOrderLine,
  SearchOptions,
} from './types';
import { perUnit, sumKnown, toPrice, toStock } from './normalise';

/**
 * Ocado provider — rebuilt 2026-07 against Ocado's current internal web-app
 * JSON API (the old `/api/search/v1/*` / `/api/trolley/v1/*` REST endpoints
 * were removed when Ocado became a client-side SPA — see issue #5).
 *
 * Verified live endpoints (all relative to https://www.ocado.com):
 *   GET  /api/cart/v1/carts/active?cartProductSorting=CATEGORIES   read trolley
 *   POST /api/cart/v1/carts/active/apply-quantity?...              write trolley
 *        body: [{ productId: "<uuid>", quantity: <DELTA> }]
 *        — quantity is a DELTA: +N adds, -N removes, 0 is a silent no-op.
 *        To delete a line entirely send -currentQty.
 *   PUT  /api/webproductpagews/v6/products                         product info
 *        body: ["<uuid>", ...] (batch) — name, price, available, ratingSummary
 *
 * Auth model:
 *   - Session cookies (Playwright login or cookie import) sent as Cookie header.
 *   - Writes additionally require header `x-csrf-token`. The token is embedded
 *     in every page's HTML initial-state blob: "csrf":{"token":"..."}.
 *     It is session-scoped and reusable; on 403 re-scrape once and retry.
 *   - AWS WAF challenges search and listing pages once the session's
 *     `aws-waf-token` is a few minutes old. The provider then renews the
 *     token in headless Chromium and retries once.
 *
 * Product identity: the API addresses products by UUID (`productId`), NOT the
 * numeric SKU in /products/slug/<sku> URLs. Search returns UUIDs; use those
 * for all basket operations.
 *
 * Not yet reverse-engineered (contributions welcome): slot booking and
 * checkout — booking sits behind AWS WAF bot detection. Those two methods
 * throw a clear error; everything else (search, browse, favourites, basket,
 * slots, orders, regulars) works.
 */

const BASE_URL = 'https://www.ocado.com';
const CART_URL = '/api/cart/v1/carts/active?cartProductSorting=CATEGORIES';
const APPLY_QTY_URL = '/api/cart/v1/carts/active/apply-quantity?cartProductSorting=CATEGORIES';
const PRODUCTS_URL = '/api/webproductpagews/v6/products';

const SESSION_DIR = path.join(os.homedir(), '.ocado');
const SESSION_FILE = path.join(SESSION_DIR, 'session.json');

export const USER_AGENT = 'open-supermarkets (+https://github.com/GraemeF/open-supermarkets)';
const OCADO_DOMAIN = 'ocado.com';

const NOT_IMPLEMENTED_YET =
  'Ocado slot booking and checkout have not been reverse-engineered ' +
  '(capturing them requires performing a real booking). Everything else ' +
  'works: login, search, browse, favourites, basket, slots, orders.';

/** Verbatim GraphQL query Ocado's SPA uses for order history. */
const COMPLETED_ORDERS_QUERY = `query GetCompletedOrders($first: Int!, $after: String) {
  completedOrders(first: $first, after: $after) {
    retentionPeriod
    pageInfo { endCursor hasNextPage __typename }
    edges {
      node {
        orderId
        status
        region { retailerRegionId regionId __typename }
        prices { total { currency amount __typename } __typename }
        recurringOrderDefinition { name __typename }
        slot {
          __typename
          ... on InternalOrderSlot {
            start end type shippingGroupType
            carrier { carrierId __typename }
            externalLocker { externalLockerId __typename }
            deliveryDestination { deliveryMethod name address { timeZone __typename } __typename }
            __typename
          }
          ... on ImportedOrderSlot { start end name timeZone __typename }
        }
        __typename
      }
      __typename
    }
    __typename
  }
}`;

interface OcadoSession {
  cookies: any[];
  savedAt: string;
}

/** Renews Ocado's AWS WAF token from a session's cookies, answering with the cookies to use next. */
export type WafTokenRenewer = (cookies: any[]) => Promise<any[]>;

const WAF_TOKEN = 'aws-waf-token';
const WAF_RENEWAL_TIMEOUT_MS = 20_000;
const WAF_RETRIED = 'ocadoWafRetried';

/**
 * AWS WAF answers a request it wants a browser to prove itself on with 202
 * and `x-amzn-waf-action: challenge` instead of the page. A token passes only
 * for a few minutes after a browser last ran Ocado's challenge script, so an
 * imported session's token soon stops passing.
 */
export function isWafChallenge(res: { status: number; headers: any }): boolean {
  return res.status === 202 &&
    String(res.headers?.['x-amzn-waf-action'] ?? '').toLowerCase() === 'challenge';
}

const domainSpecificity = (cookie: any) => String(cookie.domain ?? '').replace(/^\./, '').length;

/**
 * One cookie per name. A browser's jar can hold a name twice: the imported
 * copy on `.ocado.com`, and the copy the server rotated on `www.ocado.com`.
 * The server set the copy on the more specific domain, so that one wins.
 */
export function oneCookiePerName(cookies: any[]): any[] {
  const byName = new Map<string, any>();
  for (const cookie of cookies) {
    const kept = byName.get(cookie.name);
    if (!kept || domainSpecificity(cookie) > domainSpecificity(kept)) byName.set(cookie.name, cookie);
  }
  return [...byName.values()];
}

const wafTokenIn = (cookies: any[]) => cookies.find(c => c.name === WAF_TOKEN)?.value;

/** The cookies in a browser's jar that belong to Ocado, whatever their path or subdomain. */
export function cookiesForOcado(jar: any[]): any[] {
  return jar.filter(c => isOcadoDomain(String(c.domain ?? '')));
}

/** `work`'s result, or an error carrying `message` if it has not settled within `ms`. */
export function settleWithin<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, timeUp]).finally(() => clearTimeout(timer));
}

const IMPORT_HINT = 'Import a fresh session with `import-session --stdin`.';

/**
 * Renew the WAF token as a browser does: load Ocado's home page in headless
 * Chromium, so Ocado's own challenge script runs and sets a fresh token. The
 * browser names this tool as its user agent and keeps Chromium's sandbox on.
 * SUPERMARKET_CHROMIUM_PATH names a Chromium to run where Playwright's own
 * build cannot start.
 */
export async function renewWafTokenInHeadlessChromium(cookies: any[]): Promise<any[]> {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    executablePath: process.env.SUPERMARKET_CHROMIUM_PATH || undefined,
  });
  try {
    const context = await browser.newContext({ userAgent: USER_AGENT });
    // The old token stays out, so the challenge is solved afresh. Ocado
    // refuses a token the script only refreshed from a stale one.
    await context.addCookies(cookies.filter(c => c.name !== WAF_TOKEN).map(c => ({
      name: c.name,
      value: c.value,
      domain: c.domain || `.${OCADO_DOMAIN}`,
      path: c.path || '/',
      secure: true,
    })));
    const staleToken = wafTokenIn(cookies);
    const page = await context.newPage();
    await page.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded', timeout: WAF_RENEWAL_TIMEOUT_MS });
    // The token cookie changes before the challenge is solved, so wait on AWS
    // WAF's own integration, whose getToken() resolves once it is.
    await page.waitForFunction(
      () => typeof (globalThis as any).AwsWafIntegration?.getToken === 'function',
      null,
      { timeout: WAF_RENEWAL_TIMEOUT_MS },
    );
    await settleWithin(
      page.evaluate(async () => {
        await (globalThis as any).AwsWafIntegration.getToken();
      }),
      WAF_RENEWAL_TIMEOUT_MS,
      `Ocado's challenge did not finish in headless Chromium. ${IMPORT_HINT}`,
    );
    const jar = cookiesForOcado(await context.cookies());
    const token = wafTokenIn(jar);
    if (token && token !== staleToken) return jar;
    throw new Error(`Ocado's challenge did not renew the AWS WAF token in headless Chromium. ${IMPORT_HINT}`);
  } finally {
    await browser.close();
  }
}

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(question, answer => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function num(v: any): number | undefined {
  if (v === null || v === undefined) return undefined;
  const n = parseFloat(String(v));
  return Number.isNaN(n) ? undefined : n;
}

/**
 * Extract the `productEntities` blob embedded in server-rendered Ocado pages
 * (`"productEntities":{<uuid>:{...}}`) via balanced-brace scanning — the blob
 * is raw JSON inside HTML, so a single regex can't safely bound it.
 */
export function extractProductEntities(html: string): Record<string, any> {
  const marker = '"productEntities":{';
  const i = html.indexOf(marker);
  if (i < 0) return {};
  const start = i + marker.length - 1; // index of the opening '{'
  let depth = 0;
  let end = -1;
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) { end = j; break; }
    }
  }
  if (end < 0) return {};
  try {
    return JSON.parse(html.slice(start, end + 1));
  } catch {
    return {};
  }
}

/**
 * The page's initial state, `window.__INITIAL_STATE__=<json>`. JSON inside a
 * script element cannot hold a literal `</script>`, so the tag's end bounds it.
 */
function extractInitialState(html: string): any {
  const marker = 'window.__INITIAL_STATE__=';
  const start = html.indexOf(marker);
  if (start < 0) return undefined;
  const end = html.indexOf('</script>', start);
  if (end < 0) return undefined;
  try {
    return JSON.parse(html.slice(start + marker.length, end).trim().replace(/;$/, ''));
  } catch {
    return undefined;
  }
}

/**
 * The product ids a search page ranks, in the order the page shows them,
 * sponsored ones included. A signed-in page also carries the trolley's lines
 * in `productEntities` and links them from the trolley panel; they are not
 * here unless the search found them. Undefined when the state has no result list.
 */
function searchResultIds(state: any): string[] | undefined {
  const groups = state?.data?.search?.catalogue?.data?.productGroups;
  if (!Array.isArray(groups)) return undefined;
  const ids = groups.flatMap((g: any) => (Array.isArray(g?.products) ? g.products : []));
  return [...new Set<string>(ids)];
}

/** Fresh CSRF token scraped from any ocado.com page's HTML. */
function scrapeCsrf(html: string): string | null {
  const m = /"csrf":\{"token":"([^"]+)"/.exec(html);
  return m ? m[1] : null;
}

/**
 * Ocado states a guaranteed product life on most fresh lines:
 *
 *   guaranteedProductLife: { quantity: 6, unit: "DAY" }
 *
 * It is the number behind the `LIFE 3d+` badge on the site, it arrives in the
 * same search response the listing scrape already parses, and it was being
 * dropped on the floor.
 *
 * 🔴 AN UNRECOGNISED UNIT RETURNS undefined, NOT A GUESS. Live sampling showed
 * DAY and WEEK; MONTH and YEAR are handled because they are the obvious
 * remainder of the enum, but I have not observed them, and Ocado's bot
 * protection makes exhaustive sampling impractical. If a fifth unit appears,
 * "no answer" degrades to a name-based estimate upstream, whereas a wrong
 * number silently mis-sequences a plan. Same reasoning as rejecting a barcode
 * that fails its check digit.
 */
const LIFE_UNIT_DAYS: Record<string, number> = { DAY: 1, WEEK: 7, MONTH: 30, YEAR: 365 };

export function shelfLifeDays(raw?: { quantity?: unknown; unit?: unknown } | null): number | undefined {
  if (!raw) return undefined;
  const quantity = Number(raw.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) return undefined;
  // Tolerate "DAYS"/"days" as well as "DAY".
  const unit = String(raw.unit ?? '').trim().toUpperCase().replace(/S$/, '');
  const perUnit = LIFE_UNIT_DAYS[unit];
  if (!perUnit) return undefined;
  return Math.round(quantity * perUnit);
}

/**
 * The text of each offer Ocado states for a product. A search page's entity
 * lists offers under `offers`, and the product endpoint under `promotions`.
 * Ocado sends neither key for a product with no offer, so that is an empty
 * list. Undefined when an offer is listed without its text, because the
 * product then has an offer we cannot state.
 */
export function offerTexts(e: any): string[] | undefined {
  const listed = [e?.offers, e?.promotions].find(Array.isArray) ?? [];
  const texts = listed.map((offer: any) => String(offer?.description ?? '').trim());
  return texts.every((text: string) => text !== '') ? texts : undefined;
}

/**
 * Map one `productEntities` entry onto the shared `Product` shape.
 *
 * Exported as a standalone function — the same shape `tesco-hu` uses — so the
 * mapping can be regression-tested against a captured entity without
 * constructing a provider or touching the network.
 */
export function normaliseEntity(e: any, provider: string = 'ocado'): Product {
  const price = num(e?.price?.current?.amount ?? e?.price?.amount);
  const unit = num(e?.price?.unit?.current?.amount ?? e?.price?.unit?.amount);
  const rating = num(e?.ratingSummary?.overallRating);
  return {
    product_uid: e.productId,
    name: e.name,
    description: e.brand ? `Brand: ${e.brand}` : undefined,
    retail_price: { price: price !== undefined && price >= 0 ? price : null },
    unit_price: unit !== undefined
      ? { measure: e?.size?.value ?? '', price: unit }
      : undefined,
    in_stock: toStock(e.available),
    image_url: e?.image ? `${BASE_URL}${e.image}` : undefined,
    provider,
    rating,
    review_count: e?.ratingSummary?.count ?? undefined,
    size: e?.size?.value ?? undefined,
    shelf_life_days: shelfLifeDays(e?.guaranteedProductLife),
    offers: offerTexts(e),
  };
}

/** A batch file or an MCP caller can send a quantity as text, or as nothing at all. */
function wholeQuantity(quantity: unknown): number {
  if (!/^\d+$/.test(String(quantity))) {
    throw new Error(`An Ocado trolley quantity must be a whole number, not ${quantity}.`);
  }
  return Number(quantity);
}

function orderedProduct(p: any): OrderedProduct {
  if (!p.productId || !p.name || typeof p.quantity !== 'number') {
    throw new Error(`Ocado returned a product without its id, name or quantity: ${p.name ?? p.productId ?? 'unnamed'}`);
  }
  const size = p.packInfo?.packSizeDescription;
  return { product_uid: p.productId, name: p.name, quantity: p.quantity, ...(size && { size }) };
}

function placedOrderLine(p: any): PlacedOrderLine {
  return { ...orderedProduct(p), ...(p.expirationDate && { expires_on: p.expirationDate }) };
}

export class OcadoProvider implements GroceryProvider {
  readonly name = 'ocado';
  private client: AxiosInstance;
  private csrfToken: string | null = null;
  private cookies: any[] = [];
  private readonly renewWafToken: WafTokenRenewer;
  private wafRenewal: Promise<void> | null = null;

  constructor(options: { renewWafToken?: WafTokenRenewer } = {}) {
    this.renewWafToken = options.renewWafToken ?? renewWafTokenInHeadlessChromium;
    this.client = axios.create({
      baseURL: BASE_URL,
      maxRedirects: 5,
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'application/json',
      },
    });
    this.client.interceptors.response.use(res => this.retryOnceAfterWafChallenge(res));
    this.loadSession();
  }

  // ---------------------------------------------------------------- auth --

  private useCookies(cookies: any[]): void {
    this.cookies = cookies;
    this.client.defaults.headers.common['Cookie'] =
      cookies.map((c: any) => `${c.name}=${c.value}`).join('; ');
  }

  private cookieHeader(): unknown {
    return this.client.defaults.headers.common['Cookie'];
  }

  /** Requests challenged while a renewal runs wait on that renewal rather than start their own. */
  private renewWafTokenOnce(): Promise<void> {
    this.wafRenewal ??= this.renewWafToken(this.cookies)
      .then(renewed => {
        const jar = oneCookiePerName(renewed);
        OcadoProvider.saveSession(jar);
        this.useCookies(jar);
      })
      .finally(() => {
        this.wafRenewal = null;
      });
    return this.wafRenewal;
  }

  /**
   * On a WAF challenge, renew the token, save the session with it, and send
   * the request once more. A request sent before an earlier renewal finished
   * is sent again with that renewal's cookies. A second challenge is an error.
   */
  private async retryOnceAfterWafChallenge(res: AxiosResponse): Promise<AxiosResponse> {
    if (!isWafChallenge(res)) return res;
    if ((res.config as any)[WAF_RETRIED]) {
      throw new Error(`Ocado answered with an AWS WAF challenge again after the token was renewed. ${IMPORT_HINT}`);
    }
    if (res.config.headers?.['Cookie'] === this.cookieHeader()) await this.renewWafTokenOnce();
    return this.client.request({
      ...res.config,
      [WAF_RETRIED]: true,
      headers: { ...res.config.headers, Cookie: this.cookieHeader() },
    } as any);
  }

  private loadSession(): void {
    try {
      if (!fs.existsSync(SESSION_FILE)) return;
      const session: OcadoSession = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8'));
      if (session.cookies?.length) {
        this.useCookies(session.cookies);
      }
    } catch {
      // Ignore corrupt session — isAuthenticated() will report false.
    }
  }

  static saveSession(cookies: any[]): void {
    if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });
    const session: OcadoSession = { cookies, savedAt: new Date().toISOString() };
    fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2), { mode: 0o600 });
  }

  async login(email: string, password: string): Promise<void> {
    // Playwright login against https://www.ocado.com/login.
    // If this proves brittle (Ocado tweaks their SPA), use
    // `groc --provider ocado import-session --stdin` instead —
    // the same escape hatch the Tesco provider uses for Akamai.
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: false });
    const context = await browser.newContext({ userAgent: USER_AGENT });
    const page = await context.newPage();
    try {
      await page.goto(`${BASE_URL}/login`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3000);

      // Cookie consent, if present
      try {
        const accept = page.locator('#onetrust-accept-btn-handler');
        if (await accept.isVisible({ timeout: 3000 })) {
          await accept.click();
          await page.waitForTimeout(1500);
        }
      } catch { /* no banner */ }

      await page.waitForSelector('input[type="email"], input[name="email"], #username', { timeout: 15000 });
      await page.fill('input[type="email"], input[name="email"], #username', email);
      await page.fill('input[type="password"], input[name="password"], #password', password);
      await page.click('[data-synthetics="login-submit-button"]');

      const otpInput = page.locator('[data-synthetics="username-input"], input[name="otpVerify"]');

      if (await otpInput.isVisible({ timeout: 8000 }).catch(() => false)) {
        console.log('\n🔐 MFA required — check your email for a one-time code.');
        const otp = await ask('Enter the OTP code from your email: ');
        if (!otp || otp.length < 6) throw new Error('Invalid OTP code');
        await otpInput.fill(otp);
        await page.waitForTimeout(400);
        // yes, it really does identify as password-reset-button
        await page.click('[data-synthetics="password-reset-button"]');
      }

      // Logged-in pages greet the user / drop the login form
      await page.waitForTimeout(6000);
      if (page.url().includes('/login')) {
        throw new Error('still on /login after submit — wrong credentials or MFA challenge');
      }

      const cookies = await context.cookies();
      OcadoProvider.saveSession(cookies);
      this.useCookies(cookies);
    } finally {
      await browser.close();
    }
  }

  async logout(): Promise<void> {
    if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE);
    delete this.client.defaults.headers.common['Cookie'];
    this.cookies = [];
    this.csrfToken = null;
  }

  async isAuthenticated(): Promise<boolean> {
    try {
      await this.rawCart();
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------ CSRF core --

  private async getCsrfToken(forceRefresh = false): Promise<string> {
    if (this.csrfToken && !forceRefresh) return this.csrfToken;
    const res = await this.client.get('/', {
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    const tok = scrapeCsrf(String(res.data));
    if (!tok) {
      throw new Error(
        'No CSRF token in ocado.com HTML — session expired or logged out. ' +
        'Run `groc --provider ocado login` or `import-session --stdin`.'
      );
    }
    this.csrfToken = tok;
    return tok;
  }

  // ------------------------------------------------------------- raw API --

  private async rawCart(): Promise<any> {
    const res = await this.client.get(CART_URL);
    return res.data;
  }

  private async productsInfo(uuids: string[]): Promise<any[]> {
    if (uuids.length === 0) return [];
    const call = async () => this.client.put(PRODUCTS_URL, uuids, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'x-csrf-token': await this.getCsrfToken(),
      },
    });
    try {
      const res = await call();
      return res.data?.products ?? [];
    } catch (e: any) {
      if (e.response?.status === 403) {
        this.csrfToken = null; // stale token — rescrape once
        const res = await call();
        return res.data?.products ?? [];
      }
      throw e;
    }
  }

  /**
   * The one and only trolley write. Quantity is a DELTA (+N adds, -N removes).
   * It resolves even when Ocado leaves the trolley unchanged, so each caller
   * reads the trolley back.
   */
  private async applyQuantity(productId: string, delta: number, retry = true): Promise<void> {
    try {
      await this.client.post(
        APPLY_QTY_URL,
        [{ productId, quantity: delta }],
        {
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'x-csrf-token': await this.getCsrfToken(),
          },
        }
      );
    } catch (e: any) {
      if (e.response?.status === 403 && retry) {
        this.csrfToken = null;
        return this.applyQuantity(productId, delta, false);
      }
      const status = e.response?.status;
      throw new Error(`Ocado basket write failed${status ? ` (HTTP ${status})` : ''}: ${e.message}`);
    }
  }

  private async heldQuantity(productId: string): Promise<number> {
    const item = OcadoProvider.cartItems(await this.rawCart()).find((i: any) => i.productId === productId);
    return item?.quantity ?? 0;
  }

  /**
   * Take a trolley line from one quantity to another. Ocado answers a change
   * it does not apply with a success status, so only the trolley tells.
   */
  private async changeQuantity(productId: string, from: number, to: number): Promise<void> {
    if (from === to) return;
    await this.applyQuantity(productId, to - from);
    const held = await this.readBack(() => this.heldQuantity(productId));
    if (held === to) return;
    const unavailable = (await this.isListedUnavailable(productId))
      ? ' Ocado lists this product as unavailable.'
      : '';
    throw new Error(
      `Ocado's trolley holds ${held} of ${productId}, not the ${to} asked for.${unavailable}`
    );
  }

  /** An add repeated after a failed read-back adds twice, so the error says the change was sent. */
  private async readBack<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (e: any) {
      throw new Error(
        `The change was sent to Ocado, but the trolley could not be read back (${e.message}). ` +
        'Check the trolley before retrying.'
      );
    }
  }

  private async isListedUnavailable(productId: string): Promise<boolean> {
    try {
      const [product] = await this.productsInfo([productId]);
      return toStock(product?.available) === false;
    } catch {
      return false;
    }
  }

  private static cartItems(cartJson: any): any[] {
    const raw = cartJson?.items ?? [];
    return Array.isArray(raw) ? raw : Object.values(raw);
  }

  // ------------------------------------------------------------- mapping --

  private mapEntity(e: any): Product {
    return normaliseEntity(e, this.name);
  }

  /**
   * Scrape a server-rendered listing page (favourites, regulars, category
   * browse) into ranked Products. All these pages embed the same
   * `productEntities` blob; DOM anchor order = site ranking.
   */
  private async scrapeProductsPage(urlPath: string, limit = 100): Promise<Product[]> {
    const html = await this.fetchListingPage(urlPath);
    const entities = extractProductEntities(html);

    const bySku: Record<string, any> = {};
    for (const id of Object.keys(entities)) {
      const e = entities[id];
      if (e?.retailerProductId) bySku[e.retailerProductId] = e;
    }

    const out: Product[] = [];
    const seen = new Set<string>();
    const linkRe = /href="(\/products\/[^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(html)) !== null && out.length < limit) {
      const sku = m[1].replace(/\/$/, '').split('/').pop()!;
      if (seen.has(sku)) continue;
      seen.add(sku);
      const e = bySku[sku];
      if (e?.name) out.push(this.mapEntity(e));
    }

    // Fallback: page had entities but no matching anchors (layout change)
    if (out.length === 0) {
      for (const id of Object.keys(entities).slice(0, limit)) {
        if (entities[id]?.name) out.push(this.mapEntity(entities[id]));
      }
    }
    return out;
  }

  private async fetchListingPage(urlPath: string): Promise<string> {
    const res = await this.client.get(urlPath, {
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    const html = String(res.data);
    if (!html.includes('"productEntities"')) {
      // A real listing page always embeds the blob (empty for zero results).
      // Its total absence means we got the AWS WAF challenge or a login page.
      throw new Error(
        'Ocado returned a page with no product data — AWS WAF challenge or expired session. ' +
        'Run `groc --provider ocado login` or `import-session --stdin`.'
      );
    }
    return html;
  }

  // -------------------------------------------------------------- search --

  async search(query: string, options?: SearchOptions): Promise<Product[]> {
    const html = await this.fetchListingPage(`/search?q=${encodeURIComponent(query)}`);
    const state = extractInitialState(html);
    if (!state) {
      throw new Error('Ocado returned a search page whose initial state could not be read.');
    }
    const ids = searchResultIds(state);
    if (!ids) {
      throw new Error(
        'Ocado returned a search page with no search result list, so its layout has changed. ' +
        'Its other product data, such as the trolley, is not a search result.'
      );
    }
    const entities: Record<string, any> = state.data?.products?.productEntities ?? {};
    return ids
      .map(id => entities[id])
      .filter(e => e?.name)
      .slice(0, options?.limit ?? 24)
      .map(e => this.mapEntity(e));
  }

  async getProduct(productId: string): Promise<Product> {
    const products = await this.productsInfo([productId]);
    if (!products.length) throw new Error(`Ocado product not found: ${productId}`);
    return this.mapEntity(products[0]);
  }

  async getCategories(): Promise<any> {
    // /categories is server-rendered; links look like
    // /categories/<slug>/<uuid> (depth 1) with deeper nesting below.
    const res = await this.client.get('/categories', {
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    const html = String(res.data);
    const cats: any[] = [];
    const seen = new Set<string>();
    const re = /<a[^>]+href="(\/categories\/[^"?#]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const path = m[1].replace(/\/$/, '');
      const name = m[2].replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#x27;|&#39;|&apos;/g, "'")
        .replace(/\s+/g, ' ').trim();
      if (!name || seen.has(path)) continue;
      seen.add(path);
      const segs = path.split('/').filter(Boolean); // ["categories", slug, uuid, ...]
      if (segs.length < 3) continue;
      cats.push({ name, path, slug: segs[1], id: segs[2], depth: segs.length - 3 });
    }
    return cats;
  }

  /**
   * Browse a category listing. Accepts a path from getCategories()
   * (/categories/<slug>/<uuid>[/...]) — the numeric SKU-style UUID in the
   * path is required, a bare slug 404s.
   */
  async browseCategory(categoryPath: string, options?: SearchOptions): Promise<Product[]> {
    const clean = categoryPath.split('?')[0].replace(/\/$/, '');
    if (!clean.startsWith('/categories/')) {
      throw new Error(`Expected a /categories/... path from getCategories(), got: ${categoryPath}`);
    }
    return this.scrapeProductsPage(clean, options?.limit ?? 100);
  }

  /** Favourite/frequently-bought products (/favorites page, server-rendered). */
  async getFavourites(options?: SearchOptions): Promise<Product[]> {
    return this.scrapeProductsPage('/favorites', options?.limit ?? 100);
  }

  /** Ocado has no server-side favourites search — filter favourites by name. */
  async searchFavourites(query: string, options?: SearchOptions): Promise<Product[]> {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const favs = await this.getFavourites({ limit: 500 });
    return favs
      .filter(p => words.every(w => p.name.toLowerCase().includes(w)))
      .slice(0, options?.limit ?? 24);
  }

  // -------------------------------------------------------------- basket --

  async getBasket(): Promise<Basket> {
    const cart = await this.rawCart();
    const items = OcadoProvider.cartItems(cart);
    const uuids = items.map((i: any) => i.productId).filter(Boolean);
    const info = new Map<string, any>();
    for (const p of await this.productsInfo(uuids)) info.set(p.productId, p);

    const basketItems: BasketItem[] = items.map((i: any) => {
      const p = info.get(i.productId);
      const qty = i.quantity ?? 0;
      const lineTotal = toPrice(i?.finalPrice?.amount);
      return {
        item_id: i.productId,
        product_uid: i.productId,
        name: p?.name ?? i.productId,
        quantity: qty,
        unit_price: perUnit(lineTotal, qty),
        total_price: lineTotal,
        offers: p ? offerTexts(p) : undefined,
      };
    });

    const totalCost =
      num(cart?.totals?.subTotal?.amount) ??
      num(cart?.activeCheckoutGroupTotals?.itemPriceAfterPromos?.amount) ??
      sumKnown(basketItems.map((b) => b.total_price));

    return {
      items: basketItems,
      total_quantity: basketItems.reduce((s, b) => s + b.quantity, 0),
      total_cost: totalCost,
      provider: this.name,
    };
  }

  async addToBasket(productId: string, quantity: number): Promise<void> {
    const added = wholeQuantity(quantity);
    const current = await this.heldQuantity(productId);
    await this.changeQuantity(productId, current, current + added);
  }

  async updateBasketItem(itemId: string, quantity: number): Promise<void> {
    const wanted = wholeQuantity(quantity);
    await this.changeQuantity(itemId, await this.heldQuantity(itemId), wanted);
  }

  async removeFromBasket(itemId: string): Promise<void> {
    const current = await this.heldQuantity(itemId);
    if (current === 0) throw new Error(`Item not in Ocado trolley: ${itemId}`);
    await this.changeQuantity(itemId, current, 0);
  }

  async clearBasket(): Promise<void> {
    const cart = await this.rawCart();
    for (const i of OcadoProvider.cartItems(cart)) {
      if (i.productId && i.quantity) await this.applyQuantity(i.productId, -i.quantity);
    }
    const kept = OcadoProvider.cartItems(await this.readBack(() => this.rawCart())).filter((i: any) => i.quantity);
    if (kept.length > 0) {
      const lines = kept.map((i: any) => `${i.quantity} of ${i.productId}`).join(', ');
      throw new Error(`Ocado did not empty the trolley: the trolley still holds ${lines}.`);
    }
  }

  // --------------------------------------------- slots, orders, regulars --

  /** deliveryDestinationId + regionId, scraped from the /checkout page HTML. */
  private locationIds: { dest: string; region: string } | null = null;

  private async getLocationIds(): Promise<{ dest: string; region: string }> {
    if (this.locationIds) return this.locationIds;
    const res = await this.client.get('/checkout', {
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    const html = String(res.data);
    const dest = /"deliveryDestinationId":"([0-9a-f-]{36})"/.exec(html)?.[1];
    const region = /"regionId":"([0-9a-f-]{36})"/.exec(html)?.[1];
    if (!dest || !region) {
      throw new Error('Could not find deliveryDestinationId/regionId on /checkout — logged out?');
    }
    this.locationIds = { dest, region };
    return this.locationIds;
  }

  async getDeliverySlots(): Promise<DeliverySlot[]> {
    const { dest, region } = await this.getLocationIds();
    const res = await this.client.post(
      '/api/ecomslots/v2/slots',
      {
        deliveryDestinationId: dest,
        regionId: region,
        displayConfiguration: 'DELIVERY_METHOD',
        shippingGroupType: 'default home delivery',
        numberOfDays: 7,
      },
      { headers: { 'x-csrf-token': await this.getCsrfToken() } }
    );
    const out: DeliverySlot[] = [];
    for (const carrier of res.data?.carriers ?? []) {
      for (const day of carrier.gridSlots ?? []) {
        for (const s of day.slots ?? []) {
          out.push({
            slot_id: s.slotId,
            start_time: s.slotWindow?.startTime ?? '',
            end_time: s.slotWindow?.endTime ?? '',
            date: day.day ?? (s.slotWindow?.startTime ?? '').slice(0, 10),
            price: num(s.deliveryPrice?.amount) ?? 0,
            available: (s.attributes ?? []).includes('AVAILABLE'),
          });
        }
      }
    }
    return out;
  }

  async getOrders(): Promise<Order[]> {
    const res = await this.client.post(
      '/graphql',
      { operationName: 'GetCompletedOrders', query: COMPLETED_ORDERS_QUERY, variables: { first: 10 } },
      { headers: { 'x-csrf-token': await this.getCsrfToken() } }
    );
    const edges = res.data?.data?.completedOrders?.edges ?? [];
    // Enrich each order with line items from the v6 order detail endpoint
    return Promise.all(edges.map(async ({ node }: any) => {
      let items: BasketItem[] = [];
      try {
        const detail = await this.client.get(`/api/order/v6/orders/${node.orderId}`);
        const order = detail.data?.entities?.order?.[node.orderId];
        items = (order?.groupedProducts?.products ?? []).map((p: any) => ({
          item_id: p.productId,
          product_uid: p.productId,
          name: p.name,
          quantity: p.quantity ?? 0,
          unit_price: num(p?.prices?.unit?.amount) ?? 0,
          total_price: num(p?.prices?.total?.amount) ?? 0,
        }));
      } catch { /* detail fetch best-effort */ }
      return {
        order_id: node.orderId,
        status: node.status,
        total: num(node?.prices?.total?.amount) ?? 0,
        delivery_slot: node.slot ? {
          slot_id: '',
          start_time: node.slot.start ?? '',
          end_time: node.slot.end ?? '',
          date: (node.slot.start ?? '').slice(0, 10),
          price: 0,
          available: false,
        } : undefined,
        items,
      };
    }));
  }

  /**
   * One placed order. Ocado adds substitutes, missing products and expiry
   * dates once it has picked the order, on the morning of the delivery.
   */
  async getPlacedOrder(orderId: string): Promise<PlacedOrder> {
    if (!/^\d+$/.test(orderId)) throw new Error(`"${orderId}" is not an Ocado order number`);
    const res = await this.client.get(`/api/order/v6/orders/${orderId}`);
    const orders = res.data?.entities?.order;
    if (!orders || typeof orders !== 'object') {
      throw new Error('Ocado did not return order data. The session may have expired');
    }
    const order = orders[orderId];
    if (!order) throw new Error(`Ocado returned no order ${orderId} for this account`);
    const { products, substitutes, missings, productsAtRisk = [] } = order.groupedProducts ?? {};
    if (![products, substitutes, missings, productsAtRisk].every(Array.isArray)) {
      throw new Error(`Ocado returned order ${orderId} without its product lists`);
    }
    const unreplaced = substitutes.find((original: any) => !original.substitutes?.length);
    if (unreplaced) throw new Error(`Ocado lists ${unreplaced.name} as substituted but names no substitute`);
    const listed = new Set([...products, ...substitutes, ...missings].map((p: any) => p.productId));
    const unlisted = productsAtRisk.find((p: any) => !listed.has(p.productId));
    if (unlisted) throw new Error(`Ocado lists ${unlisted.name} as at risk but on no other list`);
    return {
      order_id: orderId,
      status: order.status,
      items: [
        ...products.map(placedOrderLine),
        ...substitutes.flatMap((original: any) =>
          original.substitutes.map((p: any) => ({ ...placedOrderLine(p), replaces: orderedProduct(original) }))
        ),
      ],
      missing: missings.map(orderedProduct),
    };
  }

  /** Recurring-shopping ("Regulars") definitions. Empty array if none set up. */
  async getRegulars(): Promise<any[]> {
    const res = await this.client.get('/api/recurringshopping/v2/web/definitions');
    return Array.isArray(res.data) ? res.data : [];
  }

  // --------------------------------------------- not yet reverse-engineered --

  async bookSlot(_slotId: string): Promise<void> {
    throw new Error(NOT_IMPLEMENTED_YET);
  }

  async checkout(_dryRun?: boolean): Promise<Order> {
    throw new Error(NOT_IMPLEMENTED_YET);
  }
}

/**
 * Import cookies exported from a real browser as the Ocado session — the
 * reliable alternative to Playwright login. Accepts Playwright storage_state
 * ({ cookies: [...] }), a bare cookie array, or Cookie-Editor style exports.
 *
 * Usage: groc --provider ocado import-session --file ~/Downloads/ocado-cookies.json
 */
export function importSession(filePath: string): void {
  const resolved = filePath.startsWith('~')
    ? path.join(os.homedir(), filePath.slice(1))
    : path.resolve(filePath);
  if (!fs.existsSync(resolved)) throw new Error(`Cookie file not found: ${resolved}`);

  const raw = JSON.parse(fs.readFileSync(resolved, 'utf-8'));
  let cookies: any[];
  if (Array.isArray(raw)) cookies = raw;
  else if (Array.isArray(raw.cookies)) cookies = raw.cookies;
  else cookies = Object.values(raw).flat() as any[];

  cookies = cookies
    .filter((c: any) => (c.name || c.Name) && (c.value !== undefined || c.Value !== undefined))
    .map((c: any) => ({
      name: c.name ?? c.Name,
      value: c.value ?? c.Value,
      domain: c.domain ?? c.Domain ?? `.${OCADO_DOMAIN}`,
      path: c.path ?? c.Path ?? '/',
      expires: c.expirationDate ?? c.expires ?? -1,
      httpOnly: c.httpOnly ?? c.HttpOnly ?? false,
      secure: c.secure ?? c.Secure ?? false,
      sameSite: c.sameSite ?? c.SameSite ?? 'Lax',
    }))
    .filter((c: any) => isOcadoDomain(c.domain));
  if (cookies.length === 0) throw new Error('No Ocado cookies found in the file — check the export format.');

  OcadoProvider.saveSession(cookies);
  console.log(`✅ Imported ${cookies.length} cookies to ${SESSION_FILE}`);
}

function isOcadoDomain(domain: string): boolean {
  const host = domain.replace(/^\./, '').toLowerCase();
  return host === OCADO_DOMAIN || host.endsWith(`.${OCADO_DOMAIN}`);
}

/**
 * Import the raw `Cookie:` request header copied from DevTools → Network on
 * any ocado.com request. A browser sends a request only the cookies that
 * belong to its host, so every cookie in the header is Ocado's.
 *
 * Usage: groc --provider ocado import-session --stdin
 */
export function importSessionFromHeader(header: string): void {
  const cookies = header
    .trim()
    .replace(/^Cookie:\s*/i, '')
    .replace(/^["']|["']$/g, '')
    .split(';')
    .map(pair => pair.trim())
    .map(pair => ({ eq: pair.indexOf('='), pair }))
    .filter(({ eq }) => eq > 0)
    .map(({ eq, pair }) => ({
      name: pair.slice(0, eq).trim(),
      value: pair.slice(eq + 1).trim(),
      domain: `.${OCADO_DOMAIN}`,
      path: '/',
      expires: -1,
      httpOnly: false,
      secure: true,
      sameSite: 'Lax',
    }))
    .filter(c => c.name && c.value);
  if (cookies.length === 0) {
    throw new Error(
      'No cookies parsed from that header.\n' +
      'Expected something like: name=value; name2=value2; ...\n' +
      'In DevTools → Network, pick an ocado.com request, then Request Headers → Cookie.'
    );
  }

  OcadoProvider.saveSession(cookies);
  console.log(`✅ Imported ${cookies.length} cookies from header to ${SESSION_FILE}`);
}
