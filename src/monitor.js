#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { PNG } = require('pngjs');
const pixelmatchImport = require('pixelmatch');
const pixelmatch = typeof pixelmatchImport === 'function' ? pixelmatchImport : pixelmatchImport.default;

const ROOT_DIR = process.cwd();
const CONFIG_PATH = path.join(ROOT_DIR, 'config', 'sites.json');
const OUTPUT_DIR = path.join(ROOT_DIR, 'output', 'playwright');
const REPORTS_DIR = path.join(OUTPUT_DIR, 'reports');
const SCREENSHOTS_DIR = path.join(OUTPUT_DIR, 'screenshots');
const LIVE_DIR = path.join(OUTPUT_DIR, 'live');
const LIVE_PREVIEW_PATH = path.join(LIVE_DIR, 'live-preview.png');
const LIVE_STATE_PATH = path.join(LIVE_DIR, 'live-preview-state.json');
const LAST_FINGERPRINT_PATH = path.join(LIVE_DIR, 'last-fingerprint-profile.json');
const LIVE_TIMELINE_DIR = path.join(LIVE_DIR, 'timeline');
const LIVE_TIMELINE_STATE_PATH = path.join(LIVE_DIR, 'live-preview-timeline.json');
const BASELINE_DIR = path.join(OUTPUT_DIR, 'baseline');
const VISUAL_DIFF_DIR = path.join(OUTPUT_DIR, 'visual-diff');

const DEFAULT_SELECTORS = [
  'button',
  'a',
  "[role='button']",
  "input[type='button']",
  "input[type='submit']"
];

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

function parseArgs(argv) {
  return {
    dryRun: argv.includes('--dry-run')
  };
}

function ensureDirectories() {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  fs.mkdirSync(LIVE_DIR, { recursive: true });
  fs.mkdirSync(LIVE_TIMELINE_DIR, { recursive: true });
  fs.mkdirSync(BASELINE_DIR, { recursive: true });
  fs.mkdirSync(VISUAL_DIFF_DIR, { recursive: true });
}

function readJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function formatTimestampForFile(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate())
  ].join('') + '-' + [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join('');
}

