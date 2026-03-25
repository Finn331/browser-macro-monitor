#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');

const ROOT_DIR = process.cwd();
const CONFIG_PATH = path.join(ROOT_DIR, 'config', 'sites.json');
const REPORTS_DIR = path.join(ROOT_DIR, 'output', 'playwright', 'reports');
const SCREENSHOTS_DIR = path.join(ROOT_DIR, 'output', 'playwright', 'screenshots');
const LIVE_DIR = path.join(ROOT_DIR, 'output', 'playwright', 'live');
const LIVE_PREVIEW_PATH = path.join(LIVE_DIR, 'live-preview.png');
const LIVE_PREVIEW_STATE_PATH = path.join(LIVE_DIR, 'live-preview-state.json');
const LIVE_TIMELINE_DIR = path.join(LIVE_DIR, 'timeline');
const LIVE_TIMELINE_STATE_PATH = path.join(LIVE_DIR, 'live-preview-timeline.json');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DASHBOARD_FILE = path.join(PUBLIC_DIR, 'dashboard.html');
const MONITOR_SCRIPT = path.join(ROOT_DIR, 'src', 'monitor.js');

const PORT = Number(process.env.PORT || 3001);
const HOST = String(process.env.HOST || '127.0.0.1');
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_LOG_SIZE = 20000;
const SCHEDULER_TICK_MS = 10000;
const PUBLIC_IP_CACHE_MS = 15000;
const DEFAULT_FINGERPRINT_ROTATION = {
  userAgents: [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'
  ],
  viewports: [
    { width: 1366, height: 768 },
    { width: 1440, height: 900 },
    { width: 1536, height: 864 },
    { width: 1920, height: 1080 }
  ],
  locales: ['id-ID', 'en-US', 'en-GB'],
  timezones: ['Asia/Jakarta', 'Asia/Singapore', 'UTC'],
  colorSchemes: ['light', 'dark', 'no-preference'],
  deviceScaleFactors: [1, 1.25, 1.5],
  hardwareConcurrency: [4, 8, 12],
  deviceMemory: [4, 8, 16],
  platforms: ['Win32', 'Linux x86_64', 'MacIntel'],
  languageSets: [
    ['id-ID', 'id', 'en-US', 'en'],
    ['en-US', 'en'],
    ['en-GB', 'en']
  ]
};

let runState = {
  status: 'idle',
  startedAt: null,
  finishedAt: null,
  dryRun: false,
  trigger: 'manual',
  maxRunMinutes: null,
  timedOut: false,
  stopRequested: false,
  stopReason: null,
  pid: null,
  exitCode: null,
  reportPath: null,
  summaryPath: null,
  stdout: '',
  stderr: '',
  error: null
};

let activeRunChild = null;
let activeRunTimeoutHandle = null;
let activeRunClosedWaiters = [];

let schedulerState = {
  enabled: false,
  mode: 'interval',
  intervalMinutes: 30,
  runDurationMinutes: 3,
  restMinutes: 7,
  extraRestMinutes: 1,
  dryRun: false,
  nextRunAt: null,
  lastRunAt: null,
  lastResult: null
};

let publicIpCache = {
  value: null,
  updatedAt: null,
  error: null
};

function trimLog(log) {
  if (log.length <= MAX_LOG_SIZE) {
    return log;
  }

  return log.slice(log.length - MAX_LOG_SIZE);
}

function appendStdout(text) {
  runState.stdout = trimLog(runState.stdout + text);
  const reportMatch = runState.stdout.match(/Report:\s+(.+)/);
  if (reportMatch && reportMatch[1]) {
    runState.reportPath = reportMatch[1].trim();
  }

  const summaryMatch = runState.stdout.match(/Summary:\s+(.+)/);
  if (summaryMatch && summaryMatch[1]) {
    runState.summaryPath = summaryMatch[1].trim();
  }
}

function appendStderr(text) {
  runState.stderr = trimLog(runState.stderr + text);
}

function clampNumber(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }

  return Math.max(min, Math.min(max, parsed));
}

function normalizeText(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function normalizeSchedulerConfig(schedulerValue) {
  const safe = (schedulerValue && typeof schedulerValue === 'object') ? schedulerValue : {};
  const mode = safe.mode === 'cycle' ? 'cycle' : 'interval';
  return {
    enabled: safe.enabled === true,
    mode,
    intervalMinutes: clampNumber(safe.intervalMinutes, 1, 1440, 30),
    runDurationMinutes: clampNumber(safe.runDurationMinutes, 1, 180, 3),
    restMinutes: clampNumber(safe.restMinutes, 0, 1440, 7),
    extraRestMinutes: clampNumber(safe.extraRestMinutes, 0, 1440, 1),
    dryRun: safe.dryRun === true
  };
}

function scheduleNextRun(fromDate = new Date(), customMinutes = null) {
  if (!schedulerState.enabled) {
    schedulerState.nextRunAt = null;
    return;
  }

  const delayMinutes = customMinutes === null
    ? schedulerState.intervalMinutes
    : clampNumber(customMinutes, 0, 1440 * 7, schedulerState.intervalMinutes);
  const next = new Date(fromDate.getTime() + delayMinutes * 60000);
  schedulerState.nextRunAt = next.toISOString();
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text)
  });
  res.end(text);
}

function sendFile(res, filePath, contentType) {
  if (!fs.existsSync(filePath)) {
    return sendJson(res, 404, { error: 'File not found' });
  }

  const buffer = fs.readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': buffer.length,
    'Cache-Control': 'no-store'
  });
  res.end(buffer);
}

function readJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function normalizeSite(site) {
  return {
    name: String(site.name || '').trim(),
    url: String(site.url || '').trim(),
    enabled: site.enabled !== false,
    maxButtons: Number(site.maxButtons || 20),
    onlySelectors: Array.isArray(site.onlySelectors) ? site.onlySelectors : [
      'button',
      'a',
      "[role='button']",
      "input[type='button']",
      "input[type='submit']"
    ],
    ignoreSelectors: Array.isArray(site.ignoreSelectors) ? site.ignoreSelectors : [
      '[disabled]',
      "[aria-disabled='true']"
    ],
    allowedDomainPatterns: Array.isArray(site.allowedDomainPatterns)
      ? site.allowedDomainPatterns.filter((x) => String(x).trim().length > 0).map((x) => String(x).trim())
      : []
  };
}

function normalizeStringArray(value, fallback, maxItems = 20) {
  const source = Array.isArray(value) ? value : [];
  const normalized = [];
  for (const item of source) {
    const text = normalizeText(item);
    if (text && !normalized.includes(text)) {
      normalized.push(text);
    }
    if (normalized.length >= maxItems) {
      break;
    }
  }

  return normalized.length > 0 ? normalized : [...fallback];
}

function normalizeNumberArray(value, fallback, min, max, useInteger = false, maxItems = 20) {
  const source = Array.isArray(value) ? value : [];
  const normalized = [];
  for (const item of source) {
    let num = Number(item);
    if (!Number.isFinite(num)) {
      continue;
    }

    if (useInteger) {
      num = Math.round(num);
    }

    if (num < min || num > max) {
      continue;
    }

    if (!normalized.includes(num)) {
      normalized.push(num);
    }

    if (normalized.length >= maxItems) {
      break;
    }
  }

  return normalized.length > 0 ? normalized : [...fallback];
}

function normalizeViewportEntry(entry) {
  if (entry && typeof entry === 'object') {
    const width = Number(entry.width);
    const height = Number(entry.height);
    if (
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width >= 320 &&
      width <= 4096 &&
      height >= 320 &&
      height <= 4096
    ) {
      return { width: Math.round(width), height: Math.round(height) };
    }
  }

  const text = normalizeText(entry);
  const match = text.match(/^(\d{3,4})x(\d{3,4})$/i);
  if (!match) {
    return null;
  }

  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width < 320 || width > 4096 || height < 320 || height > 4096) {
    return null;
  }

  return { width, height };
}

function normalizeViewportList(value, fallback) {
  const source = Array.isArray(value) ? value : [];
  const normalized = [];
  for (const item of source) {
    const viewport = normalizeViewportEntry(item);
    if (!viewport) {
      continue;
    }

    const key = `${viewport.width}x${viewport.height}`;
    if (!normalized.some((x) => `${x.width}x${x.height}` === key)) {
      normalized.push(viewport);
    }

    if (normalized.length >= 20) {
      break;
    }
  }

  return normalized.length > 0 ? normalized : fallback.map((x) => ({ width: x.width, height: x.height }));
}

function normalizeLanguageSets(value, fallback) {
  const source = Array.isArray(value) ? value : [];
  const normalized = [];
  for (const languageSet of source) {
    if (!Array.isArray(languageSet)) {
      continue;
    }

    const cleanSet = normalizeStringArray(languageSet, [], 8);
    if (cleanSet.length > 0) {
      normalized.push(cleanSet);
    }

    if (normalized.length >= 20) {
      break;
    }
  }

  return normalized.length > 0 ? normalized : fallback.map((set) => [...set]);
}

function normalizeFingerprintRotationConfig(rawValue, fallbackUserAgent) {
  const safe = (rawValue && typeof rawValue === 'object') ? rawValue : {};

  const colorSchemes = normalizeStringArray(
    safe.colorSchemes,
    DEFAULT_FINGERPRINT_ROTATION.colorSchemes,
    3
  ).filter((value) => value === 'light' || value === 'dark' || value === 'no-preference');

  return {
    enabled: safe.enabled === true,
    userAgents: normalizeStringArray(safe.userAgents, DEFAULT_FINGERPRINT_ROTATION.userAgents, 30),
    viewports: normalizeViewportList(safe.viewports, DEFAULT_FINGERPRINT_ROTATION.viewports),
    locales: normalizeStringArray(safe.locales, DEFAULT_FINGERPRINT_ROTATION.locales, 20),
    timezones: normalizeStringArray(safe.timezones, DEFAULT_FINGERPRINT_ROTATION.timezones, 20),
    colorSchemes: colorSchemes.length > 0 ? colorSchemes : [...DEFAULT_FINGERPRINT_ROTATION.colorSchemes],
    deviceScaleFactors: normalizeNumberArray(
      safe.deviceScaleFactors,
      DEFAULT_FINGERPRINT_ROTATION.deviceScaleFactors,
      1,
      3,
      false,
      10
    ),
    hardwareConcurrency: normalizeNumberArray(
      safe.hardwareConcurrency,
      DEFAULT_FINGERPRINT_ROTATION.hardwareConcurrency,
      2,
      32,
      true,
      10
    ),
    deviceMemory: normalizeNumberArray(
      safe.deviceMemory,
      DEFAULT_FINGERPRINT_ROTATION.deviceMemory,
      1,
      64,
      true,
      10
    ),
    platforms: normalizeStringArray(safe.platforms, DEFAULT_FINGERPRINT_ROTATION.platforms, 10),
    languageSets: normalizeLanguageSets(safe.languageSets, DEFAULT_FINGERPRINT_ROTATION.languageSets)
  };
}

