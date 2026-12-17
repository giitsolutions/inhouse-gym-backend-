// ---------------------------------------------------------------
// InHouseGym backend: Customer Questions (FAQ page)
// 1) Save this file as  routes/questions.js  in your backend project.
// 2) In your main server file (server.js / index.js) add:
//        app.use("/api/questions", require("./routes/questions"));
// 3) Admin key: this reads the same "x-admin-key" header your reviews
//    routes use. Set ADMIN_KEY in Render > Environment (same value as in
//    the website), OR copy the admin check from your reviews route.
// ---------------------------------------------------------------
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();

const Question = mongoose.models.Question || mongoose.model("Question", new mongoose.Schema({
  name: String,
  contact: String,
  orderNo: { type: String, default: "" },
  question: String,
  answer: { type: String, default: "" },
  published: { type: Boolean, default: false },
  answeredAt: Date
}, { timestamps: true }));

const isAdmin = (req, res, next) => {
  if (!process.env.ADMIN_KEY || req.headers["x-admin-key"] !== process.env.ADMIN_KEY)
    return res.status(401).json({ error: "unauthorized" });
  next();
};
const clean = (v, n) => String(v || "").trim().slice(0, n);

// Customer sends a question
router.post("/", async (req, res) => {
  try {
    const name = clean(req.body.name, 60), contact = clean(req.body.contact, 80), question = clean(req.body.question, 800);
    if (!name || !contact || question.length < 5) return res.status(400).json({ error: "missing fields" });
    const q = await Question.create({ name, contact, question, orderNo: clean(req.body.orderNo, 20) });
    res.json({ ok: true, id: q._id });
  } catch (e) { res.status(500).json({ error: "server error" }); }
});

// FAQ page: only answered + published questions (no names/contacts)
router.get("/public", async (req, res) => {
  try {
    const list = await Question.find({ published: true, answer: { $ne: "" } }).sort({ answeredAt: -1 }).limit(50).select("question answer createdAt");
    res.json(list);
  } catch (e) { res.json([]); }
});

// Admin
router.get("/all", isAdmin, async (req, res) => res.json(await Question.find().sort({ createdAt: -1 }).limit(500)));
router.post("/:id/answer", isAdmin, async (req, res) => {
  const q = await Question.findByIdAndUpdate(req.params.id,
    { answer: clean(req.body.answer, 2000), published: !!req.body.published, answeredAt: new Date() }, { new: true });
  res.json(q || {});
});
router.delete("/:id", isAdmin, async (req, res) => { await Question.findByIdAndDelete(req.params.id); res.json({ ok: true }); });

module.exports = router;