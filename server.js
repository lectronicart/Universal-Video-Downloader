const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { URL } = require('url');
let Database = null;
try {
  Database = require('better-sqlite3');
} catch {
  Database = null;
}

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const STORAGE_ROOT = process.env.APP_STORAGE_DIR || __dirname;
const DOWNLOADS_DIR = process.env.APP_DOWNLOADS_DIR || path.join(STORAGE_ROOT, 'downloads');
const DATA_DIR = process.env.APP_DATA_DIR || path.join(STORAGE_ROOT, 'data');
const DB_PATH = path.join(DATA_DIR, 'jobs.db');
const JSON_FALLBACK_PATH = path.join(DATA_DIR, 'jobs.json');
const MAX_JOBS = 500;
const MAX_LOG_LINES = 400;
const MAX_BATCH_URLS = 50;
const MAX_ANALYZE_CONCURRENCY = 4;
const MAX_CONCURRENT_DOWNLOADS = clampInt(process.env.MAX_CONCURRENT_DOWNLOADS, 2, 1, 5);
const AUTH_BROWSER_OPTIONS = new Set(['chrome', 'chromium', 'brave', 'edge', 'firefox', 'safari']);
const CHROME_PROFILE_ROOT = path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
const CHROME_APP_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CHROME_PROFILE_SUBSET_FILES = ['Cookies', 'Cookies-journal', 'Preferences'];
const CHROME_PROFILE_SUBSET_DIRS = ['Local Storage', 'Session Storage', 'IndexedDB', 'WebStorage'];
const TOOL_PATH_DIRS = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];

process.env.PATH = buildToolPath(process.env.PATH);
const YT_DLP_BIN = resolveExecutablePath('YT_DLP_PATH', 'yt-dlp');

ensureDir(DOWNLOADS_DIR);
ensureDir(DATA_DIR);

/** @type {Map<string, any>} */
const jobs = new Map();
/** @type {string[]} */
const queuedJobIds = [];
const activeJobIds = new Set();
let startPromise = null;

const db = initStorageSafe();
loadJobs();

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && parsed.pathname === '/') {
    return serveFile(path.join(__dirname, 'public', 'index.html'), 'text/html', res);
  }
  if (req.method === 'GET' && parsed.pathname === '/styles.css') {
    return serveFile(path.join(__dirname, 'public', 'styles.css'), 'text/css', res);
  }
  if (req.method === 'GET' && parsed.pathname === '/app.js') {
    return serveFile(path.join(__dirname, 'public', 'app.js'), 'application/javascript', res);
  }

  if (req.method === 'POST' && parsed.pathname === '/api/analyze') {
    return handleAnalyze(req, res);
  }
  if (req.method === 'POST' && parsed.pathname === '/api/analyze-batch') {
    return handleAnalyzeBatch(req, res);
  }
  if (req.method === 'POST' && parsed.pathname === '/api/download') {
    return handleEnqueueDownload(req, res);
  }
  if (req.method === 'POST' && parsed.pathname === '/api/open-downloads') {
    return handleOpenDownloads(res);
  }
  if (req.method === 'POST' && parsed.pathname === '/api/open-url') {
    return handleOpenUrl(req, res);
  }

  const actionMatch = parsed.pathname.match(/^\/api\/jobs\/([^/]+)\/(pause|resume|cancel|retry|remove)$/);
  if (req.method === 'POST' && actionMatch) {
    return handleJobAction(res, decodeURIComponent(actionMatch[1]), actionMatch[2]);
  }

  const logsMatch = parsed.pathname.match(/^\/api\/jobs\/([^/]+)\/logs$/);
  if (req.method === 'GET' && logsMatch) {
    return handleJobLogs(res, decodeURIComponent(logsMatch[1]));
  }

  if (req.method === 'GET' && parsed.pathname === '/api/jobs') {
    return handleListJobs(res);
  }

  if (req.method === 'GET' && parsed.pathname.startsWith('/api/jobs/')) {
    return handleGetJob(res, decodeURIComponent(parsed.pathname.slice('/api/jobs/'.length)));
  }

  json(res, 404, { error: 'Route not found' });
});

function startHttpServer(options = {}) {
  const host = options.host || HOST;
  const port = options.port === undefined ? PORT : Number(options.port);

  if (startPromise) {
    return startPromise;
  }

  startPromise = new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      startPromise = null;
      reject(error);
    };

    const onListening = () => {
      server.off('error', onError);
      processQueue();
      resolve(server);
    };

    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  return startPromise;
}

async function handleAnalyze(req, res) {
  let inputUrl = null;
  let authOptions = { authMode: 'none', authBrowser: null, authProfile: null };

  try {
    const body = await readJsonBody(req);
    inputUrl = sanitizeUrl(body.url);
    authOptions = parseAuthOptions(body.auth);
    if (!inputUrl) {
      return json(res, 400, { error: 'Please provide a valid URL.' });
    }
    const payload = await analyzeUrlToPayload(inputUrl, authOptions);
    json(res, 200, payload);
  } catch (error) {
    const details = summarizeYtDlpError(error);
    const errorPayload = buildAnalyzeErrorPayload(inputUrl, details, authOptions);
    json(res, 500, errorPayload);
  }
}

async function handleAnalyzeBatch(req, res) {
  let authOptions = { authMode: 'none', authBrowser: null, authProfile: null };

  try {
    const body = await readJsonBody(req);
    authOptions = parseAuthOptions(body.auth);
    const urls = parseAnalyzeUrls(body);

    if (urls.length === 0) {
      return json(res, 400, { error: 'Please provide at least one valid URL.' });
    }
    if (urls.length > MAX_BATCH_URLS) {
      return json(res, 400, {
        error: `Please submit at most ${MAX_BATCH_URLS} URLs at a time.`,
      });
    }

    const results = await mapWithConcurrency(urls, MAX_ANALYZE_CONCURRENCY, async (sourceUrl) => {
      try {
        const payload = await analyzeUrlToPayload(sourceUrl, authOptions);
        return { ok: true, ...payload };
      } catch (error) {
        const details = summarizeYtDlpError(error);
        return { ok: false, sourceUrl, ...buildAnalyzeErrorPayload(sourceUrl, details, authOptions) };
      }
    });

    const successCount = results.filter((entry) => entry.ok).length;
    const failureCount = results.length - successCount;
    const itemsTotal = results.reduce((sum, entry) => sum + (Array.isArray(entry.items) ? entry.items.length : 0), 0);

    json(res, 200, {
      requestedCount: urls.length,
      successCount,
      failureCount,
      itemsTotal,
      results,
    });
  } catch (error) {
    json(res, 500, {
      error: 'Failed to analyze URLs.',
      details: summarizeYtDlpError(error),
    });
  }
}

async function analyzeUrlToPayload(inputUrl, authOptions) {
  let info;
  try {
    info = await runYtDlpJson(inputUrl, authOptions);
  } catch (primaryError) {
    const primaryDetails = summarizeYtDlpError(primaryError);
    if (shouldTrySkoolFallback(inputUrl, primaryDetails, authOptions)) {
      info = await analyzeSkoolViaFallback(inputUrl, authOptions);
    } else {
      throw primaryError;
    }
  }

  const title = info.title || '(untitled)';
  const entries = Array.isArray(info.entries) && info.entries.length > 0 ? info.entries : [info];

  const items = entries.map((entry, idx) => {
    const formats = Array.isArray(entry.formats)
      ? entry.formats
          .filter((f) => f.url && !String(f.format_note || '').toLowerCase().includes('storyboard'))
          .map((f) => ({
            formatId: String(f.format_id || ''),
            ext: f.ext || 'unknown',
            resolution: f.resolution || f.format_note || 'unknown',
            filesize: f.filesize || f.filesize_approx || null,
            vcodec: f.vcodec || '',
            acodec: f.acodec || '',
            protocol: f.protocol || '',
          }))
      : [];

    return {
      id: String(entry.id || `${idx}`),
      title: entry.title || title,
      webpageUrl: entry.webpage_url || info.__resolvedUrl || inputUrl,
      referer: entry.__referer || info.__referer || null,
      duration: entry.duration || null,
      thumbnail: entry.thumbnail || null,
      formats,
    };
  });

  return { sourceUrl: inputUrl, title, items };
}