function normalizeConfig(config) {
  const safeConfig = (config && typeof config === 'object') ? config : {};
  const safeGlobal = (safeConfig.global && typeof safeConfig.global === 'object') ? safeConfig.global : {};
  const safeSites = Array.isArray(safeConfig.sites) ? safeConfig.sites : [];
  const safeVisual = (safeGlobal.visualRegression && typeof safeGlobal.visualRegression === 'object')
    ? safeGlobal.visualRegression
    : {};
  const normalizedUserAgent = normalizeText(safeGlobal.userAgent || 'BrowserMacroMonitor/1.0') || 'BrowserMacroMonitor/1.0';

  return {
    global: {
      headless: safeGlobal.headless !== false,
      navigationTimeoutMs: Number(safeGlobal.navigationTimeoutMs || 20000),
      postClickWaitMs: Number(safeGlobal.postClickWaitMs || 1500),
      maxButtonsPerSite: Number(safeGlobal.maxButtonsPerSite || 60),
      safeMode: safeGlobal.safeMode !== false,
      retrySiteAttempts: Math.max(0, Number(safeGlobal.retrySiteAttempts || 0)),
      retryButtonAttempts: Math.max(0, Number(safeGlobal.retryButtonAttempts || 0)),
      flappingWindowSize: clampNumber(safeGlobal.flappingWindowSize, 3, 30, 8),
      liveVisionTimelineLimit: clampNumber(safeGlobal.liveVisionTimelineLimit, 10, 300, 80),
      blacklistKeywords: Array.isArray(safeGlobal.blacklistKeywords) ? safeGlobal.blacklistKeywords : [
        'delete',
        'remove',
        'logout',
        'sign out',
        'pay',
        'checkout',
        'submit order',
        'unsubscribe',
        'cancel account'
      ],
      captureConsoleWarning: safeGlobal.captureConsoleWarning !== false,
      closeExtraPages: safeGlobal.closeExtraPages !== false,
      screenshotOnError: safeGlobal.screenshotOnError !== false,
      userAgent: normalizedUserAgent,
      fingerprintRotation: normalizeFingerprintRotationConfig(
        safeGlobal.fingerprintRotation,
        normalizedUserAgent
      ),
      visualRegression: {
        enabled: safeVisual.enabled === true,
        autoCreateBaseline: safeVisual.autoCreateBaseline !== false,
        threshold: clampNumber(safeVisual.threshold, 0, 1, 0.1),
        maxDiffRatio: clampNumber(safeVisual.maxDiffRatio, 0, 1, 0.02),
        failOnDiff: safeVisual.failOnDiff === true,
        saveDiffImage: safeVisual.saveDiffImage !== false
      },
      scheduler: normalizeSchedulerConfig(safeGlobal.scheduler)
    },
    sites: safeSites.map(normalizeSite).filter((site) => site.name && site.url)
  };
}

function validateConfig(config) {
  if (!config || typeof config !== 'object') {
    return 'Config must be an object';
  }

  if (!Array.isArray(config.sites)) {
    return 'Config.sites must be an array';
  }

  for (let i = 0; i < config.sites.length; i += 1) {
    const site = config.sites[i];
    if (!site || typeof site !== 'object') {
      return `Site at index ${i} must be an object`;
    }

    if (!String(site.name || '').trim()) {
      return `Site at index ${i} is missing name`;
    }

    const url = String(site.url || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      return `Site ${site.name || i} must use http:// or https://`;
    }
  }

  return null;
}

function listReportFiles() {
  if (!fs.existsSync(REPORTS_DIR)) {
    return [];
  }

  return fs.readdirSync(REPORTS_DIR)
    .filter((name) => /^\d{8}-\d{6}\.json$/.test(name))
    .sort((a, b) => b.localeCompare(a));
}

function summarizeReport(report, fileName) {
  const sites = Array.isArray(report.siteResults) ? report.siteResults : [];
  const sitesWithErrors = sites.filter((site) => site.status === 'error' || site.status === 'failed_to_run').length;
  const buttonsTested = sites.reduce((sum, site) => sum + Number(site.testedButtons || 0), 0);
  const buttonsFailed = sites.reduce((sum, site) => sum + Number(site.failedButtons || 0), 0);

  return {
    runId: String(report.runId || fileName.replace(/\.json$/, '')),
    fileName,
    startedAt: report.startedAt || null,
    finishedAt: report.finishedAt || null,
    dryRun: Boolean(report.dryRun),
    sitesTotal: sites.length,
    sitesWithErrors,
    buttonsTested,
    buttonsFailed
  };
}

function isSiteFailureStatus(status) {
  return status === 'error' || status === 'failed_to_run';
}

function binarySiteStatus(status) {
  return isSiteFailureStatus(status) ? 'error' : 'ok';
}

