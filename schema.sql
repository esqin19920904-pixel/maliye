-- JOLLY Qaimə Aktları v6 (Pro) — Cloudflare D1
-- Qeyd: _worker.js bu cədvəlləri özü yaradır və köhnə bazaya `phone` sütununu özü əlavə edir.
-- Bu fayl yalnız ehtiyat / istinad üçündür (məbləğlər qəpiklə: 6.50 AZN = 650).

CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT DEFAULT '',
  note TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL,
  number TEXT DEFAULT '',
  date TEXT DEFAULT '',
  old_total INTEGER DEFAULT 0,
  status TEXT DEFAULT 'acik',
  note TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  deleted_at TEXT,
  FOREIGN KEY (supplier_id) REFERENCES suppliers(id)
);

CREATE TABLE IF NOT EXISTS lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  qty REAL DEFAULT 0,
  price INTEGER DEFAULT 0,
  should INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  deleted_at TEXT,
  FOREIGN KEY (invoice_id) REFERENCES invoices(id)
);

CREATE TABLE IF NOT EXISTS invoice_photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL,
  caption TEXT DEFAULT '',
  data_url TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  deleted_at TEXT,
  FOREIGN KEY (invoice_id) REFERENCES invoices(id)
);

CREATE TABLE IF NOT EXISTS settlements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL,
  kind TEXT NOT NULL,            -- 'sverka' (razılaşdırılmış qalıq) | 'odenis' (ödəniş)
  date TEXT DEFAULT '',
  amount INTEGER DEFAULT 0,      -- qəpiklə
  dir TEXT DEFAULT 'biz',        -- 'biz' | 'onlar'
  note TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  deleted_at TEXT,
  FOREIGN KEY (supplier_id) REFERENCES suppliers(id)
);

CREATE INDEX IF NOT EXISTS idx_set_sup ON settlements(supplier_id);
CREATE INDEX IF NOT EXISTS idx_inv_sup ON invoices(supplier_id);
CREATE INDEX IF NOT EXISTS idx_inv_date ON invoices(date);
CREATE INDEX IF NOT EXISTS idx_line_inv ON lines(invoice_id);
CREATE INDEX IF NOT EXISTS idx_photo_inv ON invoice_photos(invoice_id);

-- Yalnız KÖHNƏ bazada (phone sütunu yoxdursa) əl ilə lazım olarsa:
-- ALTER TABLE suppliers ADD COLUMN phone TEXT DEFAULT '';

-- v5: heç nə silinmir (deleted_at = arxiv). Worker köhnə bazanı özü miqrasiya edir.
-- v6: hesablaşma (settlements): razılaşdırılmış qalıq + ödənişlər.
