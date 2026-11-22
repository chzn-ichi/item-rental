const fs = require('fs');
const path = require('path');

// Add a language here and create locales/<code>.json to support it
const LANGS = { en: 'English' };

const dict = {};
Object.keys(LANGS).forEach((code) => {
  dict[code] = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locales', `${code}.json`), 'utf8'));
});

const lookup = (obj, key) =>
  key.split('.').reduce((o, k) => (o && o[k] !== undefined ? o[k] : undefined), obj);

// Falls back to English, then to the key itself, so a missing word never breaks a page.
// Variables: t('hello', { name: 'Juan' }) fills {name} in the text.
function translate(lang, key, vars) {
  let text = lookup(dict[lang], key);
  if (text === undefined) text = lookup(dict.en, key);
  if (text === undefined) return key;
  if (vars) text = text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  return text;
}

function i18n(req, res, next) {
  const saved = req.cookies && req.cookies.lang;
  const lang = typeof saved === 'string' && Object.hasOwn(LANGS, saved) ? saved : 'en';
  req.lang = lang;
  req.t = (key, vars) => translate(lang, key, vars);
  res.locals.t = req.t;
  res.locals.lang = lang;
  res.locals.languages = LANGS;
  next();
}

module.exports = { i18n, LANGS };