function dateKeyFromIso(isoDate) {
  if (!isoDate) {
    return null;
  }

  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  const y = parsed.getUTCFullYear();
  const m = String(parsed.getUTCMonth() + 1).padStart(2, '0');
  const d = String(parsed.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function transitionsCount(statusesOldToNew) {
  let transitions = 0;
  for (let i = 1; i < statusesOldToNew.length; i += 1) {
    if (statusesOldToNew[i] !== statusesOldToNew[i - 1]) {
      transitions += 1;
    }
  }

  return transitions;
}

function generateRandomMacAddress() {
  const bytes = Array.from({ length: 6 }, () => Math.floor(Math.random() * 256));
  // Locally administered unicast MAC
  bytes[0] = (bytes[0] | 0x02) & 0xfe;
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join(':');
}

function getLocalNetworkInfo() {
  const interfaces = os.networkInterfaces();
  const results = [];

  for (const [name, list] of Object.entries(interfaces)) {
    if (!Array.isArray(list)) {
      continue;
    }

    for (const item of list) {
      if (!item || item.internal) {
        continue;
      }

      results.push({
        interface: name,
        family: item.family,
        address: item.address,
        mac: item.mac
      });
    }
  }

  return results;
}

async function fetchPublicIpIfNeeded() {
  const now = Date.now();
  const cachedAt = publicIpCache.updatedAt ? new Date(publicIpCache.updatedAt).getTime() : 0;
  if (cachedAt && (now - cachedAt) < PUBLIC_IP_CACHE_MS) {
    return publicIpCache;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch('https://api.ipify.org?format=json', {
      signal: controller.signal,
      cache: 'no-store'
    });

    if (!res.ok) {
      throw new Error(`ipify HTTP ${res.status}`);
    }

    const body = await res.json();
    publicIpCache = {
      value: body && body.ip ? String(body.ip) : null,
      updatedAt: new Date().toISOString(),
      error: null
    };
  } catch (error) {
    publicIpCache = {
      value: null,
      updatedAt: new Date().toISOString(),
      error: error.message
    };
  } finally {
    clearTimeout(timeout);
  }

  return publicIpCache;
}

function computeAnalytics(days = 7) {
  const safeDays = clampNumber(days, 1, 90, 7);
  const cutoff = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);
  const files = listReportFiles();
  const reports = [];
  for (const fileName of files) {
    const filePath = path.join(REPORTS_DIR, fileName);
    try {
      const report = readJson(filePath);
      const started = new Date(report.startedAt || 0);
      if (!Number.isNaN(started.getTime()) && started >= cutoff) {
        reports.push(report);
      }
    } catch {
      // skip invalid reports
    }
  }

  let totalRuns = 0;
  let errorRuns = 0;
  let totalButtonsTested = 0;
  let totalButtonsFailed = 0;
  const dailyMap = new Map();
  const failingSites = new Map();
  const siteStatusHistory = new Map();

  for (const report of reports) {
    totalRuns += 1;
    const sites = Array.isArray(report.siteResults) ? report.siteResults : [];
    const runHasFailure = sites.some((site) => isSiteFailureStatus(site.status)) ||
      sites.some((site) => Number(site.failedButtons || 0) > 0);
    if (runHasFailure) {
      errorRuns += 1;
    }

    const dayKey = dateKeyFromIso(report.startedAt) || 'unknown';
    if (!dailyMap.has(dayKey)) {
      dailyMap.set(dayKey, {
        date: dayKey,
        runs: 0,
        errorRuns: 0,
        buttonsTested: 0,
        buttonsFailed: 0
      });
    }

    const day = dailyMap.get(dayKey);
    day.runs += 1;
    if (runHasFailure) {
      day.errorRuns += 1;
    }

    for (const site of sites) {
      const testedButtons = Number(site.testedButtons || 0);
      const failedButtons = Number(site.failedButtons || 0);
      totalButtonsTested += testedButtons;
      totalButtonsFailed += failedButtons;
      day.buttonsTested += testedButtons;
      day.buttonsFailed += failedButtons;

      if (!siteStatusHistory.has(site.siteName)) {
        siteStatusHistory.set(site.siteName, []);
      }
      siteStatusHistory.get(site.siteName).push(binarySiteStatus(site.status));

      if (!failingSites.has(site.siteName)) {
        failingSites.set(site.siteName, {
          siteName: site.siteName,
          failCount: 0,
          checks: 0
        });
      }

      const agg = failingSites.get(site.siteName);
      agg.checks += 1;
      if (isSiteFailureStatus(site.status) || failedButtons > 0) {
        agg.failCount += 1;
      }
    }
  }

  const daily = Array.from(dailyMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      ...d,
      successRate: d.runs > 0 ? Number(((d.runs - d.errorRuns) / d.runs).toFixed(4)) : 0
    }));

  const topFailingSites = Array.from(failingSites.values())
    .map((item) => ({
      ...item,
      failRate: item.checks > 0 ? Number((item.failCount / item.checks).toFixed(4)) : 0
    }))
    .sort((a, b) => b.failCount - a.failCount)
    .slice(0, 8);

  const flappingSites = [];
  for (const [siteName, statuses] of siteStatusHistory.entries()) {
    const windowed = statuses.slice(Math.max(0, statuses.length - 8));
    const hasOk = windowed.includes('ok');
    const hasError = windowed.includes('error');
    const transitions = transitionsCount(windowed);
    const isFlapping = hasOk && hasError && transitions >= 2;
    if (isFlapping) {
      flappingSites.push({
        siteName,
        transitions,
        windowSize: windowed.length,
        statuses: windowed
      });
    }
  }

  return {
    days: safeDays,
    totalRuns,
    errorRuns,
    successRate: totalRuns > 0 ? Number(((totalRuns - errorRuns) / totalRuns).toFixed(4)) : 0,
    totalButtonsTested,
    totalButtonsFailed,
    daily,
    topFailingSites,
    flappingSites
  };
}

function readReportByRunId(runId) {
  if (!/^\d{8}-\d{6}$/.test(runId)) {
    return null;
  }

  const filePath = path.join(REPORTS_DIR, `${runId}.json`);
  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    return readJson(filePath);
  } catch {
    return null;
  }
}

