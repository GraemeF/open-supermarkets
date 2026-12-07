/**
 * Ocado offers — offline tests.
 *
 * Ocado states each product's live offers, such as "Buy any 2 for £10", in
 * two places. A search page's product entities list them under `offers`, and
 * the product endpoint the basket read uses lists them under `promotions`.
 * Neither key is sent for a product with no offer. The shapes below are cut
 * down from live responses.
 *
 * No network, no credentials. Ocado's responses come from a fake transport,
 * and HOME points at a scratch directory so no session file is read.
 * Run: npx tsx test/ocado-offers.test.ts
 */

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ocado-offers-'));

// Loaded after HOME is set, because the session path is fixed when the module loads.
const { OcadoProvider } = require('../src/providers/ocado');

let failures = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (err: any) {
    failures++;
    console.error(`  ✗ ${name}\n    ${err.message}`);
  }
}

const PRIDE_BOTTLES = 'cccccccc-0000-0000-0000-000000000001';
const PRIDE_CANS = 'cccccccc-0000-0000-0000-000000000002';
const ALES_COLLECTION = 'cccccccc-0000-0000-0000-000000000003';

const multibuy = (description: string, requiredProductQuantity: number) => ({
  id: 'dddddddd-0000-0000-0000-000000000001',
  retailerPromotionId: '300644278',
  description,
  type: 'OFFER',
  presentationMode: 'DEFAULT',
  requiredProductQuantity,
  limitReached: false,
});

const price = (amount: string) => ({ current: { amount, currency: 'GBP' } });

/** A search page entity, which carries its offers under `offers`, and has no such key without one. */
const searchEntity = (productId: string, name: string, offers: object[] | null) => ({
  productId,
  retailerProductId: productId.slice(-6),
  name,
  price: price('7.30'),
  available: true,
  ...(offers && { offer: offers[0], offers }),
});

/** A product endpoint entry, which carries its offers under `promotions`, and has no such key without one. */
const productInfo = (productId: string, name: string, promotions: object[] | null) => ({
  productId,
  name,
  price: price('7.30'),
  available: true,
  ...(promotions && { promotions: promotions.map(({ id, ...rest }: any) => ({ promoId: id, ...rest })) }),
});

function searchPage(entities: any[]): string {
  const state = {
    data: {
      products: { productEntities: Object.fromEntries(entities.map((e) => [e.productId, e])) },
      search: { catalogue: { data: { productGroups: [{ type: 'cluster', products: entities.map((e) => e.productId) }] } } },
    },
  };
  return `<html><script>window.__INITIAL_STATE__=${JSON.stringify(state)}</script></html>`;
}

const PRODUCT_INFO = [
  productInfo(PRIDE_BOTTLES, "Fuller's London Pride Bottles", [multibuy('Buy any 2 for £10', 2)]),
  productInfo(PRIDE_CANS, "Fuller's London Pride Cans", null),
  productInfo(ALES_COLLECTION, 'Great British Ales Collection', [
    multibuy('Now £10.50, was £13.10', 1),
    multibuy('Buy any 3 for £25', 3),
  ]),
];

const CART = {
  items: [
    { productId: PRIDE_BOTTLES, quantity: 1, finalPrice: { amount: '7.30' } },
    { productId: PRIDE_CANS, quantity: 2, finalPrice: { amount: '14.60' } },
  ],
  totals: { subTotal: { amount: '21.90' } },
};

/** A provider whose requests Ocado answers as `route` says, given the method and URL. */
function providerAnswering(route: (method: string, url: string, body: any) => any) {
  const provider = new OcadoProvider();
  (provider as any).client.defaults.adapter = async (config: any) => ({
    status: 200,
    statusText: '',
    headers: {},
    config,
    data: route(String(config.method).toUpperCase(), String(config.url), config.data && JSON.parse(config.data)),
  });
  return provider;
}

const HOME_PAGE_WITH_CSRF = '<html>"csrf":{"token":"test-token"}</html>';

function ocadoServing(page: string) {
  return providerAnswering((method, url, body) => {
    if (method === 'GET' && url === '/') return HOME_PAGE_WITH_CSRF;
    if (method === 'GET' && url.startsWith('/search')) return page;
    if (method === 'GET' && url.startsWith('/api/cart/')) return CART;
    if (method === 'PUT' && url.startsWith('/api/webproductpagews/')) {
      return { products: PRODUCT_INFO.filter((p) => body.includes(p.productId)) };
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
}

const offersByName = (rows: { name: string; offers?: string[] }[]) =>
  Object.fromEntries(rows.map((r) => [r.name, r.offers]));

(async () => {
  console.log('Ocado offers');

  await check('a search shows the offer on a product that has one, and none on a product that has none', async () => {
    const page = searchPage([
      searchEntity(PRIDE_BOTTLES, "Fuller's London Pride Bottles", [multibuy('Buy any 2 for £10', 2)]),
      searchEntity(PRIDE_CANS, "Fuller's London Pride Cans", null),
    ]);
    const products = await ocadoServing(page).search('london pride');
    assert.deepStrictEqual(offersByName(products), {
      "Fuller's London Pride Bottles": ['Buy any 2 for £10'],
      "Fuller's London Pride Cans": [],
    });
  });

  await check('a product looked up by id shows each of its offers, in Ocado’s order', async () => {
    const product = await ocadoServing('').getProduct(ALES_COLLECTION);
    assert.deepStrictEqual(product.offers, ['Now £10.50, was £13.10', 'Buy any 3 for £25']);
  });

  await check('a basket shows the offer on a line that has one, and none on a line that has none', async () => {
    const basket = await ocadoServing('').getBasket();
    assert.deepStrictEqual(offersByName(basket.items), {
      "Fuller's London Pride Bottles": ['Buy any 2 for £10'],
      "Fuller's London Pride Cans": [],
    });
  });

  await check('a basket line whose product the endpoint did not return has unknown offers', async () => {
    const provider = providerAnswering((method, url) => {
      if (method === 'GET' && url === '/') return HOME_PAGE_WITH_CSRF;
      if (method === 'GET' && url.startsWith('/api/cart/')) return CART;
      if (method === 'PUT' && url.startsWith('/api/webproductpagews/')) return { products: [] };
      throw new Error(`unexpected ${method} ${url}`);
    });
    const basket = await provider.getBasket();
    assert.deepStrictEqual(basket.items.map((i: any) => i.offers), [undefined, undefined]);
  });

  await check('a product with an offer that carries no text has unknown offers, not an empty list', async () => {
    const { offerTexts } = require('../src/providers/ocado');
    assert.strictEqual(offerTexts({ offers: null, promotions: [{ promoId: 'p1', type: 'OFFER' }] }), undefined);
  });

  await check('an offer’s text is shown without the spacing around it', async () => {
    const { offerTexts } = require('../src/providers/ocado');
    assert.deepStrictEqual(offerTexts({ offers: [{ description: '  Buy any 2 for £10 ' }] }), ['Buy any 2 for £10']);
  });

  if (failures) {
    console.error(`\n${failures} failed`);
    process.exit(1);
  }
})();
