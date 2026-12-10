const express = require('express');
const mongoose = require('mongoose');
const Item = require('../models/Item');
const Rental = require('../models/Rental');
const User = require('../models/User');
const Hub = require('../models/Hub');
const { isStaff, isAdmin: adminOnly } = require('../middleware/auth');
const { dateInputValue, lateInfo } = require('../utils/helpers');
const { getSettings } = require('../utils/settings');
const {
  sendRentalApprovedEmail,
  sendRentalRejectedEmail,
  sendReturnProcessedEmail,
  sendPenaltySettledEmail,
  sendDeadlineExtendedEmail,
} = require('../utils/mailer');

const router = express.Router();
router.use(isStaff); // admins and hub officers

// One-time messages that survive a redirect (shown once, then cleared)
router.use((req, res, next) => {
  res.locals.flash = req.session.flash || {};
  delete req.session.flash;
  next();
});

function go(req, res, url, type, message) {
  req.session.flash = { [type]: message };
  req.session.save(() => res.redirect(url));
}

// Catches errors in async routes
const safe = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((err) => {
    console.error(err);
    res.status(500).send('Something went wrong.');
  });

// Looks up the student and sends them an email. Never throws, so a failed
// email can't break the admin action that triggered it. Call it without await.
async function emailStudent(userId, sendFn, data) {
  try {
    const student = await User.findById(userId).select('name email notifyEmail');
    if (student && student.notifyEmail !== false) {
      await sendFn({ to: student.email, name: student.name, ...data });
    }
  } catch (err) {
    console.error('Could not send student email:', err.message);
  }
}

const validId = (id) => mongoose.isValidObjectId(id);
const itemsUrl = (c, h) => {
  const p = [];
  if (Item.CATEGORIES.includes(c)) p.push('category=' + encodeURIComponent(c));
  if (h && String(h).toLowerCase() !== 'all' && /^[A-Za-z0-9]{2,8}$/.test(h)) p.push('hub=' + encodeURIComponent(h));
  return '/admin/items' + (p.length ? '?' + p.join('&') : '');
};
const PENALTY_FILTERS = ['unpaid', 'paid', 'waived'];
const penaltiesUrl = (s) =>
  PENALTY_FILTERS.includes(s) ? `/admin/penalties?status=${s}` : '/admin/penalties';

// ---------- Hub scope ----------
// An id that matches nothing, used when an officer has no hub
const NOTHING = new mongoose.Types.ObjectId('000000000000000000000000');
const toId = (id) => (mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(String(id)) : null);
const isOfficer = (req) => req.session.role === 'officer';

// The hub that lists, counts and charts are limited to: an officer's own hub,
// or the hub an admin chose to view. null means every hub.
function viewHubId(req) {
  if (isOfficer(req)) return toId(req.session.hubId) || NOTHING;
  return toId(req.session.viewHub);
}
const listScope = (req) => {
  const id = viewHubId(req);
  return id ? { hub: id } : {};
};

// For actions on one record: an officer can only touch their own hub's records, an admin any
const actScope = (req) => (isOfficer(req) ? { hub: viewHubId(req) } : {});

// Page context for every admin page (the hub switch at the top uses it)
router.use(async (req, res, next) => {
  try {
    res.locals.currentPath = req.originalUrl;
    if (isOfficer(req)) {
      const hub = await Hub.findById(viewHubId(req)).select('code name active');
      // A deactivated or missing hub signs the officer out
      if (!hub || !hub.active) return req.session.destroy(() => res.redirect('/admin/login'));
      res.locals.scopeHub = hub;
      res.locals.officerView = true;
    } else {
      const hubs = await Hub.find().sort({ active: -1, name: 1 }).select('code name active');
      const chosen = viewHubId(req);
      res.locals.allHubs = hubs;
      res.locals.scopeHub = chosen ? hubs.find((h) => String(h._id) === String(chosen)) || null : null;
      res.locals.officerView = false;
    }
    next();
  } catch (err) {
    next(err);
  }
});

