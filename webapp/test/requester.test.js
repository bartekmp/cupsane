import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceFromUserAgent, describeRequester } from '../src/requester.js';

const UA_CASES = [
  {
    name: 'Android Chrome',
    ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
    expected: 'Android · Chrome',
  },
  {
    name: 'iPhone Safari',
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    expected: 'iOS · Safari',
  },
  {
    name: 'Windows Edge',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0',
    expected: 'Windows · Edge',
  },
  {
    name: 'macOS Firefox',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:127.0) Gecko/20100101 Firefox/127.0',
    expected: 'macOS · Firefox',
  },
  {
    name: 'Linux Chrome',
    ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    expected: 'Linux · Chrome',
  },
  {
    name: 'Android unknown browser',
    ua: 'SomeApp/1.0 (Android 14)',
    expected: 'Android · Unknown',
  },
  { name: 'empty', ua: '', expected: 'Unknown' },
  { name: 'missing', ua: undefined, expected: 'Unknown' },
];

for (const { name, ua, expected } of UA_CASES) {
  test(`deviceFromUserAgent: ${name}`, () => {
    assert.equal(deviceFromUserAgent(ua), expected);
  });
}

test('describeRequester strips ::ffff: and drops the trailing dot', async () => {
  let askedIp;
  const reverse = async (ip) => {
    askedIp = ip;
    return ['laptop.tailnet.ts.net.', 'other.'];
  };
  const result = await describeRequester(
    { ip: '::ffff:100.64.0.5', userAgent: '' },
    { reverse },
  );
  assert.equal(askedIp, '100.64.0.5');
  assert.deepEqual(result, {
    ip: '100.64.0.5', hostname: 'laptop.tailnet.ts.net', device: 'Unknown',
  });
});

test('describeRequester returns null hostname when reverse fails', async () => {
  const reverse = async () => {
    throw new Error('ENOTFOUND');
  };
  const result = await describeRequester({ ip: '10.0.0.1', userAgent: '' }, { reverse });
  assert.equal(result.hostname, null);
  assert.equal(result.ip, '10.0.0.1');
});

test('describeRequester returns null hostname after the timeout', async () => {
  const reverse = () => new Promise(() => {});
  const result = await describeRequester(
    { ip: '10.0.0.1', userAgent: '' },
    { reverse, timeoutMs: 20 },
  );
  assert.equal(result.hostname, null);
});
