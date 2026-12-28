import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import * as auth from '../src/auth';
import { checkMockup } from '../src/check';

beforeEach(() => {
  spyOn(auth, 'requireApiKey').mockReturnValue('test-only');
  spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => mock.restore());

const check = () => checkMockup(import.meta.path, 'Show the navigation');
const skipped = { pass: true, issues: 'Vision check unavailable — skipped' };

test('reports a skipped check when the network is unavailable', async () => {
  spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));
  expect(await check()).toEqual(skipped);
  expect(console.error).toHaveBeenCalledTimes(1);
});

test('reports a skipped check if the request times out while reading the response', async () => {
  const response = Response.json({});
  spyOn(response, 'json').mockRejectedValue(new DOMException('Timed out', 'AbortError'));
  spyOn(globalThis, 'fetch').mockResolvedValue(response);
  expect(await check()).toEqual(skipped);
  expect(console.error).toHaveBeenCalledTimes(1);
});

test('keeps a real FAIL verdict distinct from an unavailable check', async () => {
  spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    choices: [{ message: { content: 'FAIL: Missing navigation' } }],
  }));
  expect(await check()).toEqual({ pass: false, issues: 'Missing navigation' });
  expect(console.error).not.toHaveBeenCalled();
});

for (const payload of [null, {}, { choices: [{ message: { content: 42 } }] }]) {
  test(`skips a malformed verdict in ${JSON.stringify(payload)}`, async () => {
    spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(payload));
    expect(await check()).toEqual(skipped);
    expect(console.error).toHaveBeenCalledTimes(1);
  });
}
