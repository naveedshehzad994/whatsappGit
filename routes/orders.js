const express = require("express");
const mongoose = require("mongoose");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const Customer = require("../models/Customer");
const Order = require("../models/Order");

const router = express.Router();

const uploadsDir = path.join(__dirname, "..", "uploads");
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || ".jpg";
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
    cb(null, unique);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true);
    else cb(new Error("Only image files are allowed for slips"));
  },
});
const uploadSlips = upload.fields([
  { name: "slip", maxCount: 1 },
  { name: "courier_slip", maxCount: 1 },
]);

function serializeOrder(doc, extra = {}) {
  return {
    id: String(doc._id),
    customer_id: String(doc.customer),
    items: doc.items,
    total: doc.total,
    status: doc.status,
    payment_status: doc.payment_status,
    slip_image: doc.slip_image,
    courier_slip_image: doc.courier_slip_image,
    notes: doc.notes,
    created_at: doc.created_at,
    ...extra,
  };
}

// GET /api/orders  (all orders, with customer info, optional filters)
router.get("/", async (req, res) => {
  try {
    const { status, payment_status } = req.query;
    const match = {};
    if (status) match.status = status;
    if (payment_status) match.payment_status = payment_status;

    const rows = await Order.aggregate([
      { $match: match },
      {
        $lookup: {
          from: "customers",
          localField: "customer",
          foreignField: "_id",
          as: "customerDoc",
        },
      },
      { $unwind: "$customerDoc" },
      { $sort: { created_at: -1 } },
    ]);

    res.json(
      rows.map((r) => ({
        id: String(r._id),
        customer_id: String(r.customer),
        customer_name: r.customerDoc.name,
        customer_phone: r.customerDoc.phone,
        items: r.items,
        total: r.total,
        status: r.status,
        payment_status: r.payment_status,
        slip_image: r.slip_image,
        courier_slip_image: r.courier_slip_image,
        notes: r.notes,
        created_at: r.created_at,
      }))
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/orders/bulk  { ids: [...], status?, payment_status? }
router.patch("/bulk", async (req, res) => {
  try {
    const { ids, status, payment_status } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: "ids must be a non-empty array" });
    }
    const validIds = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (!validIds.length) return res.status(400).json({ error: "No valid order ids provided" });

    const update = {};
    if (status !== undefined) update.status = status;
    if (payment_status !== undefined) update.payment_status = payment_status;
    if (!Object.keys(update).length) {
      return res.status(400).json({ error: "Provide status and/or payment_status to update" });
    }

    const result = await Order.updateMany({ _id: { $in: validIds } }, { $set: update });
    res.json({ matched: result.matchedCount, modified: result.modifiedCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/orders  (multipart: slip + courier_slip images + fields)
router.post("/", uploadSlips, async (req, res) => {
  try {
    const { customer_id, items, total, status, payment_status, notes } = req.body;
    if (!customer_id || !items) {
      return res.status(400).json({ error: "customer_id and items are required" });
    }
    if (!mongoose.Types.ObjectId.isValid(customer_id)) {
      return res.status(400).json({ error: "Invalid customer_id" });
    }
    const customer = await Customer.findById(customer_id);
    if (!customer) return res.status(404).json({ error: "Customer not found" });

    const slipFile = req.files?.slip?.[0];
    const courierFile = req.files?.courier_slip?.[0];

    const order = await Order.create({
      customer: customer_id,
      items,
      total: parseFloat(total) || 0,
      status: status || "pending",
      payment_status: payment_status || "unpaid",
      slip_image: slipFile ? `/uploads/${slipFile.filename}` : null,
      courier_slip_image: courierFile ? `/uploads/${courierFile.filename}` : null,
      notes: notes || null,
    });

    res.status(201).json(serializeOrder(order));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/orders/:id  (update status / payment / items, optionally replace either slip)
router.put("/:id", uploadSlips, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: "Order not found" });
    }
    const existing = await Order.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: "Order not found" });

    const { items, total, status, payment_status, notes } = req.body;
    const slipFile = req.files?.slip?.[0];
    const courierFile = req.files?.courier_slip?.[0];

    if (items !== undefined) existing.items = items;
    if (total !== undefined) existing.total = parseFloat(total);
    if (status !== undefined) existing.status = status;
    if (payment_status !== undefined) existing.payment_status = payment_status;
    if (notes !== undefined) existing.notes = notes;
    if (slipFile) existing.slip_image = `/uploads/${slipFile.filename}`;
    if (courierFile) existing.courier_slip_image = `/uploads/${courierFile.filename}`;

    await existing.save();
    res.json(serializeOrder(existing));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/orders/:id
router.delete("/:id", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: "Order not found" });
    }
    const existing = await Order.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: "Order not found" });

    [existing.slip_image, existing.courier_slip_image].forEach((img) => {
      if (img) fs.unlink(path.join(uploadsDir, path.basename(img)), () => {});
    });
    await Order.findByIdAndDelete(req.params.id);

    res.status(204).end();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
