import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uploadWithPassword } from '../public/password.js';

function apiError(code) {
  return Object.assign(new Error(code), { code });
}

// Accepts only "secret"; records the password of every attempt.
function fakeUpload() {
  const attempts = [];
  const upload = async (password) => {
    attempts.push(password);
    if (password === undefined) throw apiError('password_required');
    if (password !== 'secret') throw apiError('password_wrong');
    return 'stored';
  };
  return { upload, attempts };
}

test('a file without protection is uploaded without prompting', async () => {
  const ask = async () => assert.fail('must not prompt');
  assert.equal(await uploadWithPassword(async () => 'stored', ask), 'stored');
});

test('prompts, retries with the password and re-prompts after a wrong one', async () => {
  const { upload, attempts } = fakeUpload();
  const answers = ['nope', 'secret'];
  const asked = [];
  const ask = async (wasWrong) => {
    asked.push(wasWrong);
    return answers.shift();
  };
  assert.equal(await uploadWithPassword(upload, ask), 'stored');
  assert.deepEqual(attempts, [undefined, 'nope', 'secret']);
  assert.deepEqual(asked, [false, true]);
});

test('skipping rethrows the server error', async () => {
  const { upload } = fakeUpload();
  await assert.rejects(
    uploadWithPassword(upload, async () => null),
    (err) => err.code === 'password_required',
  );
});

test('other errors are not retried', async () => {
  const failing = async () => { throw apiError('conversion_failed'); };
  await assert.rejects(
    uploadWithPassword(failing, async () => assert.fail('must not prompt')),
    (err) => err.code === 'conversion_failed',
  );
});
