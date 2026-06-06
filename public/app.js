const form = document.getElementById('analyze-form');
const statusEl = document.getElementById('status');
const resultsEl = document.getElementById('results');
const jobsEl = document.getElementById('jobs');
const urlInput = document.getElementById('url');
const openDownloadsBtn = document.getElementById('open-downloads-btn');
const queueAllBtn = document.getElementById('queue-all-btn');
const queueSummaryEl = document.getElementById('queue-summary');
const useAuthCookiesEl = document.getElementById('use-auth-cookies');
const authFieldsEl = document.getElementById('auth-fields');
const authBrowserEl = document.getElementById('auth-browser');
const authProfileEl = document.getElementById('auth-profile');

const AUTH_SETTINGS_KEY = 'uvd-auth-settings-v1';

let pollTimer = null;
let analyzedGroups = [];
const expandedLogs = new Set();
const logsCache = new Map();

initAuthControls();

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearResults();
  setStatus('Analyzing URLs...');
  queueAllBtn.hidden = true;

  try {
    const urls = extractSubmittedUrls(urlInput.value);
    if (urls.length === 0) {
      setStatus('Paste at least one valid URL.', 'error');
      return;
    }

    const response = await fetch('/api/analyze-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        urls,
        urlsText: urlInput.value,
        auth: getAuthPayload(),
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      throw new Error(formatApiError(data, 'Analyze failed'));
    }

    renderBatchResults(data.results || []);

    const successCount = Number(data.successCount) || 0;
    const failureCount = Number(data.failureCount) || 0;
    const itemsTotal = Number(data.itemsTotal) || 0;

    if (itemsTotal === 0 && failureCount === 0) {
      setStatus('No videos found in the submitted URLs.', 'error');
      return;
    }

    if (failureCount > 0) {
      setStatus(
        `Analyzed ${urls.length} URL(s). Found ${itemsTotal} video item(s). ${failureCount} URL(s) still need attention.`,
        successCount > 0 ? 'success' : 'error'
      );
    } else {
      setStatus(`Analyzed ${urls.length} URL(s). Found ${itemsTotal} video item(s).`, 'success');
    }

    queueAllBtn.hidden = getQueueableEntries().length === 0;
  } catch (error) {
    setStatus(error.message, 'error');
  }
});

