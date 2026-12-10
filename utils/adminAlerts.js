const User = require('../models/User');
const { sendAdminAlertEmail } = require('./mailer');

// Emails every admin who turned alerts on, plus the officers of the given hub.
// Never throws, so call it without await.
async function alertAdmins({ heading, message, details = [], path = '/admin/dashboard', hubId = null }) {
  try {
    const audience = [{ role: 'admin' }];
    if (hubId) audience.push({ role: 'officer', hub: hubId });

    const people = await User.find({ adminAlerts: true, $or: audience }).select('name email');
    await Promise.all(
      people.map((p) => sendAdminAlertEmail({ to: p.email, name: p.name, heading, message, details, path }))
    );
  } catch (err) {
    console.error('Could not send admin alert:', err.message);
  }
}

module.exports = { alertAdmins };