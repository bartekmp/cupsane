// Pure logic behind the print progress strip: which jobs we follow and how to describe them.
// No DOM, no network; storage is passed in so tests can fake it.

export const STORAGE_KEY = 'cupsane.jobs';
export const MAX_TRACKED = 30;

const ACTIVE_STATES = ['queued', 'printing'];
const KNOWN_STATES = ['queued', 'printing', 'done', 'failed', 'canceled'];

function isTracked(item) {
  return (
    item !== null &&
    typeof item === 'object' &&
    typeof item.jobId === 'string' &&
    typeof item.name === 'string' &&
    Number.isFinite(item.pageCount)
  );
}

// Anything unreadable (missing, corrupt, wrong shape) is treated as "nothing tracked".
export function loadTracked(storage) {
  let parsed;
  try {
    parsed = JSON.parse(storage.getItem(STORAGE_KEY));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed
    .filter(isTracked)
    .map(({ jobId, name, pageCount }) => ({ jobId, name, pageCount }))
    .slice(-MAX_TRACKED);
}

// Keeps the newest MAX_TRACKED so the stored value stays small.
export function saveTracked(storage, list) {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(list.slice(-MAX_TRACKED)));
  } catch {
    // Quota exceeded or storage blocked: tracking just won't survive a reload.
  }
}

export function trackJobs(list, jobs) {
  const known = new Set(list.map((item) => item.jobId));
  const added = jobs.filter((item) => !known.has(item.jobId));
  return [...list, ...added];
}

export function dismissJob(list, jobId) {
  return list.filter((item) => item.jobId !== jobId);
}

// A missing or 'archived' status means CUPS no longer lists the job, i.e. it finished.
// Treating it as done stops the strip from polling that job forever.
export function describeJob(tracked, status) {
  const state = status && KNOWN_STATES.includes(status.state) ? status.state : 'done';
  return {
    state,
    pagesDone: status && Number.isInteger(status.pagesDone) ? status.pagesDone : null,
    total: tracked.pageCount,
    message: (status && status.message) || '',
    active: ACTIVE_STATES.includes(state),
  };
}

// Stand-in statuses used before the first answer: a missing status would read as "done".
export function pendingStatuses(list) {
  const pending = {};
  for (const item of list) {
    pending[item.jobId] = { state: 'queued', message: '', pagesDone: null };
  }
  return pending;
}

export function activeCount(list, statuses) {
  return list.filter((item) => describeJob(item, statuses[item.jobId]).active).length;
}
