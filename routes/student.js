const express = require('express');
const mongoose = require('mongoose');
const Item = require('../models/Item');
const Rental = require('../models/Rental');
const { isStudent } = require('../middleware/auth');
const { sendBorrowRequestEmail } = require('../utils/mailer');

const bcrypt = require('bcrypt');
const User = require('../models/User');

const { getSettings, DEFAULTS } = require('../utils/settings');
const { alertAdmins } = require('../utils/adminAlerts');

const Hub = require('../models/Hub');
const { formatMoney } = require('../utils/helpers');

const router = express.Router();
router.use(['/dashboard', '/hubs', '/borrow', '/my-rentals', '/overdue', '/penalties', '/profile'], isStudent);

router.use(['/dashboard', '/hubs', '/borrow', '/my-rentals', '/overdue', '/penalties', '/profile'], async (req, res, next) => {
  try {
    res.locals.rules = await getSettings();
  } catch (err) {
    res.locals.rules = DEFAULTS;
  }
  next();
});

const IN_PROGRESS = ['pending', 'approved', 'pending_return'];

// Total and count of this student's unpaid (not waived) penalties
async function getOutstandingPenalty(userId) {
  const result = await Rental.aggregate([
    {
      $match: {
        user: new mongoose.Types.ObjectId(userId),
        'penalty.amount': { $gt: 0 },
        'penalty.paid': false,
        'penalty.waived': false,
      },
    },
    { $group: { _id: null, total: { $sum: '$penalty.amount' }, count: { $sum: 1 } } },
  ]);
  return result[0] || { total: 0, count: 0 };
}

// Unpaid penalties grouped by hub: { owed: { hubId or 'none': {...} }, list: [...] }
async function getOwedByHub(userId) {
  const rows = await Rental.aggregate([
    {
      $match: {
        user: new mongoose.Types.ObjectId(userId),
        'penalty.amount': { $gt: 0 },
        'penalty.paid': false,
        'penalty.waived': false,
      },
    },
    { $group: { _id: '$hub', total: { $sum: '$penalty.amount' }, count: { $sum: 1 } } },
  ]);

  const hubs = await Hub.find({ _id: { $in: rows.map((r) => r._id).filter(Boolean) } }).select('code name');
  const byId = new Map(hubs.map((h) => [String(h._id), h]));

  const owed = {};
  const list = [];
  rows.forEach((r) => {
    const key = r._id ? String(r._id) : 'none';
    const hub = r._id ? byId.get(key) : null;
    const entry = { key, total: r.total, count: r.count, code: hub ? hub.code : '', name: hub ? hub.name : 'No hub' };
    owed[key] = entry;
    list.push(entry);
  });
  return { owed, list };
}


