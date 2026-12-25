// InHouseGym backend — keeps products, offers, users and rentals in sync across all devices.
// Deploy: Render (Web Service). Database: MongoDB Atlas (free tier).
//
// FIX (2026-10-27): users and rentals used to be saved only in the browser's localStorage,
// so the admin saw nothing on another laptop/mobile. Now signup, login,
// checkout and the admin dashboard all talk to this backend, so the data shows on every device.
// A password is never saved directly (plaintext) — it is saved as a bcrypt hash.
// The users and rentals lists are only available with the admin key, unlike products/offer which are public.

require("dotenv").config();
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const bcrypt = require("bcryptjs");

const app = express();
app.use(cors()); // let the frontend run from anywhere it is hosted
// Rentals can also carry an Aadhaar/PAN document as a data-URL (max 2 MB per file),
// so the limit is raised from 2 MB to 20 MB. One rental document must stay within MongoDB's 16 MB limit,
// so send checkout in smaller batches when there are many items at once.
app.use(express.json({ limit: "20mb" }));

const PORT = process.env.PORT || 5000;
const ADMIN_KEY = process.env.ADMIN_KEY || "change-this-admin-key";

// ---------- Database ----------
mongoose
  .connect(process.env.MONGODB_URI)
  .then(() => console.log("MongoDB connected"))
  .catch((e) => console.error("MongoDB connection error:", e.message));

// A single collection, key-value style: "products" and "offer" are two documents.
// The whole catalog is saved at once (the frontend also sends the full array),
// so no separate per-product routes are needed — simple and robust.
const kvSchema = new mongoose.Schema({
  key: { type: String, unique: true },
  data: mongoose.Schema.Types.Mixed,
  updatedAt: { type: Date, default: Date.now },
});
const KV = mongoose.model("KV", kvSchema);

// ---------- Users ----------
// Email is always saved lowercase, so "ABC@x.com" and "abc@x.com" do not become separate users.
const userSchema = new mongoose.Schema(
  {
    name: { type: String, default: "" },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    // KYC info coming from checkout (masked numbers + file names; file data may also be present)
    customerAadhaar: { type: String, default: "" },
    customerPan: { type: String, default: "" },
    customerAadhaarFile: { type: String, default: "" },
    customerAadhaarFileName: { type: String, default: "" },
    customerPanFile: { type: String, default: "" },
    customerPanFileName: { type: String, default: "" },
  },
  { timestamps: true }
);
const User = mongoose.model("User", userSchema);

// ---------- Rentals / Orders ----------
// strict:false is set so the frontend's full rental object (product fields,
// order fields, customer fields) is saved without losing anything. The original local id
// also stays in the "id" field, so the old cancel/delete logic keeps working.
const rentalSchema = new mongoose.Schema(
  {
    id: mongoose.Schema.Types.Mixed,
    order: { type: String, default: "" },
    status: { type: String, default: "Active" },
    customerName: { type: String, default: "" },
    customerPhone: { type: String, default: "" },
    customerAddress: { type: String, default: "" },
    customerCity: { type: String, default: "" },
    customerPin: { type: String, default: "" },
    customerAadhaar: { type: String, default: "" },
    customerPan: { type: String, default: "" },
    customerAadhaarFile: { type: String, default: "" },
    customerAadhaarFileName: { type: String, default: "" },
    customerPanFile: { type: String, default: "" },
    customerPanFileName: { type: String, default: "" },
    customerEmail: { type: String, default: "", lowercase: true, trim: true },
  },
  { strict: false, timestamps: true }
);
const Rental = mongoose.model("Rental", rentalSchema);

// ---------- Order number counter ----------
// Give new orders a 5-digit sequential number: 10001, 10002, ...
// The counter is atomic ($inc), so even if two customers order at the same time,
// the number is never duplicated. Old orders were 6-digit random numbers, so
// starting at 10001 never collides with them.
const counterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 10000 },
});
const Counter = mongoose.model("Counter", counterSchema);
async function nextOrderNo() {
  await Counter.findOneAndUpdate(
    { _id: "orderNo" },
    { $setOnInsert: { seq: 10000 } },
    { upsert: true, new: true }
  );
  const doc = await Counter.findOneAndUpdate(
    { _id: "orderNo" },
    { $inc: { seq: 1 } },
    { new: true }
  );
  return String(doc.seq);
}
// ---------- Cart (per-user, cross-device) ----------
const cartSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    items: { type: Array, default: [] },
  },
  { timestamps: true }
);
const Cart = mongoose.model("Cart", cartSchema);

const reviewSchema = new mongoose.Schema({
  name: { type: String, default: "" },
  product: { type: String, default: "" },
  rating: { type: Number, default: 5 },
  text: { type: String, default: "" },
  status: { type: String, default: "pending" },
  createdAt: { type: Date, default: Date.now },
});
const Review = mongoose.model("Review", reviewSchema);