function readLatestSummaryText() {
  const summaryPath = path.join(REPORTS_DIR, 'latest-summary.txt');
  if (!fs.existsSync(summaryPath)) {
    return '';
  }

  return fs.readFileSync(summaryPath, 'utf8');
}

function readLivePreviewState() {
  if (!fs.existsSync(LIVE_PREVIEW_STATE_PATH)) {
    return {
      hasState: false,
      hasImage: fs.existsSync(LIVE_PREVIEW_PATH),
      imageUrl: fs.existsSync(LIVE_PREVIEW_PATH) ? '/live-preview.png' : null
    };
  }

  try {
    const state = readJson(LIVE_PREVIEW_STATE_PATH);
    return {
      hasState: true,
      ...state,
      hasImage: fs.existsSync(LIVE_PREVIEW_PATH),
      imageUrl: fs.existsSync(LIVE_PREVIEW_PATH) ? '/live-preview.png' : null
    };
  } catch (error) {
    return {
      hasState: false,
      hasImage: fs.existsSync(LIVE_PREVIEW_PATH),
      imageUrl: fs.existsSync(LIVE_PREVIEW_PATH) ? '/live-preview.png' : null,
      error: error.message
    };
  }
}

function readLivePreviewTimeline(limit = 40) {
  if (!fs.existsSync(LIVE_TIMELINE_STATE_PATH)) {
    return [];
  }

  try {
    const timeline = readJson(LIVE_TIMELINE_STATE_PATH);
    if (!Array.isArray(timeline)) {
      return [];
    }

    return timeline
      .slice(Math.max(0, timeline.length - limit))
      .map((item) => ({
        ...item,
        url: item && item.fileName ? `/live/timeline/${encodeURIComponent(item.fileName)}` : null
      }));
  } catch {
    return [];
  }
}

function sanitizeScreenshotName(input) {
  const name = path.basename(String(input || ''));
  if (!name || name.includes('..')) {
    return null;
  }

  if (!/^[a-zA-Z0-9._-]+\.png$/.test(name)) {
    return null;
  }

  return name;
}

function sanitizeTimelineImageName(input) {
  const name = path.basename(String(input || ''));
  if (!name || name.includes('..')) {
    return null;
  }

  if (!/^[a-zA-Z0-9._-]+\.(png|jpg|jpeg)$/i.test(name)) {
    return null;
  }

  return name;
}

function buildScreenshotsForReport(report) {
  const sites = Array.isArray(report.siteResults) ? report.siteResults : [];
  const screenshots = [];

  for (const site of sites) {
    const buttonResults = Array.isArray(site.buttonResults) ? site.buttonResults : [];

    for (const result of buttonResults) {
      if (!result || !result.screenshot) {
        continue;
      }

      const fileName = path.basename(result.screenshot);
      screenshots.push({
        siteName: site.siteName,
        buttonIndex: result.index,
        status: result.status,
        fileName,
        url: `/screenshots/${encodeURIComponent(fileName)}`,
        text: result.text || ''
      });
    }
  }

  return screenshots;
}

function readRequestJson(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let body = '';

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }

      body += chunk.toString('utf8');
    });

    req.on('end', () => {
      if (!body.trim()) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });

    req.on('error', (error) => reject(error));
  });
}

function applySchedulerConfig(schedulerInput, scheduleFromNow = true) {
  const normalized = normalizeSchedulerConfig(schedulerInput);
  schedulerState.enabled = normalized.enabled;
  schedulerState.mode = normalized.mode;
  schedulerState.intervalMinutes = normalized.intervalMinutes;
  schedulerState.runDurationMinutes = normalized.runDurationMinutes;
  schedulerState.restMinutes = normalized.restMinutes;
  schedulerState.extraRestMinutes = normalized.extraRestMinutes;
  schedulerState.dryRun = normalized.dryRun;

  if (!schedulerState.enabled) {
    schedulerState.nextRunAt = null;
  } else if (scheduleFromNow || !schedulerState.nextRunAt) {
    if (schedulerState.mode === 'cycle') {
      scheduleNextRun(new Date(), 0);
    } else {
      scheduleNextRun(new Date(), schedulerState.intervalMinutes);
    }
  }

  return schedulerState;
}

function persistSchedulerConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    return;
  }

  try {
    const config = normalizeConfig(readJson(CONFIG_PATH));
    config.global.scheduler = normalizeSchedulerConfig(schedulerState);
    writeJson(CONFIG_PATH, config);
  } catch {
    // Keep API responsive even if config persistence fails.
  }
}

function schedulerTick() {
  if (!schedulerState.enabled || !schedulerState.nextRunAt) {
    return;
  }

  if (runState.status === 'running' || runState.status === 'stopping') {
    return;
  }

  const now = new Date();
  const due = new Date(schedulerState.nextRunAt);
  if (Number.isNaN(due.getTime())) {
    scheduleNextRun(now);
    return;
  }

  if (now >= due) {
    schedulerState.lastRunAt = now.toISOString();
    const result = startMonitorRun({
      dryRun: schedulerState.dryRun,
      trigger: 'scheduler',
      maxRunMinutes: schedulerState.mode === 'cycle' ? schedulerState.runDurationMinutes : null
    });
    if (result.started) {
      if (schedulerState.mode === 'interval') {
        scheduleNextRun(now, schedulerState.intervalMinutes);
      } else {
        schedulerState.nextRunAt = null;
      }
    }
  }
}

function resolveActiveRunClosedWaiters(value) {
  for (const waiter of activeRunClosedWaiters) {
    try {
      waiter(value);
    } catch {
      // Best effort resolution.
    }
  }

  activeRunClosedWaiters = [];
}

