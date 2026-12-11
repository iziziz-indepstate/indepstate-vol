const fs = require('fs/promises');
const path = require('path');
const { randomUUID } = require('node:crypto');
const { DEFAULT_RECORDER_CONFIG, normalizeRecorderConfig } = require('../plugins/tape-dump-recorder/settings.cjs');

function appConfigPath(appLike) {
  return path.join(appLike.getPath('documents'), 'IS-VOL', 'config.json');
}

async function ensureAppConfig(file) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const defaults = {
    tradingview: { cookie: '' },
    tapeDumpRecorder: DEFAULT_RECORDER_CONFIG,
    _examples: {
      'tradingview.cookie': 'sessionid=YOUR_SESSION_ID; sessionid_sign=YOUR_SESSION_SIGNATURE; device_t=YOUR_DEVICE_TOKEN',
      usage: 'Paste the Cookie header value into tradingview.cookie. Empty means anonymous requests. Changes apply on the next snapshot request.'
    }
  };
  try {
    await fs.writeFile(file, `${JSON.stringify(defaults, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
}

async function readAppConfig(file) {
  await ensureAppConfig(file);
  try {
    // Do not include parser errors: they can contain fragments of the session cookie.
    return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`Cannot read app configuration: ${file}. Check that it contains valid JSON.`);
  }
}

async function readTradingViewCookie(file) {
  const config = await readAppConfig(file);
  const cookie = config?.tradingview?.cookie;
  if (cookie == null) return '';
  if (typeof cookie !== 'string' || /[\r\n]/.test(cookie)) {
    throw new Error(`Invalid tradingview.cookie in ${file}: expected a single-line string.`);
  }
  return cookie.trim();
}

async function saveTapeDumpRecorderConfig(file, value) {
  if (!value || typeof value.enabled !== 'boolean') throw new Error('Choose whether to record Tape CSVs.');
  const recorder = normalizeRecorderConfig(value);
  const config = await readAppConfig(file);
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`Cannot update app configuration: ${file}. Expected a JSON object.`);
  }
  const temp = path.join(path.dirname(file), `.config-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, `${JSON.stringify({ ...config, tapeDumpRecorder: recorder }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
  return recorder;
}

module.exports = { appConfigPath, ensureAppConfig, readAppConfig, readTradingViewCookie, saveTapeDumpRecorderConfig };