// ---------- Helpers ----------
function publicUser(doc) {
  if (!doc) return null;
  const u = doc.toObject ? doc.toObject() : doc;
  const { passwordHash, __v, ...rest } = u;
  return rest;
}

function isBcryptHash(value) {
  return typeof value === "string" && /^\$2[aby]\$/.test(value);
}

async function hashPassword(password) {
  return bcrypt.hash(String(password), 10);
}

// Only someone with the correct ADMIN_KEY can read/write here.
// GET on products/offer is public (public data), but GET on users/rentals is
// personal data, so it needs the admin key.
function needAdmin(req, res, next) {
  if (req.headers["x-admin-key"] !== ADMIN_KEY) {
    return res.status(401).json({ error: "unauthorized" });
  }
  next();
}

function validEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/i.test(email.trim());
}

// Find a rental by _id, by the old local "id", or by order number.
async function findRentalByParam(param) {
  if (mongoose.Types.ObjectId.isValid(param)) {
    const byId = await Rental.findById(param);
    if (byId) return byId;
  }
  const byLocalId = await Rental.findOne({ id: param });
  if (byLocalId) return byLocalId;
  // The id can also be a number (Date.now())
  if (!Number.isNaN(Number(param))) {
    const byNumId = await Rental.findOne({ id: Number(param) });
    if (byNumId) return byNumId;
  }
  return null;
}

// Free catalog backup: before the products catalog is overwritten, keep a
// copy of the previous catalog in the same KV collection, so a bad save
// can be undone without a paid Atlas backup. Only the last 20 copies are
// kept; each catalog is well under 1 MB, so this stays inside the free tier.
const PRODUCTS_BACKUP_PREFIX = "products-backup-";
const PRODUCTS_BACKUP_KEEP = 20;
async function saveProductsBackup(existing) {
  if (!Array.isArray(existing) || !existing.length) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await KV.create({ key: PRODUCTS_BACKUP_PREFIX + stamp, data: existing, updatedAt: new Date() });
  const backups = await KV.find({ key: new RegExp("^" + PRODUCTS_BACKUP_PREFIX) })
    .sort({ updatedAt: -1 })
    .select("key");
  const extra = backups.slice(PRODUCTS_BACKUP_KEEP).map(b => b.key);
  if (extra.length) await KV.deleteMany({ key: { $in: extra } });
}

// ---------- Routes ----------
app.get("/api/health", (req, res) => res.json({ ok: true, version: "1.0.2" }));

