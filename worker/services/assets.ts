import { API_PREFIX, type Asset } from "../../shared/api";
import { newId } from "../../shared/ids";
import { hashToken } from "../auth/session";
import { now } from "../http";
import { HttpError } from "../router";

export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const AUDIO_MAX_BYTES = 50 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "audio/mpeg": "mp3",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/webm": "weba",
  "audio/flac": "flac",
};

export const ASSET_CONTENT_TYPES = Object.keys(EXTENSIONS);

export interface AssetRow {
  id: string;
  r2_key: string;
  content_type: string;
  size: number;
}

/** A Content-Type header value without its parameters, lowercased. */
export function mediaType(header: string | null): string {
  return (header ?? "").split(";")[0].trim().toLowerCase();
}

/** The size cap for an accepted type; 415 for a type that is not on the list. */
export function maxBytesFor(contentType: string): number {
  if (!EXTENSIONS[contentType]) throw new HttpError(415, "Unsupported file type");
  return contentType.startsWith("audio/") ? AUDIO_MAX_BYTES : IMAGE_MAX_BYTES;
}

export async function getAssetOwned(db: D1Database, id: string, userId: string): Promise<AssetRow> {
  const row = await db
    .prepare("SELECT id, r2_key, content_type, size FROM assets WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<AssetRow>();
  if (!row) throw new HttpError(404, "Not found");
  return row;
}

export async function createAsset(env: Env, userId: string, contentType: string, bytes: Uint8Array): Promise<Asset> {
  if (bytes.byteLength > maxBytesFor(contentType)) throw new HttpError(413, "Payload too large");
  if (bytes.byteLength === 0) throw new HttpError(400, "Empty body");

  const id = newId();
  const key = `users/${userId}/${id}.${EXTENSIONS[contentType]}`;
  await env.BUCKET.put(key, bytes, { httpMetadata: { contentType } });
  await env.DB.prepare("INSERT INTO assets (id, user_id, r2_key, content_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, userId, key, contentType, bytes.byteLength, now())
    .run();
  return { id, contentType, size: bytes.byteLength, url: `${API_PREFIX}/assets/${id}` };
}

// Upload tickets let an agent that cannot attach a file to a tool call (anything over a few
// hundred kilobytes) send it with plain HTTP instead: the ticket in the URL stands in for the
// session, only allows uploads, and expires. Stored by hash, like session tokens.

export const UPLOAD_TICKET_TTL_MS = 30 * 60 * 1000;

export async function createUploadTicket(db: D1Database, userId: string): Promise<{ ticket: string; expiresAt: number }> {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const ticket = Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("");
  const t = now();
  const expiresAt = t + UPLOAD_TICKET_TTL_MS;
  await db.batch([
    db.prepare("DELETE FROM upload_tickets WHERE expires_at < ?").bind(t),
    db.prepare("INSERT INTO upload_tickets (id, user_id, expires_at) VALUES (?, ?, ?)").bind(await hashToken(ticket), userId, expiresAt),
  ]);
  return { ticket, expiresAt };
}

/** The user an unexpired ticket uploads for; 404 otherwise, as for anything else that is not there. */
export async function uploadTicketUser(db: D1Database, ticket: string): Promise<string> {
  const userId = await db
    .prepare("SELECT user_id FROM upload_tickets WHERE id = ? AND expires_at > ?")
    .bind(await hashToken(ticket), now())
    .first<string>("user_id");
  if (!userId) throw new HttpError(404, "Not found");
  return userId;
}
