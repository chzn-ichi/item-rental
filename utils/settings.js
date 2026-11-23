const Setting = require('../models/Setting');

// Used until an admin saves their own rules (late fees start switched off)
const DEFAULTS = {
  defaultLoanDays: 7, maxLoanDays: 30, maxRentals: 3, blockOnPenalty: true,
  lateFeePerDay: 0, lateGraceDays: 0, lateFeeCap: 0,
};

let cache = null;
let cachedAt = 0;
const TTL_MS = 15000;

async function getSettings() {
  if (cache && Date.now() - cachedAt < TTL_MS) return cache;
  const doc = await Setting.findOne({ key: 'main' }).lean();
  const cfg = {};
  Object.keys(DEFAULTS).forEach((k) => { cfg[k] = doc?.[k] ?? DEFAULTS[k]; });
  cache = cfg;
  cachedAt = Date.now();
  return cache;
}

async function saveSettings(values) {
  await Setting.updateOne({ key: 'main' }, { $set: values }, { upsert: true });
  cache = null;
}

module.exports = { getSettings, saveSettings, DEFAULTS };