function buildAnalyzeErrorPayload(inputUrl, details, authOptions) {
  const ytDlpMissingIssue = isYtDlpMissingError(details);
  const suggestAuth = shouldSuggestAuth(inputUrl, details, authOptions);
  const safariCookieIssue = isSafariCookieDbError(details);
  const chromeProfileIssue = isChromeProfileMissingError(details);
  const skoolGenericRedirectIssue = isSkoolGenericRedirectError(details);
  const chromeAppleEventsIssue = isChromeAppleScriptPermissionError(details);
  const availableChromeProfiles = chromeProfileIssue ? listChromeProfiles().join(', ') : '';
  const skoolFlowIssue = isSkoolUrl(inputUrl) && String(authOptions?.authMode || 'none') === 'browser';

  return {
    error: ytDlpMissingIssue
      ? 'Failed to analyze URL. yt-dlp was not found.'
      : chromeProfileIssue
      ? 'Failed to analyze URL. Chrome profile was not found.'
      : safariCookieIssue
      ? 'Failed to analyze URL. Safari cookie access failed for this setup.'
      : chromeAppleEventsIssue
        ? 'Failed to analyze URL. Chrome blocked live tab extraction.'
      : skoolGenericRedirectIssue
        ? 'Failed to analyze URL. Chrome is not opening the requested Skool lesson.'
      : skoolFlowIssue
        ? 'Failed to analyze URL. Could not resolve a playable stream from this Skool page.'
      : suggestAuth
        ? 'Failed to analyze URL. This page likely needs your logged-in browser cookies.'
        : 'Failed to analyze URL. Ensure yt-dlp is installed and URL is supported.',
    details,
    hint: ytDlpMissingIssue
      ? 'Install yt-dlp or set YT_DLP_PATH. The app also checks common Homebrew paths like /opt/homebrew/bin/yt-dlp.'
      : chromeProfileIssue
      ? `Use Browser=Chrome and leave profile blank, or use "Default". Available profiles: ${availableChromeProfiles || 'Default'}.`
      : safariCookieIssue
      ? 'For Safari, leave Browser profile empty. If it still fails, switch browser to Chrome/Brave where you are logged in, then analyze again.'
      : chromeAppleEventsIssue
        ? 'In Chrome, enable View > Developer > Allow JavaScript from Apple Events, open the exact Skool lesson, then retry Analyze URL.'
      : skoolGenericRedirectIssue
        ? 'Click Open URL in Chrome, confirm the exact classroom lesson opens and plays without redirecting to About or Login, then retry Analyze URL.'
      : skoolFlowIssue
        ? 'Open the exact Skool lesson in Chrome while logged in, keep Browser=Chrome and profile blank, then click Analyze URL again.'
      : suggestAuth
        ? 'Enable "Use logged-in browser cookies", choose the browser where you are signed into skool.com, and try again.'
        : undefined,
  };
}

async function handleEnqueueDownload(req, res) {
  let inputUrl = null;
  let authOptions = { authMode: 'none', authBrowser: null, authProfile: null };

  try {
    const body = await readJsonBody(req);
    inputUrl = sanitizeUrl(body.url);
    const formatId = String(body.formatId || '').trim();
    const selectedVcodec = String(body.vcodec || '').trim().toLowerCase();
    const selectedAcodec = String(body.acodec || '').trim().toLowerCase();
    const customName = sanitizeFilename(body.filename || 'video');
    const itemTitle = sanitizeTitle(body.title || 'Untitled video');
    const referer = sanitizeOptionalUrl(body.referer);
    authOptions = parseAuthOptions(body.auth);

    if (!inputUrl) {
      return json(res, 400, { error: 'Please provide a valid URL.' });
    }
    if (!formatId) {
      return json(res, 400, { error: 'Please choose a format.' });
    }

    const id = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const outputTemplate = path.join(DOWNLOADS_DIR, `${customName}.%(ext)s`);
    const formatSelector = buildFormatSelector(formatId, selectedVcodec, selectedAcodec);

    const job = {
      id,
      title: itemTitle,
      url: inputUrl,
      formatId,
      formatSelector,
      filenameBase: customName,
      outputTemplate,
      outputDir: DOWNLOADS_DIR,
      status: 'queued',
      progressPercent: 0,
      speed: null,
      eta: null,
      lastLine: 'Queued',
      error: null,
      outputFile: null,
      controlAction: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      attempt: 1,
      authMode: authOptions.authMode,
      authBrowser: authOptions.authBrowser,
      authProfile: authOptions.authProfile,
      referer,
      logs: [`Job queued with format selector: ${formatSelector}`],
      process: null,
    };

    if (job.authMode === 'browser') {
      const profileSuffix = job.authProfile ? ` (profile: ${job.authProfile})` : '';
      job.logs.push(`Using browser cookies: ${job.authBrowser}${profileSuffix}`);
    }
    if (job.referer) {
      job.logs.push(`Using Referer header: ${job.referer}`);
    }

    jobs.set(id, job);
    if (!queuedJobIds.includes(id)) queuedJobIds.push(id);
    saveJob(job);
    trimOldJobs();
    processQueue();

    json(res, 202, { ok: true, message: 'Download queued.', job: toPublicJob(job) });
  } catch (error) {
    const details = summarizeYtDlpError(error);
    const ytDlpMissingIssue = isYtDlpMissingError(details);
    const suggestAuth = shouldSuggestAuth(inputUrl, details, authOptions);
    const safariCookieIssue = isSafariCookieDbError(details);
    const chromeProfileIssue = isChromeProfileMissingError(details);
    const availableChromeProfiles = chromeProfileIssue ? listChromeProfiles().join(', ') : '';
    const skoolFlowIssue = isSkoolUrl(inputUrl) && String(authOptions?.authMode || 'none') === 'browser';

    json(res, 500, {
      error: ytDlpMissingIssue
        ? 'Failed to queue download. yt-dlp was not found.'
        : chromeProfileIssue
        ? 'Failed to queue download. Chrome profile was not found.'
        : safariCookieIssue
        ? 'Failed to queue download. Safari cookie access failed for this setup.'
        : skoolFlowIssue
          ? 'Failed to queue download. Could not resolve a playable stream from this Skool page.'
        : suggestAuth
          ? 'Failed to queue download. This page likely needs your logged-in browser cookies.'
          : 'Failed to queue download.',
      details,
      hint: ytDlpMissingIssue
        ? 'Install yt-dlp or set YT_DLP_PATH. The app also checks common Homebrew paths like /opt/homebrew/bin/yt-dlp.'
        : chromeProfileIssue
        ? `Use Browser=Chrome and leave profile blank, or use "Default". Available profiles: ${availableChromeProfiles || 'Default'}.`
        : safariCookieIssue
        ? 'For Safari, leave Browser profile empty. If it still fails, switch browser to Chrome/Brave where you are logged in.'
        : skoolFlowIssue
          ? 'Analyze the Skool URL first with Browser=Chrome and profile blank, then queue download from the detected result.'
        : suggestAuth
          ? 'Enable "Use logged-in browser cookies" and pick the browser where your skool.com session is active.'
          : undefined,
    });
  }
}

async function handleOpenDownloads(res) {
  try {
    await openDirectory(DOWNLOADS_DIR);
    json(res, 200, { ok: true, message: 'Opened downloads folder.', path: DOWNLOADS_DIR });
  } catch (error) {
    json(res, 500, { error: 'Failed to open downloads folder.', details: String(error.message || error) });
  }
}

async function handleOpenUrl(req, res) {
  try {
    const body = await readJsonBody(req);
    const url = sanitizeUrl(body.url);
    if (!url) {
      return json(res, 400, { error: 'Please provide a valid URL.' });
    }

    await openExternalUrl(url);
    json(res, 200, { ok: true, message: 'Opened URL in your browser.', url });
  } catch (error) {
    json(res, 500, { error: 'Failed to open URL.', details: String(error.message || error) });
  }
}

function handleListJobs(res) {
  const list = Array.from(jobs.values())
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .map(toPublicJob);

  json(res, 200, {
    jobs: list,
    activeJobIds: Array.from(activeJobIds),
    activeCount: activeJobIds.size,
    queuedCount: queuedJobIds.length,
    maxConcurrentDownloads: MAX_CONCURRENT_DOWNLOADS,
  });
}

function handleGetJob(res, id) {
  const job = jobs.get(id);
  if (!job) return json(res, 404, { error: 'Job not found.' });
  json(res, 200, { job: toPublicJob(job) });
}

function handleJobLogs(res, id) {
  const job = jobs.get(id);
  if (!job) return json(res, 404, { error: 'Job not found.' });
  json(res, 200, { id: job.id, title: job.title, logs: Array.isArray(job.logs) ? job.logs : [] });
}

function handleJobAction(res, id, action) {
  const job = jobs.get(id);
  if (!job) return json(res, 404, { error: 'Job not found.' });

  if (action === 'pause') {
    if (job.status === 'queued') {
      removeFromQueue(job.id);
      appendJobLog(job, 'Paused while queued', { persist: false });
      updateJob(job, { status: 'paused', lastLine: 'Paused while queued', finishedAt: new Date().toISOString() });
      return json(res, 200, { ok: true, message: 'Job paused.', job: toPublicJob(job) });
    }
    if (job.status === 'downloading' && job.process) {
      job.controlAction = 'pause';
      job.process.kill('SIGINT');
      return json(res, 200, { ok: true, message: 'Pause requested.', job: toPublicJob(job) });
    }
    return json(res, 409, { error: 'Only queued or downloading jobs can be paused.' });
  }

  if (action === 'resume') {
    if (job.status !== 'paused') return json(res, 409, { error: 'Only paused jobs can be resumed.' });
    queueExistingJob(job, { resetProgress: false, line: 'Resumed and queued', incrementAttempt: false });
    return json(res, 200, { ok: true, message: 'Job resumed.', job: toPublicJob(job) });
  }

  if (action === 'cancel') {
    if (job.status === 'queued' || job.status === 'paused') {
      removeFromQueue(job.id);
      appendJobLog(job, 'Canceled by user', { persist: false });
      updateJob(job, { status: 'canceled', error: null, lastLine: 'Canceled by user', finishedAt: new Date().toISOString() });
      return json(res, 200, { ok: true, message: 'Job canceled.', job: toPublicJob(job) });
    }
    if (job.status === 'downloading' && job.process) {
      job.controlAction = 'cancel';
      job.process.kill('SIGINT');
      return json(res, 200, { ok: true, message: 'Cancel requested.', job: toPublicJob(job) });
    }
    return json(res, 409, { error: 'Only queued, paused, or downloading jobs can be canceled.' });
  }

  if (action === 'retry') {
    if (!['failed', 'canceled', 'completed'].includes(job.status)) {
      return json(res, 409, { error: 'Only failed, canceled, or completed jobs can be retried.' });
    }
    queueExistingJob(job, { resetProgress: true, line: 'Retry queued', incrementAttempt: true });
    return json(res, 200, { ok: true, message: 'Retry queued.', job: toPublicJob(job) });
  }

  if (action === 'remove') {
    if (!['failed', 'canceled', 'completed'].includes(job.status)) {
      return json(res, 409, { error: 'Only completed, failed, or canceled jobs can be removed.' });
    }

    const removedTitle = job.title;
    const keptFile = job.status === 'completed' && job.outputFile;
    deleteJob(job.id);
    return json(res, 200, {
      ok: true,
      removedId: id,
      message: keptFile
        ? `Removed "${removedTitle}" from history. The downloaded file was kept.`
        : `Removed "${removedTitle}" from history.`,
    });
  }

  return json(res, 400, { error: 'Unsupported action.' });
}

