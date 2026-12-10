require('dotenv').config();
if (process.env.DNS_SERVERS) require('dns').setServers(process.env.DNS_SERVERS.split(',').map((s) => s.trim()));
const mongoose = require('mongoose');
const Hub = require('./models/Hub');
const Item = require('./models/Item');
const Rental = require('./models/Rental');

// Starter hubs. Put the real details here, or edit them later in Admin > Hubs.
// If SCITC is a separate unit, add it as another line.
const HUBS = [
  { code: 'SITE', name: 'SITE Organization', location: 'SITE office', hours: 'Mon to Fri, 9 AM to 4 PM', contact: '' },
  { code: 'CS3', name: 'CS3', location: 'CS3 office', hours: 'Mon to Fri, 9 AM to 4 PM', contact: '' },
  { code: 'CSM', name: 'CSM Printing Area', location: 'CSM printing area', hours: 'Mon to Fri, 9 AM to 4 PM', contact: '' },
];

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  try {
    const list = [];
    for (const h of HUBS) {
      const existing = await Hub.findOne({ code: h.code });
      list.push(existing || (await Hub.create(h)));
      console.log(`${existing ? 'Found  ' : 'Created'} hub ${h.code}`);
    }

    // Items without a hub are spread across the hubs in turns (a placeholder until officers assign real ones)
    const stray = await Item.find({ $or: [{ hub: { $exists: false } }, { hub: null }] }).sort({ itemCode: 1 });
    for (let i = 0; i < stray.length; i++) {
      await Item.updateOne({ _id: stray[i]._id }, { hub: list[i % list.length]._id });
    }
    console.log(`Items assigned to a hub: ${stray.length}`);

    // Rentals follow their item's hub
    let rentalsSet = 0;
    for (const hub of list) {
      const ids = await Item.find({ hub: hub._id }).distinct('_id');
      const r = await Rental.updateMany(
        { item: { $in: ids }, $or: [{ hub: { $exists: false } }, { hub: null }] },
        { hub: hub._id, hubCode: hub.code }
      );
      rentalsSet += r.modifiedCount;
    }
    // Rentals whose item was deleted fall back to the first hub
    const leftover = await Rental.updateMany(
      { $or: [{ hub: { $exists: false } }, { hub: null }] },
      { hub: list[0]._id, hubCode: list[0].code }
    );
    console.log(`Rentals assigned to a hub: ${rentalsSet + leftover.modifiedCount}`);
  } finally {
    await mongoose.disconnect();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});