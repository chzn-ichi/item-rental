//unseed-demo.js

require('dotenv').config();
if (process.env.DNS_SERVERS) require('dns').setServers(process.env.DNS_SERVERS.split(',').map((s) => s.trim()));
const mongoose = require('mongoose');

const IN_PROGRESS = ['pending', 'approved', 'pending_return'];

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const users = db.collection('users');
  const items = db.collection('items');
  const rentals = db.collection('rentals');

  try {
    const demoUsers = await users.find({ demo: true }, { projection: { _id: 1 } }).toArray();
    const demoItems = await items.find({ demo: true }, { projection: { _id: 1 } }).toArray();
    const userIds = demoUsers.map((u) => u._id);
    const itemIds = demoItems.map((i) => i._id);

    // Real items that a demo student was still holding go back on the shelf
    const held = await rentals
      .find({ user: { $in: userIds }, status: { $in: IN_PROGRESS }, demo: { $ne: true } })
      .toArray();
    for (const r of held) await items.updateOne({ _id: r.item, status: 'rented' }, { $set: { status: 'available' } });

    const r = await rentals.deleteMany({ $or: [{ demo: true }, { user: { $in: userIds } }, { item: { $in: itemIds } }] });
    const i = await items.deleteMany({ demo: true });
    const u = await users.deleteMany({ demo: true });

    console.log(`Removed ${u.deletedCount} students, ${i.deletedCount} items, and ${r.deletedCount} rentals.`);
  } finally {
    await mongoose.disconnect();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});