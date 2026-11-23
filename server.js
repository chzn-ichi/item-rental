require('dotenv').config();

// Optional: only needed on networks where the default DNS can't resolve mongodb+srv:// addresses
if (process.env.DNS_SERVERS) {
  require('dns').setServers(process.env.DNS_SERVERS.split(',').map((s) => s.trim()));
}

const cookieParser = require('cookie-parser');
const { i18n } = require('./middleware/i18n');

const path = require('path');
const express = require('express');
const session = require('express-session');
const { MongoStore } = require('connect-mongo');
const connectDB = require('./config/db');
const { exposeUser } = require('./middleware/auth');
const { startReminderJob } = require('./utils/reminders');

const helmet = require('helmet');

const app = express();

const User = require('./models/User');

// Behind a host's proxy (Render, etc.) the real visitor IP is in a header; needed for rate limits and secure cookies
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);

app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'script-src': ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://translate.google.com', 'https://translate.googleapis.com', 'https://translate-pa.googleapis.com', 'https://www.gstatic.com'],
        'script-src-attr': ["'unsafe-inline'"],
        'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdn.jsdelivr.net', 'https://www.gstatic.com', 'https://translate.googleapis.com'],
        'font-src': ["'self'", 'https://fonts.gstatic.com', 'https://cdn.jsdelivr.net'],
        'img-src': ["'self'", 'data:', 'https://www.gstatic.com', 'https://fonts.gstatic.com', 'https://www.google.com', 'https://translate.googleapis.com'],
        'connect-src': ["'self'", 'https://cdn.jsdelivr.net', 'https://translate.googleapis.com', 'https://translate-pa.googleapis.com'],
        'upgrade-insecure-requests': process.env.NODE_ENV === 'production' ? [] : null,
      },
    },
  })
);


// Views (EJS)
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.locals.helpers = require('./utils/helpers');

// Parse form data and serve css/js from /public
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Sessions, stored in Atlas so logins survive server restarts
app.use(
  session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    store: MongoStore.create({ mongoUrl: process.env.MONGODB_URI }),
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 1000 * 60 * 60 * 24, // 1 day
    },
  })
);

app.use(exposeUser);

app.use(cookieParser());
app.use(i18n);

app.use('/api', express.json(), require('./routes/api'));

// Dev-only account switcher (see .env: ENABLE_TEST_AS)
if (process.env.ENABLE_TEST_AS === 'true' && process.env.NODE_ENV !== 'production') {
  console.log('Test-as switcher is ON (dev only).');
  app.use(async (req, res, next) => {
    res.locals.testAs = true;
    try {
      res.locals.testUsers = await User.find({ pendingVerification: { $ne: true } })
        .select('name email role')
        .sort({ role: 1, name: 1 })
        .limit(20)
        .lean();
    } catch (err) {
      res.locals.testUsers = [];
    }
    next();
  });
  app.use('/dev', require('./routes/dev'));
}

app.use('/', require('./routes/auth'));
app.use('/', require('./routes/settings'));
app.use('/', require('./routes/student'));
app.use('/admin', require('./routes/admin'));


const PORT = process.env.PORT || 3000;

connectDB().then(() => {
  app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}`);
  });
  startReminderJob();
});