function queueExistingJob(job, options) {
  const nextAttempt = options.incrementAttempt ? (Number(job.attempt) || 1) + 1 : Number(job.attempt) || 1;
  removeFromQueue(job.id);
  appendJobLog(job, options.line, { persist: false });
  updateJob(job, {
    status: 'queued',
    progressPercent: options.resetProgress ? 0 : job.progressPercent,
    speed: null,
    eta: null,
    error: null,
    lastLine: options.line,
    outputFile: options.resetProgress ? null : job.outputFile,
    startedAt: null,
    finishedAt: null,
    attempt: nextAttempt,
  });
  queuedJobIds.push(job.id);
  processQueue();
}

function removeFromQueue(jobId) {
  const i = queuedJobIds.indexOf(jobId);
  if (i >= 0) queuedJobIds.splice(i, 1);
}

async function processQueue() {
  while (activeJobIds.size < MAX_CONCURRENT_DOWNLOADS) {
    const nextId = queuedJobIds.shift();
    if (!nextId) return;

    const job = jobs.get(nextId);
    if (!job || job.status !== 'queued') {
      continue;
    }

    startQueuedJob(job);
  }
}

async function startQueuedJob(job) {
  activeJobIds.add(job.id);
  updateJob(job, {
    status: 'downloading',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    lastLine: 'Starting download...',
    controlAction: null,
    speed: null,
    eta: null,
  });
  appendJobLog(job, `Starting attempt ${job.attempt}`, { persist: true });

  try {
    const result = await runYtDlpDownload(job, (progress) => {
      const patch = {};
      if (progress.percent !== null) patch.progressPercent = progress.percent;
      if (progress.speed) patch.speed = progress.speed;
      if (progress.eta) patch.eta = progress.eta;
      if (progress.line) {
        patch.lastLine = progress.line;
        appendJobLog(job, progress.line, { persist: false });
      }
      if (progress.destination) patch.outputFile = progress.destination;
      if (Object.keys(patch).length > 0) updateJob(job, patch);
    });

    if (result.controlled === 'pause') {
      appendJobLog(job, 'Paused by user', { persist: false });
      updateJob(job, { status: 'paused', lastLine: 'Paused by user', finishedAt: new Date().toISOString() });
    } else if (result.controlled === 'cancel') {
      appendJobLog(job, 'Canceled by user', { persist: false });
      updateJob(job, { status: 'canceled', error: null, lastLine: 'Canceled by user', finishedAt: new Date().toISOString() });
    } else {
      appendJobLog(job, 'Download completed', { persist: false });
      updateJob(job, {
        status: 'completed',
        progressPercent: 100,
        error: null,
        lastLine: job.outputFile ? `Saved to ${job.outputFile}` : 'Download complete',
        finishedAt: new Date().toISOString(),
      });
    }
  } catch (error) {
    appendJobLog(job, `Download failed: ${String(error.message || error)}`, { persist: false });
    updateJob(job, { status: 'failed', error: String(error.message || error), lastLine: 'Download failed', finishedAt: new Date().toISOString() });
  } finally {
    job.process = null;
    job.controlAction = null;
    activeJobIds.delete(job.id);
    saveJob(job);
    trimOldJobs();
    processQueue();
  }
}

function runYtDlpJson(
  inputUrl,
  authOptions = { authMode: 'none', authBrowser: null, authProfile: null },
  requestOptions = { referer: null }
) {
  return new Promise((resolve, reject) => {
    const args = [
      '-J',
      '--no-warnings',
      '--no-playlist',
      ...buildYtDlpAuthArgs(authOptions),
      ...buildYtDlpHeaderArgs(requestOptions),
      inputUrl,
    ];
    const child = spawn(YT_DLP_BIN, args);
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (c) => (stdout += c.toString()));
    child.stderr.on('data', (c) => (stderr += c.toString()));
    child.on('error', (e) => reject(new Error(`Could not start yt-dlp: ${e.message}`)));

    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(stderr || `yt-dlp exited with code ${code}`));
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        reject(new Error(`Failed to parse yt-dlp JSON: ${e.message}`));
      }
    });
  });
}

function runYtDlpDownload(job, onProgress) {
  const primarySelector = job.formatSelector || job.formatId;
  const selectors = [primarySelector, ...buildFallbackFormatSelectors(primarySelector)].filter(Boolean);
  const attempts = buildDownloadAttempts(job, selectors);
  return runYtDlpDownloadWithSelectors(job, attempts, onProgress);
}

async function runYtDlpDownloadWithSelectors(job, attempts, onProgress) {
  let lastError = null;

  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index];
    const selector = attempt.selector;
    if (!selector) continue;

    if (index > 0) {
      const retryLine = `Retrying download with selector "${selector}"${attempt.note ? ` (${attempt.note})` : ''}`;
      onProgress({
        line: retryLine,
        percent: null,
        speed: null,
        eta: null,
        destination: null,
      });
    }

    try {
      return await runSingleYtDlpDownload(job, selector, onProgress, attempt.authOptions);
    } catch (error) {
      lastError = error;
      const details = String(error?.message || error || '');
      const nextAttempt = index < attempts.length - 1 ? attempts[index + 1] : null;
      const shouldRetry = shouldRetryDownloadAttempt(details, attempt, nextAttempt, job);
      if (!shouldRetry) throw error;
    }
  }

  throw lastError || new Error('Download failed.');
}

function runSingleYtDlpDownload(job, formatSelector, onProgress, authOptions = job) {
  return new Promise((resolve, reject) => {
    const args = [
      '--no-warnings',
      '--newline',
      '--continue',
      '--no-simulate',
      '--merge-output-format',
      'mp4',
      ...buildYtDlpAuthArgs(authOptions),
      ...buildYtDlpHeaderArgs(job),
      '-f',
      formatSelector,
      '-o',
      job.outputTemplate,
      job.url,
    ];

    const child = spawn(YT_DLP_BIN, args);
    job.process = child;
    let stderr = '';

    const handleChunk = (chunk) => {
      const lines = chunk.toString().split(/\r?\n/).filter(Boolean);
      for (const line of lines) onProgress(parseYtDlpProgressLine(line));
    };

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      handleChunk(chunk);
    });

    child.on('error', (err) => reject(new Error(`Could not start yt-dlp: ${err.message}`)));

    child.on('close', (code) => {
      const action = job.controlAction;
      if (action === 'pause' || action === 'cancel') return resolve({ controlled: action });
      if (code !== 0) return reject(new Error(stderr || `yt-dlp exited with code ${code}`));
      resolve({ controlled: null });
    });
  });
}

function buildDownloadAttempts(job, selectors) {
  const attempts = [];
  const seen = new Set();
  const primaryAuth = {
    authMode: job.authMode || 'none',
    authBrowser: job.authBrowser || null,
    authProfile: job.authProfile || null,
  };
  const includeNoCookieFallback = isYouTubeUrl(job.url) && String(primaryAuth.authMode) === 'browser';

  for (const selector of selectors) {
    if (!selector) continue;
    pushAttempt(attempts, seen, selector, primaryAuth, primaryAuth.authMode === 'browser' ? 'browser cookies' : null);

    if (includeNoCookieFallback) {
      pushAttempt(
        attempts,
        seen,
        selector,
        { authMode: 'none', authBrowser: null, authProfile: null },
        'without browser cookies'
      );
    }
  }

  return attempts;
}