// The Viewing dropdown for admins
router.post('/view-hub', adminOnly, safe(async (req, res) => {
  const code = String(req.body.hub || '').trim().toUpperCase();
  if (!code || code === 'ALL') {
    delete req.session.viewHub;
  } else {
    const hub = await Hub.findOne({ code }).select('_id');
    if (hub) req.session.viewHub = String(hub._id);
    else delete req.session.viewHub;
  }
  const back = String(req.body.back || '');
  const ok = /^\/admin\/[A-Za-z0-9\/_\-?=&%.]*$/.test(back) && !back.includes('//');
  req.session.save(() => res.redirect(ok ? back : '/admin/dashboard'));
}));

// ---------- Due dates ----------

// The chosen day counts until 23:59:59 Philippine time
function parseDueDate(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str || '')) return null;
  const due = new Date(`${str}T23:59:59.999+08:00`);
  return Number.isNaN(due.getTime()) ? null : due;
}

// Earliest, latest, and default due dates the admin can pick (YYYY-MM-DD)
async function dueLimits() {
  const s = await getSettings();
  const now = new Date();
  return {
    minDue: dateInputValue(now, 1),
    maxDue: dateInputValue(now, s.maxLoanDays),
    defaultDue: dateInputValue(now, Math.min(s.defaultLoanDays, s.maxLoanDays)),
    maxLoanDays: s.maxLoanDays,
  };
}

function penaltyQuery(status) {
  const q = { 'penalty.amount': { $gt: 0 } };
  if (status === 'unpaid') { q['penalty.paid'] = false; q['penalty.waived'] = false; }
  if (status === 'paid') q['penalty.paid'] = true;
  if (status === 'waived') q['penalty.waived'] = true;
  return q;
}

async function unpaidTotal(scope = {}) {
  const r = await Rental.aggregate([
    { $match: { ...penaltyQuery('unpaid'), ...scope } },
    { $group: { _id: null, total: { $sum: '$penalty.amount' }, count: { $sum: 1 } } },
  ]);
  return r[0] || { total: 0, count: 0 };
}

