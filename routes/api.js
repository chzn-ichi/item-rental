const express = require("express");
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const User = require("../models/User");
const Item = require("../models/Item");
const Rental = require("../models/Rental");
const { getSettings } = require("../utils/settings");
const { lateInfo } = require("../utils/helpers");
const { alertAdmins } = require("../utils/adminAlerts");
const { sendBorrowRequestEmail } = require("../utils/mailer");

const router = express.Router();
const IN_PROGRESS = ["pending", "approved", "pending_return"];
const TOKEN_DAYS = 30;

const Hub = require('../models/Hub');

if (!process.env.JWT_SECRET)
  console.warn(
    "JWT_SECRET is missing from .env, so the app API cannot log anyone in.",
  );

// ---------- Helpers ----------
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((err) => {
    console.error(err);
    res.status(500).json({ error: "Something went wrong." });
  });

async function requireToken(req, res, next) {
  try {
    const header = req.get("authorization") || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) return res.status(401).json({ error: "Please log in." });

    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(payload.sub).select(
      "name email role pendingVerification notifyEmail",
    );
    if (!user || user.role !== "student" || user.pendingVerification) {
      return res.status(401).json({ error: "Please log in again." });
    }
    req.user = user;
    next();
  } catch (err) {
    res
      .status(401)
      .json({ error: "Your session expired. Please log in again." });
  }
}

async function getOutstandingPenalty(userId) {
  const result = await Rental.aggregate([
    {
      $match: {
        user: new mongoose.Types.ObjectId(String(userId)),
        "penalty.amount": { $gt: 0 },
        "penalty.paid": false,
        "penalty.waived": false,
      },
    },
    {
      $group: {
        _id: null,
        total: { $sum: "$penalty.amount" },
        count: { $sum: 1 },
      },
    },
  ]);
  return result[0] || { total: 0, count: 0 };
}

function toRental(r, rules, now) {
  const overdue = r.status === "approved" && r.dueDate && r.dueDate < now;
  const out = {
    id: String(r._id),
    itemCode: r.itemCode,
    itemName: r.itemName,
    category: r.category,
    status: r.status,
    borrowDate: r.borrowDate,
    // A pending request has no real deadline yet (the admin sets it on approval)
    dueDate: r.status === "pending" ? null : r.dueDate,
    returnDate: r.returnDate || null,
    overdue: Boolean(overdue),
    lateFee: overdue ? lateInfo(r.dueDate, now, rules).fee : 0,
  };
  if (r.penalty && r.penalty.amount > 0) {
    out.penalty = {
      amount: r.penalty.amount,
      reason: r.penalty.reason,
      paid: Boolean(r.penalty.paid),
      waived: Boolean(r.penalty.waived),
    };
  }
  return out;
}

const publicRules = (rules) => ({
  maxRentals: rules.maxRentals,
  blockOnPenalty: rules.blockOnPenalty,
  lateFeePerDay: rules.lateFeePerDay,
  lateGraceDays: rules.lateGraceDays,
  lateFeeCap: rules.lateFeeCap,
});

const publicUser = (u) => ({ id: String(u._id), name: u.name, email: u.email, notifyEmail: u.notifyEmail !== false });

// ---------- Login ----------
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: (req, res) =>
    res
      .status(429)
      .json({
        error: "Too many attempts. Please wait a few minutes and try again.",
      }),
});

router.post(
  "/login",
  loginLimiter,
  wrap(async (req, res) => {
    const email = String(req.body.email || "")
      .trim()
      .toLowerCase();
    const password = String(req.body.password || "");
    if (!email || !password)
      return res.status(400).json({ error: "Please fill in all fields." });

    const user = await User.findOne({ email });
    const valid =
      user &&
      user.role === "student" &&
      (await bcrypt.compare(password, user.passwordHash));
    if (!valid)
      return res.status(401).json({ error: "Invalid email or password." });

    if (user.pendingVerification) {
      return res
        .status(403)
        .json({
          error: "Please verify your email on the UniRent website first.",
        });
    }

    const token = jwt.sign({ sub: String(user._id) }, process.env.JWT_SECRET, {
      expiresIn: `${TOKEN_DAYS}d`,
    });
    res.json({ token, user: publicUser(user) });
  }),
);

router.get(
  "/me",
  requireToken,
  wrap(async (req, res) => {
    res.json({ user: publicUser(req.user) });
  }),
);

