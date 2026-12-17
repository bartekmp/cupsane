import { test } from 'node:test';
import assert from 'node:assert/strict';
import { viewForPath } from '../public/route.js';

const BOTH = ['print', 'scan'];

test('viewForPath picks the module named by the path', () => {
  assert.equal(viewForPath('/scan', BOTH), 'scan');
  assert.equal(viewForPath('/print', BOTH), 'print');
  assert.equal(viewForPath('/scan/', BOTH), 'scan');
});

test('viewForPath defaults to print for / and unknown paths', () => {
  assert.equal(viewForPath('/', BOTH), 'print');
  assert.equal(viewForPath('/other', BOTH), 'print');
  assert.equal(viewForPath('/', ['scan']), 'scan');
  assert.equal(viewForPath('/', ['print']), 'print');
});

test('viewForPath ignores a path whose module is disabled', () => {
  assert.equal(viewForPath('/scan', ['print']), 'print');
  assert.equal(viewForPath('/print', ['scan']), 'scan');
});

test('viewForPath uses start when the path does not pick a module', () => {
  assert.equal(viewForPath('/', BOTH, 'scan'), 'scan');
  assert.equal(viewForPath('/', BOTH, 'print'), 'print');
  assert.equal(viewForPath('/', ['print'], 'scan'), 'print');
  assert.equal(viewForPath('/', BOTH, null), 'print');
});

test('viewForPath: an explicit path wins over start', () => {
  assert.equal(viewForPath('/print', BOTH, 'scan'), 'print');
  assert.equal(viewForPath('/scan', BOTH, 'print'), 'scan');
});
