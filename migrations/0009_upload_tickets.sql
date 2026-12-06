-- Dungeon Manager: upload tickets for MCP clients. An agent asks for one through the connector
-- and then sends files with plain HTTP to api/uploads/:ticket, since a tool call cannot carry a
-- large file. id is hex(sha256(ticket)); the raw ticket only ever lives in the URL it was handed.

CREATE TABLE upload_tickets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE INDEX idx_upload_tickets_expires_at ON upload_tickets(expires_at);
