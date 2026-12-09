const mongoose = require('mongoose');

const hubSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    code: { type: String, required: true, unique: true, uppercase: true, trim: true, match: /^[A-Z0-9]{2,8}$/ },
    location: { type: String, trim: true, default: '', maxlength: 100 },
    hours: { type: String, trim: true, default: '', maxlength: 100 },
    contact: { type: String, trim: true, default: '', maxlength: 100 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Hub', hubSchema);