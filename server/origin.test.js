import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameSite } from './origin.js';

const from = (origin, host = '127.0.0.1:9750') => sameSite({ headers: { host, ...(origin ? { origin } : {}) } });

test('the hub\'s own pages, AC and OBS get in', () => {
  assert.ok(from(undefined), 'AC and other programs send no origin');
  assert.ok(from('ws://127.0.0.1:9750'), 'some WebSocket clients do');
  assert.ok(from('http://127.0.0.1:9750'));
  assert.ok(from('http://localhost:9750'));
  assert.ok(from('http://192.168.1.20:9750', '192.168.1.20:9750'), 'a phone on the same network');
});

test('other websites are kept out', () => {
  assert.ok(!from('https://example.com'));
  assert.ok(!from('http://127.0.0.1.example.com'));
  assert.ok(!from('http://192.168.1.99', '192.168.1.20:9750'));
  assert.ok(!from('null'), 'sandboxed frames and local files');
  assert.ok(!from('chrome-extension://abc'));
});