function pushAttempt(attempts, seen, selector, authOptions, note) {
  const key = `${selector}::${authOptions.authMode || 'none'}::${authOptions.authBrowser || ''}::${authOptions.authProfile || ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  attempts.push({ selector, authOptions, note: note || null });
}

function buildFallbackFormatSelectors(primarySelector) {
  const normalized = String(primarySelector || '').trim();
  if (!normalized) return [];

  const fallbacks = [];

  // Exact format IDs can disappear between analyze and download on YouTube/Skool mirrors.
  if (/\+bestaudio\/best$/i.test(normalized)) {
    fallbacks.push('bestvideo*+bestaudio/best/best', 'best');
  } else if (/^bestvideo\+/i.test(normalized)) {
    fallbacks.push('bestaudio/best', 'best');
  } else if (/^[0-9A-Za-z._-]+$/.test(normalized)) {
    fallbacks.push('bestvideo*+bestaudio/best/best', 'best');
  } else {
    fallbacks.push('best');
  }

  const deduped = [];
  const seen = new Set([normalized]);
  for (const candidate of fallbacks) {
    const value = String(candidate || '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    deduped.push(value);
  }

  return deduped;
}

function isRequestedFormatUnavailableError(details) {
  const text = String(details || '').toLowerCase();
  return (
    text.includes('requested format is not available') ||
    text.includes('requested format not available') ||
    text.includes('format not available')
  );
}

function shouldRetryDownloadAttempt(details, currentAttempt, nextAttempt, job) {
  if (!nextAttempt) return false;

  if (isRequestedFormatUnavailableError(details)) return true;

  const switchingFromBrowserCookies =
    String(currentAttempt?.authOptions?.authMode || 'none') === 'browser' &&
    String(nextAttempt?.authOptions?.authMode || 'none') === 'none';

  if (switchingFromBrowserCookies && isYouTubeUrl(job?.url) && isYouTubeRecoverableAuthError(details)) {
    return true;
  }

  return false;
}

function isYouTubeRecoverableAuthError(details) {
  const text = String(details || '').toLowerCase();
  return (
    text.includes('video unavailable') ||
    text.includes('sign in to confirm') ||
    text.includes('confirm your age') ||
    text.includes('this content isn\'t available')
  );
}

function parseYtDlpProgressLine(line) {
  const cleaned = String(line || '').trim();
  const progressMatch = cleaned.match(/\[download\]\s+([0-9.]+)%/i);
  const speedMatch = cleaned.match(/at\s+([^\s]+)\/s/i);
  const etaMatch = cleaned.match(/ETA\s+(.+)$/i);
  const destinationMatch = cleaned.match(/^\[download\]\s+Destination:\s+(.+)$/i);
  return {
    line: cleaned,
    percent: progressMatch ? Number(progressMatch[1]) : null,
    speed: speedMatch ? speedMatch[1] : null,
    eta: etaMatch ? etaMatch[1] : null,
    destination: destinationMatch ? destinationMatch[1] : null,
  };
}

function buildFormatSelector(formatId, vcodec, acodec) {
  const hasVideo = Boolean(vcodec && vcodec !== 'none');
  const hasAudio = Boolean(acodec && acodec !== 'none');
  if (hasVideo && !hasAudio) return `${formatId}+bestaudio/best`;
  if (!hasVideo && hasAudio) return `bestvideo+${formatId}/best`;
  if (hasVideo && hasAudio) return formatId;
  return `${formatId}+bestaudio/best`;
}

function buildYtDlpHeaderArgs(options) {
  const referer = sanitizeOptionalUrl(options?.referer);
  if (!referer) return [];
  return ['--add-headers', `Referer:${referer}`];
}

function sanitizeOptionalUrl(value) {
  if (!value || typeof value !== 'string') return null;
  const normalized = sanitizeUrl(value);
  return normalized || null;
}

function shouldTrySkoolFallback(url, details, authOptions) {
  if (!isSkoolUrl(url)) return false;
  if (String(authOptions?.authMode || 'none') !== 'browser') return false;
  const normalized = String(details || '').toLowerCase();
  return (
    isUnsupportedUrlError(normalized) ||
    normalized.includes('unable to extract') ||
    normalized.includes('no video formats found') ||
    normalized.includes('unsupported webpage') ||
    normalized.includes('unable to download webpage') ||
    normalized.includes('http error 403') ||
    normalized.includes('forbidden')
  );
}

async function analyzeSkoolViaFallback(skoolUrl, authOptions) {
  const skoolPageData = await extractSkoolPageData(skoolUrl, authOptions);
  const info = await runYtDlpJson(
    skoolPageData.resolvedUrl,
    { authMode: 'none', authBrowser: null, authProfile: null },
    { referer: skoolPageData.referer || null }
  );

  info.title = skoolPageData.title || info.title || '(untitled)';
  info.webpage_url = skoolPageData.resolvedUrl;
  info.__resolvedUrl = skoolPageData.resolvedUrl;
  if (skoolPageData.referer) info.__referer = skoolPageData.referer;
  return info;
}

async function extractSkoolPageData(skoolUrl, authOptions) {
  try {
    return await extractSkoolPageDataViaYtDlpDump(skoolUrl, authOptions);
  } catch (error) {
    if (!canUseChromeHeadlessSkoolFallback(authOptions)) throw error;
    try {
      return await extractSkoolPageDataViaHeadlessChrome(skoolUrl, authOptions, error);
    } catch (chromeError) {
      if (!canUseLiveChromeSkoolFallback(authOptions)) throw chromeError;
      return extractSkoolPageDataViaLiveChrome(skoolUrl, chromeError);
    }
  }
}

function extractSkoolPageDataViaYtDlpDump(skoolUrl, authOptions) {
  return new Promise((resolve, reject) => {
    const args = [
      '--no-warnings',
      '--skip-download',
      '--force-generic-extractor',
      '--dump-pages',
      ...buildYtDlpAuthArgs(authOptions),
      skoolUrl,
    ];
    const child = spawn(YT_DLP_BIN, args);
    let output = '';

    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.on('error', (err) => reject(new Error(`Could not start yt-dlp fallback: ${err.message}`)));
    child.on('close', () => {
      try {
        const parsed = parseNextDataFromDump(output);
        if (!parsed) {
          throw new Error('Could not read Skool page metadata from yt-dlp dump.');
        }

        const nextData = parsed.nextData;
        const pageProps = nextData?.props?.pageProps || {};
        const moduleId = getSkoolModuleIdFromUrl(skoolUrl);
        if (moduleId && !isSkoolClassroomNextData(nextData, pageProps)) {
          throw new Error('Skool redirected this lesson request to a generic group page instead of the classroom lesson. Confirm the Chrome profile is logged into Skool and can open the exact lesson URL.');
        }
        if (moduleId && !String(parsed.html || '').includes(moduleId)) {
          throw new Error(`Skool page data did not include the requested lesson "${moduleId}". Confirm the Chrome profile is logged into Skool and can open the exact lesson URL.`);
        }
        const source = resolveSkoolSourceFromPageProps(pageProps, skoolUrl, moduleId, {
          throwOnMissingModule: true,
          allowUnmatchedCourseFallback: !moduleId,
        });
        const courseTitle = String(pageProps?.course?.metadata?.title || pageProps?.renderData?.course?.metadata?.title || '').trim();
        const htmlTitle = extractHtmlTitle(parsed.html);
        resolve({
          resolvedUrl: source.url,
          referer: source.referer || null,
          title: source.title || courseTitle || htmlTitle || 'Skool video',
        });
      } catch (error) {
        reject(error);
      }
    });
  });
}

function parseNextDataFromDump(rawOutput) {
  const lines = String(rawOutput || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const candidates = lines
    .filter((line) => /^[A-Za-z0-9+/=]{300,}$/.test(line))
    .sort((a, b) => b.length - a.length);

  for (const candidate of candidates) {
    try {
      const html = Buffer.from(candidate, 'base64').toString('utf8');
      const nextDataMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
      if (!nextDataMatch) continue;

      return {
        html,
        nextData: JSON.parse(nextDataMatch[1]),
      };
    } catch {
      // try next candidate
    }
  }

  return null;
}

function isSkoolClassroomNextData(nextData, pageProps) {
  const page = String(nextData?.page || '').toLowerCase();
  const route = String(pageProps?.settings?.mainMenuItem || '').toLowerCase();
  return (
    page.includes('classroom') ||
    route === 'classroom' ||
    pageProps?.settings?.courseRoute === true ||
    Boolean(pageProps?.course || pageProps?.renderData?.course)
  );
}

function extractHtmlTitle(html) {
  const match = String(html || '').match(/<title>([\s\S]*?)<\/title>/i);
  if (!match) return '';
  return String(match[1]).replace(/\s+/g, ' ').trim();
}

function canUseChromeHeadlessSkoolFallback(authOptions) {
  const mode = String(authOptions?.authMode || 'none');
  const browser = String(authOptions?.authBrowser || '').toLowerCase();
  return (
    process.platform === 'darwin' &&
    mode === 'browser' &&
    browser === 'chrome' &&
    fs.existsSync(CHROME_APP_PATH) &&
    fs.existsSync(CHROME_PROFILE_ROOT)
  );
}

function canUseLiveChromeSkoolFallback(authOptions) {
  const mode = String(authOptions?.authMode || 'none');
  const browser = String(authOptions?.authBrowser || '').toLowerCase();
  return process.platform === 'darwin' && mode === 'browser' && browser === 'chrome';
}

async function extractSkoolPageDataViaLiveChrome(skoolUrl, previousError) {
  const moduleId = getSkoolModuleIdFromUrl(skoolUrl);
  await openExternalUrl(skoolUrl);

  const startedAt = Date.now();
  let lastPayload = null;
  let lastError = null;

  while (Date.now() - startedAt < 30000) {
    try {
      const payload = await readSkoolPayloadFromLiveChrome(moduleId);
      lastPayload = payload;

      if (String(payload.href || '').includes('/login')) {
        throw new Error('Chrome opened Skool login instead of the lesson. Log into Skool in Chrome, open the lesson, then retry.');
      }

      if (
        isSkoolClassroomUrl(payload.href) &&
        (!moduleId || payload.hasRequestedModuleId || payload.domCandidates?.length > 0)
      ) {
        const source = resolveSkoolSourceFromLiveChromePayload(payload, skoolUrl, moduleId);
        if (source?.url) {
          return {
            resolvedUrl: source.url,
            referer: source.referer || skoolUrl,
            title: source.title || String(payload.title || '').trim() || 'Skool video',
          };
        }
      }
    } catch (error) {
      lastError = error;
      if (isChromeAppleScriptPermissionError(error)) throw error;
    }

    await delay(1000);
  }

  if (lastPayload && isSkoolClassroomUrl(lastPayload.href) && moduleId && !lastPayload.hasRequestedModuleId) {
    throw new Error(`Chrome opened a Skool classroom page, but it did not include the requested lesson "${moduleId}". Confirm that exact lesson plays in Chrome, then retry.`);
  }

  const details = String(lastError?.message || previousError?.message || previousError || '').trim();
  throw new Error(details || 'Could not read the Skool lesson from your live Chrome tab.');
}

function resolveSkoolSourceFromLiveChromePayload(payload, skoolUrl, moduleId) {
  const pageProps = payload.pageProps || {};
  try {
    const source = resolveSkoolSourceFromPageProps(pageProps, skoolUrl, moduleId, {
      throwOnMissingModule: false,
      allowUnmatchedCourseFallback: false,
    });
    if (source?.url) return source;
  } catch {
    // Fall through to DOM candidates.
  }

  return resolveSkoolSourceFromDomCandidates(payload.domCandidates || [], skoolUrl);
}

async function readSkoolPayloadFromLiveChrome(moduleId) {
  const js = buildLiveChromeSkoolExtractionJs(moduleId);
  const script = [
    'tell application "Google Chrome"',
    '  activate',
    '  if (count of windows) = 0 then make new window',
    `  execute javascript ${JSON.stringify(js)} in active tab of front window`,
    'end tell',
  ].join('\n');

  const output = await runOsascript(script);
  try {
    return JSON.parse(output || '{}');
  } catch (error) {
    throw new Error(`Could not parse Chrome tab data: ${error.message}`);
  }
}

function buildLiveChromeSkoolExtractionJs(moduleId) {
  return `(() => {
    const requestedModuleId = ${JSON.stringify(moduleId || '')};
    const el = document.getElementById('__NEXT_DATA__');
    const nextData = el ? JSON.parse(el.textContent) : null;
    const domCandidates = [];
    const push = (value) => {
      if (typeof value !== 'string') return;
      const normalized = value.trim();
      if (normalized) domCandidates.push(normalized);
    };
    for (const node of document.querySelectorAll('video, source, iframe, embed, a')) {
      push(node.currentSrc);
      push(node.src);
      push(node.href);
      push(node.getAttribute('src'));
      push(node.getAttribute('href'));
      push(node.getAttribute('data-src'));
      push(node.getAttribute('data-url'));
      push(node.getAttribute('data-playback-id'));
      push(node.getAttribute('data-playback-token'));
    }
    for (const script of document.querySelectorAll('script')) {
      const text = script.textContent || '';
      if (/mux\\.com|playbackId|playback_id|m3u8/i.test(text)) {
        push(text.slice(0, 200000));
      }
    }
    return JSON.stringify({
      href: location.href,
      title: document.title || '',
      ready: document.readyState,
      pageProps: nextData?.props?.pageProps || null,
      hasRequestedModuleId: requestedModuleId ? document.documentElement.outerHTML.includes(requestedModuleId) : true,
      domCandidates: Array.from(new Set(domCandidates)).slice(0, 200)
    });
  })()`;
}

function runOsascript(script) {
  return new Promise((resolve, reject) => {
    const child = spawn('osascript', ['-e', script]);
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => reject(new Error(`Could not run AppleScript: ${error.message}`)));
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(stderr || `AppleScript exited with code ${code}`));
      resolve(stdout.trim());
    });
  });
}

function isChromeAppleScriptPermissionError(error) {
  const text = String(error?.message || error || '').toLowerCase();
  return (
    text.includes('not allowed to send keystrokes') ||
    text.includes('not authorized to send apple events') ||
    text.includes('execute javascript') ||
    text.includes('javascript from apple events')
  );
}

async function extractSkoolPageDataViaHeadlessChrome(skoolUrl, authOptions, previousError) {
  const profileName = sanitizeAuthProfile(authOptions?.authProfile || '') || 'Default';
  const sourceProfileDir = path.join(CHROME_PROFILE_ROOT, profileName);
  const localStatePath = path.join(CHROME_PROFILE_ROOT, 'Local State');

  if (!fs.existsSync(sourceProfileDir)) {
    throw previousError || new Error(`Chrome profile "${profileName}" was not found.`);
  }
  if (!fs.existsSync(localStatePath)) {
    throw previousError || new Error('Chrome Local State was not found.');
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-chrome-profile-'));
  const tempProfileDir = path.join(tempRoot, profileName);
  let chromeProcess = null;
  let cdpClient = null;

  try {
    fs.mkdirSync(tempProfileDir, { recursive: true });
    fs.cpSync(localStatePath, path.join(tempRoot, 'Local State'));

    for (const name of CHROME_PROFILE_SUBSET_FILES) {
      const src = path.join(sourceProfileDir, name);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(tempProfileDir, name));
    }
    for (const name of CHROME_PROFILE_SUBSET_DIRS) {
      const src = path.join(sourceProfileDir, name);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(tempProfileDir, name), { recursive: true });
    }

    const port = await getAvailableTcpPort();
    chromeProcess = spawn(
      CHROME_APP_PATH,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${tempRoot}`,
        `--profile-directory=${profileName}`,
        `--remote-debugging-port=${port}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );

    let stderr = '';
    chromeProcess.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    await waitForChromeDevTools(port, 15000);
    const targetResponse = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent('about:blank')}`, {
      method: 'PUT',
    });
    if (!targetResponse.ok) {
      throw new Error(`Chrome DevTools could not create a page target (HTTP ${targetResponse.status}).`);
    }
    const target = await targetResponse.json();

    cdpClient = await createCdpClient(target.webSocketDebuggerUrl);
    await cdpClient.send('Page.enable');
    await cdpClient.send('Runtime.enable');
    await cdpClient.send('Page.navigate', { url: skoolUrl });
    await waitForSkoolNextData(cdpClient, 15000);
    await waitForSkoolPlayableDom(cdpClient, 8000);

    const payloadJson = await evaluateInPage(
      cdpClient,
      `(() => {
        const el = document.getElementById('__NEXT_DATA__');
        const nextData = el ? JSON.parse(el.textContent) : null;
        const domCandidates = [];
        const push = (value) => {
          if (typeof value !== 'string') return;
          const normalized = value.trim();
          if (normalized) domCandidates.push(normalized);
        };
        for (const node of document.querySelectorAll('video, source, iframe, embed, a')) {
          push(node.currentSrc);
          push(node.src);
          push(node.href);
          push(node.getAttribute('src'));
          push(node.getAttribute('href'));
          push(node.getAttribute('data-src'));
          push(node.getAttribute('data-url'));
          push(node.getAttribute('data-playback-id'));
          push(node.getAttribute('data-playback-token'));
        }
        for (const script of document.querySelectorAll('script')) {
          const text = script.textContent || '';
          if (/mux\\.com|playbackId|playback_id|m3u8/i.test(text)) {
            push(text.slice(0, 200000));
          }
        }
        return JSON.stringify({
          href: location.href,
          title: document.title || '',
          pageProps: nextData?.props?.pageProps || null,
          hasRequestedModuleId: ${JSON.stringify(getSkoolModuleIdFromUrl(skoolUrl))} ? document.documentElement.outerHTML.includes(${JSON.stringify(getSkoolModuleIdFromUrl(skoolUrl))}) : true,
          domCandidates: Array.from(new Set(domCandidates)).slice(0, 200)
        });
      })()`
    );
    const payload = JSON.parse(payloadJson || '{}');

    if (String(payload.href || '').includes('/login')) {
      throw new Error('Chrome session opened Skool login instead of the lesson. Open the exact lesson in Chrome while logged in, then retry.');
    }
    if (isSkoolClassroomUrl(skoolUrl) && !isSkoolClassroomUrl(payload.href)) {
      throw new Error('Chrome session opened a generic Skool page instead of the classroom lesson. Open the exact lesson in Chrome while logged in, then retry.');
    }

    const pageProps = payload.pageProps || {};
    const moduleId = getSkoolModuleIdFromUrl(skoolUrl);
    let source = null;
    let pagePropsError = null;
    try {
      source = resolveSkoolSourceFromPageProps(pageProps, skoolUrl, moduleId, {
        throwOnMissingModule: false,
        allowUnmatchedCourseFallback: false,
      });
    } catch (error) {
      pagePropsError = error;
    }
    if (!source?.url && moduleId && !payload.hasRequestedModuleId) {
      throw new Error(`Rendered Skool page did not include the requested lesson "${moduleId}". Open the exact lesson in Chrome while logged in, then retry.`);
    }
    if (!source?.url) {
      source = resolveSkoolSourceFromDomCandidates(payload.domCandidates || [], skoolUrl);
    }
    if (!source?.url && pagePropsError) throw pagePropsError;
    if (!source?.url) {
      throw new Error('Skool page did not expose a playable video URL after rendering in Chrome. Open the exact lesson while logged in, then retry.');
    }
    return {
      resolvedUrl: source.url,
      referer: source.referer || null,
      title: source.title || String(payload.title || '').trim() || 'Skool video',
    };
  } catch (error) {
    if (previousError && String(error?.message || '').startsWith('Chrome session opened Skool login')) {
      throw error;
    }
    const details = String(error?.message || error || '').trim();
    const previousDetails = summarizeYtDlpError(previousError);
    throw new Error(details || previousDetails || 'Failed to read Skool page data from Chrome.');
  } finally {
    if (cdpClient) {
      try {
        await cdpClient.close();
      } catch {}
    }
    if (chromeProcess && !chromeProcess.killed) {
      chromeProcess.kill('SIGTERM');
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

function buildMuxPlaybackUrl(playbackId, playbackToken) {
  const token = String(playbackToken || '').trim();
  return `https://stream.mux.com/${playbackId}.m3u8${token ? `?token=${token}` : ''}`;
}

function resolveSkoolSourceFromDomCandidates(candidates, skoolUrl) {
  const values = Array.isArray(candidates) ? candidates : [];
  const directUrls = [];

  for (const candidate of values) {
    const text = String(candidate || '').trim();
    if (!text) continue;

    const muxFromText = extractMuxStreamUrlFromText(text);
    if (muxFromText) {
      return {
        url: muxFromText,
        referer: skoolUrl,
        title: '',
      };
    }

    for (const url of extractHttpUrlsFromText(text)) {
      directUrls.push(url);
    }
  }

  for (const url of directUrls) {
    const muxUrl = normalizeMuxUrl(url);
    if (muxUrl) {
      return {
        url: muxUrl,
        referer: skoolUrl,
        title: '',
      };
    }
  }

  for (const url of directUrls) {
    const normalized = sanitizeUrl(url);
    if (!normalized || isSkoolUrl(normalized)) continue;
    if (isLikelyPlayableVideoUrl(normalized)) {
      return {
        url: normalized,
        referer: skoolUrl,
        title: '',
      };
    }
  }

  return null;
}

function extractMuxStreamUrlFromText(text) {
  const directMux = String(text || '').match(/https?:\/\/stream\.mux\.com\/[A-Za-z0-9._-]+\.m3u8(?:\?[^"'<>\s\\]+)?/i);
  if (directMux) return sanitizeUrl(directMux[0]);

  for (const url of extractHttpUrlsFromText(text)) {
    const muxUrl = normalizeMuxUrl(url);
    if (muxUrl) return muxUrl;
  }

  const playbackMatch = String(text || '').match(/["'](?:playbackId|muxPlaybackId|muxPlaybackID|playback_id)["']\s*:\s*["']([^"']+)["']/i);
  if (!playbackMatch) return null;

  const tokenMatch = String(text || '').match(/["'](?:playbackToken|signedPlaybackToken|muxPlaybackToken|playback_token|token)["']\s*:\s*["']([^"']+)["']/i);
  return buildMuxPlaybackUrl(playbackMatch[1], tokenMatch ? tokenMatch[1] : '');
}

function extractHttpUrlsFromText(text) {
  const matches = String(text || '').match(/https?:\/\/[^\s"'<>\\]+/gi) || [];
  return matches
    .map((value) => sanitizeUrl(value.replace(/[),.;\]]+$/g, '')))
    .filter(Boolean);
}

function normalizeMuxUrl(rawUrl) {
  const normalized = sanitizeUrl(String(rawUrl || ''));
  if (!normalized) return null;

  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    const playbackId = parsed.pathname.split('/').filter(Boolean)[0] || '';
    if (!playbackId) return null;

    if (host === 'stream.mux.com' && parsed.pathname.toLowerCase().endsWith('.m3u8')) {
      return parsed.toString();
    }

    if (host === 'iframe.mux.com' || host === 'player.mux.com') {
      return buildMuxPlaybackUrl(playbackId.replace(/\.m3u8$/i, ''), parsed.searchParams.get('token') || '');
    }
  } catch {
    return null;
  }

  return null;
}

function isLikelyPlayableVideoUrl(url) {
  const text = String(url || '').toLowerCase();
  return (
    text.includes('.m3u8') ||
    text.includes('.mp4') ||
    text.includes('.webm') ||
    text.includes('youtube.com/watch') ||
    text.includes('youtu.be/') ||
    text.includes('vimeo.com/')
  );
}

function getSkoolModuleIdFromUrl(skoolUrl) {
  try {
    const parsed = new URL(skoolUrl);
    const fromMd = String(parsed.searchParams.get('md') || '').trim();
    if (fromMd) return fromMd;
    return String(parsed.searchParams.get('module') || '').trim();
  } catch {
    return '';
  }
}

function resolveSkoolSourceFromPageProps(pageProps, skoolUrl, moduleId, options = {}) {
  const throwOnMissingModule = options.throwOnMissingModule !== false;
  const allowUnmatchedCourseFallback = options.allowUnmatchedCourseFallback !== false;
  const pageVideoUrl = buildSkoolMuxPlaybackUrlFromNode(pageProps?.video);
  if (pageVideoUrl) {
    return {
      url: pageVideoUrl,
      referer: skoolUrl,
      title: '',
    };
  }

  const treeRoot = pageProps?.renderData?.course || pageProps?.course || pageProps;
  const selectedModule = moduleId ? findSkoolModuleNode(treeRoot, moduleId) : null;
  if (moduleId && !selectedModule && throwOnMissingModule) {
    throw new Error(`Skool lesson "${moduleId}" was not found in page metadata. Open that exact lesson while logged in, then retry.`);
  }

  const fallbackModule = selectedModule
    ? findFirstSkoolModuleWithPlayableSource(selectedModule)
    : allowUnmatchedCourseFallback
      ? findFirstSkoolModuleWithPlayableSource(treeRoot)
      : null;
  const playableSource = fallbackModule ? extractSkoolPlayableSource(fallbackModule, skoolUrl) : null;
  if (playableSource?.url) {
    return {
      url: playableSource.url,
      referer: playableSource.referer || null,
      title: extractSkoolNodeTitle(fallbackModule),
    };
  }

  throw new Error('Skool page did not expose a playable video URL. Open that exact lesson in Chrome while logged in, then retry.');
}

function findSkoolModuleNode(root, moduleId) {
  if (!moduleId) return null;
  const normalizedModuleId = String(moduleId || '').trim();
  return findDeepObject(root, (node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
    return getSkoolNodeIdentifierCandidates(node).some((candidate) => candidate === normalizedModuleId);
  });
}

function findFirstSkoolModuleWithPlayableSource(root) {
  return findDeepObject(root, (node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
    return Boolean(extractSkoolPlayableSource(node, null));
  });
}

function findDeepObject(root, predicate) {
  const seen = new Set();
  const stack = [root];

  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || typeof value !== 'object') continue;
    if (seen.has(value)) continue;
    seen.add(value);

    if (predicate(value)) return value;

    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) {
        stack.push(value[i]);
      }
      continue;
    }

    for (const child of Object.values(value)) {
      stack.push(child);
    }
  }

  return null;
}

function getSkoolNodeIdentifierCandidates(node) {
  const candidates = [
    node?.id,
    node?._id,
    node?.uid,
    node?.uuid,
    node?.moduleId,
    node?.lessonId,
    node?.postId,
    node?.hash,
    node?.slug,
    node?.metadata?.id,
    node?.metadata?._id,
    node?.metadata?.moduleId,
    node?.metadata?.lessonId,
    node?.metadata?.hash,
    node?.metadata?.slug,
    node?.course?.id,
    node?.course?.metadata?.id,
    node?.course?.metadata?.moduleId,
    node?.course?.metadata?.lessonId,
  ];

  const normalized = [];
  for (const candidate of candidates) {
    const value = String(candidate || '').trim();
    if (value) normalized.push(value);
  }

  return normalized;
}

function extractSkoolPlayableSource(node, skoolUrl) {
  const muxUrl = buildSkoolMuxPlaybackUrlFromNode(node);
  if (muxUrl) {
    return {
      url: muxUrl,
      referer: skoolUrl || null,
    };
  }

  const externalUrl = extractSkoolVideoLink(node);
  if (externalUrl) {
    return {
      url: externalUrl,
      referer: null,
    };
  }

  return null;
}

function buildSkoolMuxPlaybackUrlFromNode(node) {
  if (!node || typeof node !== 'object') return null;

  const playbackHolders = [
    node,
    node.video,
    node.asset,
    node.media,
    node.lesson,
    node.metadata,
    node.course?.metadata,
    node.metadata?.video,
    node.metadata?.asset,
    node.course?.metadata?.video,
    node.course?.metadata?.asset,
  ];

  for (const holder of playbackHolders) {
    if (!holder || typeof holder !== 'object') continue;
    const playbackId = String(
      holder.playbackId ||
      holder.muxPlaybackId ||
      holder.muxPlaybackID ||
      holder.playback_id ||
      ''
    ).trim();
    const playbackToken = String(
      holder.playbackToken ||
      holder.signedPlaybackToken ||
      holder.muxPlaybackToken ||
      holder.playback_token ||
      holder.token ||
      ''
    ).trim();
    if (playbackId) return buildMuxPlaybackUrl(playbackId, playbackToken);
  }

  return null;
}

function extractSkoolVideoLink(node) {
  const directCandidates = [
    node?.course?.metadata?.videoLink,
    node?.metadata?.videoLink,
    node?.videoLink,
    node?.course?.metadata?.videoUrl,
    node?.metadata?.videoUrl,
    node?.video?.url,
    node?.video?.src,
    node?.video?.hlsUrl,
    node?.video?.hls_url,
    node?.video?.playbackUrl,
    node?.video?.playback_url,
    node?.asset?.url,
    node?.asset?.src,
    node?.asset?.hlsUrl,
    node?.asset?.hls_url,
    node?.asset?.playbackUrl,
    node?.asset?.playback_url,
  ];

  for (const candidate of directCandidates) {
    const normalized = sanitizeUrl(String(candidate || ''));
    if (!normalized) continue;
    if (isSkoolUrl(normalized)) continue;
    return normalized;
  }

  const textCandidates = [
    node?.course?.metadata?.videoLink,
    node?.metadata?.videoLink,
    node?.course?.metadata?.description,
    node?.metadata?.description,
  ];
  for (const candidate of textCandidates) {
    const text = String(candidate || '');
    const match = text.match(/https?:\/\/[^\s"'<>]+/i);
    if (!match) continue;
    const normalized = sanitizeUrl(match[0]);
    if (!normalized) continue;
    if (isSkoolUrl(normalized)) continue;
    return normalized;
  }

  return null;
}

function extractSkoolNodeTitle(node) {
  const candidates = [
    node?.metadata?.title,
    node?.course?.metadata?.title,
    node?.title,
    node?.course?.title,
    node?.metadata?.name,
    node?.name,
  ];

  for (const candidate of candidates) {
    const title = String(candidate || '').trim();
    if (!title) continue;
    if (looksLikeOpaqueLessonId(title)) continue;
    return title;
  }

  for (const candidate of candidates) {
    const title = String(candidate || '').trim();
    if (title) return title;
  }

  return '';
}

function looksLikeOpaqueLessonId(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  if (/^[a-f0-9]{8,}$/i.test(text)) return true;
  if (/^[a-z0-9_-]{12,}$/i.test(text) && !/[A-Z]/.test(text) && !/\s/.test(text)) return true;
  return false;
}

function isUnsupportedUrlError(details) {
  return String(details || '').toLowerCase().includes('unsupported url');
}

function isSkoolUrl(url) {
  try {
    const host = new URL(String(url || '')).hostname.toLowerCase();
    return host === 'skool.com' || host.endsWith('.skool.com') || host === 'www.skool.com';
  } catch {
    return false;
  }
}

function isSkoolClassroomUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    return isSkoolUrl(parsed.toString()) && parsed.pathname.includes('/classroom/');
  } catch {
    return false;
  }
}

function isYouTubeUrl(url) {
  try {
    const host = new URL(String(url || '')).hostname.toLowerCase();
    return host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com' || host === 'youtu.be';
  } catch {
    return false;
  }
}

function parseAuthOptions(rawAuth) {
  if (!rawAuth || typeof rawAuth !== 'object') {
    return { authMode: 'none', authBrowser: null, authProfile: null };
  }

  const mode = String(rawAuth.mode || 'none').trim().toLowerCase();
  if (!mode || mode === 'none') {
    return { authMode: 'none', authBrowser: null, authProfile: null };
  }

  if (mode !== 'browser') {
    throw new Error('Unsupported auth mode.');
  }

  const browser = String(rawAuth.browser || '').trim().toLowerCase();
  if (!AUTH_BROWSER_OPTIONS.has(browser)) {
    throw new Error('Unsupported browser for login cookies.');
  }

  const profile = browser === 'safari' ? '' : sanitizeAuthProfile(rawAuth.profile);
  return {
    authMode: 'browser',
    authBrowser: browser,
    authProfile: profile || null,
  };
}

function buildYtDlpAuthArgs(authOptions) {
  const mode = String(authOptions?.authMode || 'none');
  if (mode !== 'browser') return [];

  const browser = String(authOptions?.authBrowser || '').toLowerCase();
  if (!AUTH_BROWSER_OPTIONS.has(browser)) return [];

  if (browser === 'safari') {
    return ['--cookies-from-browser', 'safari'];
  }

  const profile = sanitizeAuthProfile(authOptions?.authProfile || '');
  const browserSpec = profile ? `${browser}:${profile}` : browser;
  return ['--cookies-from-browser', browserSpec];
}

function sanitizeAuthProfile(raw) {
  return String(raw || '').replace(/[\r\n]/g, ' ').trim().slice(0, 120);
}

function getAvailableTcpPort() {
  return new Promise((resolve, reject) => {
    const net = require('net');
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, HOST, () => {
      const address = server.address();
      server.close((closeError) => {
        if (closeError) return reject(closeError);
        if (!address || typeof address === 'string') {
          return reject(new Error('Could not reserve a local Chrome debugging port.'));
        }
        resolve(address.port);
      });
    });
  });
}

async function waitForChromeDevTools(port, timeoutMs) {
  const startedAt = Date.now();
  let lastError = null;

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
      lastError = new Error(`Chrome DevTools returned HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }

  throw lastError || new Error('Timed out waiting for Chrome DevTools.');
}

function createCdpClient(webSocketUrl) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') {
      reject(new Error('WebSocket is not available in this Node runtime.'));
      return;
    }

    const socket = new WebSocket(webSocketUrl);
    const pending = new Map();
    let nextId = 0;

    socket.addEventListener('message', (event) => {
      const payload = JSON.parse(String(event.data || '{}'));
      if (!payload.id || !pending.has(payload.id)) return;
      const handlers = pending.get(payload.id);
      pending.delete(payload.id);
      if (payload.error) {
        handlers.reject(new Error(payload.error.message || JSON.stringify(payload.error)));
      } else {
        handlers.resolve(payload.result || {});
      }
    });

    socket.addEventListener('error', (event) => {
      reject(new Error(`Chrome DevTools WebSocket failed: ${String(event.message || 'unknown error')}`));
    });

    socket.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          return new Promise((sendResolve, sendReject) => {
            const id = ++nextId;
            pending.set(id, { resolve: sendResolve, reject: sendReject });
            socket.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          return new Promise((closeResolve) => {
            if (socket.readyState >= WebSocket.CLOSING) return closeResolve();
            socket.addEventListener('close', () => closeResolve(), { once: true });
            socket.close();
          });
        },
      });
    }, { once: true });
  });
}

async function waitForSkoolNextData(cdpClient, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const stateJson = await evaluateInPage(
        cdpClient,
        `JSON.stringify({
          href: location.href,
          ready: document.readyState,
          hasNext: !!document.getElementById('__NEXT_DATA__')
        })`
      );
      const state = JSON.parse(stateJson || '{}');
      if (state.ready === 'complete' && (state.hasNext || String(state.href || '').includes('/login'))) {
        return;
      }
    } catch {
      // keep polling until the page settles
    }
    await delay(500);
  }

  throw new Error('Timed out waiting for Skool page data in Chrome.');
}

async function waitForSkoolPlayableDom(cdpClient, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const stateJson = await evaluateInPage(
        cdpClient,
        `(() => {
          const values = [];
          const push = (value) => {
            if (typeof value === 'string' && value.trim()) values.push(value.trim());
          };
          for (const node of document.querySelectorAll('video, source, iframe, embed')) {
            push(node.currentSrc);
            push(node.src);
            push(node.getAttribute('src'));
            push(node.getAttribute('data-src'));
            push(node.getAttribute('data-url'));
            push(node.getAttribute('data-playback-id'));
          }
          return JSON.stringify({
            hasCandidate: values.some((value) => /mux\\.com|\\.m3u8|\\.mp4|youtube\\.com|youtu\\.be|vimeo\\.com/i.test(value)),
            ready: document.readyState
          });
        })()`
      );
      const state = JSON.parse(stateJson || '{}');
      if (state.hasCandidate) return;
      if (state.ready === 'complete' && Date.now() - startedAt > 2500) return;
    } catch {
      // The page can re-render while we poll. Try again until timeout.
    }
    await delay(500);
  }
}

async function evaluateInPage(cdpClient, expression) {
  const result = await cdpClient.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
  });
  if (result?.exceptionDetails) {
    throw new Error('Chrome page evaluation failed.');
  }
  return result?.result?.value || '';
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildToolPath(currentPath) {
  const segments = String(currentPath || '')
    .split(path.delimiter)
    .map((segment) => segment.trim())
    .filter(Boolean);

  for (const dir of TOOL_PATH_DIRS) {
    if (fs.existsSync(dir) && !segments.includes(dir)) segments.push(dir);
  }

  return segments.join(path.delimiter);
}

function resolveExecutablePath(envVarName, executableName) {
  const configuredPath = String(process.env[envVarName] || '').trim();
  if (configuredPath) return configuredPath;

  for (const dir of TOOL_PATH_DIRS) {
    const candidate = path.join(dir, executableName);
    if (fs.existsSync(candidate)) return candidate;
  }

  return executableName;
}

function summarizeYtDlpError(error) {
  const text = String(error?.message || error || '').trim();
  const firstLine = text.split('\n').map((line) => line.trim()).find(Boolean) || 'Unknown error.';
  return firstLine.slice(0, 300);
}

function isYtDlpMissingError(details) {
  const text = String(details || '').toLowerCase();
  return text.includes('could not start yt-dlp') && (text.includes('enoent') || text.includes('no such file'));
}

function isSafariCookieDbError(details) {
  return String(details || '').toLowerCase().includes('custom safari cookies database not found');
}

function isChromeProfileMissingError(details) {
  const text = String(details || '').toLowerCase();
  return text.includes('could not find chrome cookies database');
}

function isSkoolGenericRedirectError(details) {
  const text = String(details || '').toLowerCase();
  return (
    text.includes('generic skool page') ||
    text.includes('generic group page') ||
    text.includes('instead of the classroom lesson') ||
    text.includes('did not include the requested lesson')
  );
}

function listChromeProfiles() {
  try {
    if (!fs.existsSync(CHROME_PROFILE_ROOT)) return [];
    return fs
      .readdirSync(CHROME_PROFILE_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name)))
      .map((entry) => entry.name)
      .sort((a, b) => {
        if (a === 'Default') return -1;
        if (b === 'Default') return 1;
        return a.localeCompare(b);
      });
  } catch {
    return [];
  }
}

function shouldSuggestAuth(url, details, authOptions) {
  const source = `${url || ''} ${details || ''}`.toLowerCase();
  const looksPrivate =
    source.includes('skool.com') ||
    source.includes('login') ||
    source.includes('sign in') ||
    source.includes('forbidden') ||
    source.includes('403') ||
    source.includes('cookie') ||
    source.includes('members only') ||
    source.includes('private');

  if (!looksPrivate) return false;
  return String(authOptions?.authMode || 'none') !== 'browser';
}

function initStorageSafe() {
  try {
    return initStorage();
  } catch (error) {
    const reason = String(error.message || error).split('\n')[0];
    console.warn('SQLite unavailable, falling back to JSON persistence: ' + reason);
    return null;
  }
}

function initStorage() {
  if (!Database) {
    return null;
  }

  const connection = new Database(DB_PATH);
  connection.pragma('journal_mode = WAL');
  connection.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      formatId TEXT NOT NULL,
      formatSelector TEXT,
      filenameBase TEXT NOT NULL,
      outputTemplate TEXT NOT NULL,
      outputDir TEXT NOT NULL,
      status TEXT NOT NULL,
      progressPercent REAL NOT NULL DEFAULT 0,
      speed TEXT,
      eta TEXT,
      lastLine TEXT,
      error TEXT,
      outputFile TEXT,
      logs TEXT NOT NULL DEFAULT '[]',
      createdAt TEXT NOT NULL,
      startedAt TEXT,
      finishedAt TEXT,
      attempt INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(createdAt);
  `);
  ensureJobsColumns(connection);
  return connection;
}

function ensureJobsColumns(connection) {
  const cols = connection.prepare('PRAGMA table_info(jobs)').all();
  const names = new Set(cols.map((c) => c.name));
  if (!names.has('logs')) connection.exec(`ALTER TABLE jobs ADD COLUMN logs TEXT NOT NULL DEFAULT '[]';`);
  if (!names.has('formatSelector')) connection.exec(`ALTER TABLE jobs ADD COLUMN formatSelector TEXT;`);
}

function loadJobs() {
  if (db) {
    const rows = db.prepare('SELECT * FROM jobs ORDER BY createdAt ASC').all();
    for (const row of rows) {
      const job = {
        id: row.id,
        title: row.title,
        url: row.url,
        formatId: row.formatId,
        formatSelector: row.formatSelector || row.formatId,
        filenameBase: row.filenameBase,
        outputTemplate: row.outputTemplate,
        outputDir: row.outputDir,
        status: row.status,
        progressPercent: Number(row.progressPercent) || 0,
        speed: row.speed,
        eta: row.eta,
        lastLine: row.lastLine || '',
        error: row.error,
        outputFile: row.outputFile,
        controlAction: null,
        createdAt: row.createdAt,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        attempt: Number(row.attempt) || 1,
        authMode: row.authMode || 'none',
        authBrowser: row.authBrowser || null,
        authProfile: row.authProfile || null,
        logs: safeParseLogArray(row.logs),
        process: null,
      };

      if (job.status === 'downloading' || job.status === 'queued') {
        job.status = 'failed';
        job.error = 'Interrupted because the app restarted.';
        job.lastLine = 'Marked failed after restart';
        job.finishedAt = new Date().toISOString();
        saveJob(job);
      }

      jobs.set(job.id, job);
      if (job.status === 'queued') queuedJobIds.push(job.id);
    }
  } else {
    loadJobsFromJson();
  }
  trimOldJobs();
}

function loadJobsFromJson() {
  if (!fs.existsSync(JSON_FALLBACK_PATH)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(JSON_FALLBACK_PATH, 'utf8'));
    for (const row of raw.jobs || []) {
      jobs.set(row.id, { ...row, process: null, controlAction: null, logs: safeParseLogArray(JSON.stringify(row.logs || [])) });
      if (row.status === 'queued') queuedJobIds.push(row.id);
    }
  } catch {
    // ignore bad fallback file
  }
}

function saveJob(job) {
  if (db) {
    db.prepare(`
      INSERT INTO jobs (
        id,title,url,formatId,formatSelector,filenameBase,outputTemplate,outputDir,
        status,progressPercent,speed,eta,lastLine,error,outputFile,logs,
        createdAt,startedAt,finishedAt,attempt
      ) VALUES (
        @id,@title,@url,@formatId,@formatSelector,@filenameBase,@outputTemplate,@outputDir,
        @status,@progressPercent,@speed,@eta,@lastLine,@error,@outputFile,@logs,
        @createdAt,@startedAt,@finishedAt,@attempt
      )
      ON CONFLICT(id) DO UPDATE SET
        title=excluded.title,
        url=excluded.url,
        formatId=excluded.formatId,
        formatSelector=excluded.formatSelector,
        filenameBase=excluded.filenameBase,
        outputTemplate=excluded.outputTemplate,
        outputDir=excluded.outputDir,
        status=excluded.status,
        progressPercent=excluded.progressPercent,
        speed=excluded.speed,
        eta=excluded.eta,
        lastLine=excluded.lastLine,
        error=excluded.error,
        outputFile=excluded.outputFile,
        logs=excluded.logs,
        createdAt=excluded.createdAt,
        startedAt=excluded.startedAt,
        finishedAt=excluded.finishedAt,
        attempt=excluded.attempt
    `).run({
      ...job,
      formatSelector: job.formatSelector || job.formatId,
      logs: JSON.stringify(Array.isArray(job.logs) ? job.logs : []),
    });
  } else {
    persistJsonFallback();
  }
}

function persistJsonFallback() {
  const payload = {
    jobs: Array.from(jobs.values()).map((j) => ({
      ...j,
      process: null,
      controlAction: null,
    })),
  };
  fs.writeFileSync(JSON_FALLBACK_PATH, JSON.stringify(payload, null, 2));
}

function updateJob(job, patch) {
  Object.assign(job, patch);
  saveJob(job);
}

function deleteJob(jobId) {
  jobs.delete(jobId);
  removeFromQueue(jobId);
  activeJobIds.delete(jobId);
  if (db) {
    db.prepare('DELETE FROM jobs WHERE id = ?').run(jobId);
  } else {
    persistJsonFallback();
  }
}

function toPublicJob(job) {
  return {
    id: job.id,
    title: job.title,
    url: job.url,
    formatId: job.formatId,
    status: job.status,
    progressPercent: job.progressPercent,
    speed: job.speed,
    eta: job.eta,
    lastLine: job.lastLine,
    error: job.error,
    outputFile: job.outputFile,
    outputDir: job.outputDir,
    authMode: job.authMode || 'none',
    authBrowser: job.authBrowser || null,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    attempt: job.attempt,
    logCount: Array.isArray(job.logs) ? job.logs.length : 0,
  };
}

function appendJobLog(job, line, options = { persist: false }) {
  const normalized = String(line || '').trim();
  if (!normalized) return;
  if (!Array.isArray(job.logs)) job.logs = [];

  const timestamp = new Date().toISOString().replace('T', ' ').replace('Z', ' UTC');
  job.logs.push(`[${timestamp}] ${normalized}`);
  if (job.logs.length > MAX_LOG_LINES) job.logs = job.logs.slice(-MAX_LOG_LINES);
  if (options.persist) saveJob(job);
}

function safeParseLogArray(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.map((line) => String(line)).slice(-MAX_LOG_LINES) : [];
  } catch {
    return [];
  }
}

function trimOldJobs() {
  if (jobs.size <= MAX_JOBS) return;
  const terminal = new Set(['completed', 'failed', 'canceled']);
  const sorted = Array.from(jobs.values()).sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  for (const job of sorted) {
    if (jobs.size <= MAX_JOBS) break;
    const isQueued = queuedJobIds.includes(job.id);
    const isActive = activeJobIds.has(job.id);
    if (isQueued || isActive || !terminal.has(job.status)) continue;
    deleteJob(job.id);
  }
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
}

function sanitizeUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value.trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseAnalyzeUrls(body) {
  const collected = [];

  const append = (value) => {
    const normalized = sanitizeUrl(value);
    if (normalized) collected.push(normalized);
  };

  if (typeof body?.url === 'string') {
    append(body.url);
  }

  if (typeof body?.urlsText === 'string') {
    for (const line of body.urlsText.split(/\r?\n/)) {
      append(line);
    }
  }

  if (Array.isArray(body?.urls)) {
    for (const value of body.urls) {
      append(value);
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const value of collected) {
    if (seen.has(value)) continue;
    seen.add(value);
    deduped.push(value);
  }

  return deduped;
}

async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];

  const results = new Array(list.length);
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, list.length));
  let cursor = 0;

  async function runWorker() {
    while (true) {
      const currentIndex = cursor;
      cursor += 1;
      if (currentIndex >= list.length) return;
      results[currentIndex] = await worker(list[currentIndex], currentIndex);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

function clampInt(rawValue, fallback, min, max) {
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed)) return fallback;
  const rounded = Math.floor(parsed);
  return Math.min(Math.max(rounded, min), max);
}

function sanitizeFilename(raw) {
  const base = String(raw || 'video').trim() || 'video';
  return base.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '').replace(/\s+/g, '_').slice(0, 80) || 'video';
}

