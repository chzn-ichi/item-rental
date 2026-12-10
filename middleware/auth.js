// middleware/auth.js

// Must be logged in
function isLoggedIn(req, res, next) {
  if (req.session.userId) return next();
  res.redirect('/login');
}

// Staff = admins and hub officers
function isStaff(req, res, next) {
  if (!req.session.userId) return res.redirect('/admin/login');
  if (req.session.role === 'admin' || req.session.role === 'officer') return next();
  res.redirect('/dashboard');
}

// Admins only; officers go back to their own dashboard
function isAdmin(req, res, next) {
  if (!req.session.userId) return res.redirect('/admin/login');
  if (req.session.role === 'admin') return next();
  res.redirect(req.session.role === 'officer' ? '/admin/dashboard' : '/dashboard');
}

// Must be a student; staff get sent to the admin dashboard
function isStudent(req, res, next) {
  if (!req.session.userId) return res.redirect('/login');
  if (req.session.role === 'student') return next();
  res.redirect('/admin/dashboard');
}

// Makes the logged-in user's info available in every EJS page
function exposeUser(req, res, next) {
  res.locals.currentUser = req.session.userId
    ? {
        id: req.session.userId,
        name: req.session.userName,
        email: req.session.email,
        role: req.session.role,
      }
    : null;
  next();
}

module.exports = { isLoggedIn, isStaff, isAdmin, isStudent, exposeUser };