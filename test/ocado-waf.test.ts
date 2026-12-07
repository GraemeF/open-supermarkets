/**
 * Ocado AWS WAF challenge handling — offline tests.
 *
 * No network, no browser, no credentials. Ocado's responses come from a fake
 * transport, and the headless browser that renews the firewall token is
 * replaced by a function that hands back new cookies. HOME points at a
 * scratch directory so the session file never touches a real one.
 * Run: npx tsx test/ocado-waf.test.ts
 */

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ocado-waf-'));
process.env.HOME = scratchHome;

// Loaded after HOME is set, because the session path is fixed when the module loads.
const {
  OcadoProvider,
  isWafChallenge,
  oneCookiePerName,
  settleWithin,
  cookiesForOcado,
} = require('../src/providers/ocado');

const sessionDir = path.join(scratchHome, '.ocado');
const sessionFile = path.join(sessionDir, 'session.json');
const savedCookies = (): any[] => JSON.parse(fs.readFileSync(sessionFile, 'utf-8')).cookies;

const CHALLENGE = { status: 202, headers: { 'x-amzn-waf-action': 'challenge' }, data: '' };
const SEARCH_PAGE = {
  status: 200,
  headers: {},
  data:
    '<html><script>window.__INITIAL_STATE__=' +
    '{"data":{"products":{"productEntities":{}},"search":{"catalogue":{"data":{"productGroups":[]}}}}}' +
    '</script></html>',
};

let failures = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    fs.rmSync(sessionDir, { recursive: true, force: true });
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (err: any) {
    failures++;
    console.error(`  ✗ ${name}\n    ${err.message}`);
  }
}

function writeSession(cookies: object[]) {
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(sessionFile, JSON.stringify({ cookies, savedAt: '2026-12-07T00:00:00.000Z' }));
}

/** A provider whose requests are answered in turn by `replies`, recording the Cookie header of each. */
function providerAnswering(replies: object[], renewWafToken: (cookies: any[]) => Promise<any[]>) {
  const provider = new OcadoProvider({ renewWafToken });
  const sentCookies: string[] = [];
  (provider as any).client.defaults.adapter = async (config: any) => {
    sentCookies.push(String(config.headers['Cookie']));
    const reply: any = replies.shift();
    if (!reply) throw new Error('more requests than the test expected');
    return { statusText: '', config, ...reply };
  };
  return { provider, sentCookies };
}