function sanitizeTitle(raw) {
  return String(raw || 'Untitled video').trim().slice(0, 200) || 'Untitled video';
}

function openDirectory(targetDir) {
  return new Promise((resolve, reject) => {
    let command;
    let args;
    if (process.platform === 'darwin') {
      command = 'open';
      args = [targetDir];
    } else if (process.platform === 'win32') {
      command = 'explorer';
      args = [targetDir];
    } else {
      command = 'xdg-open';
      args = [targetDir];
    }

    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.once('error', (err) => reject(new Error(`Could not open folder: ${err.message}`)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function openExternalUrl(url) {
  return new Promise((resolve, reject) => {
    const args = process.platform === 'darwin'
      ? ['-a', 'Google Chrome', url]
      : [url];
    const command = process.platform === 'darwin'
      ? 'open'
      : process.platform === 'win32'
        ? 'explorer'
        : 'xdg-open';

    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.once('error', (err) => reject(new Error(`Could not open URL: ${err.message}`)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function serveFile(filePath, contentType, res) {
  fs.readFile(filePath, (err, data) => {
    if (err) return json(res, 500, { error: `Failed to load ${path.basename(filePath)}` });
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
      if (body.length > 1_000_000) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function json(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

module.exports = { startHttpServer, server };

if (require.main === module) {
  startHttpServer()
    .then(() => {
      console.log(`App running at http://${HOST}:${PORT}`);
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
