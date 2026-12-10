// seed-demo.js

require('dotenv').config();
if (process.env.DNS_SERVERS) require('dns').setServers(process.env.DNS_SERVERS.split(',').map((s) => s.trim()));
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');

const DAY = 86400000;
const HOUR = 3600000;
const now = new Date();
const oid = () => new mongoose.Types.ObjectId();
const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
const pick = (arr) => arr[rand(0, arr.length - 1)];

// A moment `days` ago, around midday Manila time
function daysAgo(days) {
  const d = new Date(now.getTime() - days * DAY);
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), rand(4, 10), rand(0, 59)));
  return t > now ? new Date(now.getTime() - rand(1, 3) * HOUR) : t;
}

// The due date counts until the end of that day in Manila time
function dueFrom(borrow, loanDays) {
  const m = new Date(borrow.getTime() + 8 * HOUR);
  return new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate() + loanDays, 15, 59, 59, 999));
}

const PREFIX = { Electronics: 'ELE', 'Board and Card Games': 'GAM', 'Sports Equipment': 'SPO', Apparel: 'APP', Others: 'OTH' };

// [category, name, units, popularity]
const CATALOG = [
  ['Electronics', 'Extension Cord', 3, 5], ['Electronics', 'Electric Fan', 2, 4], ['Electronics', 'Phone Charger', 2, 3],
  ['Electronics', 'Power Bank', 2, 3], ['Electronics', 'Hair Dryer', 1, 2], ['Electronics', 'Clothes Iron', 2, 3],
  ['Electronics', 'Rice Cooker', 1, 2], ['Electronics', 'Bluetooth Speaker', 1, 2], ['Electronics', 'Electric Kettle', 1, 2],
  ['Board and Card Games', 'Chess Set', 1, 2], ['Board and Card Games', 'Uno Cards', 2, 5], ['Board and Card Games', 'Monopoly', 1, 3],
  ['Board and Card Games', 'Scrabble', 1, 1], ['Board and Card Games', 'Playing Cards', 2, 3], ['Board and Card Games', 'Jenga', 1, 2],
  ['Sports Equipment', 'Basketball', 2, 6], ['Sports Equipment', 'Volleyball', 2, 3], ['Sports Equipment', 'Badminton Set', 2, 3],
  ['Sports Equipment', 'Table Tennis Set', 1, 2], ['Sports Equipment', 'Frisbee', 1, 1], ['Sports Equipment', 'Jump Rope', 2, 1],
  ['Apparel', 'Raincoat', 2, 3], ['Apparel', 'Formal Blazer', 1, 2], ['Apparel', 'Lab Gown', 2, 2],
  ['Others', 'Shoe Rug', 3, 4], ['Others', 'Tool Kit', 1, 2], ['Others', 'Sewing Kit', 1, 1], ['Others', 'Dust Pan Set', 1, 1],
  ['Others', 'Umbrella', 3, 4], ['Others', 'Flashlight', 2, 2], ['Others', 'Study Lamp', 2, 3], ['Others', 'Laundry Basket', 2, 2],
];

