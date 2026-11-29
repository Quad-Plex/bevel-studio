/**
 * Chrome lookup for the manual browser checks. `puppeteer-core` does not ship a
 * browser, so prefer an explicit CHROME_PATH and fall back to the usual install
 * locations, including a Chromium downloaded by Playwright.
 */
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const COMMON = [
  process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
    : null,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/opt/google/chrome/chrome',
  '/snap/bin/chromium',
].filter(Boolean);

function playwrightCache() {
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Caches', 'ms-playwright');
  }
  return join(homedir(), '.cache', 'ms-playwright');
}

function playwrightChrome() {
  const cache = playwrightCache();
  if (!existsSync(cache)) return null;

  for (const dir of readdirSync(cache)) {
    if (!dir.startsWith('chromium-')) continue;
    const base = join(cache, dir);
    const candidates =
      process.platform === 'win32'
        ? [join(base, 'chrome-win64', 'chrome.exe'), join(base, 'chrome-win', 'chrome.exe')]
        : process.platform === 'darwin'
          ? [
              join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
              join(base, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
              join(base, 'chrome-mac-x64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
            ]
          : [join(base, 'chrome-linux64', 'chrome'), join(base, 'chrome-linux', 'chrome')];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function chromePath() {
  const candidates = [process.env.CHROME_PATH, ...COMMON, playwrightChrome()];
  const found = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!found) {
    throw new Error(
      'No Chrome or Chromium found. Install one or set CHROME_PATH to its executable.',
    );
  }
  return found;
}
