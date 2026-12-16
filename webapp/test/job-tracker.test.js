import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STORAGE_KEY,
  MAX_TRACKED,
  loadTracked,
  saveTracked,
  trackJobs,
  dismissJob,
  describeJob,
  activeCount,
  pendingStatuses,
} from '../public/job-tracker.js';

function fakeStorage(initial) {
  const data = {};
  if (initial !== undefined) {
    data[STORAGE_KEY] = initial;
  }
  return {
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

const job = (id, pages = 1) => ({ jobId: String(id), name: `doc${id}`, pageCount: pages });

test('loadTracked returns [] for missing, corrupt or non-array values', () => {
  assert.deepEqual(loadTracked(fakeStorage()), []);
  assert.deepEqual(loadTracked(fakeStorage('{not json')), []);
  assert.deepEqual(loadTracked(fakeStorage('{"jobId":"1"}')), []);
});

test('loadTracked drops malformed items and keeps valid ones', () => {
  const raw = JSON.stringify([job(1), null, { jobId: 2 }, { jobId: '3', name: 'x', pageCount: 'a' }, job(4)]);
  assert.deepEqual(loadTracked(fakeStorage(raw)), [job(1), job(4)]);
});

test('loadTracked keeps only the newest MAX_TRACKED jobs', () => {
  const many = Array.from({ length: MAX_TRACKED + 5 }, (_, i) => job(i));
  const loaded = loadTracked(fakeStorage(JSON.stringify(many)));
  assert.equal(loaded.length, MAX_TRACKED);
  assert.deepEqual(loaded[0], job(5));
  assert.deepEqual(loaded.at(-1), job(MAX_TRACKED + 4));
});

test('loadTracked survives a throwing storage', () => {
  const storage = {
    getItem: () => {
      throw new Error('denied');
    },
  };
  assert.deepEqual(loadTracked(storage), []);
});

test('saveTracked round-trips and keeps only the newest MAX_TRACKED', () => {
  const storage = fakeStorage();
  const list = Array.from({ length: MAX_TRACKED + 5 }, (_, i) => job(i));
  saveTracked(storage, list);
  const loaded = loadTracked(storage);
  assert.equal(loaded.length, MAX_TRACKED);
  assert.equal(loaded[0].jobId, '5');
  assert.equal(loaded.at(-1).jobId, String(MAX_TRACKED + 4));
});

test('trackJobs appends new jobs and skips ones already tracked', () => {
  const result = trackJobs([job(1)], [job(1), job(2)]);
  assert.deepEqual(result, [job(1), job(2)]);
});

test('dismissJob removes only the given job', () => {
  assert.deepEqual(dismissJob([job(1), job(2)], '1'), [job(2)]);
});

test('describeJob treats a missing status as done', () => {
  const d = describeJob(job(1, 3), undefined);
  assert.equal(d.state, 'done');
  assert.equal(d.active, false);
  assert.equal(d.total, 3);
});

test('describeJob treats archived as done', () => {
  const d = describeJob(job(1), { state: 'archived', message: '', pagesDone: null });
  assert.equal(d.state, 'done');
  assert.equal(d.active, false);
});

test('describeJob reports progress for a printing job', () => {
  const d = describeJob(job(1, 5), { state: 'printing', message: 'ok', pagesDone: 2 });
  assert.deepEqual(d, { state: 'printing', pagesDone: 2, total: 5, message: 'ok', active: true });
});

test('describeJob: queued is active, failed and canceled are not', () => {
  assert.equal(describeJob(job(1), { state: 'queued', message: '', pagesDone: null }).active, true);
  assert.equal(describeJob(job(1), { state: 'failed', message: 'jam', pagesDone: 0 }).active, false);
  assert.equal(describeJob(job(1), { state: 'canceled', message: '', pagesDone: null }).active, false);
});

test('activeCount counts only queued and printing jobs', () => {
  const list = [job(1), job(2), job(3), job(4), job(5)];
  const statuses = {
    1: { state: 'queued', message: '', pagesDone: null },
    2: { state: 'printing', message: '', pagesDone: 1 },
    3: { state: 'failed', message: '', pagesDone: 0 },
    4: { state: 'archived', message: '', pagesDone: null },
    // 5 is missing: CUPS forgot it, so it counts as done
  };
  assert.equal(activeCount(list, statuses), 2);
});

test('pendingStatuses makes every tracked job queued, so none reads as done', () => {
  const list = [job(1), job(2)];
  const statuses = pendingStatuses(list);
  assert.equal(describeJob(list[0], statuses[1]).state, 'queued');
  assert.equal(activeCount(list, statuses), 2);
});