// ---------- Dashboard ----------
router.get(
  "/dashboard",
  requireToken,
  wrap(async (req, res) => {
    const uid = req.user._id;
    const now = new Date();

    const [
      rules,
      available,
      active,
      pending,
      returning,
      overdue,
      recent,
      penalty,
    ] = await Promise.all([
      getSettings(),
      Item.countDocuments({ status: "available" }),
      Rental.countDocuments({ user: uid, status: "approved" }),
      Rental.countDocuments({ user: uid, status: "pending" }),
      Rental.countDocuments({ user: uid, status: "pending_return" }),
      Rental.countDocuments({
        user: uid,
        status: "approved",
        dueDate: { $lt: now },
      }),
      Rental.find({ user: uid }).sort({ createdAt: -1 }).limit(5),
      getOutstandingPenalty(uid),
    ]);

    res.json({
      user: publicUser(req.user),
      counts: { available, active, pending, returning, overdue },
      penalty,
      rules: publicRules(rules),
      recent: recent.map((r) => toRental(r, rules, now)),
    });
  }),
);

// ---------- Items ----------
router.get(
  "/items",
  requireToken,
  wrap(async (req, res) => {
    const uid = req.user._id;
    const category = Item.CATEGORIES.includes(req.query.category)
      ? req.query.category
      : null;
    const q = String(req.query.q || "")
      .trim()
      .slice(0, 50);

    const filter = { status: "available" };
    if (category) filter.category = category;
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [{ itemName: rx }, { itemCode: rx }];
    }

    const [rules, items, inProgress, penalty] = await Promise.all([
      getSettings(),
      Item.find(filter).sort({ category: 1, itemCode: 1 }).limit(200),
      Rental.countDocuments({ user: uid, status: { $in: IN_PROGRESS } }),
      getOutstandingPenalty(uid),
    ]);

    res.json({
      items: items.map((i) => ({
        id: String(i._id),
        itemCode: i.itemCode,
        itemName: i.itemName,
        category: i.category,
      })),
      categories: Item.CATEGORIES,
      inProgress,
      maxRentals: rules.maxRentals,
      blocked: rules.blockOnPenalty && penalty.count > 0,
      penalty,
    });
  }),
);

// ---------- Borrow ----------
router.post(
  "/borrow",
  requireToken,
  wrap(async (req, res) => {
    const uid = req.user._id;
    const itemId = req.body.itemId;
    if (!mongoose.isValidObjectId(itemId))
      return res.status(400).json({ error: "Invalid item." });

    const rules = await getSettings();

    if (rules.blockOnPenalty) {
      const penalty = await getOutstandingPenalty(uid);
      if (penalty.count > 0) {
        return res
          .status(403)
          .json({
            error:
              "You have an unpaid penalty. Please settle it with the rental officer first.",
          });
      }
    }

    const inProgress = await Rental.countDocuments({
      user: uid,
      status: { $in: IN_PROGRESS },
    });
    if (inProgress >= rules.maxRentals) {
      return res
        .status(409)
        .json({
          error: `You already have ${inProgress} rental(s) in progress. Maximum is ${rules.maxRentals}.`,
        });
    }

    const target = await Item.findById(itemId).populate('hub', 'code active');
    if (!target || (target.hub && !target.hub.active)) {
      return res.status(409).json({ error: 'Item is no longer available.' });
    }

    // Atomic claim: only succeeds if the item is STILL available
    const item = await Item.findOneAndUpdate(
      { _id: itemId, status: "available" },
      { status: "rented" },
      { new: true },
    );
    if (!item)
      return res.status(409).json({ error: "Item is no longer available." });

    let rental;
    try {
      rental = await Rental.create({
        user: uid,
        item: item._id,
        itemCode: item.itemCode,
        itemName: item.itemName,
        category: item.category,
        hub: target.hub ? target.hub._id : undefined,
        hubCode: target.hub ? target.hub.code : undefined,
      });
    } catch (err) {
      await Item.updateOne({ _id: item._id }, { status: "available" });
      throw err;
    }

    if (req.user.notifyEmail !== false) {
      sendBorrowRequestEmail({
        to: req.user.email,
        name: req.user.name,
        itemName: item.itemName,
        itemCode: item.itemCode,
      });
    }
    alertAdmins({
      heading: "New borrow request",
      message: `${req.user.name} asked to borrow an item.`,
      details: [
        ["Student", req.user.name],
        ["Item", `${item.itemName} (${item.itemCode})`],
      ],
      path: "/admin/rentals",
    });

    res
      .status(201)
      .json({ ok: true, rental: toRental(rental, rules, new Date()) });
  }),
);

// ---------- Rentals ----------
router.get(
  "/rentals",
  requireToken,
  wrap(async (req, res) => {
    const now = new Date();
    const filter = { user: req.user._id };
    const tab = String(req.query.tab || "all");
    if (tab === "pending") filter.status = "pending";
    if (tab === "active") filter.status = "approved";
    if (tab === "returning") filter.status = "pending_return";
    if (tab === "overdue") {
      filter.status = "approved";
      filter.dueDate = { $lt: now };
    }

    const [rules, rentals] = await Promise.all([
      getSettings(),
      Rental.find(filter).sort({ createdAt: -1 }).limit(100),
    ]);
    res.json({ rentals: rentals.map((r) => toRental(r, rules, now)) });
  }),
);

