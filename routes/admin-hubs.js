const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const Hub = require('../models/Hub');
const Item = require('../models/Item');
const User = require('../models/User');
const { sendOfficerInviteEmail } = require('../utils/mailer');

const router = express.Router();
const BACK = '/admin/hubs';

function go(req, res, type, message) {
  req.session.flash = { [type]: message };
  req.session.save(() => res.redirect(BACK));
}

const safe = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((err) => {
    console.error(err);
    res.status(500).send('Something went wrong.');
  });

const clean = (value, max) => String(value || '').trim().slice(0, max);

router.get('/hubs', safe(async (req, res) => {
  const [hubs, counts, names, officers] = await Promise.all([
    Hub.find().sort({ active: -1, name: 1 }),
    Item.aggregate([{ $group: { _id: { hub: '$hub', status: '$status' }, n: { $sum: 1 } } }]),
    Item.aggregate([
      { $group: { _id: { hub: '$hub', name: '$itemName' }, n: { $sum: 1 } } },
      { $sort: { n: -1, '_id.name': 1 } },
    ]),
    User.find({ role: 'officer' }).sort({ name: 1 }).populate('hub', 'code name'),
  ]);

  const stats = {};
  counts.forEach((c) => {
    const key = c._id.hub ? String(c._id.hub) : 'none';
    stats[key] = stats[key] || { total: 0, available: 0 };
    stats[key].total += c.n;
    if (c._id.status === 'available') stats[key].available += c.n;
  });

  // What each hub actually has, taken from its items (most units first)
  const lends = {};
  names.forEach((r) => {
    const key = r._id.hub ? String(r._id.hub) : 'none';
    (lends[key] = lends[key] || []).push(r._id.name);
  });

  res.render('admin/hubs', { hubs, stats, lends, officers, noHub: stats.none || { total: 0, available: 0 } });
}));

router.post('/hubs/add', safe(async (req, res) => {
  const name = clean(req.body.name, 60);
  const code = clean(req.body.code, 8).toUpperCase();

  if (!name) return go(req, res, 'error', 'Please enter a name.');
  if (!/^[A-Z0-9]{2,8}$/.test(code)) return go(req, res, 'error', 'The code must be 2 to 8 letters or numbers, like SITE or CS3.');

  try {
    await Hub.create({
      name, code,
      location: clean(req.body.location, 100),
      hours: clean(req.body.hours, 100),
      contact: clean(req.body.contact, 100),
    });
  } catch (err) {
    if (err.code === 11000) return go(req, res, 'error', 'A hub with that code already exists.');
    throw err;
  }
  go(req, res, 'success', `${name} added.`);
}));

router.post('/hubs/:id/edit', safe(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return go(req, res, 'error', 'Invalid hub.');
  const name = clean(req.body.name, 60);
  if (!name) return go(req, res, 'error', "The name can't be empty.");

  const hub = await Hub.findByIdAndUpdate(req.params.id, {
    name,
    location: clean(req.body.location, 100),
    hours: clean(req.body.hours, 100),
    contact: clean(req.body.contact, 100),
  });
  if (!hub) return go(req, res, 'error', 'Hub not found.');
  go(req, res, 'success', 'Hub updated.');
}));

router.post('/hubs/:id/toggle', safe(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return go(req, res, 'error', 'Invalid hub.');
  const hub = await Hub.findById(req.params.id);
  if (!hub) return go(req, res, 'error', 'Hub not found.');

  hub.active = !hub.active;
  await hub.save();
  go(req, res, 'success', `${hub.name} is now ${hub.active ? 'active' : 'inactive'}.`);
}));

// ---------- Officers ----------
router.post('/officers/add', safe(async (req, res) => {
  const name = clean(req.body.name, 60);
  const email = clean(req.body.email, 120).toLowerCase();

  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return go(req, res, 'error', "Enter the officer's name and a valid email address.");
  }
  const hub = mongoose.isValidObjectId(req.body.hub) ? await Hub.findOne({ _id: req.body.hub, active: true }) : null;
  if (!hub) return go(req, res, 'error', 'Choose an active hub.');
  if (await User.findOne({ email })) return go(req, res, 'error', 'An account with that email already exists.');

  // No usable password yet: the officer sets their own with Forgot password
  const passwordHash = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10);
  await User.create({ name, email, passwordHash, role: 'officer', hub: hub._id, pendingVerification: false });

  sendOfficerInviteEmail({ to: email, name, hubName: hub.name });
  go(req, res, 'success', `${name} added as an officer of ${hub.code}. They were emailed how to set a password.`);
}));

router.post('/officers/:id/remove', safe(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return go(req, res, 'error', 'Invalid officer.');
  const officer = await User.findOneAndDelete({ _id: req.params.id, role: 'officer' });
  if (!officer) return go(req, res, 'error', 'Officer not found.');
  go(req, res, 'success', `${officer.name} was removed.`);
}));

module.exports = router;