(async () => {
  console.log('Ocado WAF challenge');

  await check('a 202 carrying the challenge action is a challenge', () => {
    assert.strictEqual(isWafChallenge({ status: 202, headers: { 'x-amzn-waf-action': 'challenge' } }), true);
  });

  await check('a 202 without the challenge action is not a challenge', () => {
    assert.strictEqual(isWafChallenge({ status: 202, headers: {} }), false);
  });

  await check('a 200 is not a challenge', () => {
    assert.strictEqual(isWafChallenge({ status: 200, headers: { 'x-amzn-waf-action': 'challenge' } }), false);
  });

  await check('a challenged search renews the token, retries once with it, and finds results', async () => {
    writeSession([
      { name: 'global_sid', value: 'login', domain: '.ocado.com' },
      { name: 'aws-waf-token', value: 'stale', domain: '.ocado.com' },
    ]);
    const { provider, sentCookies } = providerAnswering([CHALLENGE, SEARCH_PAGE], async (cookies) =>
      cookies.map((c) => (c.name === 'aws-waf-token' ? { ...c, value: 'fresh' } : c)),
    );
    const results = await provider.search('eggs');
    assert.deepStrictEqual(results, []);
    assert.deepStrictEqual(sentCookies, [
      'global_sid=login; aws-waf-token=stale',
      'global_sid=login; aws-waf-token=fresh',
    ]);
  });

  await check('a renewed token is saved, so the next run starts with it', async () => {
    writeSession([{ name: 'aws-waf-token', value: 'stale', domain: '.ocado.com' }]);
    const { provider } = providerAnswering([CHALLENGE, SEARCH_PAGE], async () => [
      { name: 'aws-waf-token', value: 'fresh', domain: '.ocado.com' },
    ]);
    await provider.search('eggs');
    assert.deepStrictEqual(savedCookies().map((c) => [c.name, c.value]), [['aws-waf-token', 'fresh']]);
  });

  await check('a request challenged again after renewal is not retried a second time', async () => {
    writeSession([{ name: 'aws-waf-token', value: 'stale', domain: '.ocado.com' }]);
    let renewals = 0;
    const { provider } = providerAnswering([CHALLENGE, CHALLENGE], async (cookies) => {
      renewals++;
      return cookies;
    });
    await assert.rejects(provider.search('eggs'), /AWS WAF challenge/);
    assert.strictEqual(renewals, 1);
  });

  await check('a renewal that fails is reported and leaves the session file as it was', async () => {
    writeSession([{ name: 'aws-waf-token', value: 'stale', domain: '.ocado.com' }]);
    const { provider } = providerAnswering([CHALLENGE], async () => {
      throw new Error('the challenge did not renew the token');
    });
    await assert.rejects(provider.search('eggs'), /did not renew the token/);
    assert.deepStrictEqual(savedCookies().map((c) => c.value), ['stale']);
  });

  await check('an unchallenged request never starts a renewal', async () => {
    writeSession([{ name: 'aws-waf-token', value: 'stale', domain: '.ocado.com' }]);
    let renewals = 0;
    const { provider } = providerAnswering([SEARCH_PAGE], async (cookies) => {
      renewals++;
      return cookies;
    });
    await provider.search('eggs');
    assert.strictEqual(renewals, 0);
  });

  await check('a trolley read challenged again after renewal is reported, not read as an empty trolley', async () => {
    writeSession([{ name: 'aws-waf-token', value: 'stale', domain: '.ocado.com' }]);
    const { provider } = providerAnswering([CHALLENGE, CHALLENGE], async (cookies) => cookies);
    await assert.rejects(provider.getBasket(), /AWS WAF challenge again after the token was renewed/);
  });

  await check('requests challenged at the same time share one renewal', async () => {
    writeSession([{ name: 'aws-waf-token', value: 'stale', domain: '.ocado.com' }]);
    let renewals = 0;
    const { provider, sentCookies } = providerAnswering(
      [CHALLENGE, CHALLENGE, CHALLENGE, SEARCH_PAGE, SEARCH_PAGE, SEARCH_PAGE],
      async () => {
        renewals++;
        return [{ name: 'aws-waf-token', value: 'fresh', domain: '.ocado.com' }];
      },
    );
    await Promise.all([provider.search('eggs'), provider.search('milk'), provider.search('bread')]);
    assert.strictEqual(renewals, 1);
    assert.deepStrictEqual(sentCookies.slice(3), Array(3).fill('aws-waf-token=fresh'));
  });

  await check('a renewal step that never settles fails once its time is up', async () => {
    await assert.rejects(
      settleWithin(new Promise(() => {}), 10, 'the challenge did not finish'),
      /the challenge did not finish/,
    );
  });

  await check('a renewal step that settles in time gives its result', async () => {
    assert.strictEqual(await settleWithin(Promise.resolve('token'), 1000, 'unused'), 'token');
  });

  console.log('Ocado cookie jar');

  await check('the renewed jar keeps every Ocado cookie and no other site\'s', () => {
    const jar = cookiesForOcado([
      { name: 'global_sid', value: 'login', domain: '.ocado.com', path: '/' },
      { name: 'basket', value: 'scoped', domain: 'www.ocado.com', path: '/webshop' },
      { name: 'other', value: 'kept', domain: '.account.ocado.com', path: '/' },
      { name: 'sdk', value: 'dropped', domain: 'de6ef13c1ded.edge.sdk.awswaf.com', path: '/' },
      { name: 'lookalike', value: 'dropped', domain: '.notocado.com', path: '/' },
    ]);
    assert.deepStrictEqual(jar.map((c: any) => c.value), ['login', 'scoped', 'kept']);
  });

  await check('a cookie the server set on .www.ocado.com wins over the imported copy on .ocado.com', () => {
    const jar = oneCookiePerName([
      { name: 'AWSALB', value: 'imported', domain: '.ocado.com' },
      { name: 'AWSALB', value: 'rotated', domain: '.www.ocado.com' },
      { name: 'global_sid', value: 'login', domain: '.ocado.com' },
    ]);
    assert.deepStrictEqual(
      jar.map((c: any) => [c.name, c.value]),
      [['AWSALB', 'rotated'], ['global_sid', 'login']],
    );
  });

  await check('the order of the jar does not change which copy wins', () => {
    const jar = oneCookiePerName([
      { name: 'AWSALB', value: 'rotated', domain: '.www.ocado.com' },
      { name: 'AWSALB', value: 'imported', domain: '.ocado.com' },
    ]);
    assert.deepStrictEqual(jar.map((c: any) => c.value), ['rotated']);
  });

  await check('a host-only cookie wins over the imported copy on .ocado.com', () => {
    const jar = oneCookiePerName([
      { name: 'VISITORID', value: 'imported', domain: '.ocado.com' },
      { name: 'VISITORID', value: 'rotated', domain: 'www.ocado.com' },
    ]);
    assert.deepStrictEqual(jar.map((c: any) => c.value), ['rotated']);
  });

  fs.rmSync(scratchHome, { recursive: true, force: true });
  if (failures > 0) {
    console.error(`\n${failures} failed`);
    process.exit(1);
  }
})();