function waitForActiveRunToClose(timeoutMs = 30000) {
  if (!activeRunChild && runState.status !== 'running' && runState.status !== 'stopping') {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Boolean(value));
    };

    activeRunClosedWaiters.push(finish);
    setTimeout(() => finish(false), Math.max(1000, Number(timeoutMs) || 30000));
  });
}

function stopMonitorRun(options = {}) {
  const force = options.force === true;
  const reason = String(options.reason || 'user');

  if (runState.status !== 'running' && runState.status !== 'stopping') {
    return { stopped: false, reason: 'Macro is not running' };
  }

  if (!activeRunChild || !runState.pid) {
    return { stopped: false, reason: 'Active process not found' };
  }

  runState.status = 'stopping';
  runState.stopRequested = true;
  runState.stopReason = reason;
  runState.error = reason === 'restart'
    ? 'Stop requested for restart'
    : 'Stop requested by user';

  try {
    activeRunChild.kill(force ? 'SIGKILL' : 'SIGTERM');
  } catch (error) {
    return { stopped: false, reason: `Failed to stop process: ${error.message}` };
  }

  if (!force) {
    setTimeout(() => {
      if (runState.status === 'stopping' && activeRunChild) {
        try {
          activeRunChild.kill('SIGKILL');
        } catch {
          // Ignore hard-kill failure.
        }
      }
    }, 5000);
  }

  return { stopped: true, runState };
}

function startMonitorRun(options = {}) {
  if (runState.status === 'running' || runState.status === 'stopping') {
    return { started: false, reason: 'Macro is already running or stopping' };
  }

  const dryRun = Boolean(options.dryRun);
  const trigger = String(options.trigger || 'manual');
  const maxRunMinutes = options.maxRunMinutes === null || options.maxRunMinutes === undefined
    ? null
    : clampNumber(options.maxRunMinutes, 1, 180, 3);

  runState = {
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    dryRun,
    trigger,
    maxRunMinutes,
    timedOut: false,
    stopRequested: false,
    stopReason: null,
    pid: null,
    exitCode: null,
    reportPath: null,
    summaryPath: null,
    stdout: '',
    stderr: '',
    error: null
  };

  const args = [MONITOR_SCRIPT];
  if (dryRun) {
    args.push('--dry-run');
  }

  const child = spawn(process.execPath, args, {
    cwd: ROOT_DIR,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  activeRunChild = child;

  runState.pid = child.pid;
  if (maxRunMinutes !== null) {
    activeRunTimeoutHandle = setTimeout(() => {
      if (runState.status === 'running' && runState.pid) {
        runState.timedOut = true;
        runState.error = `Stopped after ${maxRunMinutes} minute(s) run window`;
        runState.stopRequested = true;
        runState.stopReason = 'timeout';
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            if (!child.killed) {
              child.kill('SIGKILL');
            }
          } catch {
            // ignore
          }
        }, 5000);
      }
    }, maxRunMinutes * 60000);
  }

  child.stdout.on('data', (chunk) => {
    appendStdout(chunk.toString());
  });

  child.stderr.on('data', (chunk) => {
    appendStderr(chunk.toString());
  });

  child.on('error', (error) => {
    runState.status = 'failed';
    runState.finishedAt = new Date().toISOString();
    runState.error = error.message;
    activeRunChild = null;
    if (activeRunTimeoutHandle) {
      clearTimeout(activeRunTimeoutHandle);
      activeRunTimeoutHandle = null;
    }
    resolveActiveRunClosedWaiters(false);
  });

  child.on('close', (code) => {
    if (activeRunTimeoutHandle) {
      clearTimeout(activeRunTimeoutHandle);
      activeRunTimeoutHandle = null;
    }

    const stopRequested = runState.stopRequested === true;
    const stopReason = runState.stopReason;
    runState.pid = null;
    runState.exitCode = code;
    runState.finishedAt = new Date().toISOString();

    if (stopRequested) {
      runState.status = 'stopped';
      if (!runState.error) {
        runState.error = stopReason === 'restart' ? 'Stopped for restart' : 'Stopped by request';
      }
    } else if (code === 0) {
      runState.status = 'completed';
    } else {
      runState.status = 'failed';
      if (!runState.error) {
        runState.error = `Monitor exited with code ${code}`;
      }
    }

    schedulerState.lastResult = {
      at: new Date().toISOString(),
      status: runState.status,
      exitCode: runState.exitCode,
      trigger: runState.trigger
    };

    if (schedulerState.enabled && trigger === 'scheduler') {
      if (schedulerState.mode === 'cycle') {
        const restTotalMinutes = schedulerState.restMinutes + schedulerState.extraRestMinutes;
        scheduleNextRun(new Date(), restTotalMinutes);
      } else {
        scheduleNextRun(new Date(), schedulerState.intervalMinutes);
      }
    }

    activeRunChild = null;
    resolveActiveRunClosedWaiters(true);
  });

  return { started: true, runState };
}

