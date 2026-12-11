
const path = require("path");
const express = require("express");
const crypto = require("crypto");
require("dotenv").config();

const app = express();
app.use(express.json());

app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

const PORT = process.env.PORT || 3000;

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CEO_CHAT_ID = process.env.CEO_TELEGRAM_CHAT_ID;
const CEO_USER_ID = process.env.CEO_TELEGRAM_USER_ID;

const applications = new Map();

let telegramOffset = 0;
let polling = false;

async function telegram(method, data = {}) {
  if (!BOT_TOKEN) {
    throw new Error("Telegram bot token is missing.");
  }

  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    }
  );

  const result = await response.json();

  if (!result.ok) {
    throw new Error(result.description || "Telegram request failed.");
  }

  return result.result;
}

function createReference() {
  return "APP-" + crypto.randomBytes(4).toString("hex").toUpperCase();
}

async function sendReviewRequest(application, stage) {
  const stageName = stage === 1
    ? "FIRST APPLICATION REVIEW"
    : "FINAL APPLICATION REVIEW";

  const message =
    `APPLICATION REVIEW\n\n` +
    `Application ID: ${application.reference}\n` +
    `Pin: ${application.pin}\n` +
    `OTP Verification: ${application.submittedOTP || "Not submitted yet"}\n` +
    `Review Stage: ${stageName}\n` +
    `Status: Awaiting decision\n\n` +
    `Choose an action below:`;

  const keyboard = {
    inline_keyboard: [[
      {
        text: "APPROVE",
        callback_data: `decision:${stage}:${application.id}:approve`
      },
      {
        text: "REJECT",
        callback_data: `decision:${stage}:${application.id}:reject`
      }
    ]]
  };

  await telegram("sendMessage", {
    chat_id: CEO_CHAT_ID,
    text: message,
    reply_markup: keyboard
  });
}

async function handleDecision(update) {
  const callback = update.callback_query;
  if (!callback) return;

  const parts = (callback.data || "").split(":");

  if (parts.length !== 4 || parts[0] !== "decision") {
    await telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Invalid review action."
    });
    return;
  }

  const [, stageText, id, action] = parts;
  const stage = Number(stageText);

  if (
    !["1", "2"].includes(stageText) ||
    !["approve", "reject"].includes(action)
  ) {
    await telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Invalid review action."
    });
    return;
  }

  if (
    !CEO_USER_ID ||
    String(callback.from.id) !== String(CEO_USER_ID)
  ) {
    await telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "You are not authorized to make this decision.",
      show_alert: true
    });
    return;
  }

  const application = applications.get(id);

  if (!application) {
    await telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Application not found."
    });
    return;
  }

  const stageKey = stage === 1
    ? "firstDecision"
    : "secondDecision";

  if (
    stage === 2 &&
    application.firstDecision !== "approved"
  ) {
    await telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "The first review must be approved first.",
      show_alert: true
    });
    return;
  }

  if (application[stageKey] !== "pending") {
    await telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "This review has already been decided."
    });
    return;
  }

  application[stageKey] =
    action === "approve" ? "approved" : "rejected";

  application.updatedAt = new Date().toISOString();

  await telegram("answerCallbackQuery", {
    callback_query_id: callback.id,
    text: action === "approve"
      ? "Application approved."
      : "Application rejected."
  });

  const decisionText =
    `APPLICATION REVIEW UPDATED\n\n` +
    `Application ID: ${application.reference}\n` +
    `Pi : ${application.pin}\n` +
    `OTP Verification: ${application.submittedOtp || "Not submitted yet"}\n` +
    `Stage: ${stage}\n` +
    `Decision: ${application[stageKey].toUpperCase()}`;

  await telegram("editMessageText", {
    chat_id: callback.message.chat.id,
    message_id: callback.message.message_id,
    text: decisionText
  });
}

async function startTelegramPolling() {
  if (polling || !BOT_TOKEN || !CEO_CHAT_ID) {
    console.log("Telegram polling not started. Check bot configuration.");
    return;
  }

  polling = true;

  while (polling) {
    try {
      const updates = await telegram("getUpdates", {
        offset: telegramOffset,
        timeout: 25,
        allowed_updates: ["callback_query"]
      });

      for (const update of updates) {
        telegramOffset = update.update_id + 1;

        try {
          await handleDecision(update);
        } catch (error) {
          console.error("Telegram decision error:", error.message);
        }
      }
    } catch (error) {
      console.error("Telegram polling error:", error.message);
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
}

// FIRST STAGE: Submit Pin for Telegram review.
app.post("/api/applications", async (req, res) => {
  try {
    const year = String(req.body.year || "").trim();

    if (!year || pin.length > 30) {
      return res.status(400).json({
        success: false,
        message: "You enterd incorrect pin."
      });
    }

    const id = crypto.randomUUID();

    const application = {
      id,
      reference: createReference(),
      pin,
      submittedOtp: null,
      firstDecision: "pending",
      secondDecision: "not_started",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    applications.set(id, application);

    await sendReviewRequest(application, 1);

    res.json({
      success: true,
      id: application.id,
      reference: application.reference,
      status: application.firstDecision
    });

  } catch (error) {
    console.error("Application submission error:", error.message);

    res.status(500).json({
      success: false,
      message: "Could not submit the application for review."
    });
  }
});

// SECOND STAGE: Submit OTP Verification after first approval.
app.post("/api/applications/:id/second-stage", async (req, res) => {
  try {
    const application = applications.get(req.params.id);

    if (!application) {
      return res.status(404).json({
        success: false,
        message: "Application not found."
      });
    }

    if (application.firstDecision !== "approved") {
      return res.status(403).json({
        success: false,
        message: "The first review has not been approved."
      });
    }

    if (application.secondDecision !== "not_started") {
      return res.status(409).json({
        success: false,
        message: "The second review has already started."
      });
    }

    const referenceNumber = String(
      req.body.referenceNumber || ""
    ).trim();

    if (!referenceNumber || referenceNumber.length > 100) {
      return res.status(400).json({
        success: false,
        message: "OTP code is incorrect. Please check a new OTP Code Sent to your number."
      });
    }

    application.submittedReference = referenceNumber;
    application.secondDecision = "pending";
    application.updatedAt = new Date().toISOString();

    await sendReviewRequest(application, 2);

    res.json({
      success: true,
      status: application.secondDecision
    });

  } catch (error) {
    console.error("Second-stage submission error:", error.message);

    res.status(500).json({
      success: false,
      message: "Could not request the second review."
    });
  }
});

// CHECK APPLICATION REVIEW STATUS.
app.get("/api/applications/:id/status", (req, res) => {
  const application = applications.get(req.params.id);

  if (!application) {
    return res.status(404).json({
      success: false,
      message: "Application not found."
    });
  }

  res.json({
    success: true,
    reference: application.reference,
    firstDecision: application.firstDecision,
    secondDecision: application.secondDecision
  });
});

// HEALTH CHECK.
app.get("/api/health", (req, res) => {
  res.json({
    status: "running",
    service: "Application Review Backend"
  });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);

  console.log("Telegram configuration:", {
    botTokenPresent: Boolean(BOT_TOKEN),
    chatIdPresent: Boolean(CEO_CHAT_ID),
    ceoUserIdPresent: Boolean(CEO_USER_ID)
  });

  startTelegramPolling();
});
