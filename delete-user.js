require('dotenv').config();
if (process.env.DNS_SERVERS) require('dns').setServers(process.env.DNS_SERVERS.split(',').map((s) => s.trim()));
const mongoose = require('mongoose');
const User = require('./models/User');
const Rental = require('./models/Rental');
const Item = require('./models/Item');

const email = (process.argv[2] || '').trim().toLowerCase();
const confirmed = process.argv.includes('--yes');
const IN_PROGRESS = ['pending', 'approved', 'pending_return'];

(async () => {
  if (!email) {
    console.log('Usage: node delete-user.js someone@email.com [--yes]');
    return;
  }
  await mongoose.connect(process.env.MONGODB_URI);
  try {
    const user = await User.findOne({ email });
    if (!user) return console.log(`No account found for ${email}.`);
    if (user.role === 'admin') return console.log('That is an admin account. This script only deletes students.');

    const rentals = await Rental.find({ user: user._id });
    const held = rentals.filter((r) => IN_PROGRESS.includes(r.status));

    console.log(`Account: ${user.name} <${user.email}>`);
    console.log(`Rentals: ${rentals.length} (${held.length} still in progress)`);

    if (!confirmed) return console.log('Nothing deleted. Run it again with --yes to delete this account and its rentals.');

    // Give back any items this student was still holding
    for (const r of held) await Item.updateOne({ _id: r.item, status: 'rented' }, { status: 'available' });
    await Rental.deleteMany({ user: user._id });
    await User.deleteOne({ _id: user._id });
    console.log('Deleted the account, its rentals, and released its items.');
  } finally {
    await mongoose.disconnect();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});