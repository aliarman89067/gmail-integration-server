import { Schema, model } from "mongoose";

const userSchema = new Schema({
  userId: { type: String, required: true },
  gmailAddress: { type: String, required: true },
  accessToken: { type: String, required: true },
  refreshToken: { type: String, required: true },
  tokenExpiryDate: { type: Number, required: true },
  lastHistoryId: { type: String },
});

export const UserModel = model("User", userSchema);