async function handleApi(req, res, url) {
  if (url.pathname === '/api/health' && req.method === 'GET') {
    return sendJson(res, 200, {
      status: 'ok',
      service: 'browser-macro-dashboard',
      port: PORT,
      now: new Date().toISOString()
    });
  }

  if (url.pathname === '/api/config' && req.method === 'GET') {
    if (!fs.existsSync(CONFIG_PATH)) {
      return sendJson(res, 404, { error: 'Config file not found' });
    }

    try {
      const config = readJson(CONFIG_PATH);
      return sendJson(res, 200, { config: normalizeConfig(config) });
    } catch (error) {
      return sendJson(res, 500, { error: 'Failed to read config', message: error.message });
    }
  }

  if (url.pathname === '/api/config' && req.method === 'POST') {
    try {
      const body = await readRequestJson(req);
      const normalized = normalizeConfig(body.config);
      const validationError = validateConfig(normalized);
      if (validationError) {
        return sendJson(res, 400, { error: validationError });
      }

      writeJson(CONFIG_PATH, normalized);
      return sendJson(res, 200, { ok: true, config: normalized });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (url.pathname === '/api/tasks' && req.method === 'POST') {
    try {
      const body = await readRequestJson(req);
      const task = body.task || {};
      const name = String(task.name || '').trim();
      const siteUrl = String(task.url || '').trim();

      if (!name) {
        return sendJson(res, 400, { error: 'Task name is required' });
      }

      if (!/^https?:\/\//i.test(siteUrl)) {
        return sendJson(res, 400, { error: 'Task URL must start with http:// or https://' });
      }

      const existingConfig = fs.existsSync(CONFIG_PATH) ? normalizeConfig(readJson(CONFIG_PATH)) : normalizeConfig({});
      const existingIndex = existingConfig.sites.findIndex((site) => site.name.toLowerCase() === name.toLowerCase());
      const newSite = normalizeSite({
        name,
        url: siteUrl,
        enabled: task.enabled !== false,
        maxButtons: Number(task.maxButtons || 20),
        onlySelectors: Array.isArray(task.onlySelectors) ? task.onlySelectors : undefined,
        ignoreSelectors: Array.isArray(task.ignoreSelectors) ? task.ignoreSelectors : undefined,
        allowedDomainPatterns: Array.isArray(task.allowedDomainPatterns) ? task.allowedDomainPatterns : undefined
      });

      if (existingIndex >= 0) {
        existingConfig.sites[existingIndex] = newSite;
      } else {
        existingConfig.sites.push(newSite);
      }

      const validationError = validateConfig(existingConfig);
      if (validationError) {
        return sendJson(res, 400, { error: validationError });
      }

      writeJson(CONFIG_PATH, existingConfig);
      return sendJson(res, 200, {
        ok: true,
        updated: existingIndex >= 0,
        task: newSite,
        totalTasks: existingConfig.sites.length
      });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (url.pathname.startsWith('/api/tasks/') && req.method === 'DELETE') {
    const name = decodeURIComponent(url.pathname.replace('/api/tasks/', '')).trim();
    if (!name) {
      return sendJson(res, 400, { error: 'Task name is required' });
    }

    if (!fs.existsSync(CONFIG_PATH)) {
      return sendJson(res, 404, { error: 'Config file not found' });
    }

    try {
      const config = normalizeConfig(readJson(CONFIG_PATH));
      const initialLength = config.sites.length;
      config.sites = config.sites.filter((site) => site.name.toLowerCase() !== name.toLowerCase());

      if (config.sites.length === initialLength) {
        return sendJson(res, 404, { error: 'Task not found', name });
      }

      writeJson(CONFIG_PATH, config);
      return sendJson(res, 200, { ok: true, name, totalTasks: config.sites.length });
    } catch (error) {
      return sendJson(res, 500, { error: 'Failed to remove task', message: error.message });
    }
  }

  if (url.pathname === '/api/run-now' && req.method === 'POST') {
    try {
      const body = await readRequestJson(req);
      const result = startMonitorRun({ dryRun: Boolean(body.dryRun) });
      if (!result.started) {
        return sendJson(res, 409, { error: result.reason, runState });
      }

      return sendJson(res, 202, { ok: true, runState });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (url.pathname === '/api/stop-run' && req.method === 'POST') {
    try {
      const body = await readRequestJson(req);
      const result = stopMonitorRun({
        force: body.force === true,
        reason: 'user'
      });
      if (!result.stopped) {
        return sendJson(res, 409, { error: result.reason, runState });
      }

      return sendJson(res, 202, { ok: true, runState });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (url.pathname === '/api/restart-run' && req.method === 'POST') {
    try {
      const body = await readRequestJson(req);
      const dryRun = Boolean(body.dryRun);

      if (runState.status === 'running' || runState.status === 'stopping') {
        const stopResult = stopMonitorRun({ force: body.forceStop === true, reason: 'restart' });
        if (!stopResult.stopped) {
          return sendJson(res, 409, { error: stopResult.reason, runState });
        }

        const closed = await waitForActiveRunToClose(35000);
        if (!closed) {
          return sendJson(res, 504, { error: 'Timed out waiting current run to stop', runState });
        }
      }

      const startResult = startMonitorRun({
        dryRun,
        trigger: 'manual-restart'
      });
      if (!startResult.started) {
        return sendJson(res, 409, { error: startResult.reason, runState });
      }

      return sendJson(res, 202, { ok: true, runState });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (url.pathname === '/api/run-status' && req.method === 'GET') {
    return sendJson(res, 200, { runState });
  }

  if (url.pathname === '/api/scheduler' && req.method === 'GET') {
    return sendJson(res, 200, { scheduler: schedulerState });
  }

  if (url.pathname === '/api/scheduler' && req.method === 'POST') {
    try {
      const body = await readRequestJson(req);
      const scheduler = body.scheduler || {};
      applySchedulerConfig(scheduler, true);
      persistSchedulerConfig();
      return sendJson(res, 200, { ok: true, scheduler: schedulerState });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (url.pathname === '/api/fingerprint-rotation' && req.method === 'GET') {
    try {
      const config = fs.existsSync(CONFIG_PATH) ? normalizeConfig(readJson(CONFIG_PATH)) : normalizeConfig({});
      return sendJson(res, 200, {
        fingerprintRotation: config.global.fingerprintRotation
      });
    } catch (error) {
      return sendJson(res, 500, { error: 'Failed to read fingerprint rotation config', message: error.message });
    }
  }

  if (url.pathname === '/api/fingerprint-rotation' && req.method === 'POST') {
    try {
      const body = await readRequestJson(req);
      const existingConfig = fs.existsSync(CONFIG_PATH) ? normalizeConfig(readJson(CONFIG_PATH)) : normalizeConfig({});
      existingConfig.global.fingerprintRotation = normalizeFingerprintRotationConfig(
        body.fingerprintRotation || {},
        existingConfig.global.userAgent
      );
      writeJson(CONFIG_PATH, existingConfig);
      return sendJson(res, 200, {
        ok: true,
        fingerprintRotation: existingConfig.global.fingerprintRotation
      });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  }

  if (url.pathname === '/api/live-preview-state' && req.method === 'GET') {
    return sendJson(res, 200, { livePreview: readLivePreviewState() });
  }

  if (url.pathname === '/api/live-preview-timeline' && req.method === 'GET') {
    const limit = clampNumber(url.searchParams.get('limit'), 1, 200, 40);
    return sendJson(res, 200, { timeline: readLivePreviewTimeline(limit) });
  }

  if (url.pathname === '/api/analytics' && req.method === 'GET') {
    const days = clampNumber(url.searchParams.get('days'), 1, 90, 7);
    return sendJson(res, 200, { analytics: computeAnalytics(days) });
  }

  if (url.pathname === '/api/network-info' && req.method === 'GET') {
    const local = getLocalNetworkInfo();
    const publicIp = await fetchPublicIpIfNeeded();
    return sendJson(res, 200, {
      network: {
        updatedAt: new Date().toISOString(),
        publicIp: publicIp.value,
        publicIpUpdatedAt: publicIp.updatedAt,
        publicIpError: publicIp.error,
        localInterfaces: local,
        randomMacPreview: generateRandomMacAddress(),
        note: 'Random MAC preview only. Dashboard cannot change actual OS/network adapter MAC.'
      }
    });
  }

  if (url.pathname === '/api/reports' && req.method === 'GET') {
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') || 20)));
    const files = listReportFiles().slice(0, limit);
    const reports = [];

    for (const fileName of files) {
      const fullPath = path.join(REPORTS_DIR, fileName);
      try {
        const report = readJson(fullPath);
        reports.push(summarizeReport(report, fileName));
      } catch {
        reports.push({
          runId: fileName.replace(/\.json$/, ''),
          fileName,
          invalid: true
        });
      }
    }

    return sendJson(res, 200, {
      count: reports.length,
      reports
    });
  }

  if (url.pathname.startsWith('/api/reports/') && req.method === 'GET') {
    const runId = decodeURIComponent(url.pathname.replace('/api/reports/', '').trim());
    const report = readReportByRunId(runId);
    if (!report) {
      return sendJson(res, 404, { error: 'Report not found', runId });
    }

    const response = {
      report,
      screenshots: buildScreenshotsForReport(report)
    };

    return sendJson(res, 200, response);
  }

  if (url.pathname === '/api/latest-summary' && req.method === 'GET') {
    return sendJson(res, 200, {
      text: readLatestSummaryText()
    });
  }

  return sendJson(res, 404, { error: 'API route not found' });
}

async function routeRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);

  if (url.pathname.startsWith('/api/')) {
    return handleApi(req, res, url);
  }

  if (url.pathname.startsWith('/screenshots/')) {
    const fileName = sanitizeScreenshotName(url.pathname.replace('/screenshots/', ''));
    if (!fileName) {
      return sendJson(res, 400, { error: 'Invalid screenshot path' });
    }

    const filePath = path.join(SCREENSHOTS_DIR, fileName);
    return sendFile(res, filePath, 'image/png');
  }

  if (url.pathname.startsWith('/live/timeline/')) {
    const fileName = sanitizeTimelineImageName(url.pathname.replace('/live/timeline/', ''));
    if (!fileName) {
      return sendJson(res, 400, { error: 'Invalid timeline image path' });
    }

    const filePath = path.join(LIVE_TIMELINE_DIR, fileName);
    return sendFile(res, filePath, 'image/jpeg');
  }

  if (url.pathname === '/live-preview.png') {
    if (!fs.existsSync(LIVE_PREVIEW_PATH)) {
      return sendJson(res, 404, { error: 'Live preview image not found' });
    }

    return sendFile(res, LIVE_PREVIEW_PATH, 'image/png');
  }

  if (url.pathname === '/' || url.pathname === '/dashboard') {
    return sendFile(res, DASHBOARD_FILE, 'text/html; charset=utf-8');
  }

  return sendText(res, 404, 'Not Found');
}

const server = http.createServer((req, res) => {
  routeRequest(req, res).catch((error) => {
    sendJson(res, 500, {
      error: 'Unhandled server error',
      message: error.message
    });
  });
});

function initializeSchedulerFromConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    return;
  }

  try {
    const config = normalizeConfig(readJson(CONFIG_PATH));
    applySchedulerConfig(config.global.scheduler, true);
  } catch {
    // Keep dashboard startup resilient.
  }
}

initializeSchedulerFromConfig();
setInterval(schedulerTick, SCHEDULER_TICK_MS);

server.listen(PORT, HOST, () => {
  console.log(`Dashboard running at http://${HOST}:${PORT}`);
  console.log('Open /dashboard or /');
});
