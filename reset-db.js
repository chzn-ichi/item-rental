// reset-db.js
require('dotenv').config();
if (process.env.DNS_SERVERS) require('dns').setServers(process.env.DNS_SERVERS.split(',').map((s) => s.trim()));
const mongoose = require('mongoose');
const { execSync } = require('child_process');

const yes = process.argv.includes('--yes');
const noSeed = process.argv.includes('--no-seed');
const keepArg = process.argv.find((a) => a.startsWith('--keep='));
const keep = keepArg ? keepArg.slice(7).split(',').map((e) => e.trim().toLowerCase()).filter(Boolean) : [];

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const users = db.collection('users');
  const items = db.collection('items');
  const rentals = db.collection('rentals');

  try {
    // Only demo students go. Admins, officers and real students are never matched.
    const removeUsers = { demo: true, role: 'student', email: { $nin: keep } };
    const [demoCount, itemCount, rentalCount, kept] = await Promise.all([
      users.countDocuments(removeUsers),
      items.countDocuments(),
      rentals.countDocuments(),
      users.find({ $nor: [removeUsers] }, { projection: { name: 1, role: 1 } }).toArray(),
    ]);

    console.log('This will delete:');
    console.log(`  ${demoCount} demo student accounts`);
    console.log(`  ${itemCount} items`);
    console.log(`  ${rentalCount} rentals, including the penalties inside them`);
    console.log(`\nKept (${kept.length} accounts), plus hubs and Settings:`);
    kept.forEach((u) => console.log(`  - ${u.name} (${u.role})`));

    if (!yes) return console.log('\nNothing deleted. Run it again with --yes to wipe and refill.');

    await rentals.deleteMany({});
    await items.deleteMany({});
    await users.deleteMany(removeUsers);
    console.log('\nDatabase cleaned.');
  } finally {
    await mongoose.disconnect();
  }

  if (!noSeed) execSync('node seed-demo.js', { stdio: 'inherit' });
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});