app.get("/api/products", async (req, res) => {
  try {
    const doc = await KV.findOne({ key: "products" });
    res.json(doc ? doc.data : []);
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

app.put("/api/products", needAdmin, async (req, res) => {
  try {
    if (!Array.isArray(req.body)) {
      return res.status(400).json({ error: "products must be an array" });
    }
    // Photo-wipe guard: an old/cached frontend once saved a slim catalog
    // (uploaded photos stripped to fit localStorage) back over the real
    // one, and the photos were lost from the database too. Admin edits
    // one product at a time, so if 2+ products lose their photo in a
    // single save it is that slim-copy accident, not an intentional
    // removal - keep the photos already stored for those products.
    // Replacing a photo, or clearing a single product's photo, still works.
    let catalog = req.body;
    const existingDoc = await KV.findOne({ key: "products" });
    const existing = existingDoc && Array.isArray(existingDoc.data) ? existingDoc.data : [];
    // Count guard: a save that wipes the catalog or drops many products at
    // once is almost always an accident (empty/starter/stale copy), not an
    // intentional edit. Block it unless the admin explicitly confirms
    // (the admin panel then re-sends with the header x-allow-shrink: 1).
    if (req.headers["x-allow-shrink"] !== "1") {
      const emptySave = catalog.length === 0 && existing.length > 0;
      const bigDrop = existing.length >= 5 && catalog.length < Math.ceil(existing.length * 0.8);
      if (emptySave || bigDrop) {
        console.warn(`Products save blocked: ${existing.length} -> ${catalog.length} products.`);
        return res.status(409).json({
          error: "CATALOG_SHRINK_BLOCKED",
          existingCount: existing.length,
          incomingCount: catalog.length,
          message: "This save would remove many products, so it was blocked.",
        });
      }
    }
    if (existing.length && catalog.length) {
      const byId = new Map(existing.filter(p => p && p.id !== undefined).map(p => [String(p.id), p]));
      let lostPhotos = 0;
      for (const p of catalog) {
        const old = p && byId.get(String(p.id));
        if (!old) continue;
        if (old.image && !p.image) lostPhotos++;
        else if (Array.isArray(old.images) && old.images.length && !(Array.isArray(p.images) && p.images.length)) lostPhotos++;
      }
      if (lostPhotos >= 2) {
        catalog = catalog.map(p => {
          const old = p && byId.get(String(p.id));
          if (!old) return p;
          const restored = { ...p };
          if (old.image && !restored.image) restored.image = old.image;
          if (Array.isArray(old.images) && old.images.length && !(Array.isArray(restored.images) && restored.images.length)) {
            restored.images = old.images;
          }
          return restored;
        });
        console.warn(`Products save: ${lostPhotos} product photos were empty in the incoming catalog, kept the stored photos instead.`);
      }
    }
    if (existing.length && JSON.stringify(existing) !== JSON.stringify(catalog)) {
      await saveProductsBackup(existing);
    }
    await KV.findOneAndUpdate(
      { key: "products" },
      { key: "products", data: catalog, updatedAt: new Date() },
      { upsert: true }
    );
    res.json({ ok: true, count: catalog.length });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// List catalog backups (admin only): key, time and product count.
app.get("/api/products/backups", needAdmin, async (req, res) => {
  try {
    const backups = await KV.find({ key: new RegExp("^" + PRODUCTS_BACKUP_PREFIX) })
      .sort({ updatedAt: -1 });
    res.json(backups.map(b => ({
      key: b.key,
      updatedAt: b.updatedAt,
      count: Array.isArray(b.data) ? b.data.length : 0,
    })));
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Download one catalog backup (admin only).
app.get("/api/products/backups/:key", needAdmin, async (req, res) => {
  try {
    if (!String(req.params.key).startsWith(PRODUCTS_BACKUP_PREFIX)) {
      return res.status(400).json({ error: "not a backup key" });
    }
    const doc = await KV.findOne({ key: req.params.key });
    if (!doc) return res.status(404).json({ error: "backup not found" });
    res.json(doc.data);
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Restore the live catalog from one backup (admin only). The catalog that is
// live right now is backed up first, so a restore can itself be undone.
app.post("/api/products/restore", needAdmin, async (req, res) => {
  try {
    const key = String((req.body && req.body.key) || "");
    if (!key.startsWith(PRODUCTS_BACKUP_PREFIX)) {
      return res.status(400).json({ error: "not a backup key" });
    }
    const doc = await KV.findOne({ key });
    if (!doc || !Array.isArray(doc.data) || !doc.data.length) {
      return res.status(404).json({ error: "backup not found or empty" });
    }
    const currentDoc = await KV.findOne({ key: "products" });
    const current = currentDoc && Array.isArray(currentDoc.data) ? currentDoc.data : [];
    if (current.length) await saveProductsBackup(current);
    await KV.findOneAndUpdate(
      { key: "products" },
      { key: "products", data: doc.data, updatedAt: new Date() },
      { upsert: true }
    );
    res.json({ ok: true, count: doc.data.length, products: doc.data });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

app.get("/api/offer", async (req, res) => {
  try {
    const doc = await KV.findOne({ key: "offer" });
    res.json(doc ? doc.data : null);
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// One-step undo for small settings: before offer / return-policy is
// overwritten, the previous value is kept under "<key>-previous".
async function keepPreviousKv(key) {
  const old = await KV.findOne({ key });
  if (old && old.data && typeof old.data === "object") {
    await KV.findOneAndUpdate(
      { key: key + "-previous" },
      { key: key + "-previous", data: old.data, updatedAt: new Date() },
      { upsert: true }
    );
  }
}
function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

app.put("/api/offer", needAdmin, async (req, res) => {
  try {
    if (!isPlainObject(req.body) || Object.keys(req.body).length === 0) {
      return res.status(400).json({ error: "offer must be a non-empty object" });
    }
    await keepPreviousKv("offer");
    await KV.findOneAndUpdate(
      { key: "offer" },
      { key: "offer", data: req.body || {}, updatedAt: new Date() },
      { upsert: true }
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// ---------- Return policy notice (home page card, admin-editable) ----------
app.get("/api/return-policy", async (req, res) => {
  try {
    const doc = await KV.findOne({ key: "return-policy" });
    res.json(doc ? doc.data : null);
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

app.put("/api/return-policy", needAdmin, async (req, res) => {
  try {
    if (!isPlainObject(req.body)) {
      return res.status(400).json({ error: "return policy must be an object" });
    }
    await keepPreviousKv("return-policy");
    await KV.findOneAndUpdate(
      { key: "return-policy" },
      { key: "return-policy", data: req.body || {}, updatedAt: new Date() },
      { upsert: true }
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// ---------- Auth / Users ----------
// Signup: create a new user, save the password hashed.
app.post("/api/auth/register", async (req, res) => {
  try {
    const name = (req.body.name || "").trim();
    const email = (req.body.email || "").trim().toLowerCase();
    const password = req.body.password || "";
    if (!name || !validEmail(email) || String(password).length < 6) {
      return res.status(400).json({ error: "name, valid email and 6+ character password required" });
    }
    const existing = await User.findOne({ email });
    if (existing) return res.status(409).json({ error: "account already exists" });
    const user = await User.create({
      name,
      email,
      passwordHash: await hashPassword(password),
    });
    res.status(201).json(publicUser(user));
  } catch (e) {
    if (e && e.code === 11000) return res.status(409).json({ error: "account already exists" });
    res.status(500).json({ error: "db error" });
  }
});

// Login: check the password against the hash, never send the password back.
app.post("/api/auth/login", async (req, res) => {
  try {
    const email = (req.body.email || "").trim().toLowerCase();
    const password = req.body.password || "";
    const user = await User.findOne({ email });
    if (!user) return res.status(401).json({ error: "invalid email or password" });
    const ok = await bcrypt.compare(String(password), user.passwordHash);
    if (!ok) return res.status(401).json({ error: "invalid email or password" });
    res.json(publicUser(user));
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Forgot password: the frontend only calls this after verifying the OTP.
// This route does not check the OTP itself, so only call it from that flow.
app.post("/api/auth/reset-password", async (req, res) => {
  try {
    const email = (req.body.email || "").trim().toLowerCase();
    const newPassword = req.body.newPassword || "";
    if (!validEmail(email) || String(newPassword).length < 6) {
      return res.status(400).json({ error: "valid email and 6+ character password required" });
    }
    const user = await User.findOne({ email });
    if (!user) return res.status(404).json({ error: "account not found" });
    user.passwordHash = await hashPassword(newPassword);
    await user.save();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Admin: all registered users (never send passwordHash).
app.get("/api/users", needAdmin, async (req, res) => {
  try {
    const users = await User.find({}).sort({ createdAt: 1 });
    res.json(users.map(publicUser));
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Admin: delete a user — by _id, email, or the old local id.
app.delete("/api/users/:id", needAdmin, async (req, res) => {
  try {
    const param = decodeURIComponent(req.params.id);
    let deleted = null;
    if (mongoose.Types.ObjectId.isValid(param)) {
      deleted = await User.findByIdAndDelete(param);
    }
    if (!deleted && validEmail(param)) {
      deleted = await User.findOneAndDelete({ email: param.toLowerCase() });
    }
    if (!deleted) return res.status(404).json({ error: "user not found" });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Admin one-time migration: bring the old users from the laptop's localStorage into the backend.
// An existing user's password is never overwritten, only the KYC fields are updated.
// A new user's password is saved hashed.
app.post("/api/users/migrate", needAdmin, async (req, res) => {
  try {
    const list = Array.isArray(req.body) ? req.body : [];
    let created = 0;
    let updated = 0;
    for (const item of list) {
      if (!item || !validEmail(item.email)) continue;
      const email = item.email.trim().toLowerCase();
      const existing = await User.findOne({ email });
      const kyc = {
        customerAadhaar: item.customerAadhaar || "",
        customerPan: item.customerPan || "",
        customerAadhaarFile: item.customerAadhaarFile || "",
        customerAadhaarFileName: item.customerAadhaarFileName || "",
        customerPanFile: item.customerPanFile || "",
        customerPanFileName: item.customerPanFileName || "",
      };
      const hasKyc = Object.values(kyc).some(Boolean);
      if (existing) {
        if (hasKyc) {
          await User.updateOne({ email }, { $set: kyc });
          updated++;
        }
        continue;
      }
      if (!item.password && !item.passwordHash) continue;
      const passwordHash = isBcryptHash(item.passwordHash)
        ? item.passwordHash
        : isBcryptHash(item.password)
          ? item.password
          : await hashPassword(item.password);
      await User.create({ name: item.name || "", email, passwordHash, ...kyc });
      created++;
    }
    res.json({ ok: true, created, updated });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// ---------- Rentals / Orders ----------
// Admin: all rentals. With ?email=... only that customer's rentals.
// The customer's "My Rentals" page also calls this route with an email.
app.get("/api/rentals", needAdmin, async (req, res) => {
  try {
    const email = (req.query.email || "").trim().toLowerCase();
    const query = email ? { customerEmail: email } : {};
    const rentals = await Rental.find(query).sort({ createdAt: -1 });
    res.json(rentals);
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// ---------- Price verification (MongoDB = single source of truth) ----------
// The server calculates every price itself from the saved products + offer.
// Whatever price the browser sends is only compared, never trusted.
const OFFER_ALIASES = {
  "gurugram (haryana)": "Gurugram",
  "faridabad (haryana)": "Faridabad",
  "ghaziabad (uttar pradesh)": "Ghaziabad",
  "noida (uttar pradesh)": "Noida",
};
function normLoc(name) {
  const clean = String(name || "").trim();
  return OFFER_ALIASES[clean.toLowerCase()] || clean;
}
function gstRateFor(location) {
  return ["gurugram", "faridabad"].includes(normLoc(location).toLowerCase()) ? 0 : 18;
}
// Delivery city -> PIN code prefixes. GST follows the delivery city + PIN
// entered at checkout, so browsing with a no-GST location cannot skip GST.
const CITY_PIN_PREFIXES = { Delhi: ["110"], Gurugram: ["122"], Faridabad: ["121"], Noida: ["2013"], Ghaziabad: ["2010", "2012"] };
function pinMatchesCity(city, pin) {
  const prefixes = CITY_PIN_PREFIXES[normLoc(city)];
  if (!prefixes) return false;
  const clean = String(pin || "").replace(/\D/g, "");
  return /^\d{6}$/.test(clean) && prefixes.some((x) => clean.startsWith(x));
}
function offerLive(offer) {
  if (!offer || !offer.enabled) return false;
  if (offer.end && new Date(offer.end).getTime() <= Date.now()) return false;
  if (offer.start && new Date(offer.start).getTime() > Date.now()) return false;
  return true;
}
function discountFor(product, offer, location) {
  if (!offerLive(offer)) return 0;
  const loc = normLoc(location).toLowerCase();
  const map = offer.locationOffers || {};
  const key = Object.keys(map).find((k) => normLoc(k).toLowerCase() === loc);
  const byLoc = key ? Number(map[key]) || 0 : 0;
  if (byLoc > 0) return Math.min(100, byLoc);
  return offer.category === "All Equipment" || offer.category === product.category
    ? Math.min(100, Number(offer.discount) || 0)
    : 0;
}
function basePriceFor(product, months) {
  const p1 = Number(product.price);
  if (!Number.isFinite(p1) || p1 <= 0) return NaN;
  if (months === 1) return p1;
  if (months === 3) return Number(product.price3Month) > 0 ? Number(product.price3Month) : p1 * 3;
  return Number(product.price6Month) > 0 ? Number(product.price6Month) : p1 * 6;
}
async function loadCatalog() {
  const [pd, od] = await Promise.all([KV.findOne({ key: "products" }), KV.findOne({ key: "offer" })]);
  const products = Array.isArray(pd && pd.data) ? pd.data : [];
  return { products, offer: (od && od.data) || {} };
}
// items: [{id, months, qty}] -> { ok, lines, rentTotal, couponDiscount, gstRate, gstAmount, totalAmount, message }
async function buildQuote(items, location, couponCode) {
  if (!Array.isArray(items) || !items.length) return { ok: false, message: "No items to price." };
  const { products, offer } = await loadCatalog();
  if (!products.length) return { ok: false, message: "Prices are not available right now. Please try again." };
  const lines = [];
  for (const it of items) {
    const product = products.find((p) => String(p.id) === String(it.id));
    if (!product) return { ok: false, message: "An item in your cart is no longer available. Please remove it and try again.", missing: String(it.id) };
    const months = Number(it.months);
    const qty = Number(it.qty);
    if (![1, 3, 6].includes(months)) return { ok: false, message: "Invalid rental duration." };
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) return { ok: false, message: "Invalid quantity." };
    const base = basePriceFor(product, months);
    if (!Number.isFinite(base)) return { ok: false, message: "Price is not set for " + (product.name || "this item") + "." };
    const pct = discountFor(product, offer, location);
    const unit = pct > 0 ? Math.round((base * (100 - pct)) / 100) : Math.round(base);
    lines.push({ id: String(product.id), name: product.name, category: product.category || "", months, qty, basePrice: Math.round(base), discountPct: pct, unitPrice: unit, lineTotal: unit * qty });
  }
  const rentTotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  let couponDiscount = 0;
  let couponApplied = "";
  const code = String(couponCode || "").trim().toUpperCase();
  let couponMessage = "";
  if (code) {
    const c = await Coupon.findOne({ code }).lean();
    const today = new Date().toISOString().slice(0, 10);
    if (!c || !c.active || (c.expiry && c.expiry < today)) couponMessage = "This coupon code is invalid or has expired.";
    else {
      const category = c.category || "All Equipment";
      const eligible = lines.filter((l) => category === "All Equipment" || l.category === category).reduce((s, l) => s + l.lineTotal, 0);
      if (eligible <= 0) couponMessage = "This coupon is only for " + category + " equipment.";
      else if (c.minOrder && eligible < c.minOrder) couponMessage = "This coupon needs a minimum order of Rs." + c.minOrder + ".";
      else {
        couponDiscount = c.type === "flat" ? Math.min(Number(c.value) || 0, eligible) : Math.round((eligible * (Number(c.value) || 0)) / 100);
        couponApplied = c.code;
      }
    }
  }
  const gstRate = gstRateFor(location);
  const taxable = Math.max(0, rentTotal - couponDiscount);
  const gstAmount = Math.round((taxable * gstRate) / 100);
  return { ok: true, lines, rentTotal, couponDiscount, couponCode: couponApplied, couponMessage, gstRate, gstAmount, totalAmount: taxable + gstAmount };
}
function itemsFromRentals(list) {
  return list.map((r) => ({ id: r.productId ?? r.id, months: r.rentalMonths ?? r.duration ?? r.months, qty: r.qty ?? 1 }));
}

// Public: price quote for the checkout page (also used to refresh old cart prices)
app.post("/api/quote", async (req, res) => {
  try {
    const b = req.body || {};
    if (b.pin && !pinMatchesCity(b.location, b.pin)) return res.status(400).json({ ok: false, message: "This PIN code does not match " + normLoc(b.location) + ". Please check your delivery city and PIN code." });
    const q = await buildQuote(b.items, b.location, b.couponCode);
    res.status(q.ok ? 200 : 400).json(q);
  } catch (e) {
    res.status(500).json({ ok: false, message: "server error" });
  }
});

// Checkout: save one rental or an array of rentals.
app.post("/api/rentals", async (req, res) => {
  try {
    const list = Array.isArray(req.body) ? req.body : [req.body];
    if (!list.length || list.some((r) => !r || typeof r !== "object")) {
      return res.status(400).json({ error: "rental object required" });
    }
    // ---- Verify prices on the server. The browser's prices are never trusted. ----
    const location = list[0].customerCity || list[0].deliveryLocation || "";
    if (!pinMatchesCity(location, list[0].customerPin)) return res.status(400).json({ error: "PIN_MISMATCH", message: "This PIN code does not match " + normLoc(location) + ". Please check your delivery city and PIN code." });
    const quote = await buildQuote(itemsFromRentals(list), location, list[0].couponCode);
    if (!quote.ok) return res.status(400).json({ error: "INVALID_ORDER", message: quote.message });
    const sentRent = list.reduce((t, r) => t + (Number(r.rentalPrice) || 0) * (Number(r.qty) || 1), 0);
    const sentTotal = Number(list[0].totalAmount);
    const lineWrong = list.some((r, i) => Math.abs((Number(r.rentalPrice) || 0) - quote.lines[i].unitPrice) > 1);
    if (lineWrong || Math.abs(sentRent - quote.rentTotal) > 1 || (Number.isFinite(sentTotal) && sentTotal > 0 && Math.abs(sentTotal - quote.totalAmount) > 1)) {
      console.warn("PRICE_MISMATCH rejected: sent", sentRent, sentTotal, "verified", quote.rentTotal, quote.totalAmount);
      return res.status(409).json({ error: "PRICE_MISMATCH", message: "Prices have changed. Please review your order and confirm again.", quote });
    }
    list.forEach((r, i) => {
      const l = quote.lines[i];
      r.productId = l.id;
      r.rentalPrice = l.unitPrice;
      r.rentalBasePrice = l.basePrice;
      r.rentalMonths = l.months;
      r.duration = l.months;
      r.qty = l.qty;
      r.rentTotal = quote.rentTotal;
      r.couponCode = quote.couponCode;
      r.couponDiscount = quote.couponDiscount;
      r.gstRate = quote.gstRate;
      r.gstAmount = quote.gstAmount;
      r.totalAmount = quote.totalAmount;
      r.deliveryLocation = location;
      r.priceVerified = true;
    });
    // Give every checkout a single sequential 5-digit order number (10001, 10002, ...).
    // Even if one checkout has 2 equipments, both get that same one number.
    let batchOrderNo = null;
    try { batchOrderNo = await nextOrderNo(); } catch (e) { console.error("order counter error:", e.message); }
    const cleaned = list.map((r) => {
      const { password, passwordHash, _id, __v, ...rest } = r;
      if (rest.customerEmail) rest.customerEmail = String(rest.customerEmail).trim().toLowerCase();
      if (batchOrderNo) rest.order = batchOrderNo;
      else if (!/^\d{5}$/.test(String(rest.order || ""))) rest.order = String(10000 + Math.floor(Math.random() * 90000));
      return rest;
    });
    const created = await Rental.insertMany(cleaned);
    res.status(201).json(created);
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Admin one-time migration: bring the laptop's old rentals into the backend.
// A rental already in the backend (same local id, or same order + product) is not created again.
app.post("/api/rentals/migrate", needAdmin, async (req, res) => {
  try {
    const list = Array.isArray(req.body) ? req.body : [];
    let created = 0;
    let skipped = 0;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const { _id, __v, password, passwordHash, ...rest } = item;
      if (rest.customerEmail) rest.customerEmail = String(rest.customerEmail).trim().toLowerCase();
      let exists = null;
      if (rest.id !== undefined && rest.id !== null) {
        exists = await Rental.findOne({ id: rest.id });
      }
      if (!exists && rest.order && rest.name) {
        exists = await Rental.findOne({ order: rest.order, name: rest.name });
      }
      if (exists) {
        skipped++;
        continue;
      }
      await Rental.create(rest);
      created++;
    }
    res.json({ ok: true, created, skipped });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Cancel / status update: only the status fields are updated, not the customer data.
// So a customer can cancel their rental without the admin key.
app.put("/api/rentals/:id", async (req, res) => {
  try {
    const param = decodeURIComponent(req.params.id);
    const rental = await findRentalByParam(param);
    if (!rental) return res.status(404).json({ error: "rental not found" });
    const allowed = {};
    if (req.body.status) allowed.status = req.body.status;
    if (req.body.cancelledAt) allowed.cancelledAt = req.body.cancelledAt;
    if (req.body.cancelledBy) allowed.cancelledBy = req.body.cancelledBy;
    Object.assign(rental, allowed);
    await rental.save();
    res.json(rental);
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Admin: delete a rental.
app.delete("/api/rentals/:id", needAdmin, async (req, res) => {
  try {
    const param = decodeURIComponent(req.params.id);
    const rental = await findRentalByParam(param);
    if (!rental) return res.status(404).json({ error: "rental not found" });
    await rental.deleteOne();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});
// Cart: a logged-in user's cart shows on every device.
app.get("/api/cart", async (req, res) => {
  try {
    const email = (req.query.email || "").trim().toLowerCase();
    if (!email) return res.json([]);
    const doc = await Cart.findOne({ email });
    res.json(doc ? doc.items : []);
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

app.post("/api/cart", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!email) return res.status(400).json({ error: "email required" });
    await Cart.findOneAndUpdate({ email }, { items }, { upsert: true, new: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});


// Reviews: a customer can leave a review + star rating on the website.
// A new review stays "pending" first — it only shows on the website after the admin approves it.
app.post("/api/reviews", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim().slice(0, 60);
    const text = String(req.body.text || "").trim().slice(0, 600);
    const product = String(req.body.product || "").trim().slice(0, 80);
    const rating = Math.max(1, Math.min(5, Number(req.body.rating) || 5));
    if (!name || !text) return res.status(400).json({ error: "name and review required" });
    const doc = await Review.create({ name, product, rating, text, status: "pending" });
    res.json({ ok: true, id: doc._id });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Only approved reviews show on the website.
app.get("/api/reviews", async (req, res) => {
  try {
    const docs = await Review.find({ status: "approved" }).sort({ createdAt: -1 }).limit(24);
    res.json(docs);
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Admin: all reviews (pending + approved).
app.get("/api/reviews/all", needAdmin, async (req, res) => {
  try {
    const docs = await Review.find({}).sort({ createdAt: -1 }).limit(100);
    res.json(docs);
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Admin: approve a review / move it back to pending.
app.post("/api/reviews/:id/status", needAdmin, async (req, res) => {
  try {
    const status = req.body.status === "approved" ? "approved" : "pending";
    const doc = await Review.findByIdAndUpdate(req.params.id, { status }, { new: true });
    if (!doc) return res.status(404).json({ error: "review not found" });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

// Admin: delete a review.
app.delete("/api/reviews/:id", needAdmin, async (req, res) => {
  try {
    const doc = await Review.findByIdAndDelete(req.params.id);
    if (!doc) return res.status(404).json({ error: "review not found" });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "db error" });
  }
});

/* ---------- COUPONS ---------- */
const Coupon = mongoose.model("Coupon", new mongoose.Schema({
  code: { type: String, default: "" },
  type: { type: String, default: "percent" },
  value: { type: Number, default: 0 },
  expiry: { type: String, default: "" },
  minOrder: { type: Number, default: 0 },
  category: { type: String, default: "All Equipment" },
  active: { type: Boolean, default: true },
  usedCount: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
}));

// Public: active coupons for the home page cards and checkout
app.get("/api/coupons", async (req, res) => {
  try {
    const all = await Coupon.find({ active: true }).sort({ createdAt: -1 }).lean();
    const today = new Date().toISOString().slice(0, 10);
    res.json(all.filter((c) => !c.expiry || c.expiry >= today));
  } catch (e) { res.status(500).json({ error: "server error" }); }
});

// Public: check a coupon code against a rent total
app.post("/api/coupons/validate", async (req, res) => {
  try {
    const code = String((req.body || {}).code || "").trim().toUpperCase();
    const total = Number((req.body || {}).total) || 0;
    const items = Array.isArray((req.body || {}).items) ? (req.body || {}).items : [];
    const c = await Coupon.findOne({ code }).lean();
    if (!c || !c.active) return res.json({ valid: false, message: "This coupon code is invalid or has expired." });
    const today = new Date().toISOString().slice(0, 10);
    if (c.expiry && c.expiry < today) return res.json({ valid: false, message: "This coupon code is invalid or has expired." });
    const category = c.category || "All Equipment";
    const eligibleTotal = items.length ? items.filter(i => category === "All Equipment" || (i.category || "") === category).reduce((s, i) => s + (Number(i.price) || 0) * (Number(i.qty) || 1), 0) : total;
    if (eligibleTotal <= 0) return res.json({ valid: false, message: "This coupon is only for " + category + " equipment." });
    if (c.minOrder && eligibleTotal < c.minOrder) return res.json({ valid: false, message: "This coupon needs a minimum order of Rs." + c.minOrder + (category === "All Equipment" ? "." : " on " + category + " equipment.") });
    const discount = c.type === "flat" ? Math.min(Number(c.value) || 0, eligibleTotal) : Math.round(eligibleTotal * (Number(c.value) || 0) / 100);
    res.json({ valid: true, code: c.code, type: c.type, value: c.value, discount, category, eligibleTotal });
  } catch (e) { res.status(500).json({ error: "server error" }); }
});

// Public: count one use after a successful order
app.post("/api/coupons/redeem", async (req, res) => {
  try {
    const code = String((req.body || {}).code || "").trim().toUpperCase();
    if (code) await Coupon.updateOne({ code }, { $inc: { usedCount: 1 } });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "server error" }); }
});

// Admin: list all coupons
app.get("/api/coupons/all", needAdmin, async (req, res) => {
  try { res.json(await Coupon.find({}).sort({ createdAt: -1 }).lean()); }
  catch (e) { res.status(500).json({ error: "server error" }); }
});

// Admin: create or update a coupon
app.post("/api/coupons", needAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const code = String(b.code || "").trim().toUpperCase();
    if (!code) return res.status(400).json({ error: "code required" });
    const data = { code, type: b.type === "flat" ? "flat" : "percent", value: Number(b.value) || 0, expiry: b.expiry || "", minOrder: Number(b.minOrder) || 0, active: b.active !== false, category: String(b.category || "All Equipment") };
    if (b._id && !b.category) delete data.category;
    if (b._id) { await Coupon.updateOne({ _id: b._id }, { $set: data }); return res.json({ ok: true, updated: true }); }
    const exists = await Coupon.findOne({ code });
    if (exists) return res.status(400).json({ error: "code exists" });
    const c = await Coupon.create(data);
    res.json({ ok: true, id: c._id });
  } catch (e) { res.status(500).json({ error: "server error" }); }
});

// Admin: delete a coupon
app.delete("/api/coupons/:id", needAdmin, async (req, res) => {
  try { await Coupon.deleteOne({ _id: req.params.id }); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: "server error" }); }
});

/* ---------- CUSTOMER QUESTIONS (FAQ page) ---------- */
const Question = mongoose.model("Question", new mongoose.Schema({
  name: { type: String, default: "" },
  contact: { type: String, default: "" },
  email: { type: String, default: "" },
  orderNo: { type: String, default: "" },
  question: { type: String, default: "" },
  answer: { type: String, default: "" },
  published: { type: Boolean, default: false },
  answeredAt: { type: Date },
  createdAt: { type: Date, default: Date.now },
}));

// Public: a customer sends a question from the FAQ page
app.post("/api/questions", async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || "").trim().slice(0, 60);
    const contact = String(b.contact || "").trim().slice(0, 80);
    const question = String(b.question || "").trim().slice(0, 800);
    const orderNo = String(b.orderNo || "").trim().slice(0, 20);
    const email = String(b.email || "").trim().toLowerCase().slice(0, 80);
    if (!name || !contact || question.length < 5) return res.status(400).json({ error: "name, contact and question required" });
    const doc = await Question.create({ name, contact, email, orderNo, question });
    res.json({ ok: true, id: doc._id });
  } catch (e) { res.status(500).json({ error: "db error" }); }
});

// Public: only answered + published questions (no names or contact details)
app.get("/api/questions/public", async (req, res) => {
  try {
    const docs = await Question.find({ published: true, answer: { $ne: "" } })
      .sort({ answeredAt: -1 }).limit(50).select("question answer createdAt").lean();
    res.json(docs);
  } catch (e) { res.json([]); }
});

// Admin: all questions
app.get("/api/questions/all", needAdmin, async (req, res) => {
  try { res.json(await Question.find({}).sort({ createdAt: -1 }).limit(500).lean()); }
  catch (e) { res.status(500).json({ error: "db error" }); }
});

// Admin: save an answer (published = show on the FAQ page)
app.post("/api/questions/:id/answer", needAdmin, async (req, res) => {
  try {
    const answer = String((req.body || {}).answer || "").trim().slice(0, 2000);
    const doc = await Question.findByIdAndUpdate(
      req.params.id,
      { answer, published: !!(req.body || {}).published, answeredAt: new Date() },
      { new: true }
    );
    if (!doc) return res.status(404).json({ error: "question not found" });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "db error" }); }
});

// Admin: delete a question
app.delete("/api/questions/:id", needAdmin, async (req, res) => {
  try { await Question.findByIdAndDelete(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: "db error" }); }
});

app.listen(PORT, () => console.log("InHouseGym backend running on port " + PORT));