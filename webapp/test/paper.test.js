import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAPER_SIZES, limitPageSizes } from '../public/paper.js';
import { PAPER_SIZES as SERVER_PAPER_SIZES } from '../src/job.js';

const DUPLEX = { key: 'Duplex', label: 'Duplex', default: 'None', choices: ['None'] };

test('PAPER_SIZES mirrors the server paper sizes', () => {
  assert.deepEqual(PAPER_SIZES, Object.keys(SERVER_PAPER_SIZES));
});

test('limitPageSizes drops unknown PageSize choices and keeps the default', () => {
  const pageSize = { key: 'PageSize', label: 'Size', default: 'Letter', choices: ['A4', 'Env10', 'Letter'] };
  assert.deepEqual(limitPageSizes([pageSize, DUPLEX]), [
    { key: 'PageSize', label: 'Size', default: 'Letter', choices: ['A4', 'Letter'] },
    DUPLEX,
  ]);
});

test('limitPageSizes picks A4 when the default is unknown', () => {
  const pageSize = { key: 'PageSize', label: 'Size', default: 'Env10', choices: ['Letter', 'A4', 'Env10'] };
  assert.equal(limitPageSizes([pageSize])[0].default, 'A4');
});

test('limitPageSizes picks the first known size when A4 is missing', () => {
  const pageSize = { key: 'PageSize', label: 'Size', default: 'Env10', choices: ['Env10', 'Legal', 'Letter'] };
  assert.deepEqual(limitPageSizes([pageSize])[0], {
    key: 'PageSize', label: 'Size', default: 'Legal', choices: ['Legal', 'Letter'],
  });
});

test('limitPageSizes drops PageSize when no known size remains', () => {
  const pageSize = { key: 'PageSize', label: 'Size', default: 'Env10', choices: ['Env10', 'w288h432'] };
  assert.deepEqual(limitPageSizes([pageSize, DUPLEX]), [DUPLEX]);
});
