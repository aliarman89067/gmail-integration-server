import express from "express";
import { google } from "googleapis";
import mongoose from "mongoose";
import cors from "cors";
import dotenv from "dotenv";
import { UserModel } from "./user.model.js";

const app = express();
dotenv.config();

const oAuth2Client = new google.auth.OAuth2({
  client_id: process.env.CLIENT_ID,
  client_secret: process.env.CLIENT_SECRET,
  redirectUri: process.env.REDIRECT_URI,
});

const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.readonly",
];

app.use(
  cors({
    origin: "*",
    credentials: true,
  })
);
app.use(express.json());

app.get("/generate-auth-uri", (req, res) => {
  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: GMAIL_SCOPES,
  });
  res.json({ authUrl });
});

app.post("/set-tokens", async (req, res) => {
  const { code } = req.body;
  if (!code) {
    return res.status(400).json({ error: "Authorization code is required" });
  }
  try {
    const { tokens } = await oAuth2Client.getToken(code);
    oAuth2Client.setCredentials(tokens);
    const gmail = google.gmail({ version: "v1", auth: oAuth2Client });
    const userProfile = await gmail.users.getProfile({ userId: "me" });
    await UserModel.create({
      userId: "123",
      gmailAddress: userProfile.data.emailAddress,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      tokenExpiryDate: tokens.expiry_date,
    });
    await gmail.users.watch({
      userId: "me",
      requestBody: {
        topicName: "projects/gmail-482915/topics/apple123",
        labelIds: ["INBOX"],
        labelFilterAction: "INCLUDE",
        labelFilterBehavior: "INCLUDE",
      },
    });
    res.json({ message: "Tokens set and user saved successfully" });
  } catch (error) {
    console.error("Error exchanging code for tokens:", error);
    res.status(500).json({ error: "Failed to exchange code for tokens" });
  }
});

app.get("/get-mails", async (req, res) => {
  try {
    const user = await UserModel.findOne({ userId: "123" });
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }
    const gmail = await getGmailClient(user.accessToken, user.refreshToken);
    console.log(await gmail.users.getProfile({ userId: "me" }));
    const list = await gmail.users.messages.list({
      userId: "me",
      maxResults: 10,
    });
    for (const msg of list.data.messages || []) {
      const message = await gmail.users.messages.get({
        userId: "me",
        id: msg.id,
      });
      console.log("Message data:", message.data);
    }
    res.json({ messages: list.data.messages });
  } catch (error) {
    console.error("Error fetching emails:", error);
    res.status(500).json({ error: "Failed to fetch emails" });
  }
});

