/**
 * Ocado trolley changes it does not apply — offline tests.
 *
 * Ocado answers a trolley write with a success status whether or not it
 * applied the change. It leaves the quantity alone for an unavailable product,
 * and for one it will not sell any more of. Only the trolley says which.
 *
 * No network, no credentials. A fake trolley stands in for Ocado, and HOME
 * points at a scratch directory so no session file is read.
 * Run: npx tsx test/ocado-refused-change.test.ts
 */

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ocado-refused-change-'));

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

const SHAKE = 'eeeeeeee-0000-0000-0000-000000000001';
const ALE = 'eeeeeeee-0000-0000-0000-000000000002';

interface FakeOcado {
  trolley: Record<string, number>;
  /** The most of a product Ocado lets the trolley hold. A write past it changes nothing. */
  limits?: Record<string, number>;
  /** Products whose quantity Ocado will not lower. */
  stuck?: string[];
  unavailable?: string[];
  productEndpointDown?: boolean;
  /** The trolley cannot be read once a change has been sent. */
  readBackDown?: boolean;
}

function providerFor(ocado: FakeOcado) {
  const provider = new OcadoProvider();
  let changeSent = false;
  const answer = (method: string, url: string, body: any) => {
    if (method === 'GET' && url === '/') return '<html>"csrf":{"token":"test-token"}</html>';
    if (method === 'GET' && url.startsWith('/api/cart/')) {
      if (changeSent && ocado.readBackDown) throw new Error('socket hang up');
      const held = Object.entries(ocado.trolley).filter(([, quantity]) => quantity > 0);
      return { items: held.map(([productId, quantity]) => ({ productId, quantity })) };
    }
    if (method === 'POST' && url.includes('/apply-quantity')) {
      changeSent = true;
      for (const { productId, quantity: delta } of body) {
        const wanted = (ocado.trolley[productId] ?? 0) + delta;
        const refused =
          wanted > (ocado.limits?.[productId] ?? Infinity) || (delta < 0 && ocado.stuck?.includes(productId));
        if (!refused) ocado.trolley[productId] = wanted;
      }
      return {};
    }
    if (method === 'PUT' && url.startsWith('/api/webproductpagews/')) {
      if (ocado.productEndpointDown) throw new Error('product endpoint is down');
      return {
        products: body.map((productId: string) => ({
          productId,
          name: 'Test product',
          available: !ocado.unavailable?.includes(productId),
        })),
      };
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  (provider as any).client.defaults.adapter = async (config: any) => ({
    status: 200,
    statusText: '',
    headers: {},
    config,
    data: answer(String(config.method).toUpperCase(), String(config.url), config.data && JSON.parse(config.data)),
  });
  return provider;
}

(async () => {
  console.log('Ocado refused trolley changes');

  await check('an update Ocado applies succeeds', async () => {
    const ocado = { trolley: { [SHAKE]: 1 } };
    await providerFor(ocado).updateBasketItem(SHAKE, 3);
    assert.strictEqual(ocado.trolley[SHAKE], 3);
  });

  await check('an update Ocado does not apply fails, naming the quantity asked for and the quantity held', async () => {
    const provider = providerFor({ trolley: { [SHAKE]: 2 }, limits: { [SHAKE]: 2 } });
    await assert.rejects(provider.updateBasketItem(SHAKE, 6), /trolley holds 2 of .*not the 6 asked for/);
  });

  await check('an add to a product already in the trolley succeeds when the total rises by the quantity added', async () => {
    const ocado = { trolley: { [SHAKE]: 2 } };
    await providerFor(ocado).addToBasket(SHAKE, 3);
    assert.strictEqual(ocado.trolley[SHAKE], 5);
  });

  await check('an add Ocado does not apply fails, naming the total asked for and the quantity held', async () => {
    const provider = providerFor({ trolley: { [SHAKE]: 2 }, limits: { [SHAKE]: 2 } });
    await assert.rejects(provider.addToBasket(SHAKE, 1), /trolley holds 2 of .*not the 3 asked for/);
  });

  await check('a refused change to an unavailable product also says Ocado lists it as unavailable', async () => {
    const provider = providerFor({ trolley: {}, limits: { [ALE]: 0 }, unavailable: [ALE] });
    await assert.rejects(
      provider.addToBasket(ALE, 1),
      /trolley holds 0 of .*not the 1 asked for.*Ocado lists this product as unavailable/
    );
  });

  await check('a refused change to an available product gives no reason', async () => {
    const provider = providerFor({ trolley: { [SHAKE]: 2 }, limits: { [SHAKE]: 2 } });
    await assert.rejects(provider.updateBasketItem(SHAKE, 3), /not the 3 asked for\.$/);
  });

  await check('a refused change still names both quantities when the product endpoint fails', async () => {
    const provider = providerFor({ trolley: { [SHAKE]: 2 }, limits: { [SHAKE]: 2 }, productEndpointDown: true });
    await assert.rejects(provider.updateBasketItem(SHAKE, 3), /trolley holds 2 of .*not the 3 asked for/);
  });

  await check('a removal Ocado applies succeeds', async () => {
    const ocado = { trolley: { [SHAKE]: 2 } };
    await providerFor(ocado).removeFromBasket(SHAKE);
    assert.strictEqual(ocado.trolley[SHAKE], 0);
  });

  await check('a removal Ocado does not apply fails, naming the quantity still held', async () => {
    const provider = providerFor({ trolley: { [SHAKE]: 2 }, stuck: [SHAKE] });
    await assert.rejects(provider.removeFromBasket(SHAKE), /trolley holds 2 of .*not the 0 asked for/);
  });

  await check('clearing the trolley removes every line it can, then fails naming the lines Ocado kept', async () => {
    const ocado = { trolley: { [SHAKE]: 2, [ALE]: 1 }, stuck: [SHAKE] };
    await assert.rejects(providerFor(ocado).clearBasket(), new RegExp(`trolley still holds 2 of ${SHAKE}\\.$`));
    assert.strictEqual(ocado.trolley[ALE], 0);
  });

  await check('clearing a trolley Ocado empties succeeds', async () => {
    const ocado = { trolley: { [SHAKE]: 2, [ALE]: 1 } };
    await providerFor(ocado).clearBasket();
    assert.deepStrictEqual(ocado.trolley, { [SHAKE]: 0, [ALE]: 0 });
  });

  await check('a change whose read-back fails says it was sent and to check the trolley before retrying', async () => {
    const provider = providerFor({ trolley: { [SHAKE]: 1 }, readBackDown: true });
    await assert.rejects(provider.addToBasket(SHAKE, 1), /change was sent.*socket hang up.*[Cc]heck the trolley before retrying/);
  });

  await check('a quantity given as text counts as its number', async () => {
    const ocado = { trolley: { [SHAKE]: 1 } };
    const provider = providerFor(ocado);
    await provider.addToBasket(SHAKE, '2' as any);
    assert.strictEqual(ocado.trolley[SHAKE], 3);
    await provider.updateBasketItem(SHAKE, '2' as any);
    assert.strictEqual(ocado.trolley[SHAKE], 2);
  });

  await check('a quantity that is not a whole number is refused and changes nothing', async () => {
    const ocado = { trolley: { [SHAKE]: 1 } };
    const provider = providerFor(ocado);
    for (const quantity of [null, NaN, 1.5, -1, 'two']) {
      await assert.rejects(provider.addToBasket(SHAKE, quantity as any), /whole number/);
      await assert.rejects(provider.updateBasketItem(SHAKE, quantity as any), /whole number/);
    }
    assert.strictEqual(ocado.trolley[SHAKE], 1);
  });

  if (failures) {
    console.error(`\n${failures} failed`);
    process.exit(1);
  }
})();