const STUDENTS = [
  'Maria Santos', 'Juan Dela Cruz', 'Ana Reyes', 'Mark Villanueva',
  'Angela Cruz', 'Paolo Garcia', 'Kimberly Lim', 'Joshua Bautista',
];

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const users = db.collection('users');
  const items = db.collection('items');
  const rentals = db.collection('rentals');
  const hubs = db.collection('hubs');

  try {
    if ((await users.countDocuments({ demo: true })) > 0) {
      return console.log('Demo data already exists. Run "node unseed-demo.js" first, then try again.');
    }

    // ---------- Hubs and staff ----------
    const hubList = await hubs.find({ active: true }).sort({ name: 1 }).toArray();
    if (!hubList.length) return console.log('No active hubs found. Create a hub in Admin > Hubs first, then run this again.');
    const hubIds = hubList.map((h) => h._id);
    const hubById = Object.fromEntries(hubList.map((h) => [String(h._id), h]));
    const hubCodeById = Object.fromEntries(hubList.map((h) => [String(h._id), h.code]));

    const officer = await users.findOne({ role: 'officer' });
    // The hub the live scenarios (pending, overdue, returns) are placed in: the officer's hub if there is one
    const focus = (officer && officer.hub && hubIds.find((id) => String(id) === String(officer.hub))) || hubIds[0];
    const staff = officer || (await users.findOne({ role: 'admin' }));
    const adminId = staff ? staff._id : null; // recorded as "paid by" on settled penalties
    let rr = 0;

    // ---------- Students ----------
    const passwordHash = await bcrypt.hash('demo1234', 10);
    const students = STUDENTS.map((name) => {
      const joined = daysAgo(rand(60, 75));
      return {
        _id: oid(), name, role: 'student', passwordHash,
        email: name.toLowerCase().replace(/\s+/g, '.') + '@demo.unirent.test',
        pendingVerification: false, notifyEmail: true, language: 'en',
        createdAt: joined, updatedAt: joined, demo: true, __v: 0,
      };
    });
    const [maria, juan, ana, mark, angela, paolo, kimberly, joshua] = students;

    // ---------- Items ----------
    const existing = new Set((await items.find({}, { projection: { itemCode: 1 } }).toArray()).map((i) => i.itemCode));
    const counter = {};
    const nextCode = (prefix) => {
      let code;
      do {
        counter[prefix] = (counter[prefix] || 0) + 1;
        code = `${prefix}-${String(counter[prefix]).padStart(3, '0')}`;
      } while (existing.has(code));
      existing.add(code);
      return code;
    };

    const units = [];
    const pool = []; // units repeated by popularity, so popular items get borrowed more
    CATALOG.forEach(([category, itemName, count, pop]) => {
      for (let n = 0; n < count; n++) {
        const added = daysAgo(rand(60, 75));
        const unit = {
          _id: oid(), itemCode: nextCode(PREFIX[category]), itemName, category, status: 'available',
          // the first copy of every item goes to the focus hub, the rest are spread across all hubs
          hub: n === 0 ? focus : hubIds[rr++ % hubIds.length],
          createdAt: added, updatedAt: added, demo: true, __v: 0,
        };
        units.push(unit);
        for (let p = 0; p < pop; p++) pool.push(unit);
      }
    });

    const free = [...units].sort(() => Math.random() - 0.5);
    // Prefer a unit from the focus hub, so the officer sees the live scenarios
    const take = (name) => {
      let i = free.findIndex((u) => u.itemName === name && String(u.hub) === String(focus));
      if (i === -1) i = free.findIndex((u) => u.itemName === name);
      if (i === -1) i = 0;
      return free.splice(i, 1)[0];
    };
    const setStatus = (unit, status) => { unit.status = status; };

    // ---------- Rentals ----------
    const docs = [];

    function makePenalty({ damage, lateDays, state, returnDate }) {
      const lateFee = lateDays * 10;
      const amount = damage + lateFee;
      if (amount <= 0) return null;
      const parts = [];
      if (damage) parts.push('Damaged item');
      if (lateFee) parts.push(`Late return (${lateDays} day${lateDays === 1 ? '' : 's'})`);
      const p = { amount, reason: parts.join(' + '), lateDays, lateFee, paid: state === 'paid', waived: state === 'waived' };
      if (state !== 'unpaid') {
        p.paidAt = new Date(Math.min(now.getTime() - HOUR, returnDate.getTime() + rand(0, 2) * DAY + rand(1, 5) * HOUR));
        if (adminId) p.paidBy = adminId;
      }
      return p;
    }

    function rental({ student, unit, status, borrowAgo, returnAgo = null, condition = null, damage = 0, penaltyState = 'paid', requestedHoursAgo = null }) {
      const borrow = borrowAgo === 0 ? new Date(now.getTime() - rand(1, 5) * HOUR) : daysAgo(borrowAgo);
      const doc = {
        _id: oid(), user: student._id, item: unit._id,
        itemCode: unit.itemCode, itemName: unit.itemName, category: unit.category,
        hub: unit.hub, hubCode: hubCodeById[String(unit.hub)], // a rental keeps the hub of its item
        status, borrowDate: borrow, dueDate: dueFrom(borrow, 7),
        createdAt: borrow, updatedAt: borrow,
        dueSoonNotified: true, overdueNotified: true, // so no reminder emails are ever triggered
        demo: true, __v: 0,
      };
      if (requestedHoursAgo !== null) {
        doc.returnRequestedAt = new Date(now.getTime() - requestedHoursAgo * HOUR);
        doc.updatedAt = doc.returnRequestedAt;
      }
      if (returnAgo !== null) {
        const returnDate = returnAgo === 0 ? new Date(now.getTime() - rand(2, 4) * HOUR) : daysAgo(returnAgo);
        doc.returnDate = returnDate;
        doc.returnCondition = condition;
        doc.updatedAt = returnDate;
        const lateDays = Math.max(0, Math.ceil((returnDate - doc.dueDate) / DAY));
        const penalty = makePenalty({ damage, lateDays, state: penaltyState, returnDate });
        if (penalty) doc.penalty = penalty;
      }
      docs.push(doc);
      return doc;
    }

    // Right now: pending requests (items are held as soon as a request is made)
    [[maria, 'Chess Set'], [ana, 'Raincoat'], [angela, 'Power Bank'], [joshua, 'Formal Blazer']].forEach(([s, name]) => {
      const unit = take(name); setStatus(unit, 'rented');
      rental({ student: s, unit, status: 'pending', borrowAgo: 0 });
    });

    // Approved and still out (two are overdue)
    [
      [maria, 'Extension Cord', 11], // overdue by 4 days
      [mark, 'Shoe Rug', 9],         // overdue by 2 days
      [maria, 'Uno Cards', 3],
      [juan, 'Basketball', 2],
      [angela, 'Badminton Set', 4],
    ].forEach(([s, name, ago]) => {
      const unit = take(name); setStatus(unit, 'rented');
      rental({ student: s, unit, status: 'approved', borrowAgo: ago });
    });

    // Waiting for the officer to check the return
    [[juan, 'Electric Fan', 6, 3], [paolo, 'Monopoly', 7, 20]].forEach(([s, name, ago, hours]) => {
      const unit = take(name); setStatus(unit, 'rented');
      rental({ student: s, unit, status: 'pending_return', borrowAgo: ago, requestedHoursAgo: hours });
    });

    // Recent returns that left a mark: one unpaid penalty, two items in maintenance
    const vb = take('Volleyball'); setStatus(vb, 'damaged');
    rental({ student: kimberly, unit: vb, status: 'returned', borrowAgo: 8, returnAgo: 2, condition: 'damaged', damage: 150, penaltyState: 'unpaid' });
    const hd = take('Hair Dryer'); setStatus(hd, 'maintenance');
    rental({ student: ana, unit: hd, status: 'returned', borrowAgo: 6, returnAgo: 3, condition: 'dirty' });
    const pc = take('Phone Charger'); setStatus(pc, 'maintenance');
    rental({ student: joshua, unit: pc, status: 'returned', borrowAgo: 5, returnAgo: 2, condition: 'dirty' });

    // History: 8 weeks of returned rentals, busier each week (oldest to this week)
    const studentPool = [maria, maria, maria, juan, juan, juan, ana, ana, mark, mark, angela, angela, angela, paolo, paolo, kimberly, joshua, joshua];
    [3, 4, 5, 4, 6, 7, 8, 9].forEach((count, i) => {
      const weeksAgo = 7 - i;
      for (let k = 0; k < count; k++) {
        const borrowAgo = weeksAgo === 0 ? rand(3, 6) : rand(weeksAgo * 7, weeksAgo * 7 + 6);
        const late = borrowAgo >= 9 && Math.random() < 0.15;
        const off = Math.min(borrowAgo, late ? rand(8, 11) : rand(1, 6));

        const r = Math.random();
        const condition = r < 0.07 ? 'damaged' : r < 0.17 ? 'dirty' : 'good';
        rental({
          student: pick(studentPool),
          unit: pick(pool),
          status: 'returned',
          borrowAgo,
          returnAgo: borrowAgo - off,
          condition,
          damage: condition === 'damaged' ? pick([50, 100, 150, 200, 300]) : 0,
          penaltyState: Math.random() < 0.9 ? 'paid' : 'waived',
        });
      }
    });

    await users.insertMany(students);
    await items.insertMany(units);
    await rentals.insertMany(docs);

    const count = (status) => docs.filter((d) => d.status === status).length;
    const focusHub = hubById[String(focus)];
    console.log('Demo data added:');
    console.log(`  ${students.length} students, ${units.length} items, ${docs.length} rentals across ${hubList.length} hub(s)`);
    console.log(`  Right now: ${count('pending')} pending, ${count('approved')} approved (2 overdue), ${count('pending_return')} waiting for return`);
    console.log(`  The live scenarios are in the hub "${focusHub.name}" (${focusHub.code})${officer ? ', where the officer works' : ''}.`);
    console.log('  One student (Kimberly Lim) has an unpaid penalty of ₱150.00, and 2 items are under maintenance.');
    console.log('');
    console.log('Log in as a student with any of these (the password is demo1234):');
    students.forEach((s) => console.log(`  ${s.email}`));
  } finally {
    await mongoose.disconnect();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});