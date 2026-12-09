const express = require('express');
const mongoose = require('mongoose');
const Hub = require('../models/Hub');
const Item = require('../models/Item');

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
  const [hubs, counts, names] = await Promise.all([
    Hub.find().sort({ active: -1, name: 1 }),
    Item.aggregate([{ $group: { _id: { hub: '$hub', status: '$status' }, n: { $sum: 1 } } }]),
    Item.aggregate([
      { $group: { _id: { hub: '$hub', name: '$itemName' }, n: { $sum: 1 } } },
      { $sort: { n: -1, '_id.name': 1 } },
    ]),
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

  res.render('admin/hubs', { hubs, stats, lends, noHub: stats.none || { total: 0, available: 0 } });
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

module.exports = router;