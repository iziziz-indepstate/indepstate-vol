const path = require('node:path');
const { FILTER_SLUG } = require('../local-tape-dumps/format.cjs');

const DEFAULT_RECORDER_CONFIG = { enabled: false, directory: '', suffix: 'spx-all', intervalSeconds: 60 };

function recorderConfigForUi(value) {
  return {
    enabled: value?.enabled === true,
    directory: typeof value?.directory === 'string' ? value.directory : DEFAULT_RECORDER_CONFIG.directory,
    suffix: typeof value?.suffix === 'string' ? value.suffix : DEFAULT_RECORDER_CONFIG.suffix,
    intervalSeconds: Number.isFinite(value?.intervalSeconds) ? value.intervalSeconds : DEFAULT_RECORDER_CONFIG.intervalSeconds
  };
}

function normalizeRecorderConfig(value) {
  const { directory = '', suffix = DEFAULT_RECORDER_CONFIG.suffix,
    intervalSeconds = DEFAULT_RECORDER_CONFIG.intervalSeconds } = value;
  if (typeof directory !== 'string' || (directory.trim() && !path.isAbsolute(directory.trim()))) {
    throw new Error('Enter an absolute recording folder or leave it blank to use the default.');
  }
  if (typeof suffix !== 'string' || !FILTER_SLUG.test(suffix.trim())) {
    throw new Error('The suffix must start with a letter or digit and use only letters, digits and hyphens.');
  }
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < 1 || intervalSeconds * 1000 > 2 ** 31 - 1) {
    throw new Error('Enter a whole number of seconds between 1 and 2147483.');
  }
  return { enabled: value.enabled === true, directory: directory.trim(), suffix: suffix.trim().toLowerCase(), intervalSeconds };
}

function recorderSettings(config, defaultDirectory) {
  if (config?.enabled !== true) return null;
  const settings = normalizeRecorderConfig(config);
  return { ...settings, directory: settings.directory || defaultDirectory };
}

module.exports = { DEFAULT_RECORDER_CONFIG, normalizeRecorderConfig, recorderConfigForUi, recorderSettings };