openDownloadsBtn.addEventListener('click', async () => {
  try {
    const response = await fetch('/api/open-downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    const data = await response.json();
    if (!response.ok) {
      throw new Error(formatApiError(data, 'Failed to open downloads folder'));
    }

    setStatus(data.message || 'Opened downloads folder.', 'success');
  } catch (error) {
    setStatus(error.message, 'error');
  }
});

queueAllBtn.addEventListener('click', async () => {
  const entries = getQueueableEntries();
  if (entries.length === 0) {
    setStatus('Analyze some URLs first.', 'error');
    return;
  }

  queueAllBtn.disabled = true;
  const originalLabel = queueAllBtn.textContent;
  queueAllBtn.textContent = 'Queueing All...';

  try {
    const queuedCount = await queueEntriesSequentially(entries);
    if (queuedCount === 0) {
      setStatus('Nothing was queued. Check the detected results and try again.', 'error');
    } else {
      setStatus(`Queued ${queuedCount} download(s).`, 'success');
      await refreshJobs();
    }
  } finally {
    queueAllBtn.disabled = false;
    queueAllBtn.textContent = originalLabel;
  }
});

function initAuthControls() {
  const saved = loadAuthSettings();

  useAuthCookiesEl.checked = Boolean(saved.useAuthCookies);
  authBrowserEl.value = saved.authBrowser || 'chrome';
  authProfileEl.value = saved.authProfile || '';
  refreshAuthControlsVisibility();

  useAuthCookiesEl.addEventListener('change', () => {
    refreshAuthControlsVisibility();
    persistAuthSettings();
  });

  authBrowserEl.addEventListener('change', () => {
    refreshAuthControlsVisibility();
    persistAuthSettings();
  });
  authProfileEl.addEventListener('input', persistAuthSettings);
}

function refreshAuthControlsVisibility() {
  const enabled = useAuthCookiesEl.checked;
  const browser = String(authBrowserEl.value || '').trim().toLowerCase();
  const safariSelected = browser === 'safari';

  authFieldsEl.hidden = !enabled;
  authProfileEl.disabled = !enabled || safariSelected;

  if (safariSelected) {
    authProfileEl.value = '';
    authProfileEl.placeholder = 'Not used for Safari';
  } else {
    authProfileEl.placeholder = 'Leave blank or use Default';
  }
}

function loadAuthSettings() {
  try {
    const raw = localStorage.getItem(AUTH_SETTINGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed;
  } catch {
    return {};
  }
}

function persistAuthSettings() {
  const browser = String(authBrowserEl.value || 'chrome').trim().toLowerCase();
  const profile = browser === 'safari' ? '' : String(authProfileEl.value || '').trim().slice(0, 120);

  localStorage.setItem(
    AUTH_SETTINGS_KEY,
    JSON.stringify({
      useAuthCookies: useAuthCookiesEl.checked,
      authBrowser: browser,
      authProfile: profile,
    })
  );
}

function getAuthPayload() {
  if (!useAuthCookiesEl.checked) return { mode: 'none' };

  const browser = String(authBrowserEl.value || 'chrome').trim().toLowerCase();
  const profile = browser === 'safari' ? '' : String(authProfileEl.value || '').trim().slice(0, 120);
  return { mode: 'browser', browser, profile };
}

function extractSubmittedUrls(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const urls = [];
  const seen = new Set();
  for (const line of lines) {
    try {
      const parsed = new URL(line);
      if (!['http:', 'https:'].includes(parsed.protocol)) continue;
      const normalized = parsed.toString();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      urls.push(normalized);
    } catch {
      // ignore invalid lines
    }
  }

  return urls;
}

function renderBatchResults(results) {
  clearResults();
  analyzedGroups = [];

  const list = Array.isArray(results) ? results : [];
  if (list.length === 0) return;

  const summary = document.createElement('div');
  summary.className = 'results-summary';

  const totalUrls = list.length;
  const okUrls = list.filter((entry) => entry && entry.ok).length;
  const failedUrls = totalUrls - okUrls;
  const totalItems = list.reduce((sum, entry) => sum + (Array.isArray(entry?.items) ? entry.items.length : 0), 0);
  const queueableItems = list.reduce((sum, entry) => sum + getQueueableItemCount(entry), 0);

  summary.append(
    createDetail(`URLs: ${totalUrls}`),
    createDetail(`Successful: ${okUrls}`),
    createDetail(`Needs attention: ${failedUrls}`),
    createDetail(`Detected videos: ${totalItems}`),
    createDetail(`Ready to queue: ${queueableItems}`)
  );
  resultsEl.append(summary);

  for (const result of list) {
    if (!result || typeof result !== 'object') continue;
    if (result.ok) {
      resultsEl.append(renderSuccessGroup(result));
    } else {
      resultsEl.append(renderErrorGroup(result));
    }
  }
}

function renderSuccessGroup(result) {
  const group = document.createElement('section');
  group.className = 'result-group';

  const entries = [];
  const head = document.createElement('div');
  head.className = 'result-group-head';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'result-group-title';

  const title = document.createElement('h3');
  title.textContent = result.title || 'Detected videos';

  const source = document.createElement('a');
  source.className = 'source-link';
  source.href = result.sourceUrl || '#';
  source.target = '_blank';
  source.rel = 'noreferrer';
  source.textContent = result.sourceUrl || '';

  const meta = document.createElement('p');
  meta.className = 'meta';
  meta.textContent = `${Array.isArray(result.items) ? result.items.length : 0} video item(s) detected`;

  titleWrap.append(title, source, meta);

  const queueGroupBtn = document.createElement('button');
  queueGroupBtn.type = 'button';
  queueGroupBtn.className = 'btn-secondary';
  queueGroupBtn.textContent = 'Queue All From URL';
  queueGroupBtn.hidden = !Array.isArray(result.items) || result.items.length === 0;

  queueGroupBtn.addEventListener('click', async () => {
    queueGroupBtn.disabled = true;
    const originalLabel = queueGroupBtn.textContent;
    queueGroupBtn.textContent = 'Queueing...';

    try {
      const queuedCount = await queueEntriesSequentially(entries);
      if (queuedCount > 0) {
        setStatus(`Queued ${queuedCount} download(s) from ${result.title || result.sourceUrl}.`, 'success');
        await refreshJobs();
      } else {
        setStatus(`No downloads were queued for ${result.title || result.sourceUrl}.`, 'error');
      }
    } finally {
      queueGroupBtn.disabled = false;
      queueGroupBtn.textContent = originalLabel;
    }
  });

  head.append(titleWrap, queueGroupBtn);
  group.append(head);
  group.append(buildSuccessGroupSummary(result));

  const itemsWrap = document.createElement('div');
  itemsWrap.className = 'group-items';

  const items = Array.isArray(result.items) ? result.items : [];
  if (items.length === 0) {
    const empty = document.createElement('article');
    empty.className = 'video-card';
    empty.textContent = 'No downloadable formats were found for this URL.';
    itemsWrap.append(empty);
  } else {
    for (const item of items) {
      const rendered = renderItemCard(item, result.sourceUrl || '', entries);
      itemsWrap.append(rendered);
    }
  }

  group.append(itemsWrap);
  analyzedGroups.push({ sourceUrl: result.sourceUrl || '', title: result.title || '', entries });
  return group;
}

function renderErrorGroup(result) {
  const group = document.createElement('section');
  group.className = 'result-group error-group';

  const head = document.createElement('div');
  head.className = 'result-group-head';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'result-group-title';

  const title = document.createElement('h3');
  title.textContent = 'Needs attention';

  const source = document.createElement('a');
  source.className = 'source-link';
  source.href = result.sourceUrl || '#';
  source.target = '_blank';
  source.rel = 'noreferrer';
  source.textContent = result.sourceUrl || 'URL analysis failed';

  titleWrap.append(title, source);
  head.append(titleWrap);

  const summary = document.createElement('div');
  summary.className = 'group-summary';
  summary.append(
    createSummaryPill('Analyze failed', 'danger'),
    createSummaryPill(result.hint ? 'Action available' : 'Retry needed', 'warning')
  );

  if (result.sourceUrl) {
    const openButton = document.createElement('button');
    openButton.type = 'button';
    openButton.className = 'btn-secondary';
    openButton.textContent = 'Open URL in Chrome';
    openButton.addEventListener('click', async () => {
      openButton.disabled = true;
      const originalLabel = openButton.textContent;
      openButton.textContent = 'Opening...';

      try {
        await openUrlInBrowser(result.sourceUrl);
      } finally {
        openButton.disabled = false;
        openButton.textContent = originalLabel;
      }
    });
    summary.append(openButton);
  }

  const errorBox = document.createElement('div');
  errorBox.className = 'group-error-box';

  const errorLine = document.createElement('p');
  errorLine.className = 'meta';
  errorLine.style.color = '#fca5a5';
  errorLine.textContent = String(result.error || 'Analyze failed');

  errorBox.append(errorLine);

  if (result.hint) {
    const hintLine = document.createElement('p');
    hintLine.className = 'group-note';
    hintLine.textContent = result.hint;
    errorBox.append(hintLine);
  }

  if (result.details) {
    const detailsLine = document.createElement('p');
    detailsLine.className = 'meta';
    detailsLine.textContent = `Details: ${firstMeaningfulLine(result.details)}`;
    errorBox.append(detailsLine);
  }

  group.append(head, summary, errorBox);
  return group;
}

async function openUrlInBrowser(url) {
  const response = await fetch('/api/open-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(formatApiError(data, 'Failed to open URL'));
  }

  setStatus(data.message || 'Opened URL in Chrome.', 'success');
}

function buildSuccessGroupSummary(result) {
  const wrap = document.createElement('div');
  wrap.className = 'group-summary';

  const itemCount = Array.isArray(result.items) ? result.items.length : 0;
  const formatCount = countFormats(result.items);
  const queueableCount = getQueueableItemCount(result);

  wrap.append(
    createSummaryPill(`${itemCount} item(s) found`, 'ready'),
    createSummaryPill(`${formatCount} total format choice(s)`),
    createSummaryPill(`${queueableCount} ready to queue`, queueableCount > 0 ? 'ready' : 'warning')
  );

  if (itemCount > 1) {
    wrap.append(createSummaryPill('Good candidate for Queue All From URL'));
  }

  return wrap;
}

function countFormats(items) {
  return (Array.isArray(items) ? items : []).reduce((sum, item) => {
    return sum + (Array.isArray(item?.formats) ? item.formats.length : 0);
  }, 0);
}

function getQueueableItemCount(result) {
  return (Array.isArray(result?.items) ? result.items : []).filter((item) => Array.isArray(item?.formats) && item.formats.length > 0).length;
}

function createSummaryPill(text, tone = '') {
  const pill = document.createElement('span');
  pill.className = `summary-pill ${tone}`.trim();
  pill.textContent = text;
  return pill;
}

function firstMeaningfulLine(value) {
  return String(value || '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) || '';
}

function renderItemCard(item, sourceUrl, entries) {
  const card = document.createElement('article');
  card.className = 'video-card';

  const title = document.createElement('h3');
  title.textContent = item.title || 'Untitled video';

  const meta = document.createElement('p');
  meta.className = 'meta';
  meta.textContent = `${Array.isArray(item.formats) ? item.formats.length : 0} format(s) available`;

  const row = document.createElement('div');
  row.className = 'row';

  const select = document.createElement('select');
  for (const format of item.formats || []) {
    const option = document.createElement('option');
    option.value = format.formatId;
    option.textContent = `${format.formatId} | ${format.ext} | ${format.resolution}`;
    option.dataset.vcodec = String(format.vcodec || '');
    option.dataset.acodec = String(format.acodec || '');
    select.appendChild(option);
  }

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Queue Download';

  const entry = { item, sourceUrl, select, button };
  entries.push(entry);

  button.addEventListener('click', async () => {
    button.disabled = true;
    const originalLabel = button.textContent;
    button.textContent = 'Queueing...';

    try {
      await queueDownloadEntry(entry);
    } finally {
      button.disabled = false;
      button.textContent = originalLabel;
    }
  });

  row.append(select, button);
  card.append(title, meta, row);
  return card;
}

function getQueueableEntries() {
  return analyzedGroups.flatMap((group) => group.entries || []).filter((entry) => entry.select && entry.select.value);
}

async function queueEntriesSequentially(entries) {
  let queuedCount = 0;

  for (const entry of entries) {
    try {
      await queueDownloadEntry(entry, { silent: true });
      queuedCount += 1;
    } catch {
      // keep going so one bad URL does not stop the batch
    }
  }

  return queuedCount;
}

async function queueDownloadEntry(entry, options = { silent: false }) {
  if (!entry?.select?.value) {
    if (!options.silent) setStatus('Choose a format first.', 'error');
    throw new Error('Choose a format first.');
  }

  const selectedOption = entry.select.selectedOptions[0];
  const payload = {
    url: entry.item.webpageUrl || entry.sourceUrl,
    referer: entry.item.referer || '',
    formatId: entry.select.value,
    vcodec: selectedOption?.dataset.vcodec || '',
    acodec: selectedOption?.dataset.acodec || '',
    filename: buildDownloadFilename(entry.item, entry.sourceUrl),
    title: entry.item.title || 'Untitled video',
    auth: getAuthPayload(),
  };

  const response = await fetch('/api/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const data = await response.json();
  if (!response.ok) {
    const error = new Error(formatApiError(data, 'Failed to queue download'));
    if (!options.silent) setStatus(error.message, 'error');
    throw error;
  }

  if (!options.silent) {
    setStatus(`Queued: ${entry.item.title}`, 'success');
    await refreshJobs();
  }

  return data;
}

function buildDownloadFilename(item, sourceUrl) {
  const base = String(item?.title || 'video').trim() || 'video';
  const suffix = getSourceUrlSuffix(sourceUrl || item?.referer || item?.webpageUrl || '');
  return suffix ? `${base}_${suffix}` : base;
}

function getSourceUrlSuffix(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    const md = String(parsed.searchParams.get('md') || '').trim();
    if (md) return md.slice(0, 8);

    const parts = parsed.pathname.split('/').filter(Boolean);
    const last = parts[parts.length - 1] || '';
    return last ? last.slice(0, 24) : '';
  } catch {
    return '';
  }
}

function renderJobs(jobs) {
  jobsEl.innerHTML = '';
  syncLogCaches(jobs);

  if (!Array.isArray(jobs) || jobs.length === 0) {
    const empty = document.createElement('article');
    empty.className = 'job-card';
    empty.textContent = 'No queued or completed downloads yet.';
    jobsEl.append(empty);
    return;
  }

  for (const job of jobs) {
    const card = document.createElement('article');
    card.className = 'job-card';

    const badge = document.createElement('span');
    badge.className = `badge ${job.status}`;
    badge.textContent = job.status;

    const title = document.createElement('h3');
    title.textContent = job.title || 'Untitled video';

    const line = document.createElement('p');
    line.className = 'meta';
    line.textContent = job.lastLine || '';

    const progressWrap = document.createElement('div');
    progressWrap.className = 'progress-wrap';

    const progress = document.createElement('div');
    progress.className = 'progress';

    const progressBar = document.createElement('span');
    progressBar.style.width = `${Math.max(0, Math.min(100, Number(job.progressPercent) || 0))}%`;

    progress.append(progressBar);
    progressWrap.append(progress);

    const details = document.createElement('div');
    details.className = 'job-details';

    details.append(
      createDetail(`${Math.round(Number(job.progressPercent) || 0)}%`),
      createDetail(job.speed ? `Speed: ${job.speed}/s` : 'Speed: -'),
      createDetail(job.eta ? `ETA: ${job.eta}` : 'ETA: -'),
      createDetail(`Added: ${new Date(job.createdAt).toLocaleString()}`),
      createDetail(`Attempt: ${Number(job.attempt) || 1}`),
      createDetail(`Logs: ${Number(job.logCount) || 0}`)
    );

    if (job.authMode === 'browser' && job.authBrowser) {
      details.append(createDetail(`Auth: Browser cookies (${job.authBrowser})`));
    }

    if (job.outputFile) {
      details.append(createDetail(`File: ${job.outputFile}`));
    }

    const actions = document.createElement('div');
    actions.className = 'job-actions';

    if (job.status === 'queued' || job.status === 'downloading') {
      actions.append(createActionButton(job.id, 'Pause', 'pause', 'secondary'));
      actions.append(createActionButton(job.id, 'Cancel', 'cancel', 'danger'));
    } else if (job.status === 'paused') {
      actions.append(createActionButton(job.id, 'Resume', 'resume', 'secondary'));
      actions.append(createActionButton(job.id, 'Cancel', 'cancel', 'danger'));
    } else if (job.status === 'failed' || job.status === 'canceled' || job.status === 'completed') {
      actions.append(createActionButton(job.id, 'Retry', 'retry', 'secondary'));
      actions.append(createActionButton(job.id, 'Remove', 'remove', 'danger'));
    }

    actions.append(createLogsToggleButton(job.id));
    card.append(badge, title, line, progressWrap, details, actions);

    if (expandedLogs.has(job.id)) {
      const cached = logsCache.get(job.id) || [];
      if (Number(job.logCount) > cached.length) {
        fetchJobLogs(job.id).then(() => renderJobsFromCache());
      }
      card.append(createLogsPanel(job.id));
    }

    if (job.error) {
      const errorLine = document.createElement('p');
      errorLine.className = 'meta';
      errorLine.style.color = '#ef4444';
      errorLine.textContent = job.error;
      card.append(errorLine);
    }

    jobsEl.append(card);
  }
}

function createLogsToggleButton(jobId) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn-secondary';
  button.textContent = expandedLogs.has(jobId) ? 'Hide Logs' : 'View Logs';

  button.addEventListener('click', async () => {
    if (expandedLogs.has(jobId)) {
      expandedLogs.delete(jobId);
      renderJobsFromCache();
      return;
    }

    expandedLogs.add(jobId);
    renderJobsFromCache();

    if (!logsCache.has(jobId)) {
      await fetchJobLogs(jobId);
      renderJobsFromCache();
    }
  });

  return button;
}

function createLogsPanel(jobId) {
  const wrap = document.createElement('div');
  wrap.className = 'logs-panel';

  const pre = document.createElement('pre');
  pre.className = 'logs-pre';
  if (!logsCache.has(jobId)) {
    pre.textContent = 'Loading logs...';
  } else {
    const lines = logsCache.get(jobId);
    pre.textContent = lines.length > 0 ? lines.join('\n') : 'No logs yet.';
  }

  wrap.append(pre);
  return wrap;
}

async function fetchJobLogs(jobId) {
  try {
    const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/logs`);
    const data = await response.json();
    if (!response.ok) {
      throw new Error(formatApiError(data, 'Failed to load logs'));
    }

    logsCache.set(jobId, Array.isArray(data.logs) ? data.logs : []);
  } catch (error) {
    setStatus(error.message, 'error');
    logsCache.set(jobId, []);
  }
}

function syncLogCaches(jobs) {
  const validIds = new Set((jobs || []).map((job) => job.id));
  for (const jobId of logsCache.keys()) {
    if (!validIds.has(jobId)) {
      logsCache.delete(jobId);
      expandedLogs.delete(jobId);
    }
  }
}

function renderJobsFromCache() {
  if (jobsEl.querySelectorAll('.job-card').length === 0) return;
  refreshJobs();
}

function createActionButton(jobId, label, action, variant) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `btn-${variant}`;
  button.textContent = label;

  button.addEventListener('click', async () => {
    try {
      if (action === 'remove' && !window.confirm('Remove this item from queue/history? Downloaded files will stay on disk.')) {
        return;
      }

      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(formatApiError(data, `Failed to ${action} job`));
      }

      setStatus(data.message || `Action applied: ${action}`, 'success');
      logsCache.delete(jobId);
      expandedLogs.delete(jobId);
      await refreshJobs();
    } catch (error) {
      setStatus(error.message, 'error');
    }
  });

  return button;
}

function createDetail(text) {
  const span = document.createElement('span');
  span.textContent = text;
  return span;
}

function formatApiError(payload, fallback) {
  if (!payload || typeof payload !== 'object') return fallback;

  const parts = [String(payload.error || fallback)];
  if (payload.hint) parts.push(String(payload.hint));
  if (payload.details) {
    const firstLine = firstMeaningfulLine(payload.details);
    if (firstLine) parts.push(`Details: ${firstLine}`);
  }
  return parts.join(' ');
}

function setStatus(message, type = '') {
  statusEl.textContent = message;
  statusEl.className = `status ${type}`.trim();
}

function clearResults() {
  resultsEl.innerHTML = '';
  analyzedGroups = [];
}

async function refreshJobs() {
  try {
    const response = await fetch('/api/jobs');
    const data = await response.json();
    if (!response.ok) {
      throw new Error(formatApiError(data, 'Failed to load jobs'));
    }

    renderQueueSummary(data);
    renderJobs(data.jobs || []);
  } catch {
    // ignore transient polling issues
  }
}

function renderQueueSummary(data) {
  const activeCount = Number(data?.activeCount) || 0;
  const queuedCount = Number(data?.queuedCount) || 0;
  const maxConcurrent = Number(data?.maxConcurrentDownloads) || 1;
  queueSummaryEl.textContent = `Active downloads: ${activeCount}/${maxConcurrent}. Waiting in queue: ${queuedCount}.`;
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  refreshJobs();
  pollTimer = setInterval(refreshJobs, 1000);
}

startPolling();
