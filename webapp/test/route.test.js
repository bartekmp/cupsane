import { test } from 'node:test';
import assert from 'node:assert/strict';
import { viewForPath, pathForView } from '../public/route.js';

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

test('pathForView maps views to their module path', () => {
  assert.equal(pathForView('print'), '/print');
  assert.equal(pathForView('history'), '/print');
  assert.equal(pathForView('scan'), '/scan');
  assert.equal(pathForView('scans'), '/scan');
});
