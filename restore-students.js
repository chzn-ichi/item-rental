// restore-students.js

require('dotenv').config();
if (process.env.DNS_SERVERS) require('dns').setServers(process.env.DNS_SERVERS.split(',').map((s) => s.trim()));
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const User = require('./models/User');

const TEMP_PASSWORD = 'UniRent2026';

const STUDENTS = [
  { name: 'Mc khenneth Gequinto', email: 'gequintomckhenneth@gmail.com' },
  { name: 'kenzie gequinto', email: 'khennethgequinto@gmail.com' },
  { name: 'Fortunato Santiago', email: 'santiago.fortunatomartin@gmail.com' },
  { name: 'Martin Hernandez', email: 'zekaiaolacau@gmail.com' },
  { name: 'Tristan Abragan', email: 'abragantristanlloyd@gmail.com' },
  { name: 'Jomnki Kikades', email: 'hrms.it2r2@gmail.com' },
  { name: 'James Casocot', email: 'jamescasocot14@gmail.com' },
];

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  try {
    const passwordHash = await bcrypt.hash(TEMP_PASSWORD, 10);
    for (const s of STUDENTS) {
      const email = s.email.toLowerCase();
      if (await User.findOne({ email })) {
        console.log(`Skipped (already exists): ${email}`);
        continue;
      }
      await User.create({ name: s.name, email, passwordHash, role: 'student', pendingVerification: false });
      console.log(`Created: ${s.name} <${email}>`);
    }
    console.log(`\nTemporary password for all of them: ${TEMP_PASSWORD}`);
    console.log('Tell them to change it in Profile (or use Forgot password).');
  } finally {
    await mongoose.disconnect();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});