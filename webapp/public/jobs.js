// Print progress strip: one card per job sent to CUPS, polled until it is no longer active.
// Also puts the number of active jobs on the Print switch as a badge.

import { t } from './i18n.js';
import * as api from './api.js';
import {
  loadTracked, saveTracked, trackJobs, dismissJob, describeJob, activeCount, pendingStatuses,
} from './job-tracker.js';

const POLL_MS = 2000;

const $ = (id) => document.getElementById(id);

let tracked = [];
let statuses = {};
let pollTimer = null;

function progressFor(info) {
  const bar = document.createElement('progress');
  if (info.state === 'done') {
    bar.max = 1;
    bar.value = 1;
  } else if (info.state === 'printing' && info.pagesDone !== null && info.total > 0) {
    bar.max = info.total;
    bar.value = Math.min(Math.max(info.pagesDone, 0), info.total);
  }
  // Without max/value the bar is indeterminate.
  return bar;
}

function renderCard(item) {
  const info = describeJob(item, statuses[item.jobId]);
  const card = document.createElement('div');
  card.className = `job-card ${info.state}`;

  const title = document.createElement('div');
  title.className = 'job-title';
  const name = document.createElement('span');
  name.className = 'job-name max';
  name.textContent = item.name;
  name.title = item.name;
  const label = document.createElement('span');
  label.className = 'job-state';
  label.textContent = t(`jobs.${info.state}`);
  title.append(name, label);
  card.append(title);

  if (info.active || info.state === 'done') {
    card.append(progressFor(info));
  }
  if (info.state === 'failed' && info.message) {
    const error = document.createElement('p');
    error.className = 'job-error';
    error.textContent = info.message;
    card.append(error);
  }
  if (!info.active) {
    const dismiss = document.createElement('button');
    dismiss.className = 'transparent circle small job-dismiss';
    dismiss.title = t('jobs.dismiss');
    dismiss.dataset.jobId = item.jobId;
    dismiss.innerHTML = '<i>close</i>';
    title.append(dismiss);
  }
  return card;
}

function renderBadge() {
  const count = activeCount(tracked, statuses);
  for (const badge of document.querySelectorAll('.jobs-badge')) {
    badge.textContent = String(count);
    badge.hidden = count === 0;
  }
}

export function renderJobs() {
  $('jobs-strip').hidden = tracked.length === 0;
  $('jobs-list').replaceChildren(...tracked.map(renderCard));
  renderBadge();
}

async function tick() {
  pollTimer = null;
  try {
    statuses = await api.historyStatus();
  } catch {
    // Keep what is shown; the next tick tries again.
    scheduleNext(true);
    return;
  }
  renderJobs();
  scheduleNext(false);
}

function scheduleNext(requestFailed) {
  const keepPolling = requestFailed ? tracked.length > 0 : activeCount(tracked, statuses) > 0;
  if (keepPolling && pollTimer === null) {
    pollTimer = setTimeout(tick, POLL_MS);
  }
}

function startPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
  tick();
}

function dismiss(jobId) {
  tracked = dismissJob(tracked, jobId);
  saveTracked(localStorage, tracked);
  renderJobs();
}

export function trackPrintedJobs(jobs) {
  tracked = trackJobs(tracked, jobs);
  // Until CUPS answers, new jobs show as queued rather than as finished.
  statuses = { ...pendingStatuses(tracked), ...statuses };
  saveTracked(localStorage, tracked);
  renderJobs();
  startPolling();
}

export function initJobs() {
  tracked = loadTracked(localStorage);
  statuses = pendingStatuses(tracked);
  $('jobs-list').addEventListener('click', (event) => {
    const button = event.target.closest('.job-dismiss');
    if (button) {
      dismiss(button.dataset.jobId);
    }
  });
  renderJobs();
  if (tracked.length > 0) {
    startPolling();
  }
}
