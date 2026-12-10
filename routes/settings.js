const express = require('express');
const User = require('../models/User');
const { isLoggedIn, isStaff, isAdmin } = require('../middleware/auth');
const { getSettings, saveSettings } = require('../utils/settings');
const { LANGS } = require('../middleware/i18n');

const router = express.Router();


// Only the /settings paths need a login (a global router.use would affect every other page)
router.use('/settings', isLoggedIn);

function back(req, res, type, message) {
  req.session.settingsFlash = { [type]: message };
  req.session.save(() => res.redirect('/settings'));
}

router.get('/settings', async (req, res) => {
  try {
    const user = await User.findById(req.session.userId).select('role notifyEmail adminAlerts');
    if (!user) return res.redirect('/logout');

    const flash = req.session.settingsFlash || {};
    delete req.session.settingsFlash;

    res.render('settings', {
      isStudent: user.role === 'student',
      isAdminPage: user.role === 'admin',
      isStaffPage: user.role !== 'student',
      notifyEmail: user.notifyEmail !== false,
      adminAlerts: user.adminAlerts === true,
      loanRules: user.role === 'admin' ? await getSettings() : null,
      success: flash.success || (flash.successKey ? req.t(flash.successKey) : ''),
      error: flash.error || '',
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});

router.post('/settings/notifications', async (req, res) => {
  try {
    const on = req.body.notify_email === 'on';
    await User.updateOne({ _id: req.session.userId, role: 'student' }, { notifyEmail: on });
    back(req, res, 'success', on ? 'Email notifications are on.' : 'Email notifications are off.');
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});

router.post('/settings/admin-alerts', isStaff, async (req, res) => {
  try {
    const on = req.body.admin_alerts === 'on';
    await User.updateOne({ _id: req.session.userId, role: { $in: ['admin', 'officer'] } }, { adminAlerts: on });
    back(req, res, 'success', on ? 'Request alerts are on.' : 'Request alerts are off.');
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});

router.post('/settings/loan-rules', isAdmin, async (req, res) => {
  try {
    const defaultLoanDays = Number.parseInt(req.body.default_days, 10);
    const maxLoanDays = Number.parseInt(req.body.max_days, 10);
    const maxRentals = Number.parseInt(req.body.max_rentals, 10);
    const blockOnPenalty = req.body.block_on_penalty === 'on';
    const lateFeePerDay = Math.round(Number(req.body.late_fee_per_day || 0) * 100) / 100;
    const lateGraceDays = Number.parseInt(req.body.late_grace_days || '0', 10);
    const lateFeeCap = Math.round(Number(req.body.late_fee_cap || 0) * 100) / 100;

    const inRange = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;

    if (!inRange(maxLoanDays, 1, 90)) return back(req, res, 'error', 'The maximum loan must be between 1 and 90 days.');
    if (!inRange(defaultLoanDays, 1, 90)) return back(req, res, 'error', 'The default loan must be between 1 and 90 days.');
    if (defaultLoanDays > maxLoanDays) return back(req, res, 'error', 'The default loan can\'t be longer than the maximum.');
    if (!inRange(maxRentals, 1, 10)) return back(req, res, 'error', 'Rentals per student must be between 1 and 10.');
    if (!Number.isFinite(lateFeePerDay) || lateFeePerDay < 0 || lateFeePerDay > 10000) return back(req, res, 'error', 'The late fee per day must be between 0 and 10,000.');
    if (!inRange(lateGraceDays, 0, 30)) return back(req, res, 'error', 'Grace days must be between 0 and 30.');
    if (!Number.isFinite(lateFeeCap) || lateFeeCap < 0 || lateFeeCap > 100000) return back(req, res, 'error', 'The late fee cap must be between 0 and 100,000.');

    await saveSettings({ defaultLoanDays, maxLoanDays, maxRentals, blockOnPenalty, lateFeePerDay, lateGraceDays, lateFeeCap });
    back(req, res, 'success', 'Loan rules saved.');
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});


// Public switcher (used on the login pages). Sends the visitor back to the page they were on.
router.get('/lang/:code', (req, res) => {
  if (Object.hasOwn(LANGS, req.params.code)) {
    res.cookie('lang', req.params.code, { maxAge: 365 * 24 * 3600 * 1000, sameSite: 'lax', httpOnly: true });
  }
  try {
    const ref = new URL(req.get('referer') || '');
    if (ref.host === req.get('host')) return res.redirect(ref.pathname + ref.search);
  } catch (err) { /* no usable referer */ }
  res.redirect('/');
});

// From the Settings page: also remembers the choice on the account
router.post('/settings/language', async (req, res) => {
  try {
    const code = req.body.language;
    if (!Object.hasOwn(LANGS, code)) return back(req, res, 'error', 'Choose a language from the list.');

    res.cookie('lang', code, { maxAge: 365 * 24 * 3600 * 1000, sameSite: 'lax', httpOnly: true });
    await User.updateOne({ _id: req.session.userId }, { language: code });

    req.session.settingsFlash = { successKey: 'settings.saved' };
    req.session.save(() => res.redirect('/settings'));
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});


module.exports = router;