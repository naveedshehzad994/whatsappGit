const express = require("express");
const mongoose = require("mongoose");
const fs = require("fs");
const path = require("path");
const Customer = require("../models/Customer");
const Order = require("../models/Order");

const router = express.Router();
const uploadsDir = path.join(__dirname, "..", "uploads");

// Normalize phone numbers a bit: keep digits and leading +
function normalizePhone(raw) {
  if (!raw) return "";
  return raw.trim().replace(/[^\d+]/g, "");
}

// Parse a shared vCard (.vcf content) or plain "Name\nPhone" text
// into { name, phone }. Best-effort: handles the common formats
// WhatsApp / Android contact sharing produces.
function parseSharedContact(text) {
  if (!text) return { name: "", phone: "" };

  let name = "";
  let phone = "";

  if (/BEGIN:VCARD/i.test(text)) {
    const fnMatch = text.match(/FN(?:;[^:]*)?:(.*)/i);
    const nMatch = text.match(/^N(?:;[^:]*)?:(.*)$/im);
    const telMatch = text.match(/TEL(?:;[^:]*)?:([+\d().\-\s]+)/i);

    if (fnMatch) {
      name = fnMatch[1].trim();
    } else if (nMatch) {
      name = nMatch[1].split(";").filter(Boolean).reverse().join(" ").trim();
    }
    if (telMatch) {
      phone = normalizePhone(telMatch[1]);
    }
  } else {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const phoneLine = lines.find((l) => /\+?\d[\d\s().\-]{6,}/.test(l));
    if (phoneLine) {
      const match = phoneLine.match(/\+?\d[\d\s().\-]{6,}/);
      phone = normalizePhone(match[0]);
      const withoutPhone = phoneLine.replace(match[0], "").replace(/[:,-]/g, "").trim();
      name = withoutPhone || lines.find((l) => l !== phoneLine) || "";
    } else if (lines.length > 0) {
      name = lines[0];
    }
  }

  return { name: name.trim(), phone: phone.trim() };
}

function serializeCustomer(doc, extra = {}) {
  return {
    id: String(doc._id),
    name: doc.name,
    phone: doc.phone,
    notes: doc.notes,
    created_at: doc.created_at,
    ...extra,
  };
}

// POST /api/customers/parse-shared  { text }
router.post("/parse-shared", (req, res) => {
  const { text } = req.body;
  if (!text) return res.status(400).json({ error: "text is required" });
  res.json(parseSharedContact(text));
});

// GET /api/customers  (with search + order counts / outstanding balance)
router.get("/", async (req, res) => {
  try {
    const { q } = req.query;
    const match = q
      ? { $or: [{ name: new RegExp(q, "i") }, { phone: new RegExp(q, "i") }] }
      : {};

    const rows = await Customer.aggregate([
      { $match: match },
      {
        $lookup: {
          from: "orders",
          localField: "_id",
          foreignField: "customer",
          as: "orders",
        },
      },
      {
        $addFields: {
          order_count: { $size: "$orders" },
          outstanding: {
            $sum: {
              $map: {
                input: "$orders",
                as: "o",
                in: { $cond: [{ $ne: ["$$o.payment_status", "paid"] }, "$$o.total", 0] },
              },
            },
          },
        },
      },
      { $project: { orders: 0 } },
      { $sort: { created_at: -1 } },
    ]);

    res.json(
      rows.map((r) => ({
        id: String(r._id),
        name: r.name,
        phone: r.phone,
        notes: r.notes,
        created_at: r.created_at,
        order_count: r.order_count,
        outstanding: r.outstanding,
      }))
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/customers/:id  (with their orders)
router.get("/:id", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: "Customer not found" });
    }
    const customer = await Customer.findById(req.params.id);
    if (!customer) return res.status(404).json({ error: "Customer not found" });

    const orders = await Order.find({ customer: req.params.id }).sort({ created_at: -1 });

    res.json(
      serializeCustomer(customer, {
        orders: orders.map((o) => ({
          id: String(o._id),
          customer_id: String(o.customer),
          items: o.items,
          total: o.total,
          status: o.status,
          payment_status: o.payment_status,
          slip_image: o.slip_image,
          courier_slip_image: o.courier_slip_image,
          notes: o.notes,
          created_at: o.created_at,
        })),
      })
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/customers
router.post("/", async (req, res) => {
  try {
    const { name, phone, notes } = req.body;
    if (!name || !phone) {
      return res.status(400).json({ error: "name and phone are required" });
    }
    const cleanPhone = normalizePhone(phone);
    const customer = await Customer.create({ name: name.trim(), phone: cleanPhone, notes: notes || null });
    res.status(201).json(serializeCustomer(customer));
  } catch (err) {
    if (err.code === 11000) {
      const existing = await Customer.findOne({ phone: normalizePhone(req.body.phone) });
      return res.status(409).json({
        error: "A customer with this phone number already exists",
        customer: existing ? serializeCustomer(existing) : null,
      });
    }
    res.status(500).json({ error: "Could not create customer" });
  }
});

// PUT /api/customers/:id
router.put("/:id", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: "Customer not found" });
    }
    const existing = await Customer.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: "Customer not found" });

    const { name, phone, notes } = req.body;
    if (name !== undefined) existing.name = name;
    if (phone !== undefined) existing.phone = normalizePhone(phone);
    if (notes !== undefined) existing.notes = notes;
    await existing.save();

    res.json(serializeCustomer(existing));
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: "A customer with this phone number already exists" });
    }
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/customers/:id  (cascades to their orders + slip images)
router.delete("/:id", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: "Customer not found" });
    }
    const existing = await Customer.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: "Customer not found" });

    const orders = await Order.find({ customer: req.params.id });
    orders.forEach((o) => {
      [o.slip_image, o.courier_slip_image].forEach((img) => {
        if (img) fs.unlink(path.join(uploadsDir, path.basename(img)), () => {});
      });
    });
    await Order.deleteMany({ customer: req.params.id });
    await Customer.findByIdAndDelete(req.params.id);

    res.status(204).end();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