function normalizeText(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function slugify(value) {
  return String(value || 'item')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'item';
}

function logInfo(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function randomInt(min, max) {
  const safeMin = Math.ceil(min);
  const safeMax = Math.floor(max);
  return Math.floor(Math.random() * (safeMax - safeMin + 1)) + safeMin;
}

function randomFloat(min, max) {
  return Math.random() * (max - min) + min;
}

function stableValueKey(value) {
  if (value === null || value === undefined) {
    return 'null';
  }

  if (Array.isArray(value)) {
    return JSON.stringify(value);
  }

  if (typeof value === 'object') {
    const ordered = {};
    for (const key of Object.keys(value).sort()) {
      ordered[key] = value[key];
    }
    return JSON.stringify(ordered);
  }

  return String(value);
}

function pickRandom(list, fallback) {
  if (!Array.isArray(list) || list.length === 0) {
    return fallback;
  }

  return list[randomInt(0, list.length - 1)];
}

function pickRandomAvoid(list, fallback, avoidValue) {
  const source = Array.isArray(list) && list.length > 0 ? list : [fallback];
  if (source.length <= 1) {
    return source[0];
  }

  const avoidKey = stableValueKey(avoidValue);
  const filtered = source.filter((item) => stableValueKey(item) !== avoidKey);
  const pickFrom = filtered.length > 0 ? filtered : source;
  return pickFrom[randomInt(0, pickFrom.length - 1)];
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

function readLastFingerprintProfile() {
  if (!fs.existsSync(LAST_FINGERPRINT_PATH)) {
    return null;
  }

  try {
    const parsed = readJson(LAST_FINGERPRINT_PATH);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeLastFingerprintProfile(profile) {
  try {
    fs.writeFileSync(LAST_FINGERPRINT_PATH, JSON.stringify(profile || {}, null, 2), 'utf8');
  } catch {
    // Keep run resilient even if this file cannot be written.
  }
}

function buildRunFingerprintProfile(globalConfig, runId, previousProfile = null) {
  const fallbackUserAgent = normalizeText(globalConfig.userAgent || 'BrowserMacroMonitor/1.0');
  const rotation = normalizeFingerprintRotationConfig(globalConfig.fingerprintRotation, fallbackUserAgent);
  const rotatedAt = new Date().toISOString();

  if (!rotation.enabled) {
    return {
      enabled: false,
      profileId: `${runId}-default`,
      rotatedAt,
      contextOptions: {
        userAgent: fallbackUserAgent
      },
      navigatorOverrides: null
    };
  }

  const prevContext = previousProfile && typeof previousProfile === 'object'
    ? previousProfile
    : {};
  const prevNavigator = prevContext.navigator && typeof prevContext.navigator === 'object'
    ? prevContext.navigator
    : {};

  const languageSet = pickRandomAvoid(rotation.languageSets, ['en-US', 'en'], prevNavigator.languages);
  const contextOptions = {
    userAgent: pickRandomAvoid(rotation.userAgents, fallbackUserAgent, prevContext.userAgent),
    viewport: pickRandomAvoid(rotation.viewports, { width: 1366, height: 768 }, prevContext.viewport),
    locale: pickRandomAvoid(rotation.locales, 'en-US', prevContext.locale),
    timezoneId: pickRandomAvoid(rotation.timezones, 'UTC', prevContext.timezoneId),
    colorScheme: pickRandomAvoid(rotation.colorSchemes, 'light', prevContext.colorScheme),
    deviceScaleFactor: pickRandomAvoid(rotation.deviceScaleFactors, 1, prevContext.deviceScaleFactor)
  };

  const navigatorOverrides = {
    platform: pickRandomAvoid(rotation.platforms, 'Win32', prevNavigator.platform),
    hardwareConcurrency: pickRandomAvoid(rotation.hardwareConcurrency, 8, prevNavigator.hardwareConcurrency),
    deviceMemory: pickRandomAvoid(rotation.deviceMemory, 8, prevNavigator.deviceMemory),
    languages: Array.isArray(languageSet) && languageSet.length > 0 ? languageSet : ['en-US', 'en']
  };

  return {
    enabled: true,
    profileId: `${runId}-fp-${randomInt(1000, 9999)}`,
    rotatedAt,
    contextOptions,
    navigatorOverrides
  };
}

function summarizeFingerprintProfile(profile) {
  if (!profile || typeof profile !== 'object') {
    return { enabled: false };
  }

  return {
    enabled: profile.enabled === true,
    profileId: profile.profileId || null,
    rotatedAt: profile.rotatedAt || null,
    userAgent: profile.contextOptions ? profile.contextOptions.userAgent : null,
    viewport: profile.contextOptions ? profile.contextOptions.viewport : null,
    locale: profile.contextOptions ? profile.contextOptions.locale : null,
    timezoneId: profile.contextOptions ? profile.contextOptions.timezoneId : null,
    colorScheme: profile.contextOptions ? profile.contextOptions.colorScheme : null,
    deviceScaleFactor: profile.contextOptions ? profile.contextOptions.deviceScaleFactor : null,
    navigator: profile.navigatorOverrides || null
  };
}

function setLivePreviewState(state) {
  const payload = {
    updatedAt: new Date().toISOString(),
    ...state
  };

  try {
    fs.writeFileSync(LIVE_STATE_PATH, JSON.stringify(payload, null, 2), 'utf8');
  } catch {
    // Keep macro run alive even if writing live preview state fails.
  }
}

function readLiveTimelineState() {
  if (!fs.existsSync(LIVE_TIMELINE_STATE_PATH)) {
    return [];
  }

  try {
    const raw = fs.readFileSync(LIVE_TIMELINE_STATE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLiveTimelineState(entries) {
  try {
    fs.writeFileSync(LIVE_TIMELINE_STATE_PATH, JSON.stringify(entries, null, 2), 'utf8');
  } catch {
    // Keep macro run alive even if writing timeline state fails.
  }
}

function removeFileSafe(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Best effort cleanup.
  }
}

function clearLiveTimeline() {
  const current = readLiveTimelineState();
  for (const item of current) {
    if (item && item.fileName) {
      removeFileSafe(path.join(LIVE_TIMELINE_DIR, item.fileName));
    }
  }

  writeLiveTimelineState([]);
}

async function appendLiveTimelineFrame(page, statePatch, timelineLimit) {
  const ts = formatTimestampForFile(new Date());
  const sitePart = slugify(statePatch.siteName || 'run');
  const stepPart = slugify(statePatch.step || 'step');
  const fileName = `${ts}-${sitePart}-${stepPart}.jpg`;
  const filePath = path.join(LIVE_TIMELINE_DIR, fileName);

  try {
    await page.screenshot({
      path: filePath,
      fullPage: false,
      type: 'jpeg',
      quality: 50
    });

    const entries = readLiveTimelineState();
    entries.push({
      at: new Date().toISOString(),
      fileName,
      runId: statePatch.runId || null,
      siteName: statePatch.siteName || null,
      step: statePatch.step || null,
      buttonIndex: statePatch.buttonIndex || null,
      url: statePatch.url || null
    });

    const limit = Math.max(10, Number(timelineLimit || 80));
    while (entries.length > limit) {
      const shifted = entries.shift();
      if (shifted && shifted.fileName) {
        removeFileSafe(path.join(LIVE_TIMELINE_DIR, shifted.fileName));
      }
    }

    writeLiveTimelineState(entries);
  } catch {
    // Keep macro run alive even if writing timeline frame fails.
  }
}

async function captureLivePreview(page, statePatch, timelineLimit) {
  try {
    await page.screenshot({
      path: LIVE_PREVIEW_PATH,
      fullPage: false
    });

    await appendLiveTimelineFrame(page, statePatch, timelineLimit);

    setLivePreviewState({
      ...statePatch,
      hasImage: true,
      imagePath: LIVE_PREVIEW_PATH
    });
  } catch (error) {
    setLivePreviewState({
      ...statePatch,
      hasImage: false,
      previewError: error.message
    });
  }
}

function mergeSiteConfig(globalConfig, siteConfig) {
  const visual = globalConfig.visualRegression || {};
  const timelineLimit = Number(globalConfig.liveVisionTimelineLimit || 80);

  return {
    headless: globalConfig.headless !== false,
    navigationTimeoutMs: Number(globalConfig.navigationTimeoutMs || 20000),
    postClickWaitMs: Number(globalConfig.postClickWaitMs || 1500),
    maxButtonsPerSite: Number(globalConfig.maxButtonsPerSite || 60),
    safeMode: globalConfig.safeMode !== false,
    blacklistKeywords: Array.isArray(globalConfig.blacklistKeywords) ? globalConfig.blacklistKeywords : [],
    captureConsoleWarning: globalConfig.captureConsoleWarning !== false,
    closeExtraPages: globalConfig.closeExtraPages !== false,
    screenshotOnError: globalConfig.screenshotOnError !== false,
    retrySiteAttempts: Math.max(0, Number(globalConfig.retrySiteAttempts || 0)),
    retryButtonAttempts: Math.max(0, Number(globalConfig.retryButtonAttempts || 0)),
    liveVisionTimelineLimit: Number.isFinite(timelineLimit) ? Math.max(10, timelineLimit) : 80,
    humanLikeClick: globalConfig.humanLikeClick !== false,
    humanPreClickDelayMinMs: Math.max(0, Number(globalConfig.humanPreClickDelayMinMs || 70)),
    humanPreClickDelayMaxMs: Math.max(0, Number(globalConfig.humanPreClickDelayMaxMs || 180)),
    humanMouseJitterPx: Math.max(0, Number(globalConfig.humanMouseJitterPx || 6)),
    userAgent: normalizeText(globalConfig.userAgent || 'BrowserMacroMonitor/1.0'),
    visualRegressionEnabled: visual.enabled === true,
    visualRegressionAutoCreateBaseline: visual.autoCreateBaseline !== false,
    visualRegressionThreshold: Number(visual.threshold ?? 0.1),
    visualRegressionMaxDiffRatio: Number(visual.maxDiffRatio ?? 0.02),
    visualRegressionFailOnDiff: visual.failOnDiff === true,
    visualRegressionSaveDiffImage: visual.saveDiffImage !== false,
    onlySelectors: Array.isArray(siteConfig.onlySelectors) && siteConfig.onlySelectors.length > 0
      ? siteConfig.onlySelectors
      : DEFAULT_SELECTORS,
    ignoreSelectors: Array.isArray(siteConfig.ignoreSelectors) ? siteConfig.ignoreSelectors : [],
    maxButtons: Number(siteConfig.maxButtons || globalConfig.maxButtonsPerSite || 60),
    allowedDomainPatterns: Array.isArray(siteConfig.allowedDomainPatterns)
      ? siteConfig.allowedDomainPatterns.map((x) => normalizeText(x).toLowerCase()).filter(Boolean)
      : []
  };
}

function isDangerousCandidate(candidate, blacklistKeywords) {
  const haystack = [
    candidate.text,
    candidate.ariaLabel,
    candidate.title,
    candidate.name,
    candidate.value,
    candidate.href
  ].map((x) => normalizeText(x).toLowerCase()).join(' ');

  return blacklistKeywords.some((keyword) => haystack.includes(String(keyword).toLowerCase()));
}

function isAllowedUrl(url, allowedPatterns) {
  if (!allowedPatterns || allowedPatterns.length === 0) {
    return true;
  }

  const lower = String(url || '').toLowerCase();
  return allowedPatterns.some((pattern) => lower.includes(pattern));
}

function createEventRecorder(siteResult, getStep) {
  return (type, details, severity = 'error') => {
    siteResult.events.push({
      at: new Date().toISOString(),
      type,
      severity,
      step: getStep(),
      details
    });
  };
}

async function closeExtraPages(context, primaryPage, recordEvent, siteRunConfig) {
  if (!siteRunConfig.closeExtraPages) {
    return 0;
  }

  let closed = 0;
  for (const page of context.pages()) {
    if (page === primaryPage || page.isClosed()) {
      continue;
    }

    const extraUrl = page.url();
    try {
      await page.close();
      closed += 1;
      recordEvent('popup_auto_closed', { url: extraUrl }, 'info');
    } catch (error) {
      recordEvent('popup_close_failed', {
        url: extraUrl,
        error: error.message
      }, 'warning');
    }
  }

  return closed;
}

async function collectCandidates(page, siteRunConfig) {
  const selectors = siteRunConfig.onlySelectors;
  const ignoreSelectors = siteRunConfig.ignoreSelectors;

  return page.evaluate(({ selectors, ignoreSelectors }) => {
    const unique = new Map();

    function cssPath(el) {
      if (!(el instanceof Element)) {
        return '';
      }

      const parts = [];
      let node = el;
      while (node && node.nodeType === 1 && node.tagName.toLowerCase() !== 'html') {
        let index = 1;
        let sibling = node;
        while ((sibling = sibling.previousElementSibling)) {
          if (sibling.tagName === node.tagName) {
            index += 1;
          }
        }

        parts.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${index})`);
        node = node.parentElement;
      }

      parts.unshift('html');
      return parts.join(' > ');
    }

    function isVisible(el) {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
    }

    function isIgnored(el) {
      return ignoreSelectors.some((selector) => {
        try {
          return el.matches(selector);
        } catch {
          return false;
        }
      });
    }

    for (const selector of selectors) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        if (!(node instanceof HTMLElement)) {
          continue;
        }

        if (isIgnored(node) || !isVisible(node)) {
          continue;
        }

        const key = cssPath(node);
        if (!key || unique.has(key)) {
          continue;
        }

        unique.set(key, {
          cssPath: key,
          tagName: node.tagName.toLowerCase(),
          text: (node.innerText || '').trim().slice(0, 200),
          ariaLabel: (node.getAttribute('aria-label') || '').trim().slice(0, 200),
          title: (node.getAttribute('title') || '').trim().slice(0, 200),
          name: (node.getAttribute('name') || '').trim().slice(0, 200),
          value: (node.getAttribute('value') || '').trim().slice(0, 200),
          href: (node.getAttribute('href') || '').trim().slice(0, 300)
        });
      }
    }

    return Array.from(unique.values());
  }, { selectors, ignoreSelectors });
}

async function takeErrorScreenshot(page, siteName, buttonIndex) {
  const ts = formatTimestampForFile(new Date());
  const fileName = `${ts}-${slugify(siteName)}-button-${String(buttonIndex).padStart(3, '0')}.png`;
  const filePath = path.join(SCREENSHOTS_DIR, fileName);

  try {
    await page.screenshot({ path: filePath, fullPage: true });
    return filePath;
  } catch {
    return null;
  }
}

async function clickWithHumanLikeMouse(page, locator, siteRunConfig) {
  await locator.waitFor({ state: 'visible', timeout: 5000 });
  await locator.scrollIntoViewIfNeeded();

  if (!siteRunConfig.humanLikeClick) {
    await locator.click({ timeout: 5000 });
    return;
  }

  const box = await locator.boundingBox();
  if (!box) {
    await locator.click({ timeout: 5000 });
    return;
  }

  const jitter = siteRunConfig.humanMouseJitterPx;
  const targetX = box.x + (box.width / 2) + randomFloat(-jitter, jitter);
  const targetY = box.y + (box.height / 2) + randomFloat(-jitter, jitter);
  const startX = targetX + randomFloat(-20, 20);
  const startY = targetY + randomFloat(-20, 20);

  await page.mouse.move(startX, startY, { steps: randomInt(6, 12) });
  await page.mouse.move(targetX, targetY, { steps: randomInt(8, 16) });

  const minDelay = Math.min(siteRunConfig.humanPreClickDelayMinMs, siteRunConfig.humanPreClickDelayMaxMs);
  const maxDelay = Math.max(siteRunConfig.humanPreClickDelayMinMs, siteRunConfig.humanPreClickDelayMaxMs);
  await page.waitForTimeout(randomInt(minDelay, maxDelay));

  await page.mouse.down();
  await page.waitForTimeout(randomInt(20, 60));
  await page.mouse.up();
}

function compareImagesWithPixelmatch(baselinePath, currentPath, diffPath, threshold) {
  const baselinePng = PNG.sync.read(fs.readFileSync(baselinePath));
  const currentPng = PNG.sync.read(fs.readFileSync(currentPath));

  if (baselinePng.width !== currentPng.width || baselinePng.height !== currentPng.height) {
    return {
      diffPixels: baselinePng.width * baselinePng.height,
      totalPixels: baselinePng.width * baselinePng.height,
      diffRatio: 1,
      dimensionMismatch: true
    };
  }

  const diffPng = new PNG({ width: baselinePng.width, height: baselinePng.height });
  const diffPixels = pixelmatch(
    baselinePng.data,
    currentPng.data,
    diffPng.data,
    baselinePng.width,
    baselinePng.height,
    { threshold: threshold }
  );

  fs.writeFileSync(diffPath, PNG.sync.write(diffPng));

  return {
    diffPixels,
    totalPixels: baselinePng.width * baselinePng.height,
    diffRatio: diffPixels / (baselinePng.width * baselinePng.height),
    dimensionMismatch: false
  };
}

async function runVisualRegressionCheck(page, siteConfig, siteRunConfig, runId, siteLog, recordEvent) {
  if (!siteRunConfig.visualRegressionEnabled) {
    return {
      enabled: false,
      status: 'disabled'
    };
  }

  const siteSlug = slugify(siteConfig.name);
  const baselinePath = path.join(BASELINE_DIR, `${siteSlug}.png`);
  const currentPath = path.join(VISUAL_DIFF_DIR, `${runId}-${siteSlug}-current.png`);
  const diffPath = path.join(VISUAL_DIFF_DIR, `${runId}-${siteSlug}-diff.png`);

  if (!fs.existsSync(baselinePath)) {
    if (siteRunConfig.visualRegressionAutoCreateBaseline) {
      await page.screenshot({ path: baselinePath, fullPage: true });
      siteLog(`visual baseline created path=${baselinePath}`);
      return {
        enabled: true,
        status: 'baseline_created',
        baselinePath
      };
    }

    return {
      enabled: true,
      status: 'baseline_missing',
      baselinePath
    };
  }

  await page.screenshot({ path: currentPath, fullPage: true });
  const compare = compareImagesWithPixelmatch(
    baselinePath,
    currentPath,
    diffPath,
    Math.max(0, Math.min(1, siteRunConfig.visualRegressionThreshold))
  );

  const changed = compare.diffRatio > siteRunConfig.visualRegressionMaxDiffRatio;
  if (!changed) {
    removeFileSafe(diffPath);
    removeFileSafe(currentPath);
  } else if (!siteRunConfig.visualRegressionSaveDiffImage) {
    removeFileSafe(diffPath);
  }

  if (changed) {
    const severity = siteRunConfig.visualRegressionFailOnDiff ? 'error' : 'warning';
    recordEvent('visual_regression_detected', {
      baselinePath,
      currentPath,
      diffPath,
      diffRatio: compare.diffRatio,
      diffPixels: compare.diffPixels,
      totalPixels: compare.totalPixels
    }, severity);
    siteLog(`visual changed diffRatio=${compare.diffRatio.toFixed(4)} failOnDiff=${siteRunConfig.visualRegressionFailOnDiff}`);
  } else {
    siteLog(`visual ok diffRatio=${compare.diffRatio.toFixed(4)}`);
  }

  return {
    enabled: true,
    status: changed ? 'changed' : 'ok',
    baselinePath,
    currentPath,
    diffPath: fs.existsSync(diffPath) ? diffPath : null,
    diffRatio: compare.diffRatio,
    diffPixels: compare.diffPixels,
    totalPixels: compare.totalPixels,
    failOnDiff: siteRunConfig.visualRegressionFailOnDiff
  };
}

async function runSite(browser, siteConfig, globalConfig, dryRun, runId, runFingerprintProfile) {
  const siteRunConfig = mergeSiteConfig(globalConfig, siteConfig);
  const siteTag = `[site:${siteConfig.name}]`;
  const siteLog = (message) => logInfo(`${siteTag} ${message}`);

  const siteResult = {
    siteName: siteConfig.name,
    siteUrl: siteConfig.url,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'ok',
    options: siteRunConfig,
    totalCandidates: 0,
    testedButtons: 0,
    skippedButtons: 0,
    failedButtons: 0,
    autoClosedPages: 0,
    fingerprintProfile: summarizeFingerprintProfile(runFingerprintProfile),
    buttonResults: [],
    events: []
  };

  let currentStep = null;
  const getStep = () => currentStep;
  const recordEvent = createEventRecorder(siteResult, getStep);
  let siteLevelError = false;

  siteLog(`start url=${siteConfig.url}`);
  setLivePreviewState({
    runId,
    running: true,
    status: 'running',
    dryRun,
    siteName: siteConfig.name,
    url: siteConfig.url,
    step: 'site_start',
    message: `Start site ${siteConfig.name}`
  });

  const contextOptions = {
    userAgent: siteRunConfig.userAgent,
    ignoreHTTPSErrors: true
  };

  if (runFingerprintProfile && runFingerprintProfile.contextOptions) {
    const fp = runFingerprintProfile.contextOptions;
    if (fp.userAgent) {
      contextOptions.userAgent = fp.userAgent;
    }
    if (fp.viewport && Number.isFinite(fp.viewport.width) && Number.isFinite(fp.viewport.height)) {
      contextOptions.viewport = fp.viewport;
    }
    if (fp.locale) {
      contextOptions.locale = fp.locale;
    }
    if (fp.timezoneId) {
      contextOptions.timezoneId = fp.timezoneId;
    }
    if (fp.colorScheme) {
      contextOptions.colorScheme = fp.colorScheme;
    }
    if (Number.isFinite(fp.deviceScaleFactor)) {
      contextOptions.deviceScaleFactor = fp.deviceScaleFactor;
    }
  }

  if (
    runFingerprintProfile &&
    runFingerprintProfile.navigatorOverrides &&
    Array.isArray(runFingerprintProfile.navigatorOverrides.languages) &&
    runFingerprintProfile.navigatorOverrides.languages.length > 0
  ) {
    contextOptions.extraHTTPHeaders = {
      'Accept-Language': runFingerprintProfile.navigatorOverrides.languages.join(',')
    };
  }

  const context = await browser.newContext(contextOptions);

  if (runFingerprintProfile && runFingerprintProfile.navigatorOverrides) {
    await context.addInitScript((overrides) => {
      const safeDefine = (target, key, value) => {
        try {
          Object.defineProperty(target, key, {
            configurable: true,
            get: () => value
          });
        } catch {
          // Ignore blocked navigator override.
        }
      };

      if (typeof Navigator !== 'undefined' && Navigator.prototype) {
        if (typeof overrides.platform === 'string' && overrides.platform) {
          safeDefine(Navigator.prototype, 'platform', overrides.platform);
        }
        if (Number.isFinite(overrides.hardwareConcurrency)) {
          safeDefine(Navigator.prototype, 'hardwareConcurrency', overrides.hardwareConcurrency);
        }
        if (Number.isFinite(overrides.deviceMemory)) {
          safeDefine(Navigator.prototype, 'deviceMemory', overrides.deviceMemory);
        }
        if (Array.isArray(overrides.languages) && overrides.languages.length > 0) {
          safeDefine(Navigator.prototype, 'languages', overrides.languages);
          safeDefine(Navigator.prototype, 'language', overrides.languages[0]);
        }
      }
    }, runFingerprintProfile.navigatorOverrides);
  }

  const page = await context.newPage();
  page.setDefaultNavigationTimeout(siteRunConfig.navigationTimeoutMs);
  page.setDefaultTimeout(siteRunConfig.navigationTimeoutMs);

  page.on('pageerror', (error) => {
    recordEvent('page_error', { message: error.message });
  });

  page.on('console', (msg) => {
    const type = msg.type();
    if (type === 'error' || (type === 'warning' && siteRunConfig.captureConsoleWarning)) {
      recordEvent('console_' + type, {
        text: msg.text()
      });
    }
  });

  page.on('requestfailed', (request) => {
    recordEvent('request_failed', {
      url: request.url(),
      method: request.method(),
      failureText: request.failure() ? request.failure().errorText : ''
    });
  });

  page.on('response', (response) => {
    if (response.status() >= 400) {
      recordEvent('http_error_response', {
        url: response.url(),
        status: response.status(),
        method: response.request().method()
      });
    }
  });

  context.on('page', async (popupPage) => {
    if (popupPage === page) {
      return;
    }

    const popupUrl = popupPage.url();
    recordEvent('popup_opened', { url: popupUrl }, 'info');

    if (siteRunConfig.closeExtraPages) {
      try {
        await popupPage.close();
        siteResult.autoClosedPages += 1;
        recordEvent('popup_auto_closed', { url: popupUrl }, 'info');
      } catch (error) {
        recordEvent('popup_close_failed', {
          url: popupUrl,
          error: error.message
        }, 'warning');
      }
    }
  });

  try {
    await page.goto(siteConfig.url, {
      waitUntil: 'domcontentloaded',
      timeout: siteRunConfig.navigationTimeoutMs
    });
    siteLog(`page opened url=${page.url()}`);
    await captureLivePreview(page, {
      runId,
      running: true,
      status: 'running',
      dryRun,
      siteName: siteConfig.name,
      step: 'page_opened',
      url: page.url(),
      message: `Page opened ${siteConfig.name}`
    }, siteRunConfig.liveVisionTimelineLimit);

    if (!isAllowedUrl(page.url(), siteRunConfig.allowedDomainPatterns)) {
      recordEvent('domain_out_of_scope', {
        currentUrl: page.url(),
        allowedDomainPatterns: siteRunConfig.allowedDomainPatterns
      }, 'warning');
      siteLog(`warning domain out of scope url=${page.url()}`);
    }

    let candidates = await collectCandidates(page, siteRunConfig);
    siteResult.totalCandidates = candidates.length;
    siteLog(`candidates found=${candidates.length} maxButtons=${siteRunConfig.maxButtons}`);
    siteResult.visualRegression = await runVisualRegressionCheck(
      page,
      siteConfig,
      siteRunConfig,
      runId,
      siteLog,
      recordEvent
    );
    if (
      siteResult.visualRegression &&
      siteResult.visualRegression.status === 'changed' &&
      siteResult.visualRegression.failOnDiff
    ) {
      siteLevelError = true;
    }

    if (dryRun) {
      siteLog('dry-run enabled, click sweep skipped');
      await captureLivePreview(page, {
        runId,
        running: true,
        status: 'running',
        dryRun,
        siteName: siteConfig.name,
        step: 'dry_run_preview',
        url: page.url(),
        message: `Dry run preview ${siteConfig.name}`
      }, siteRunConfig.liveVisionTimelineLimit);
      siteResult.status = 'dry-run';
      siteResult.finishedAt = new Date().toISOString();
      await context.close();
      siteLog('dry-run completed');
      return siteResult;
    }

    const limit = Math.min(siteRunConfig.maxButtons, candidates.length);
    siteLog(`button sweep start limit=${limit}`);

    for (let index = 0; index < limit; index += 1) {
      const candidate = candidates[index];
      const buttonIndex = index + 1;

      if (!candidate || !candidate.cssPath) {
        siteLog(`button ${buttonIndex}/${limit} skipped invalid candidate`);
        siteResult.skippedButtons += 1;
        siteResult.buttonResults.push({
          index: buttonIndex,
          status: 'skipped',
          reason: 'invalid_candidate'
        });
        continue;
      }

      if (siteRunConfig.safeMode && isDangerousCandidate(candidate, siteRunConfig.blacklistKeywords)) {
        siteLog(`button ${buttonIndex}/${limit} skipped safe-mode blacklist text="${normalizeText(candidate.text).slice(0, 80)}"`);
        siteResult.skippedButtons += 1;
        siteResult.buttonResults.push({
          index: buttonIndex,
          status: 'skipped',
          reason: 'blacklist_keyword',
          candidate
        });
        continue;
      }

      currentStep = {
        buttonIndex,
        cssPath: candidate.cssPath,
        text: candidate.text
      };

      const result = {
        index: buttonIndex,
        cssPath: candidate.cssPath,
        text: candidate.text,
        status: 'ok',
        errors: [],
        screenshot: null,
        finalUrl: null,
        attempts: 0,
        retryRecovered: false
      };

      const maxAttempts = Math.max(1, Number(siteRunConfig.retryButtonAttempts || 0) + 1);
      const allAttemptErrors = [];
      let succeeded = false;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        result.attempts = attempt;
        const attemptStartEventIndex = siteResult.events.length;

        try {
          siteLog(`button ${buttonIndex}/${limit} attempt ${attempt}/${maxAttempts} click start text="${normalizeText(candidate.text).slice(0, 80)}"`);
          await page.goto(siteConfig.url, {
            waitUntil: 'domcontentloaded',
            timeout: siteRunConfig.navigationTimeoutMs
          });
          await captureLivePreview(page, {
            runId,
            running: true,
            status: 'running',
            dryRun,
            siteName: siteConfig.name,
            step: 'before_click',
            buttonIndex,
            buttonText: normalizeText(candidate.text).slice(0, 200),
            url: page.url(),
            message: `Before click ${buttonIndex}/${limit} (attempt ${attempt})`
          }, siteRunConfig.liveVisionTimelineLimit);

          const locator = page.locator(candidate.cssPath).first();
          await clickWithHumanLikeMouse(page, locator, siteRunConfig);

          await page.waitForTimeout(siteRunConfig.postClickWaitMs);

          if (!isAllowedUrl(page.url(), siteRunConfig.allowedDomainPatterns)) {
            recordEvent('domain_out_of_scope_after_click', {
              currentUrl: page.url(),
              allowedDomainPatterns: siteRunConfig.allowedDomainPatterns
            }, 'warning');
            siteLog(`button ${buttonIndex}/${limit} warning domain out of scope url=${page.url()}`);
          }
          await captureLivePreview(page, {
            runId,
            running: true,
            status: 'running',
            dryRun,
            siteName: siteConfig.name,
            step: 'after_click',
            buttonIndex,
            buttonText: normalizeText(candidate.text).slice(0, 200),
            url: page.url(),
            message: `After click ${buttonIndex}/${limit} (attempt ${attempt})`
          }, siteRunConfig.liveVisionTimelineLimit);
        } catch (error) {
          siteLog(`button ${buttonIndex}/${limit} attempt ${attempt}/${maxAttempts} click exception message="${error.message}"`);
          recordEvent('click_exception', {
            message: error.message,
            cssPath: candidate.cssPath,
            attempt
          });
        }

        const closedPages = await closeExtraPages(context, page, recordEvent, siteRunConfig);
        siteResult.autoClosedPages += closedPages;
        if (closedPages > 0) {
          siteLog(`button ${buttonIndex}/${limit} auto-closed extra pages=${closedPages}`);
        }

        const attemptDeltaEvents = siteResult.events.slice(attemptStartEventIndex);
        const attemptErrorEvents = attemptDeltaEvents.filter((event) => event.severity === 'error');
        if (attemptErrorEvents.length === 0) {
          succeeded = true;
          if (attempt > 1) {
            result.retryRecovered = true;
            siteLog(`button ${buttonIndex}/${limit} recovered after retry attempts=${attempt}`);
          }
          break;
        }

        allAttemptErrors.push(...attemptErrorEvents);
        siteLog(`button ${buttonIndex}/${limit} attempt ${attempt}/${maxAttempts} failed errorEvents=${attemptErrorEvents.map((event) => event.type).join(',')}`);

        if (attempt < maxAttempts) {
          siteLog(`button ${buttonIndex}/${limit} retry scheduled nextAttempt=${attempt + 1}`);
          await page.waitForTimeout(300);
        }
      }

      if (!succeeded) {
        result.status = 'error';
        result.errors = allAttemptErrors;
        siteResult.failedButtons += 1;

        if (siteRunConfig.screenshotOnError) {
          result.screenshot = await takeErrorScreenshot(page, siteConfig.name, buttonIndex);
          if (result.screenshot) {
            siteLog(`button ${buttonIndex}/${limit} screenshot=${result.screenshot}`);
          }
        }
        await captureLivePreview(page, {
          runId,
          running: true,
          status: 'running',
          dryRun,
          siteName: siteConfig.name,
          step: 'button_failed',
          buttonIndex,
          buttonText: normalizeText(candidate.text).slice(0, 200),
          url: page.url(),
          message: `Button failed ${buttonIndex}/${limit}`
        }, siteRunConfig.liveVisionTimelineLimit);
      } else {
        siteLog(`button ${buttonIndex}/${limit} ok finalUrl=${page.url()}`);
        await captureLivePreview(page, {
          runId,
          running: true,
          status: 'running',
          dryRun,
          siteName: siteConfig.name,
          step: 'button_ok',
          buttonIndex,
          buttonText: normalizeText(candidate.text).slice(0, 200),
          url: page.url(),
          message: `Button ok ${buttonIndex}/${limit}`
        }, siteRunConfig.liveVisionTimelineLimit);
      }

      result.finalUrl = page.url();
      siteResult.buttonResults.push(result);
      siteResult.testedButtons += 1;
      currentStep = null;
    }

    if (siteResult.failedButtons > 0 || siteLevelError) {
      siteResult.status = 'error';
    }
    siteLog(`completed status=${siteResult.status} tested=${siteResult.testedButtons} failed=${siteResult.failedButtons} skipped=${siteResult.skippedButtons}`);
    setLivePreviewState({
      runId,
      running: true,
      status: 'running',
      dryRun,
      siteName: siteConfig.name,
      step: 'site_completed',
      url: page.url(),
      message: `Site completed ${siteConfig.name} with status ${siteResult.status}`
    });
  } catch (error) {
    siteResult.status = 'failed_to_run';
    siteLog(`site run exception message="${error.message}"`);
    recordEvent('site_run_exception', {
      message: error.message
    });
    setLivePreviewState({
      runId,
      running: true,
      status: 'running',
      dryRun,
      siteName: siteConfig.name,
      step: 'site_exception',
      url: page.url(),
      message: `Site exception ${siteConfig.name}: ${error.message}`
    });
  }

  currentStep = null;
  siteResult.finishedAt = new Date().toISOString();
  await context.close();
  return siteResult;
}

function buildSummary(report) {
  const totalSites = report.siteResults.length;
  const sitesWithErrors = report.siteResults.filter((x) => x.status === 'error' || x.status === 'failed_to_run').length;
  const totalTestedButtons = report.siteResults.reduce((sum, x) => sum + x.testedButtons, 0);
  const totalFailedButtons = report.siteResults.reduce((sum, x) => sum + x.failedButtons, 0);

  return {
    totalSites,
    sitesWithErrors,
    totalTestedButtons,
    totalFailedButtons,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    dryRun: report.dryRun
  };
}

function writeArtifacts(report) {
  const reportFileName = `${report.runId}.json`;
  const reportFilePath = path.join(REPORTS_DIR, reportFileName);
  fs.writeFileSync(reportFilePath, JSON.stringify(report, null, 2), 'utf8');

  const summary = buildSummary(report);
  const summaryLines = [
    `Run ID: ${report.runId}`,
    `Started: ${summary.startedAt}`,
    `Finished: ${summary.finishedAt}`,
    `Dry run: ${summary.dryRun}`,
    `Total sites: ${summary.totalSites}`,
    `Sites with errors: ${summary.sitesWithErrors}`,
    `Buttons tested: ${summary.totalTestedButtons}`,
    `Buttons failed: ${summary.totalFailedButtons}`,
    '',
    'Per-site summary:'
  ];

  for (const site of report.siteResults) {
    summaryLines.push(
      `- ${site.siteName}: status=${site.status}, tested=${site.testedButtons}, failed=${site.failedButtons}, skipped=${site.skippedButtons}, autoClosedPages=${site.autoClosedPages}`
    );
  }

  const summaryPath = path.join(REPORTS_DIR, 'latest-summary.txt');
  fs.writeFileSync(summaryPath, summaryLines.join('\n'), 'utf8');

  return { reportFilePath, summaryPath };
}

function listReportFilesForHistory() {
  if (!fs.existsSync(REPORTS_DIR)) {
    return [];
  }

  return fs.readdirSync(REPORTS_DIR)
    .filter((name) => /^\d{8}-\d{6}\.json$/.test(name))
    .sort((a, b) => b.localeCompare(a));
}

function toBinarySiteStatus(siteStatus) {
  return siteStatus === 'error' || siteStatus === 'failed_to_run' ? 'error' : 'ok';
}

function computeSiteTransitions(statusesOldToNew) {
  let transitions = 0;
  for (let i = 1; i < statusesOldToNew.length; i += 1) {
    if (statusesOldToNew[i] !== statusesOldToNew[i - 1]) {
      transitions += 1;
    }
  }

  return transitions;
}

function computeFlappingAnalysis(currentReport, windowSize = 8) {
  const previousFiles = listReportFilesForHistory().slice(0, 30);
  const previousReports = [];
  for (const fileName of previousFiles) {
    const filePath = path.join(REPORTS_DIR, fileName);
    try {
      previousReports.push(readJson(filePath));
    } catch {
      // Skip invalid reports
    }
  }

  const currentSites = Array.isArray(currentReport.siteResults) ? currentReport.siteResults : [];
  const flappingSites = [];
  for (const currentSite of currentSites) {
    const statusesNewestToOldest = [toBinarySiteStatus(currentSite.status)];
    for (const prev of previousReports) {
      const prevSites = Array.isArray(prev.siteResults) ? prev.siteResults : [];
      const prevSite = prevSites.find((x) => String(x.siteName) === String(currentSite.siteName));
      if (prevSite) {
        statusesNewestToOldest.push(toBinarySiteStatus(prevSite.status));
      }
      if (statusesNewestToOldest.length >= windowSize) {
        break;
      }
    }

    const statuses = statusesNewestToOldest.slice(0, windowSize).reverse();
    const hasOk = statuses.includes('ok');
    const hasError = statuses.includes('error');
    const transitions = computeSiteTransitions(statuses);
    const isFlapping = hasOk && hasError && transitions >= 2;

    flappingSites.push({
      siteName: currentSite.siteName,
      isFlapping,
      transitions,
      windowSize: statuses.length,
      statuses
    });
  }

  return {
    analyzedAt: new Date().toISOString(),
    windowSize,
    flappingSites
  };
}

async function main() {
  ensureDirectories();

  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`Config file not found: ${CONFIG_PATH}`);
  }

  const args = parseArgs(process.argv.slice(2));
  const config = readJson(CONFIG_PATH);
  const globalConfig = config.global || {};
  const sites = Array.isArray(config.sites) ? config.sites.filter((site) => site.enabled !== false) : [];

  if (sites.length === 0) {
    throw new Error('No enabled sites found in config/sites.json');
  }

  const runStart = new Date();
  const runId = formatTimestampForFile(runStart);
  const previousFingerprintProfile = readLastFingerprintProfile();
  const runFingerprintProfile = buildRunFingerprintProfile(globalConfig, runId, previousFingerprintProfile);
  writeLastFingerprintProfile(summarizeFingerprintProfile(runFingerprintProfile));

  const report = {
    runId,
    startedAt: runStart.toISOString(),
    finishedAt: null,
    dryRun: args.dryRun,
    configPath: CONFIG_PATH,
    fingerprintProfile: summarizeFingerprintProfile(runFingerprintProfile),
    siteResults: []
  };

  logInfo(`[run:${runId}] start dryRun=${args.dryRun} enabledSites=${sites.length}`);
  if (runFingerprintProfile.enabled) {
    const fpSummary = summarizeFingerprintProfile(runFingerprintProfile);
    logInfo(`[run:${runId}] fingerprint profile=${fpSummary.profileId} ua="${fpSummary.userAgent}" viewport=${fpSummary.viewport.width}x${fpSummary.viewport.height} locale=${fpSummary.locale} timezone=${fpSummary.timezoneId}`);
  } else {
    logInfo(`[run:${runId}] fingerprint rotation disabled, fallback userAgent="${runFingerprintProfile.contextOptions.userAgent}"`);
  }
  clearLiveTimeline();
  setLivePreviewState({
    runId,
    running: true,
    status: 'starting',
    dryRun: args.dryRun,
    siteName: null,
    step: 'run_start',
    url: null,
    message: `Run ${runId} started`,
    fingerprintProfile: summarizeFingerprintProfile(runFingerprintProfile)
  });

  const browser = await chromium.launch({
    headless: globalConfig.headless !== false
  });

  try {
    const siteRetryAttempts = Math.max(0, Number(globalConfig.retrySiteAttempts || 0));
    for (const site of sites) {
      const maxSiteAttempts = siteRetryAttempts + 1;
      let finalSiteResult = null;
      for (let siteAttempt = 1; siteAttempt <= maxSiteAttempts; siteAttempt += 1) {
        if (siteAttempt > 1) {
          logInfo(`[run:${runId}] retry site name=${site.name} attempt=${siteAttempt}/${maxSiteAttempts}`);
        }

        const siteResult = await runSite(browser, site, globalConfig, args.dryRun, runId, runFingerprintProfile);
        siteResult.siteAttempt = siteAttempt;
        finalSiteResult = siteResult;

        const siteFailed = siteResult.status === 'error' || siteResult.status === 'failed_to_run';
        if (!siteFailed) {
          break;
        }
      }

      report.siteResults.push(finalSiteResult);
      logInfo(`[run:${runId}] site done name=${finalSiteResult.siteName} status=${finalSiteResult.status} tested=${finalSiteResult.testedButtons} failed=${finalSiteResult.failedButtons} attempt=${finalSiteResult.siteAttempt}`);
    }
  } finally {
    await browser.close();
  }

  report.finishedAt = new Date().toISOString();
  report.flappingAnalysis = computeFlappingAnalysis(report, Number(globalConfig.flappingWindowSize || 8));
  const artifactPaths = writeArtifacts(report);

  const summary = buildSummary(report);
  logInfo(`[run:${runId}] completed sitesWithErrors=${summary.sitesWithErrors}/${summary.totalSites} buttonsFailed=${summary.totalFailedButtons}/${summary.totalTestedButtons}`);
  setLivePreviewState({
    runId,
    running: false,
    status: summary.sitesWithErrors > 0 || summary.totalFailedButtons > 0 ? 'completed_with_errors' : 'completed',
    dryRun: args.dryRun,
    siteName: null,
    step: 'run_completed',
    url: null,
    message: `Run ${runId} completed`
  });
  console.log('Run completed.');
  console.log(`Report: ${artifactPaths.reportFilePath}`);
  console.log(`Summary: ${artifactPaths.summaryPath}`);
  console.log(`Sites with errors: ${summary.sitesWithErrors}/${summary.totalSites}`);
  console.log(`Buttons failed: ${summary.totalFailedButtons}/${summary.totalTestedButtons}`);

  if (summary.sitesWithErrors > 0 || summary.totalFailedButtons > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  setLivePreviewState({
    runId: null,
    running: false,
    status: 'failed',
    dryRun: false,
    siteName: null,
    step: 'run_exception',
    url: null,
    message: `Run exception: ${error.message}`
  });
  console.error('Macro failed:', error.message);
  process.exitCode = 1;
});
