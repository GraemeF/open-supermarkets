/**
 * Ocado search results — offline tests.
 *
 * A signed-in search page carries product data for more than its results: the
 * trolley panel's lines arrive in the same `productEntities` blob, and the
 * panel links each one. The pages below are cut down from the shape of a live
 * search page, with the search's own result list under
 * `data.search.catalogue.data.productGroups` in the page's initial state.
 *
 * No network, no credentials. Ocado's responses come from a fake transport,
 * and HOME points at a scratch directory so no session file is read.
 * Run: npx tsx test/ocado-search.test.ts
 */

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ocado-search-'));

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

function product(productId: string, retailerProductId: string, name: string) {
  return { productId, retailerProductId, name, price: { current: { amount: 2.5 } }, available: true };
}

const FREE_RANGE_EGGS = product('aaaaaaaa-0000-0000-0000-000000000001', '100001', 'Free Range Large Eggs');
const SPONSORED_EGGS = product('aaaaaaaa-0000-0000-0000-000000000002', '100002', 'Sponsored Medium Eggs');
const DUCK_EGGS = product('aaaaaaaa-0000-0000-0000-000000000003', '100003', 'Duck Eggs');
const TROLLEY_CHEDDAR = product('bbbbbbbb-0000-0000-0000-000000000001', '200001', 'Mature Cheddar');

const link = (p: { retailerProductId: string; name: string }) =>
  `<a href="/products/${p.name.toLowerCase().replace(/ /g, '-')}/${p.retailerProductId}">${p.name}</a>`;

/**
 * A search page whose state holds `entities` and ranks `groups`, with the
 * trolley panel's links ahead of the result grid's, as a signed-in page has.
 */
function searchPage(opts: { entities: any[]; groups?: string[][]; trolley: any[]; results: any[] }): string {
  const catalogue =
    opts.groups === undefined
      ? {}
      : { catalogue: { data: { productGroups: opts.groups.map((products) => ({ type: 'cluster', products })) } } };
  const state = {
    data: {
      products: { productEntities: Object.fromEntries(opts.entities.map((e) => [e.productId, e])) },
      search: catalogue,
    },
  };
  return (
    '<html><body>' +
    `<aside data-test="trolley">${opts.trolley.map(link).join('')}</aside>` +
    `<main>${opts.results.map(link).join('')}</main>` +
    `<script data-test="initial-state-script" nonce="">window.__INITIAL_STATE__=${JSON.stringify(state)}</script>` +
    '</body></html>'
  );
}

function providerServing(html: string) {
  const provider = new OcadoProvider();
  (provider as any).client.defaults.adapter = async (config: any) => ({
    status: 200,
    statusText: '',
    headers: {},
    config,
    data: html,
  });
  return provider;
}

const names = (products: { name: string }[]) => products.map((p) => p.name);

(async () => {
  console.log('Ocado search results');

  await check('a search that finds nothing returns nothing, though the trolley holds lines', async () => {
    const page = searchPage({ entities: [TROLLEY_CHEDDAR], groups: [], trolley: [TROLLEY_CHEDDAR], results: [] });
    assert.deepStrictEqual(names(await providerServing(page).search('davidstow grated')), []);
  });

  await check('a search returns its results and none of the trolley lines', async () => {
    const page = searchPage({
      entities: [TROLLEY_CHEDDAR, FREE_RANGE_EGGS, DUCK_EGGS],
      groups: [[FREE_RANGE_EGGS.productId, DUCK_EGGS.productId]],
      trolley: [TROLLEY_CHEDDAR],
      results: [FREE_RANGE_EGGS, DUCK_EGGS],
    });
    assert.deepStrictEqual(names(await providerServing(page).search('eggs')), ['Free Range Large Eggs', 'Duck Eggs']);
  });

  await check('a trolley line the search finds is returned once, in its result place', async () => {
    const page = searchPage({
      entities: [FREE_RANGE_EGGS, DUCK_EGGS],
      groups: [[DUCK_EGGS.productId, FREE_RANGE_EGGS.productId]],
      trolley: [FREE_RANGE_EGGS],
      results: [DUCK_EGGS, FREE_RANGE_EGGS],
    });
    assert.deepStrictEqual(names(await providerServing(page).search('eggs')), ['Duck Eggs', 'Free Range Large Eggs']);
  });

  await check('results follow the page ranking across groups, each product once', async () => {
    const page = searchPage({
      entities: [FREE_RANGE_EGGS, SPONSORED_EGGS, DUCK_EGGS],
      groups: [
        [SPONSORED_EGGS.productId],
        [FREE_RANGE_EGGS.productId, SPONSORED_EGGS.productId],
        [DUCK_EGGS.productId],
      ],
      trolley: [],
      results: [DUCK_EGGS, FREE_RANGE_EGGS, SPONSORED_EGGS],
    });
    assert.deepStrictEqual(names(await providerServing(page).search('eggs')), [
      'Sponsored Medium Eggs',
      'Free Range Large Eggs',
      'Duck Eggs',
    ]);
  });

  await check('a ranked product the page sent no data for is left out', async () => {
    const page = searchPage({
      entities: [DUCK_EGGS],
      groups: [[FREE_RANGE_EGGS.productId, DUCK_EGGS.productId]],
      trolley: [],
      results: [DUCK_EGGS],
    });
    assert.deepStrictEqual(names(await providerServing(page).search('eggs')), ['Duck Eggs']);
  });

  await check('the limit caps the results', async () => {
    const page = searchPage({
      entities: [FREE_RANGE_EGGS, SPONSORED_EGGS, DUCK_EGGS],
      groups: [[FREE_RANGE_EGGS.productId, SPONSORED_EGGS.productId, DUCK_EGGS.productId]],
      trolley: [],
      results: [FREE_RANGE_EGGS, SPONSORED_EGGS, DUCK_EGGS],
    });
    assert.deepStrictEqual(names(await providerServing(page).search('eggs', { limit: 2 })), [
      'Free Range Large Eggs',
      'Sponsored Medium Eggs',
    ]);
  });

  await check('a search page with no result list is an error, not the page’s other products', async () => {
    const page = searchPage({ entities: [TROLLEY_CHEDDAR], trolley: [TROLLEY_CHEDDAR], results: [] });
    await assert.rejects(providerServing(page).search('eggs'), /no search result list/);
  });

  await check('a search page whose state does not parse is an error of its own', async () => {
    const page =
      `<html>${link(TROLLEY_CHEDDAR)}<script>window.__INITIAL_STATE__=` +
      `{"data":{"products":{"productEntities":{}}}; window.other = 1</script></html>`;
    await assert.rejects(providerServing(page).search('eggs'), /initial state could not be read/);
  });

  if (failures) {
    console.error(`\n${failures} failed`);
    process.exit(1);
  }
})();