// ---------- Dashboard ----------
router.get('/dashboard', async (req, res) => {
  try {
    const userId = req.session.userId;
    const now = new Date();

    const [availableItems, activeRentals, pendingRequests, overdueRentals, recentRentals, penalty, owedInfo] =
      await Promise.all([
        Item.countDocuments({ status: 'available' }),
        Rental.countDocuments({ user: userId, status: 'approved' }),
        Rental.countDocuments({ user: userId, status: 'pending' }),
        Rental.countDocuments({ user: userId, status: 'approved', dueDate: { $lt: now } }),
        Rental.find({ user: userId }).sort({ createdAt: -1 }).limit(5),
        getOutstandingPenalty(userId),
        getOwedByHub(userId),
      ]);

    res.render('student/dashboard', {
      availableItems, activeRentals, pendingRequests, overdueRentals, recentRentals, penalty, owedList: owedInfo.list,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});

async function renderBorrow(req, res, message = {}) {
  const userId = req.session.userId;
  const category = req.query.category || 'all';
  const rules = await getSettings();

  const hubs = await Hub.find({ active: true }).sort({ name: 1 });
  const code = String(req.query.hub || '').toUpperCase();
  const chosen = hubs.find((h) => h.code === code) || null;
  const visible = { $in: [...hubs.map((h) => h._id), null] };

  // Only items from active hubs (items that have no hub yet are still shown)
  const filter = { status: 'available', hub: visible };
  if (chosen) filter.hub = chosen._id;
  if (category !== 'all' && Item.CATEGORIES.includes(category)) filter.category = category;

  const [items, categories, inProgress, owedInfo, countRows, allCount] = await Promise.all([
    Item.find(filter).sort({ category: 1, itemCode: 1 }).populate('hub', 'code name location hours'),
    Item.distinct('category'),
    Rental.countDocuments({ user: userId, status: { $in: IN_PROGRESS } }),
    getOwedByHub(userId),
    Item.aggregate([
      { $match: { status: 'available', hub: { $in: hubs.map((h) => h._id) } } },
      { $group: { _id: '$hub', n: { $sum: 1 } } },
    ]),
    Item.countDocuments({ status: 'available', hub: visible }),
  ]);

  const hubCounts = {};
  countRows.forEach((r) => { hubCounts[String(r._id)] = r.n; });

  res.render('student/borrow', {
    items, categories: categories.sort(), category, hubs, hubCounts, allCount,
    chosenHub: chosen, hubFilter: chosen ? chosen.code : 'all', inProgress,
    // An unpaid penalty only blocks the hub that issued it (if the admin left the rule on)
    owed: rules.blockOnPenalty ? owedInfo.owed : {},
    owedList: rules.blockOnPenalty ? owedInfo.list : [],
    maxRentals: rules.maxRentals,
    success: message.success || '',
    error: message.error || '',
  });
}

router.get('/borrow', async (req, res) => {
  try {
    await renderBorrow(req, res);
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});

router.post('/borrow', async (req, res) => {
  const backHub = String(req.body.back_hub || '').toUpperCase();
  const fromHub = /^[A-Z0-9]{2,8}$/.test(backHub) ? backHub : null;

  // Answer on the page the student came from: a hub's page, or Borrow
  const reply = (message) => {
    if (!fromHub) return renderBorrow(req, res, message);
    req.session.studentFlash = message;
    return req.session.save(() => res.redirect('/hubs/' + fromHub));
  };

  try {
    const userId = req.session.userId;
    const itemId = req.body.item_id;
    const rules = await getSettings();

    if (!mongoose.isValidObjectId(itemId)) return reply({ error: 'Invalid item.' });

    // The item comes first: its hub decides which penalties matter
    const target = await Item.findById(itemId).populate('hub', 'code name location active');
    if (!target || (target.hub && !target.hub.active)) {
      return reply({ error: 'Item is no longer available.' });
    }

    // Rule 1: an unpaid penalty at THIS hub blocks borrowing from it (if the admin left this rule on)
    if (rules.blockOnPenalty) {
      const { owed } = await getOwedByHub(userId);
      const here = owed[target.hub ? String(target.hub._id) : 'none'];
      if (here) {
        const who = target.hub ? target.hub.name : 'the rental officer';
        return reply({
          error: `You have an unpaid penalty of ${formatMoney(here.total)} at ${who}. Settle it there before borrowing from that hub again. Other hubs are still open.`,
        });
      }
    }

    // Rule 2: a limit on rentals in progress (pending + approved + pending return)
    const inProgress = await Rental.countDocuments({ user: userId, status: { $in: IN_PROGRESS } });
    if (inProgress >= rules.maxRentals) {
      return reply({ error: `You already have ${inProgress} rental(s) in progress. Maximum is ${rules.maxRentals}.` });
    }

    // Atomic claim: only succeeds if the item is STILL available
    const item = await Item.findOneAndUpdate(
      { _id: itemId, status: 'available' },
      { status: 'rented' },
      { new: true }
    );
    if (!item) return reply({ error: 'Item is no longer available.' });

    try {
      await Rental.create({
        user: userId,
        item: item._id,
        itemCode: item.itemCode,
        itemName: item.itemName,
        category: item.category,
        hub: target.hub ? target.hub._id : undefined,
        hubCode: target.hub ? target.hub.code : undefined,
      });
    } catch (err) {
      await Item.updateOne({ _id: item._id }, { status: 'available' });
      throw err;
    }

    // Confirmation email to the student (skipped if they turned notifications off)
    User.findById(userId).select('name email notifyEmail')
      .then((student) => {
        if (student && student.notifyEmail !== false) {
          sendBorrowRequestEmail({
            to: student.email,
            name: student.name,
            itemName: item.itemName,
            itemCode: item.itemCode,
          });
        }
      })
      .catch((err) => console.error('Could not send request email:', err.message));

    // Admins, and the officers of this item's hub
    alertAdmins({
      heading: 'New borrow request',
      message: `${req.session.userName} asked to borrow an item.`,
      details: [
        ['Student', req.session.userName],
        ['Item', `${item.itemName} (${item.itemCode})`],
        ['Hub', target.hub ? target.hub.name : 'No hub'],
      ],
      path: '/admin/rentals',
      hubId: target.hub ? target.hub._id : null,
    });

    await reply({
      success: target.hub && target.hub.location
        ? `Borrow request submitted. Once it is approved, pick it up at ${target.hub.location}.`
        : 'Borrow request submitted. Wait for admin approval.',
    });
  } catch (err) {
    console.error(err);
    try {
      await reply({ error: 'Failed to submit request.' });
    } catch (e) {
      if (!res.headersSent) res.status(500).send('Something went wrong.');
    }
  }
});

// ---------- My Rentals ----------
async function renderMyRentals(req, res, message = {}) {
  const userId = req.session.userId;
  const tab = ['active', 'pending', 'returning'].includes(req.query.tab) ? req.query.tab : 'all';

  const filter = { user: userId };
  if (tab === 'active') filter.status = 'approved';
  if (tab === 'pending') filter.status = 'pending';
  if (tab === 'returning') filter.status = 'pending_return';

    const rentals = await Rental.find(filter).sort({ createdAt: -1 }).populate('hub', 'code name location hours');
  const titles = {
    all: 'My Rentals', active: 'Active Rentals',
    pending: 'Pending Requests', returning: 'Pending Returns',
  };

  res.render('student/my-rentals', {
    rentals, tab, title: titles[tab],
    success: message.success || '',
    error: message.error || '',
  });
}

router.get('/my-rentals', async (req, res) => {
  try {
    await renderMyRentals(req, res);
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});

// Student asks to return an item (the admin verifies the condition later)
router.post('/my-rentals/return', async (req, res) => {
  try {
    const rentalId = req.body.return_rental_id;
    let updated = null;

    if (mongoose.isValidObjectId(rentalId)) {
      updated = await Rental.findOneAndUpdate(
        { _id: rentalId, user: req.session.userId, status: 'approved' },
        { status: 'pending_return', returnRequestedAt: new Date() }
      );
    }

    if (updated) {
      alertAdmins({
        heading: 'Return requested',
        message: `${req.session.userName} is ready to return an item.`,
        details: [['Student', req.session.userName], ['Item', `${updated.itemName} (${updated.itemCode})`]],
        path: '/admin/returns',
        hubId: updated.hub || null,
      });
    }

    await renderMyRentals(req, res, updated
      ? { success: 'Return request submitted. Admin will verify the item condition.' }
      : { error: 'Invalid rental record.' });
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});

// ---------- Overdue ----------
router.get('/overdue', async (req, res) => {
  try {
    const rentals = await Rental.find({
      user: req.session.userId,
      status: 'approved',
      dueDate: { $lt: new Date() },
    }).sort({ dueDate: 1 }).populate('hub', 'code name location hours');

    res.render('student/overdue', { rentals });
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});

// ---------- Penalties ----------
router.get('/penalties', async (req, res) => {
  try {
    const userId = req.session.userId;
    const [rentals, penalty, owedInfo] = await Promise.all([
      Rental.find({ user: userId, 'penalty.amount': { $gt: 0 } }).sort({ updatedAt: -1 }).populate('hub', 'code name'),
      getOutstandingPenalty(userId),
      getOwedByHub(userId),
    ]);
    res.render('student/penalties', { rentals, penalty, owedList: owedInfo.list });
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});


// ---------- Profile ----------
async function renderProfile(req, res, message = {}) {
  const profile = await User.findById(req.session.userId).select('name email');
  if (!profile) return res.redirect('/logout');
  res.render('student/profile', {
    profile,
    success: message.success || '',
    error: message.error || '',
  });
}

router.get('/profile', async (req, res) => {
  try {
    await renderProfile(req, res);
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});

router.post('/profile/name', async (req, res) => {
  try {
    const name = (req.body.name || '').trim();
    if (name.length < 2 || name.length > 60) {
      return renderProfile(req, res, { error: 'Enter a name between 2 and 60 characters.' });
    }

    await User.updateOne({ _id: req.session.userId }, { name });
    req.session.userName = name;
    res.locals.currentUser.name = name; // so the nav shows the new name on this same page
    await renderProfile(req, res, { success: 'Name updated.' });
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});

router.post('/profile/password', async (req, res) => {
  try {
    const current = req.body.current_password || '';
    const next = req.body.new_password || '';
    const confirm = req.body.confirm_password || '';

    const user = await User.findById(req.session.userId);
    if (!user || !(await bcrypt.compare(current, user.passwordHash))) {
      return renderProfile(req, res, { error: 'Your current password is not correct.' });
    }
    if (next.length < 6) return renderProfile(req, res, { error: 'The new password must be at least 6 characters.' });
    if (next !== confirm) return renderProfile(req, res, { error: 'The new passwords do not match.' });
    if (await bcrypt.compare(next, user.passwordHash)) {
      return renderProfile(req, res, { error: 'The new password must be different from the current one.' });
    }

    await User.updateOne({ _id: user._id }, { passwordHash: await bcrypt.hash(next, 10) });
    await renderProfile(req, res, { success: 'Password updated.' });
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});

router.post('/profile/delete', async (req, res) => {
  try {
    const userId = req.session.userId;
    const user = await User.findById(userId);
    if (!user || user.role !== 'student') return res.redirect('/logout');

    if (!(await bcrypt.compare(req.body.password || '', user.passwordHash))) {
      return renderProfile(req, res, { error: 'That password is not correct.' });
    }

    const [inProgress, penalty] = await Promise.all([
      Rental.countDocuments({ user: userId, status: { $in: IN_PROGRESS } }),
      getOutstandingPenalty(userId),
    ]);
    if (inProgress > 0) {
      return renderProfile(req, res, { error: 'Return or cancel your rentals before deleting your account.' });
    }
    if (penalty.count > 0) {
      return renderProfile(req, res, { error: 'Settle your unpaid penalty before deleting your account.' });
    }

    await User.deleteOne({ _id: userId });
    req.session.destroy(() => {
      res.clearCookie('connect.sid');
      res.render('auth', { activeForm: 'login', error: '', success: 'Your account was deleted.' });
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});



// Student cancels their own request, only while it is still pending
router.post('/my-rentals/cancel', async (req, res) => {
  try {
    const rentalId = req.body.cancel_rental_id;
    let cancelled = null;

    if (mongoose.isValidObjectId(rentalId)) {
      cancelled = await Rental.findOneAndDelete({
        _id: rentalId,
        user: req.session.userId,
        status: 'pending',
      });
    }

    if (cancelled) {
      // Release the item so other students can borrow it
      await Item.updateOne({ _id: cancelled.item, status: 'rented' }, { status: 'available' });
    }

    await renderMyRentals(req, res, cancelled
      ? { success: 'Request cancelled. The item is available again.' }
      : { error: 'This request can no longer be cancelled.' });
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});


// ---------- Dashboard charts (JSON) ----------
router.get('/stats/me', isStudent, async (req, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.session.userId);

    // Last 6 months, in Philippine time
    const manila = new Date(Date.now() + 8 * 3600000);
    const y = manila.getUTCFullYear();
    const m = manila.getUTCMonth();
    const months = [];
    for (let i = 5; i >= 0; i--) {
      months.push({
        start: new Date(Date.UTC(y, m - i, 1) - 8 * 3600000),
        end: new Date(Date.UTC(y, m - i + 1, 1) - 8 * 3600000),
      });
    }

    const [counts, topRows, returned] = await Promise.all([
      Promise.all(months.map((r) => Rental.countDocuments({ user: userId, createdAt: { $gte: r.start, $lt: r.end } }))),
      Rental.aggregate([
        { $match: { user: userId, status: { $in: ['approved', 'pending_return', 'returned'] } } },
        { $group: { _id: '$itemName', count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } },
        { $limit: 5 },
      ]),
      Rental.aggregate([
        { $match: { user: userId, status: 'returned' } },
        { $group: { _id: null, total: { $sum: 1 }, onTime: { $sum: { $cond: [{ $lte: ['$returnDate', '$dueDate'] }, 1, 0] } } } },
      ]),
    ]);

    const r = returned[0] || { total: 0, onTime: 0 };
    res.json({
      months: months.map((r2, i) => ({
        label: r2.start.toLocaleDateString('en-US', { month: 'short', timeZone: 'Asia/Manila' }),
        count: counts[i],
      })),
      top: topRows.map((t) => ({ name: t._id, count: t.count })),
      returned: r.total,
      onTime: r.onTime,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  }
});


// ---------- Hubs directory ----------
router.get('/hubs', async (req, res) => {
  try {
    const hubs = await Hub.find({ active: true }).sort({ name: 1 });
    const rows = await Item.aggregate([
      { $match: { hub: { $in: hubs.map((h) => h._id) } } },
      {
        $group: {
          _id: { hub: '$hub', name: '$itemName' },
          total: { $sum: 1 },
          available: { $sum: { $cond: [{ $eq: ['$status', 'available'] }, 1, 0] } },
        },
      },
      { $sort: { total: -1, '_id.name': 1 } },
    ]);

    // What each hub has, taken from its items (the ones with the most units first)
    const info = {};
    rows.forEach((r) => {
      const key = String(r._id.hub);
      info[key] = info[key] || { names: [], available: 0 };
      info[key].names.push(r._id.name);
      info[key].available += r.available;
    });

    res.render('student/hubs', { hubs, info });
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});



// ---------- One hub's inventory (its own page) ----------
router.get('/hubs/:code', async (req, res) => {
  try {
    const hub = await Hub.findOne({ code: String(req.params.code).toUpperCase(), active: true });
    if (!hub) return res.redirect('/hubs');

    const userId = req.session.userId;
    const rules = res.locals.rules || DEFAULTS;
    const category = Item.CATEGORIES.includes(req.query.category) ? req.query.category : 'all';
    const filter = { hub: hub._id, status: 'available' };
    if (category !== 'all') filter.category = category;

    const [items, categories, total, availableTotal, inProgress, owedInfo] = await Promise.all([
      Item.find(filter).sort({ category: 1, itemCode: 1 }),
      Item.distinct('category', { hub: hub._id }),
      Item.countDocuments({ hub: hub._id }),
      Item.countDocuments({ hub: hub._id, status: 'available' }),
      Rental.countDocuments({ user: userId, status: { $in: IN_PROGRESS } }),
      getOwedByHub(userId),
    ]);

    // A message left by the borrow request, shown once
    const flash = req.session.studentFlash || {};
    delete req.session.studentFlash;

    res.render('student/hub-inventory', {
      hub, items, category, categories: categories.sort(), total, availableTotal, inProgress,
      penalty: rules.blockOnPenalty ? (owedInfo.owed[String(hub._id)] || { total: 0, count: 0 }) : { total: 0, count: 0 },
      maxRentals: rules.maxRentals,
      success: flash.success || '',
      error: flash.error || '',
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Something went wrong.');
  }
});


module.exports = router;