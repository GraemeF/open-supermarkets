/**
 * Ocado user agent and session import — offline tests.
 *
 * No network, no credentials. HOME points at a scratch directory so the
 * session file never touches a real one. Run: npx tsx test/ocado-session.test.ts
 */

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ocado-session-'));
process.env.HOME = scratchHome;

// Loaded after HOME is set, because the session path is fixed when the module loads.
const { OcadoProvider, USER_AGENT, importSession, importSessionFromHeader } = require('../src/providers/ocado');

const sessionFile = path.join(scratchHome, '.ocado', 'session.json');
const savedCookies = (): any[] => JSON.parse(fs.readFileSync(sessionFile, 'utf-8')).cookies;

let failures = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    fs.rmSync(path.join(scratchHome, '.ocado'), { recursive: true, force: true });
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (err: any) {
    failures++;
    console.error(`  ✗ ${name}\n    ${err.message}`);
  }
}

function quietly<T>(fn: () => T): T {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
}

function writeCookieFile(cookies: object[]): string {
  const file = path.join(scratchHome, 'cookies.json');
  fs.writeFileSync(file, JSON.stringify(cookies));
  return file;
}

(async () => {
  console.log('Ocado user agent');

  await check('every request the client sends names the tool, not a browser', async () => {
    const client = (new OcadoProvider() as any).client;
    let sent: any;
    client.defaults.adapter = async (config: any) => {
      sent = config;
      return { data: '', status: 200, statusText: 'OK', headers: {}, config };
    };
    await client.get('/anything');
    const agent = String(sent.headers['User-Agent']);
    assert.match(agent, /open-supermarkets/);
    assert.doesNotMatch(agent, /Mozilla|Chrome|Safari|Macintosh/);
  });

  await check('the user agent the login browser is given names the tool, not a browser', () => {
    assert.match(USER_AGENT, /open-supermarkets/);
    assert.doesNotMatch(USER_AGENT, /Mozilla|Chrome|Safari|Macintosh/);
  });

  console.log('Ocado import-session');

  await check('a Cookie header is saved against Ocado\'s domain', () => {
    quietly(() => importSessionFromHeader('Cookie: sid=abc; token=x=y'));
    assert.deepStrictEqual(
      savedCookies().map(c => [c.name, c.value, c.domain]),
      [['sid', 'abc', '.ocado.com'], ['token', 'x=y', '.ocado.com']],
    );
  });

  await check('a Cookie header with no usable cookie is refused and saves nothing', () => {
    assert.throws(() => importSessionFromHeader('  ;; '), /No cookies parsed/);
    assert.ok(!fs.existsSync(sessionFile));
  });

  await check('a cookie file keeps Ocado\'s cookies and drops every other domain', () => {
    const file = writeCookieFile([
      { name: 'a', value: '1', domain: '.ocado.com' },
      { name: 'b', value: '2', domain: 'www.ocado.com' },
      { name: 'c', value: '3', domain: '.tesco.com' },
      { name: 'd', value: '4', domain: '.notocado.com' },
      { name: 'e', value: '5', domain: '.ocado.com.evil.example' },
    ]);
    quietly(() => importSession(file));
    assert.deepStrictEqual(savedCookies().map(c => c.name), ['a', 'b']);
  });

  await check('a cookie file with no Ocado cookie is refused and saves nothing', () => {
    const file = writeCookieFile([{ name: 'c', value: '3', domain: '.tesco.com' }]);
    assert.throws(() => importSession(file), /No Ocado cookies/);
    assert.ok(!fs.existsSync(sessionFile));
  });

  fs.rmSync(scratchHome, { recursive: true, force: true });
  if (failures > 0) {
    console.error(`\n${failures} failed`);
    process.exit(1);
  }
})();
