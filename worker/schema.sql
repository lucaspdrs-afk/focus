-- Focus: base de dados da sincronização (Cloudflare D1)
CREATE TABLE IF NOT EXISTS docs (
  coll TEXT NOT NULL,
  id TEXT NOT NULL,
  data TEXT,                 -- JSON do documento; NULL = apagado
  updated_at INTEGER NOT NULL, -- hora da alteração no aparelho (ms)
  rev INTEGER NOT NULL,        -- contador do servidor, sobe a cada alteração
  PRIMARY KEY (coll, id)
);
CREATE INDEX IF NOT EXISTS docs_rev ON docs (rev);
CREATE TABLE IF NOT EXISTS fails (ip TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS fails_ip ON fails (ip, at);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT, exp INTEGER); -- Google Calendar: tokens e estados (o servidor também a cria sozinho)