// ---------- Dashboard ----------
router.get('/dashboard', safe(async (req, res) => {
  const now = new Date();
  const scope = listScope(req);

  // With a hub selected, "students" means the students who rented from it
  const studentCount = scope.hub
    ? Rental.distinct('user', scope).then((u) => u.length)
    : User.countDocuments({ role: 'student' });

  const [
    totalItems, available, rented, maintenance, damaged,
    pendingApprovals, pendingReturns, activeRentals, overdueRentals,
    totalStudents, unpaid, categoryCounts, recentRentals,
  ] = await Promise.all([
    Item.countDocuments(scope),
    Item.countDocuments({ ...scope, status: 'available' }),
    Item.countDocuments({ ...scope, status: 'rented' }),
    Item.countDocuments({ ...scope, status: 'maintenance' }),
    Item.countDocuments({ ...scope, status: 'damaged' }),
    Rental.countDocuments({ ...scope, status: 'pending' }),
    Rental.countDocuments({ ...scope, status: 'pending_return' }),
    Rental.countDocuments({ ...scope, status: 'approved' }),
    Rental.countDocuments({ ...scope, status: 'approved', dueDate: { $lt: now } }),
    studentCount,
    unpaidTotal(scope),
    Item.aggregate([{ $match: scope }, { $group: { _id: '$category', count: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
    Rental.find(scope).sort({ createdAt: -1 }).limit(10).populate('user', 'name'),
  ]);

  res.render('admin/dashboard', {
    totalItems, available, rented, maintenance, damaged,
    pendingApprovals, pendingReturns, activeRentals, overdueRentals,
    totalStudents, unpaid, categoryCounts, recentRentals,
  });
}));


// Builds the items filter from the category and hub choices on the Items page
async function buildItemFilter(categoryQ, hubQ) {
  const category = Item.CATEGORIES.includes(categoryQ) ? categoryQ : 'all';
  const filter = {};
  if (category !== 'all') filter.category = category;

  let hub = 'all';
  const code = String(hubQ || '').trim().toUpperCase();
  if (code === 'NONE') {
    hub = 'none';
    filter.hub = null; // matches items with no hub
  } else if (code && code !== 'ALL') {
    const h = await Hub.findOne({ code }).select('_id code');
    if (h) { hub = h.code; filter.hub = h._id; }
  }
  return { filter, category, hub };
}


const ITEM_SORTS = {
  category:  { label: 'Category, then code', sort: { category: 1, itemCode: 1 } },
  newest:    { label: 'Date added: newest first', sort: { createdAt: -1, _id: -1 } },
  oldest:    { label: 'Date added: oldest first', sort: { createdAt: 1, _id: 1 } },
  code_asc:  { label: 'Item code: A to Z', sort: { itemCode: 1 } },
  code_desc: { label: 'Item code: Z to A', sort: { itemCode: -1 } },
  name_asc:  { label: 'Item name: A to Z', sort: { itemName: 1, itemCode: 1 } },
  name_desc: { label: 'Item name: Z to A', sort: { itemName: -1, itemCode: 1 } },
  status:    { label: 'Status', sort: { status: 1, itemCode: 1 } },
};
const hasSort = (key) => typeof key === 'string' && Object.hasOwn(ITEM_SORTS, key);


// ---------- Dashboard charts (JSON) ----------
const WEEKS_SHOWN = 8;

router.get('/api/stats', safe(async (req, res) => {
  const DAY = 86400000;
  const scope = listScope(req);

  // Start of this week (Monday 00:00, Philippine time)
  const manila = new Date(Date.now() + 8 * 3600000);
  const sinceMonday = (manila.getUTCDay() + 6) % 7;
  const thisWeekStart =
    Date.UTC(manila.getUTCFullYear(), manila.getUTCMonth(), manila.getUTCDate() - sinceMonday) - 8 * 3600000;

  const ranges = [];
  for (let i = WEEKS_SHOWN - 1; i >= 0; i--) {
    const start = new Date(thisWeekStart - i * 7 * DAY);
    ranges.push({ start, end: new Date(start.getTime() + 7 * DAY) });
  }

  const [weekCounts, statusRows, topRows] = await Promise.all([
    Promise.all(ranges.map((r) => Rental.countDocuments({ ...scope, createdAt: { $gte: r.start, $lt: r.end } }))),
    Item.aggregate([{ $match: scope }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    Rental.aggregate([
      { $match: { ...scope, status: { $in: ['approved', 'pending_return', 'returned'] } } },
      { $group: { _id: '$itemName', count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 5 },
    ]),
  ]);

  const statuses = { available: 0, rented: 0, maintenance: 0, damaged: 0 };
  statusRows.forEach((r) => { if (r._id in statuses) statuses[r._id] = r.count; });

  res.json({
    weeks: ranges.map((r, i) => ({
      label: r.start.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' }),
      count: weekCounts[i],
    })),
    statuses,
    top: topRows.map((r) => ({ name: r._id, count: r.count })),
  });
}));


// ---------- Manage Items ----------
router.get('/items', safe(async (req, res) => {
  const officer = isOfficer(req);
  const own = officer ? res.locals.scopeHub : null;

  // An officer is always limited to their own hub, whatever the address says
  const { filter, category, hub } = await buildItemFilter(req.query.category, officer ? own.code : req.query.hub);
  if (hasSort(req.query.sort)) req.session.itemSort = req.query.sort;
  const sort = hasSort(req.session.itemSort) ? req.session.itemSort : 'category';

  const [items, hubs] = await Promise.all([
    Item.find(filter)
      .collation({ locale: 'en', numericOrdering: true })
      .sort(ITEM_SORTS[sort].sort)
      .populate('hub', 'code name'),
    officer ? Promise.resolve([own]) : Hub.find().sort({ active: -1, name: 1 }),
  ]);

  res.render('admin/items', {
    items, category, hub, hubs, categories: Item.CATEGORIES, sort, sortOptions: ITEM_SORTS, officerView: officer,
  });
}));


const CODE_PREFIX = {
  'School Supplies': 'SUP',
  'Electronics': 'ELE',
  'Board and Card Games': 'GAM',
  'Sports Equipment': 'SPO',
  'Apparel': 'APP',
  'Others': 'OTH',
};

// Next free codes for a prefix: PREFIX-001, PREFIX-002, ... continuing after the highest number in use
async function nextCodes(prefix, count) {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rows = await Item.find({ itemCode: new RegExp(`^${escaped}-(\\d+)$`) }).select('itemCode').lean();
  const highest = rows.reduce((max, r) => Math.max(max, parseInt(r.itemCode.split('-').pop(), 10)), 0);
  return Array.from({ length: count }, (_, i) => `${prefix}-${String(highest + i + 1).padStart(3, '0')}`);
}


const MAX_BATCH = 100;

router.post('/items/add', safe(async (req, res) => {
  const back = itemsUrl(req.body.back_category, req.body.back_hub);
  const typed = (req.body.item_code || '').trim();
  const itemName = (req.body.item_name || '').trim();
  const category = req.body.category;
  const status = ['available', 'maintenance', 'damaged'].includes(req.body.status) ? req.body.status : 'available';
  const quantity = Number.parseInt(req.body.quantity, 10) || 1;

  if (!itemName) return go(req, res, back, 'error', 'Please enter the item name.');
  if (!Item.CATEGORIES.includes(category)) return go(req, res, back, 'error', 'Invalid category.');
  if (quantity < 1 || quantity > MAX_BATCH) {
    return go(req, res, back, 'error', `Quantity must be between 1 and ${MAX_BATCH}.`);
  }

  // An officer can only add items to their own hub
  const wantedHub = isOfficer(req) ? String(res.locals.scopeHub._id) : req.body.hub;
  const hub = mongoose.isValidObjectId(wantedHub) ? await Hub.findOne({ _id: wantedHub, active: true }) : null;
  if (!hub) return go(req, res, back, 'error', 'Choose an active hub for this item.');

  // One unit with a code typed by the admin: use it exactly as typed
  if (typed && quantity === 1) {
    try {
      await Item.create({ itemCode: typed, itemName, category, status, hub: hub._id });
    } catch (err) {
      if (err.code === 11000) return go(req, res, back, 'error', 'An item with that code already exists.');
      throw err;
    }
    return go(req, res, back, 'success', `Item added to ${hub.code} with code ${typed}.`);
  }

  // Otherwise the code is automatic: a typed code is the prefix, a blank one uses the category prefix
  const prefix = typed ? typed.replace(/-+$/, '') : (CODE_PREFIX[category] || 'ITM');

  for (let attempt = 0; attempt < 3; attempt++) {
    const codes = await nextCodes(prefix, quantity);
    try {
      await Item.insertMany(codes.map((itemCode) => ({ itemCode, itemName, category, status, hub: hub._id })));
      const range = codes.length === 1 ? codes[0] : `${codes[0]} to ${codes[codes.length - 1]}`;
      return go(req, res, back, 'success',
        codes.length === 1 ? `Item added to ${hub.code} with code ${range}.` : `${codes.length} items added to ${hub.code} (${range}).`);
    } catch (err) {
      if (err.code !== 11000) throw err; // another admin took a code a moment ago: try again
    }
  }
  go(req, res, back, 'error', 'Could not create unique codes. Please try again.');
}));

router.post('/items/:id/edit', safe(async (req, res) => {
  const back = itemsUrl(req.body.back_category, req.body.back_hub);
  const itemCode = (req.body.item_code || '').trim();
  const itemName = (req.body.item_name || '').trim();
  const category = req.body.category;

  if (!validId(req.params.id) || !itemCode || !itemName || !Item.CATEGORIES.includes(category)) {
    return go(req, res, back, 'error', 'Invalid item details.');
  }

  // An officer can only edit items of their own hub
  const current = await Item.findOne({ _id: req.params.id, ...actScope(req) });
  if (!current) return go(req, res, back, 'error', 'Item not found.');

  // Changing the hub (admins only): the new hub must be active, and an item out on rental can't move
  let hubId = current.hub;
  const wanted = isOfficer(req) ? String(current.hub || '') : String(req.body.hub || '');
  if (wanted !== String(current.hub || '')) {
    if (!mongoose.isValidObjectId(wanted) || !(await Hub.exists({ _id: wanted, active: true }))) {
      return go(req, res, back, 'error', 'Choose an active hub.');
    }
    if (current.status === 'rented') {
      return go(req, res, back, 'error', "This item is out on rental, so it can't move to another hub yet.");
    }
    hubId = wanted;
  }

  let item;
  try {
    item = await Item.findByIdAndUpdate(req.params.id, { itemCode, itemName, category, hub: hubId }, { new: true });
  } catch (err) {
    if (err.code === 11000) return go(req, res, back, 'error', 'An item with that code already exists.');
    throw err;
  }

  // Keep the copies stored inside rentals in sync (a rental keeps the hub it was borrowed from)
  await Rental.updateMany({ item: item._id }, { itemCode, itemName, category });
  go(req, res, back, 'success', 'Item details updated.');
}));


// Admins only: move every item shown on the Items page to one hub
router.post('/items/move-hub', adminOnly, safe(async (req, res) => {
  const back = itemsUrl(req.body.back_category, req.body.back_hub);
  const hub = mongoose.isValidObjectId(req.body.hub) ? await Hub.findOne({ _id: req.body.hub, active: true }) : null;
  if (!hub) return go(req, res, back, 'error', 'Choose an active hub.');

  const { filter } = await buildItemFilter(req.body.back_category, req.body.back_hub);
  const result = await Item.updateMany({ ...filter, status: { $ne: 'rented' } }, { hub: hub._id });
  go(req, res, back, 'success', `${result.modifiedCount} item(s) moved to ${hub.name}. Items out on rental were left where they are.`);
}));


router.post('/items/:id/status', safe(async (req, res) => {
  const back = itemsUrl(req.body.back_category, req.body.back_hub);
  const status = req.body.status;

  if (!validId(req.params.id) || !['available', 'maintenance', 'damaged'].includes(status)) {
    return go(req, res, back, 'error', 'Invalid status.');
  }

  // An item that is out on rental can't be changed by hand
  const item = await Item.findOneAndUpdate(
    { _id: req.params.id, status: { $ne: 'rented' }, ...actScope(req) },
    { status }
  );
  if (!item) return go(req, res, back, 'error', "This item can't be changed right now. If it is rented, its status changes when it is returned.");
  go(req, res, back, 'success', 'Item status updated.');
}));

router.post('/items/:id/delete', safe(async (req, res) => {
  const back = itemsUrl(req.body.back_category, req.body.back_hub);
  if (!validId(req.params.id)) return go(req, res, back, 'error', 'Invalid item.');

  const item = await Item.findOne({ _id: req.params.id, ...actScope(req) });
  if (!item) return go(req, res, back, 'error', 'Item not found.');

  const active = await Rental.countDocuments({ item: item._id, status: { $ne: 'returned' } });
  if (active > 0) return go(req, res, back, 'error', 'Cannot delete an item that is currently rented or pending.');

  await Item.deleteOne({ _id: item._id });
  go(req, res, back, 'success', 'Item deleted successfully.');
}));

// ---------- Manage Rentals ----------
router.get('/rentals', safe(async (req, res) => {
  const scope = listScope(req);
  const [pending, active] = await Promise.all([
    Rental.find({ ...scope, status: 'pending' }).sort({ createdAt: 1 }).populate('user', 'name email'),
    Rental.find({ ...scope, status: 'approved' }).sort({ dueDate: 1 }).populate('user', 'name email'),
  ]);
  res.render('admin/rentals', { pending, active, now: new Date(), ...(await dueLimits()) });
}));

router.post('/rentals/:id/approve', safe(async (req, res) => {
  const back = '/admin/rentals';
  if (!validId(req.params.id)) return go(req, res, back, 'error', 'Invalid rental.');

  // The admin picks the deadline: between tomorrow and the maximum loan from today
  const { minDue, maxDue, maxLoanDays } = await dueLimits();
  const dueStr = req.body.due_date;
  const due = parseDueDate(dueStr);
  if (!due || dueStr < minDue || dueStr > maxDue) {
    return go(req, res, back, 'error', `Choose a due date between tomorrow and ${maxLoanDays} days from now.`);
  }

  const rental = await Rental.findOneAndUpdate(
    { _id: req.params.id, status: 'pending', ...actScope(req) },
    { status: 'approved', dueDate: due },
    { new: true }
  );
  if (!rental) return go(req, res, back, 'error', 'Request not found or already handled.');

  const rules = await getSettings();
  emailStudent(rental.user, sendRentalApprovedEmail, {
    itemName: rental.itemName,
    itemCode: rental.itemCode,
    dueDate: rental.dueDate,
    blockOnPenalty: rules.blockOnPenalty,
  });

  go(req, res, back, 'success', 'Rental request approved.');
}));

router.post('/rentals/:id/extend', safe(async (req, res) => {
  const back = '/admin/rentals';
  if (!validId(req.params.id)) return go(req, res, back, 'error', 'Invalid rental.');

  const rental = await Rental.findOne({ _id: req.params.id, status: 'approved', ...actScope(req) });
  if (!rental) return go(req, res, back, 'error', 'Only active rentals can be extended.');

  const { minDue, maxDue, maxLoanDays } = await dueLimits();
  const dueStr = req.body.due_date;
  const due = parseDueDate(dueStr);
  if (!due || dueStr < minDue || dueStr > maxDue) {
    return go(req, res, back, 'error', `Choose a date between tomorrow and ${maxLoanDays} days from now.`);
  }
  if (due <= rental.dueDate) {
    return go(req, res, back, 'error', 'A deadline can only be extended. Choose a date after the current due date.');
  }

  // The dueDate filter makes "only later" hold even if two people act at the same moment
  const updated = await Rental.findOneAndUpdate(
    { _id: rental._id, status: 'approved', dueDate: { $lt: due } },
    { dueDate: due, dueSoonNotified: false, overdueNotified: false },
    { new: true }
  );
  if (!updated) return go(req, res, back, 'error', 'This rental changed. Please try again.');

  emailStudent(updated.user, sendDeadlineExtendedEmail, {
    itemName: updated.itemName,
    itemCode: updated.itemCode,
    dueDate: updated.dueDate,
  });

  go(req, res, back, 'success', 'Deadline extended.');
}));

router.post('/rentals/:id/reject', safe(async (req, res) => {
  const back = '/admin/rentals';
  if (!validId(req.params.id)) return go(req, res, back, 'error', 'Invalid rental.');

  const rental = await Rental.findOneAndDelete({ _id: req.params.id, status: 'pending', ...actScope(req) });
  if (!rental) return go(req, res, back, 'error', 'Request not found or already handled.');

  await Item.updateOne({ _id: rental.item, status: 'rented' }, { status: 'available' });

  emailStudent(rental.user, sendRentalRejectedEmail, {
    itemName: rental.itemName,
    itemCode: rental.itemCode,
  });

  go(req, res, back, 'success', 'Rental request rejected.');
}));

// ---------- Process Returns ----------
router.get('/returns', safe(async (req, res) => {
  const scope = listScope(req);
  const [pending, recent, rules] = await Promise.all([
    Rental.find({ ...scope, status: 'pending_return' }).sort({ updatedAt: 1 }).populate('user', 'name email'),
    Rental.find({ ...scope, status: 'returned' }).sort({ returnDate: -1 }).limit(10).populate('user', 'name'),
    getSettings(),
  ]);

  const lateById = {};
  pending.forEach((r) => {
    lateById[String(r._id)] = lateInfo(r.dueDate, r.returnRequestedAt || new Date(), rules);
  });

  res.render('admin/returns', { pending, recent, lateById });
}));

router.post('/returns/process', safe(async (req, res) => {
  const back = '/admin/returns';
  const { rental_id: rentalId, condition } = req.body;

  if (!validId(rentalId) || !['good', 'dirty', 'damaged'].includes(condition)) {
    return go(req, res, back, 'error', 'Invalid return details.');
  }

  // Damage penalty is optional, and only applies to damaged items
  let damage = 0;
  const raw = (req.body.penalty_amount || '').trim();
  if (condition === 'damaged' && raw !== '') {
    damage = Number(raw);
    if (!Number.isFinite(damage) || damage < 0) {
      return go(req, res, back, 'error', 'Penalty must be a valid amount.');
    }
  }

  const current = await Rental.findOne({ _id: rentalId, status: 'pending_return', ...actScope(req) });
  if (!current) return go(req, res, back, 'error', 'Rental not found or already processed.');

  // Late fee is counted until the student asked to return, and recomputed here (not trusted from the form)
  const rules = await getSettings();
  const late = lateInfo(current.dueDate, current.returnRequestedAt || new Date(), rules);
  const lateFee = req.body.waive_late === 'on' ? 0 : late.fee;
  const total = Math.round((damage + lateFee) * 100) / 100;

  const update = { status: 'returned', returnDate: new Date(), returnCondition: condition };
  if (total > 0) {
    const parts = [];
    if (damage > 0) parts.push('Damaged item');
    if (lateFee > 0) parts.push(`Late return (${late.days} day${late.days === 1 ? '' : 's'})`);
    update.penalty = {
      amount: total,
      reason: parts.join(' + '),
      lateDays: lateFee > 0 ? late.days : 0,
      lateFee,
      paid: false,
      waived: false,
    };
  }

  const rental = await Rental.findOneAndUpdate({ _id: current._id, status: 'pending_return' }, update);
  if (!rental) return go(req, res, back, 'error', 'Rental not found or already processed.');

  const itemStatus = { good: 'available', dirty: 'maintenance', damaged: 'damaged' }[condition];
  await Item.updateOne({ _id: rental.item }, { status: itemStatus });

  emailStudent(rental.user, sendReturnProcessedEmail, {
    itemName: rental.itemName,
    itemCode: rental.itemCode,
    condition,
    penaltyAmount: total,
  });

  const peso = (n) => `\u20B1${n.toFixed(2)}`;
  const messages = {
    good: 'Item returned successfully. Condition: Good.',
    dirty: 'Item returned. Condition: Dirty. It is now Under Maintenance until you mark it available.',
    damaged: damage > 0
      ? `Item marked as damaged. Penalty of ${peso(damage)} added.`
      : 'Item marked as damaged. No penalty added.',
  };
  let msg = messages[condition];
  if (lateFee > 0) msg += ` Late fee of ${peso(lateFee)} added (${late.days} day${late.days === 1 ? '' : 's'}).`;
  go(req, res, back, 'success', msg);
}));

// ---------- Penalties ----------
router.get('/penalties', safe(async (req, res) => {
  const status = PENALTY_FILTERS.includes(req.query.status) ? req.query.status : 'all';
  const scope = listScope(req);
  const [rentals, unpaid] = await Promise.all([
    Rental.find({ ...penaltyQuery(status), ...scope })
      .sort({ updatedAt: -1 })
      .populate('user', 'name email')
      .populate('penalty.paidBy', 'name'),
    unpaidTotal(scope),
  ]);
  res.render('admin/penalties', { rentals, status, unpaid });
}));

router.post('/penalties/:id/paid', safe(async (req, res) => {
  const back = penaltiesUrl(req.body.back_status);
  if (!validId(req.params.id)) return go(req, res, back, 'error', 'Invalid penalty.');

  const rental = await Rental.findOneAndUpdate(
    { _id: req.params.id, 'penalty.paid': false, 'penalty.waived': false, ...actScope(req) },
    { $set: { 'penalty.paid': true, 'penalty.paidAt': new Date(), 'penalty.paidBy': req.session.userId } }
  );
  if (!rental) return go(req, res, back, 'error', 'Penalty not found or already settled.');

  emailStudent(rental.user, sendPenaltySettledEmail, {
    itemName: rental.itemName,
    itemCode: rental.itemCode,
    amount: rental.penalty.amount,
    waived: false,
  });

  go(req, res, back, 'success', 'Penalty marked as paid. The student can borrow again.');
}));

router.post('/penalties/:id/waive', safe(async (req, res) => {
  const back = penaltiesUrl(req.body.back_status);
  if (!validId(req.params.id)) return go(req, res, back, 'error', 'Invalid penalty.');

  const rental = await Rental.findOneAndUpdate(
    { _id: req.params.id, 'penalty.paid': false, 'penalty.waived': false, ...actScope(req) },
    { $set: { 'penalty.waived': true, 'penalty.paidAt': new Date(), 'penalty.paidBy': req.session.userId } }
  );
  if (!rental) return go(req, res, back, 'error', 'Penalty not found or already settled.');

  emailStudent(rental.user, sendPenaltySettledEmail, {
    itemName: rental.itemName,
    itemCode: rental.itemCode,
    amount: rental.penalty.amount,
    waived: true,
  });

  go(req, res, back, 'success', 'Penalty waived.');
}));

// ---------- Rental History ----------
router.get('/history', safe(async (req, res) => {
  const allowed = ['pending', 'approved', 'pending_return', 'returned'];
  const status = allowed.includes(req.query.status) ? req.query.status : 'all';
  const filter = { ...listScope(req), ...(status === 'all' ? {} : { status }) };

  const rentals = await Rental.find(filter).sort({ createdAt: -1 }).populate('user', 'name email');
  res.render('admin/history', { rentals, status });
}));


// Hubs and officers: admins only
router.use(['/hubs', '/officers'], adminOnly);
router.use(require('./admin-hubs'));

module.exports = router;