export async function getGmailClient(access_token, refresh_token) {
  oAuth2Client.setCredentials({
    access_token: access_token,
    refresh_token: refresh_token,
  });

  return google.gmail({ version: "v1", auth: oAuth2Client });
}
app.post("/webhook", async (req, res) => {
  try {
    const message = req.body?.message;

    if (!message?.data) {
      console.log("⚠️ No message data");
      return res.status(200).send("OK");
    }

    // Decode base64 Pub/Sub message
    const decoded = JSON.parse(
      Buffer.from(message.data, "base64").toString("utf8")
    );
    const emailAddress = decoded.emailAddress;
    const user = await UserModel.findOne({
      gmailAddress: decoded.emailAddress,
    });
    if (!user) {
      console.log("⚠️ No user found for email:", decoded.emailAddress);
      return res.status(200).send("OK");
    }

    if (!user?.lastHistoryId) {
      user.lastHistoryId = decoded.historyId;
      await user.save();
      console.log("Set initial historyId");
      return res.status(200).send("OK");
    }

    const startHistoryId = BigInt(user.lastHistoryId) + 1n;
    const gmail = await getGmailClient(user.accessToken, user.refreshToken);
    const historyResponse = await gmail.users.history.list({
      userId: "me",
      startHistoryId: startHistoryId.toString(),
    });
    user.lastHistoryId = decoded.historyId;
    await user.save();

    const history = historyResponse.data.history || [];

    for (const historyRecord of history) {
      if (historyRecord.messagesAdded) {
        console.log(`📧 ${historyRecord.messagesAdded.length} new messages:`);

        for (const messageAdded of historyRecord.messagesAdded) {
          const messageId = messageAdded.message.id;
          const { senderEmail, subject, body, threadId } = await getMessageInfo(
            messageId
          );

          console.log("------- New Message -------");
          console.log("Message ID:", messageId);
          console.log("Thread ID:", threadId);
          console.log("Receiver Email:", emailAddress);
          console.log("Sender Email:", senderEmail);
          console.log("Subject:", subject);
          console.log(
            "Body:",
            body.substring(0, 300) + (body.length > 300 ? "..." : "")
          );
          console.log("---------------------------");
        }
      }
    }
    async function getMessageInfo(messageId) {
      const messageRes = await gmail.users.messages.get({
        userId: "me",
        id: messageId,
        format: "full",
      });

      const headers = messageRes.data.payload.headers;
      const subject =
        headers.find((header) => header.name === "Subject")?.value ||
        "No Subject";
      const from =
        headers.find((header) => header.name === "From")?.value ||
        "Unknown Sender";

      // Extract email body from payload
      function getEmailBody(payload) {
        let body = "";

        if (payload.body && payload.body.data) {
          body = Buffer.from(payload.body.data, "base64").toString("utf-8");
        } else if (payload.parts) {
          for (const part of payload.parts) {
            if (part.mimeType === "text/plain" && part.body && part.body.data) {
              body = Buffer.from(part.body.data, "base64").toString("utf-8");
              break;
            } else if (
              part.mimeType === "text/html" &&
              part.body &&
              part.body.data &&
              !body
            ) {
              body = Buffer.from(part.body.data, "base64").toString("utf-8");
            } else if (part.parts) {
              const nestedBody = getEmailBody(part);
              if (nestedBody) body = nestedBody;
            }
          }
        }
        return body.trim();
      }

      const body =
        getEmailBody(messageRes.data.payload) ||
        messageRes.data.snippet ||
        "No body content";

      // Extract sender email
      let senderEmail = from;
      const emailMatch = from.match(/<(.+?)>/);
      if (emailMatch) {
        senderEmail = emailMatch[1];
      } else if (from.includes("@")) {
        senderEmail = from;
      }

      return {
        senderEmail,
        subject,
        body,
        id: messageRes.data.id,
        threadId: messageRes.data.threadId,
        historyId: messageRes.data.historyId,
      };
    }

    res.status(200).send("OK");
  } catch (err) {
    console.error("❌ Webhook error:", err);
    res.status(200).send("OK");
  }
});
const getHistoryMessages = async () => {
  const historyId = "520651";
  const user = await UserModel.findOne({ userId: "123" });
  if (!user) {
    console.log("⚠️ No user found for userId:", "123");
    return;
  }
  const gmail = await getGmailClient(user.accessToken, user.refreshToken);

  const historyResponse = await gmail.users.history.list({
    userId: "me",
    startHistoryId: historyId,
  });

  const history = historyResponse.data.history || [];
  console.log(
    `📋 Found ${history.length} history records since historyId: ${historyId}`
  );

  // Process new messages from history
  for (const historyRecord of history) {
    if (historyRecord.messagesAdded) {
      console.log(`📧 ${historyRecord.messagesAdded.length} new messages:`);

      for (const messageAdded of historyRecord.messagesAdded) {
        const messageId = messageAdded.message.id;
        const { senderEmail, subject, body, threadId } = await getMessageInfo({
          id: messageId,
        });

        console.log("------- New Message -------");
        console.log("Message ID:", messageId);
        console.log("Thread ID:", threadId);
        console.log("Receiver Email:", emailAddress);
        console.log("Sender Email:", senderEmail);
        console.log("Subject:", subject);
        console.log(
          "Body:",
          body.substring(0, 300) + (body.length > 300 ? "..." : "")
        );
        console.log("---------------------------");
      }
    }
  }

  async function getMessageInfo(msg) {
    const messageRes = await gmail.users.messages.get({
      userId: "me",
      id: msg.id,
      format: "full",
    });

    const headers = messageRes.data.payload.headers;
    const subject =
      headers.find((header) => header.name === "Subject")?.value ||
      "No Subject";
    const from =
      headers.find((header) => header.name === "From")?.value ||
      "Unknown Sender";

    // Extract email body from payload
    function getEmailBody(payload) {
      let body = "";

      if (payload.body && payload.body.data) {
        body = Buffer.from(payload.body.data, "base64").toString("utf-8");
      } else if (payload.parts) {
        for (const part of payload.parts) {
          if (part.mimeType === "text/plain" && part.body && part.body.data) {
            body = Buffer.from(part.body.data, "base64").toString("utf-8");
            break;
          } else if (
            part.mimeType === "text/html" &&
            part.body &&
            part.body.data &&
            !body
          ) {
            body = Buffer.from(part.body.data, "base64").toString("utf-8");
          } else if (part.parts) {
            const nestedBody = getEmailBody(part);
            if (nestedBody) body = nestedBody;
          }
        }
      }
      return body.trim();
    }

    const body =
      getEmailBody(messageRes.data.payload) ||
      messageRes.data.snippet ||
      "No body content";

    // Extract sender email
    let senderEmail = from;
    const emailMatch = from.match(/<(.+?)>/);
    if (emailMatch) {
      senderEmail = emailMatch[1];
    } else if (from.includes("@")) {
      senderEmail = from;
    }

    return {
      senderEmail,
      subject,
      body,
      id: messageRes.data.id,
      threadId: messageRes.data.threadId,
      historyId: messageRes.data.historyId,
    };
  }
};

// async function getUnrepliedMessages(auth) {
//   const user = await UserModel.findOne({ userId: "123" });
//   const gmail = await getGmailClient(
//     user.accessToken,
//     user.refreshToken
//   );
//   const res = await gmail.users.messages.list({
//     userId: "me",
//     q: "in:inbox -in:chat -from:me is:unread",
//   });
//   return res.data.messages || [];
// }

mongoose.connect(process.env.DATABASE_URI).then(() => {
  app.listen(8080, () => {
    console.log("Server is running on http://localhost:8080");
  });
});