router.post(
  "/rentals/:id/return",
  requireToken,
  wrap(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id))
      return res.status(400).json({ error: "Invalid rental." });

    const updated = await Rental.findOneAndUpdate(
      { _id: req.params.id, user: req.user._id, status: "approved" },
      { status: "pending_return", returnRequestedAt: new Date() },
    );
    if (!updated)
      return res
        .status(409)
        .json({ error: "This rental can no longer be returned." });

    alertAdmins({
      heading: "Return requested",
      message: `${req.user.name} is ready to return an item.`,
      details: [
        ["Student", req.user.name],
        ["Item", `${updated.itemName} (${updated.itemCode})`],
      ],
      path: "/admin/returns",
    });
    res.json({ ok: true });
  }),
);

router.post(
  "/rentals/:id/cancel",
  requireToken,
  wrap(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id))
      return res.status(400).json({ error: "Invalid rental." });

    const cancelled = await Rental.findOneAndDelete({
      _id: req.params.id,
      user: req.user._id,
      status: "pending",
    });
    if (!cancelled)
      return res
        .status(409)
        .json({ error: "This request can no longer be cancelled." });

    await Item.updateOne(
      { _id: cancelled.item, status: "rented" },
      { status: "available" },
    );
    res.json({ ok: true });
  }),
);

// ---------- Penalties ----------
router.get(
  "/penalties",
  requireToken,
  wrap(async (req, res) => {
    const now = new Date();
    const [rules, rentals, penalty] = await Promise.all([
      getSettings(),
      Rental.find({ user: req.user._id, "penalty.amount": { $gt: 0 } }).sort({
        updatedAt: -1,
      }),
      getOutstandingPenalty(req.user._id),
    ]);
    res.json({
      penalty,
      rules: publicRules(rules),
      rentals: rentals.map((r) => toRental(r, rules, now)),
    });
  }),
);


// ---------- Activity stats ----------
router.get('/my-stats', requireToken, wrap(async (req, res) => {
  const userId = req.user._id;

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
    months: months.map((mo, i) => ({
      label: mo.start.toLocaleDateString('en-US', { month: 'short', timeZone: 'Asia/Manila' }),
      count: counts[i],
    })),
    top: topRows.map((t) => ({ name: t._id, count: t.count })),
    returned: r.total,
    onTime: r.onTime,
  });
}));

// ---------- Profile ----------
router.post('/profile/name', requireToken, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (name.length < 2 || name.length > 60) {
    return res.status(400).json({ error: 'Enter a name between 2 and 60 characters.' });
  }
  await User.updateOne({ _id: req.user._id }, { name });
  res.json({ ok: true, user: publicUser({ _id: req.user._id, name, email: req.user.email, notifyEmail: req.user.notifyEmail }) });
}));

router.post('/profile/password', requireToken, wrap(async (req, res) => {
  const current = String(req.body.currentPassword || '');
  const next = String(req.body.newPassword || '');

  const user = await User.findById(req.user._id).select('passwordHash');
  if (!user || !(await bcrypt.compare(current, user.passwordHash))) {
    return res.status(400).json({ error: 'Your current password is not correct.' });
  }
  if (next.length < 6) return res.status(400).json({ error: 'The new password must be at least 6 characters.' });
  if (await bcrypt.compare(next, user.passwordHash)) {
    return res.status(400).json({ error: 'The new password must be different from the current one.' });
  }

  await User.updateOne({ _id: user._id }, { passwordHash: await bcrypt.hash(next, 10) });
  res.json({ ok: true });
}));

router.post('/profile/delete', requireToken, wrap(async (req, res) => {
  const user = await User.findById(req.user._id).select('passwordHash');
  if (!user || !(await bcrypt.compare(String(req.body.password || ''), user.passwordHash))) {
    return res.status(400).json({ error: 'That password is not correct.' });
  }

  const [inProgress, penalty] = await Promise.all([
    Rental.countDocuments({ user: req.user._id, status: { $in: IN_PROGRESS } }),
    getOutstandingPenalty(req.user._id),
  ]);
  if (inProgress > 0) return res.status(409).json({ error: 'Return or cancel your rentals before deleting your account.' });
  if (penalty.count > 0) return res.status(409).json({ error: 'Settle your unpaid penalty before deleting your account.' });

  await User.deleteOne({ _id: req.user._id });
  res.json({ ok: true });
}));

router.post('/profile/notifications', requireToken, wrap(async (req, res) => {
  const on = req.body.notifyEmail === true;
  await User.updateOne({ _id: req.user._id }, { notifyEmail: on });
  res.json({ ok: true, notifyEmail: on });
}));


module.exports = router;
