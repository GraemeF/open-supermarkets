/**
 * Reading one placed Ocado order — offline tests.
 *
 * Entries keep the shape of Ocado's order detail endpoint, trimmed. Names, ids
 * and dates are made up.
 *
 * No network, no credentials. A fake order stands in for Ocado, and HOME
 * points at a scratch directory so no session file is read.
 * Run: npx tsx test/ocado-placed-order.test.ts
 */

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ocado-placed-order-'));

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

const ORDER_ID = '1000000000001';

const line = (n: number, name: string, quantity: number, size: string | null, expirationDate: string | null, more = {}) => ({
  productId: `eeeeeeee-0000-0000-0000-00000000000${n}`,
  type: 'REGULAR',
  name,
  quantity,
  packInfo: { packSizeDescription: size, weight: null, typicalWeight: null, subtext: null },
  substitutes: [],
  expirationDate,
  ...more,
});

const PICKED = {
  orderId: ORDER_ID,
  status: 'PICKED',
  groupedProducts: {
    products: [line(1, 'Test Apples', 2, '6 per pack', '2030-01-02'), line(2, 'Test Sugar', 1, '1kg', null)],
    productsAtRisk: [],
    substitutes: [
      line(3, 'Test Juice', 2, '900ml', null, { substitutes: [line(4, 'Test Juice', 2, '1.35L', '2030-02-15')] }),
    ],
    missings: [line(5, 'Test Broccoli', 1, '350g', null)],
    returns: [],
  },
};

function providerFor(orders: Record<string, any>) {
  const provider = new OcadoProvider();
  const requested: string[] = [];
  (provider as any).client.defaults.adapter = async (config: any) => {
    requested.push(`${String(config.method).toUpperCase()} ${config.url}`);
    return { status: 200, statusText: '', headers: {}, config, data: { entities: { order: orders }, result: [] } };
  };
  return { provider, requested };
}

(async () => {
  console.log('Ocado placed order');

  await check('a line gives its product, quantity, size and expiry date', async () => {
    const { provider } = providerFor({ [ORDER_ID]: PICKED });
    const order = await provider.getPlacedOrder(ORDER_ID);
    assert.strictEqual(order.order_id, ORDER_ID);
    assert.strictEqual(order.status, 'PICKED');
    assert.deepStrictEqual(order.items[0], {
      product_uid: 'eeeeeeee-0000-0000-0000-000000000001',
      name: 'Test Apples',
      quantity: 2,
      size: '6 per pack',
      expires_on: '2030-01-02',
    });
  });

  await check('a line Ocado gives no expiry date has none', async () => {
    const { provider } = providerFor({ [ORDER_ID]: PICKED });
    const sugar = (await provider.getPlacedOrder(ORDER_ID)).items[1];
    assert.strictEqual(sugar.name, 'Test Sugar');
    assert.ok(!('expires_on' in sugar));
  });

  await check('a substitute is a line of its own, naming what it replaces', async () => {
    const { provider } = providerFor({ [ORDER_ID]: PICKED });
    const { items } = await provider.getPlacedOrder(ORDER_ID);
    assert.strictEqual(items.length, 3);
    assert.deepStrictEqual(items[2], {
      product_uid: 'eeeeeeee-0000-0000-0000-000000000004',
      name: 'Test Juice',
      quantity: 2,
      size: '1.35L',
      expires_on: '2030-02-15',
      replaces: { product_uid: 'eeeeeeee-0000-0000-0000-000000000003', name: 'Test Juice', quantity: 2, size: '900ml' },
    });
  });

  await check('a product Ocado could not bring is missing, not a line', async () => {
    const { provider } = providerFor({ [ORDER_ID]: PICKED });
    const { items, missing } = await provider.getPlacedOrder(ORDER_ID);
    assert.deepStrictEqual(missing.map((m: any) => m.name), ['Test Broccoli']);
    assert.ok(!items.some((i: any) => i.name === 'Test Broccoli'));
  });

  await check('reading an order only reads, and asks for that order alone', async () => {
    const { provider, requested } = providerFor({ [ORDER_ID]: PICKED });
    await provider.getPlacedOrder(ORDER_ID);
    assert.deepStrictEqual(requested, [`GET /api/order/v6/orders/${ORDER_ID}`]);
  });

  await check('an order Ocado does not return fails, naming it', async () => {
    const { provider } = providerFor({});
    await assert.rejects(provider.getPlacedOrder(ORDER_ID), new RegExp(`no order ${ORDER_ID}`));
  });

  await check('an order without its product groups fails rather than reading as empty', async () => {
    const { provider } = providerFor({ [ORDER_ID]: { orderId: ORDER_ID, status: 'PICKED' } });
    await assert.rejects(provider.getPlacedOrder(ORDER_ID), /product list/);
  });

  await check('an order id that is not a number is refused before any request', async () => {
    const { provider, requested } = providerFor({});
    await assert.rejects(provider.getPlacedOrder('../basket'), /not an Ocado order number/);
    assert.deepStrictEqual(requested, []);
  });

  if (failures) {
    console.error(`\n${failures} failure(s)`);
    process.exit(1);
  }
  console.log('\nall passed');
})();
