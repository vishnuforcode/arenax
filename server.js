const express = require("express");
const crypto = require("crypto");
const axios = require("axios");
const path = require("path");
const { v4: uuidv4 } = require("uuid");
require("dotenv").config();

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ─── PhonePe Config ───────────────────────────────────────────────
const PHONEPE_MERCHANT_ID = process.env.PHONEPE_MERCHANT_ID;
const PHONEPE_SALT_KEY     = process.env.PHONEPE_SALT_KEY;
const PHONEPE_SALT_INDEX   = process.env.PHONEPE_SALT_INDEX || "1";
const PHONEPE_BASE_URL     = process.env.PHONEPE_ENV === "prod"
  ? "https://api.phonepe.com/apis/hermes"
  : "https://api-preprod.phonepe.com/apis/pg-sandbox";

const APP_BASE_URL = process.env.APP_BASE_URL || "http://localhost:3000";

// ─── In-memory store (replace with DB in production) ──────────────
const orders = {};   // orderId -> { userId, amount, type, meta, status }

// ─── Helper: SHA256 checksum ──────────────────────────────────────
function makeChecksum(payload, endpoint) {
  const base64 = Buffer.from(JSON.stringify(payload)).toString("base64");
  const hash   = crypto
    .createHash("sha256")
    .update(base64 + endpoint + PHONEPE_SALT_KEY)
    .digest("hex");
  return { base64, checksum: `${hash}###${PHONEPE_SALT_INDEX}` };
}

// ─── INITIATE PAYMENT ─────────────────────────────────────────────
app.post("/api/payment/initiate", async (req, res) => {
  try {
    const { amount, userId, type, meta } = req.body;
    // amount must be in paise (₹1 = 100 paise)
    if (!amount || amount < 100) {
      return res.status(400).json({ success: false, message: "Minimum amount is ₹1 (100 paise)" });
    }

    const merchantTransactionId = "TXN_" + uuidv4().replace(/-/g, "").toUpperCase().slice(0, 20);

    const payload = {
      merchantId: PHONEPE_MERCHANT_ID,
      merchantTransactionId,
      merchantUserId: userId || "USER_001",
      amount,                          // in paise
      redirectUrl: `${APP_BASE_URL}/api/payment/callback/${merchantTransactionId}`,
      redirectMode: "REDIRECT",
      callbackUrl: `${APP_BASE_URL}/api/payment/webhook`,
      paymentInstrument: { type: "PAY_PAGE" }
    };

    const { base64, checksum } = makeChecksum(payload, "/pg/v1/pay");

    const response = await axios.post(
      `${PHONEPE_BASE_URL}/pg/v1/pay`,
      { request: base64 },
      {
        headers: {
          "Content-Type": "application/json",
          "X-VERIFY": checksum,
        }
      }
    );

    if (response.data.success) {
      // Save order
      orders[merchantTransactionId] = {
        userId,
        amount,
        type,       // "wallet_topup" | "tournament_entry"
        meta,       // { tournamentId, tournamentName, ... }
        status: "pending",
        createdAt: new Date()
      };

      const payUrl = response.data.data.instrumentResponse.redirectInfo.url;
      res.json({ success: true, payUrl, merchantTransactionId });
    } else {
      res.status(400).json({ success: false, message: response.data.message });
    }
  } catch (err) {
    console.error("Initiate error:", err?.response?.data || err.message);
    res.status(500).json({ success: false, message: "Payment initiation failed" });
  }
});

// ─── CALLBACK (redirect after payment) ───────────────────────────
app.get("/api/payment/callback/:txnId", async (req, res) => {
  const { txnId } = req.params;
  try {
    const statusResult = await checkStatus(txnId);
    const order = orders[txnId];

    if (statusResult.success && order) {
      order.status = "success";
      // Redirect to frontend with success
      res.redirect(`/?payment=success&txnId=${txnId}&amount=${order.amount}&type=${order.type || ""}&meta=${encodeURIComponent(JSON.stringify(order.meta || {}))}`);
    } else {
      if (order) order.status = "failed";
      res.redirect(`/?payment=failed&txnId=${txnId}`);
    }
  } catch (err) {
    console.error("Callback error:", err.message);
    res.redirect(`/?payment=error`);
  }
});

// ─── WEBHOOK (server-to-server notification) ──────────────────────
app.post("/api/payment/webhook", (req, res) => {
  const { response: encodedResponse } = req.body;
  try {
    const decoded = JSON.parse(Buffer.from(encodedResponse, "base64").toString("utf8"));
    const txnId   = decoded.data?.merchantTransactionId;
    if (txnId && orders[txnId]) {
      orders[txnId].status = decoded.code === "PAYMENT_SUCCESS" ? "success" : "failed";
      console.log(`Webhook: ${txnId} → ${orders[txnId].status}`);
    }
    res.json({ success: true });
  } catch (err) {
    console.error("Webhook error:", err.message);
    res.status(400).json({ success: false });
  }
});

// ─── CHECK STATUS ─────────────────────────────────────────────────
async function checkStatus(txnId) {
  const endpoint = `/pg/v1/status/${PHONEPE_MERCHANT_ID}/${txnId}`;
  const hash     = crypto
    .createHash("sha256")
    .update(endpoint + PHONEPE_SALT_KEY)
    .digest("hex");
  const checksum = `${hash}###${PHONEPE_SALT_INDEX}`;

  const response = await axios.get(`${PHONEPE_BASE_URL}${endpoint}`, {
    headers: {
      "Content-Type": "application/json",
      "X-VERIFY": checksum,
      "X-MERCHANT-ID": PHONEPE_MERCHANT_ID
    }
  });
  return response.data;
}

app.get("/api/payment/status/:txnId", async (req, res) => {
  try {
    const result = await checkStatus(req.params.txnId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── GET ALL ORDERS (admin) ───────────────────────────────────────
app.get("/api/orders", (req, res) => res.json(orders));

// ─── START ────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n🎮 ArenaX server running at http://localhost:${PORT}`);
  console.log(`📡 PhonePe env: ${process.env.PHONEPE_ENV === "prod" ? "PRODUCTION" : "SANDBOX"}\n`);
});
