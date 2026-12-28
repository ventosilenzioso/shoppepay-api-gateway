# 🚀 ShopeePay Partner API Gateway (PostgreSQL / Neon Edition)

[![Node.js Version](https://img.shields.io/badge/node-%3E%3D%2018.0.0-blue.svg?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Express Framework](https://img.shields.io/badge/Express-4.18.3-lightgrey.svg?style=for-the-badge&logo=express&logoColor=white)](https://expressjs.com)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Neon-00E599.svg?style=for-the-badge&logo=postgresql&logoColor=white)](https://neon.tech)
[![License](https://img.shields.io/badge/License-Proprietary-red.svg?style=for-the-badge)](https://en.wikipedia.org/wiki/Proprietary_software)

API Gateway untuk otomatisasi verifikasi mutasi transaksi ShopeePay Partner, validasi token, penarikan riwayat bulanan, serta pembuatan dynamic QRIS EMVCo secara instan.

Versi ini mempertahankan **seluruh endpoint, alur kerja, mekanisme autentikasi, QRIS generation, payment verification, dan perilaku gateway sebelumnya**, dengan satu perubahan arsitektur: penyimpanan lokal yang sebelumnya hanya berupa *in-memory Map* (RAM) kini menjadi **PostgreSQL (Neon)**. Invoice QRIS, transaksi pembayaran yang sudah diklaim, status pembayaran, transaction ID, timestamp, dan issuer tidak lagi hilang saat server restart atau redeploy.

---

> [!IMPORTANT]
> ### ⚠️ Disclaimer: Unofficial Gateway
>
> Proyek ini adalah **Unofficial API Gateway** yang **TIDAK berafiliasi, TIDAK didukung, dan TIDAK disetujui secara resmi oleh PT. Shopee International Indonesia atau Sea Group** dalam kapasitas apapun.
>
> Gateway ini bekerja dengan cara membaca data dari **ShopeePay Partner Portal** secara teknis menggunakan sesi akun merchant Anda sendiri (token internal), serupa dengan cara kerja extension browser atau skrip otomasi pihak ketiga.
>
> **Kenapa Aman Digunakan?**
> *   ✅ **Tidak ada credential yang keluar**: Token & API Key Anda disimpan di berkas `.env` di server Anda sendiri dan **tidak pernah dikirim ke pihak lain manapun** selain ke server resmi ShopeePay Partner.
> *   ✅ **Read-Only & Non-Destruktif**: Gateway ini **hanya membaca** data mutasi dan tidak melakukan operasi yang mengubah saldo, menarik dana, atau memodifikasi akun Anda.
> *   ✅ **Zero Third-Party** (kecuali database milik Anda sendiri): Tidak ada webhook publik atau proxy eksternal yang terlibat. Satu-satunya layanan eksternal yang dipakai adalah database PostgreSQL/Neon yang Anda daftarkan sendiri lewat `DATABASE_URL`. Semua lalu lintas transaksi berjalan langsung dari server Anda ke `shopeepay.shopee.co.id`.
>
> **Penggunaan sepenuhnya menjadi tanggung jawab pengguna.** Pastikan Anda memahami Syarat & Ketentuan ShopeePay Partner yang berlaku di negara Anda sebelum menggunakannya di lingkungan produksi komersial.

---

## 🗂️ Struktur Proyek

```text
.
├── server.js                    # Entrypoint: load .env, koneksi DB, migrasi, HTTP server, graceful shutdown
├── src/
│   ├── app.js                   # Seluruh route Express (perilaku & bentuk response asli dipertahankan)
│   ├── config.js                # Pembacaan environment variable (tanpa secret hardcoded)
│   ├── db.js                    # pg Pool, parsing DATABASE_URL, migration runner (advisory lock)
│   ├── qris.js                  # TLV parser/builder + CRC16-CCITT + generateDynamicQRIS
│   ├── store.js                 # Repository invoice & payment (klaim idempoten berbasis constraint DB)
│   └── redact.js                # Redaksi secret untuk log / error
├── db/migrations/
│   └── 001_init.sql             # Skema: invoices, payment_transactions (idempoten, IF NOT EXISTS)
├── scripts/migrate.js           # `npm run db:migrate`
├── scripts/run-tests.js         # `npm test` (menjalankan tiap file test berurutan)
├── tests/                       # Automated tests (node:test), lihat bagian "Automated Tests"
├── deploy.sh                    # Script deploy VPS (PM2) termasuk migrasi
├── .env.example                 # Template environment (tanpa credential asli)
└── package.json
```

> **Catatan riwayat:** `server.js` di repository ini sebelumnya adalah hasil obfuscation (`javascript-obfuscator`) dari `server-raw.js` yang tidak ikut ter-commit. Pada versi PostgreSQL ini, `server.js` beserta `src/*` menjadi sumber yang bisa dibaca dan dipelihara. Script `npm run build` (obfuscation) dihapus karena artefak yang dihasilkannya tidak lagi dipakai; seluruh logika gateway dipindahkan tanpa mengubah perilaku.

---

## 🧭 Diagram Alur (Client-Polled)

Arsitektur tetap *client-polled*: gateway hanya memanggil API ShopeePay secara pasif saat dipicu halaman checkout aktif, sehingga aman dari *rate-limit*. Yang berubah hanya tempat state disimpan.

```mermaid
sequenceDiagram
    autonumber
    actor Pelanggan
    participant Toko as Toko Utama (Website/App)
    participant Gateway as ShopeePay Gateway API
    participant DB as PostgreSQL (Neon)
    participant Shopee as ShopeePay Partner Server

    Toko->>Gateway: POST /create-qris { amount } (Auth: X-API-Key)
    Note over Gateway: Membaca QRIS_STATIC & menyuntikkan nominal (tag 54)<br/>Menghitung ulang CRC16-CCITT
    Gateway->>DB: INSERT INTO invoices (id, amount, qris_payload, expires_at)
    Gateway-->>Toko: qris_url (/qr/:id) & expires_at
    Toko->>Pelanggan: Menampilkan halaman pembayaran & QR Code
    Pelanggan->>Shopee: Memindai QR & menyelesaikan pembayaran

    loop Tiap 10-15 Detik (hanya selama checkout aktif)
        Toko->>Gateway: POST /check-payment { amount, startTime, invoiceId? }
        Gateway->>Shopee: POST /get-transaction-list (startTime s/d sekarang)
        Shopee-->>Gateway: List transaksi masuk
        alt Transaksi kandidat ditemukan
            Gateway->>Shopee: POST /get-transaction-detail (issuer)
            Gateway->>DB: BEGIN; INSERT payment_transactions ... ON CONFLICT (transaction_id) DO NOTHING; UPDATE invoices; COMMIT
            DB-->>Gateway: row tertulis (menang klaim) atau konflik (sudah diklaim)
            Gateway-->>Toko: {"paid": true, "transaction": {...}} hanya untuk pemenang klaim
        else Belum ada / sudah diklaim proses lain
            Gateway-->>Toko: {"paid": false}
        end
    end
```

---

## 🎯 Fitur Utama & Keunggulan

*   **Persistent PostgreSQL (Neon)**: invoice QRIS dan transaksi yang sudah diklaim tersimpan permanen. Restart, redeploy, atau crash tidak menghapus data dan tidak membuka peluang klaim ulang.
*   **Idempotent Payment Claim (Constraint-First)**: klaim pembayaran adalah satu `INSERT ... ON CONFLICT (transaction_id) DO NOTHING` di dalam transaksi database. Primary key menjadi lapisan perlindungan utama, bukan pengecekan di memori.
*   **Dynamic QRIS EMVCo Injector**: parsing TLV, injeksi nominal (tag `54`), dan perhitungan ulang CRC16-CCITT (tag `63`), sama seperti implementasi asli. QRIS yang sudah dibuat tetap bisa diakses lewat `/qr/:id` setelah restart.
*   **Smart API Polling (Anti-Block)**: Aktivitas ke API ShopeePay mengikuti jumlah pembeli yang sedang aktif di checkout. Saat toko sepi, jumlah request nol.
*   **Dynamic Multi-Token (Multi-Store Routing)**: Token Shopee yang berbeda dapat dikirim via header `X-Shopee-Token` per request (perilaku asli dipertahankan).
*   **Automatic Issuer Resolution**: Query data sekunder untuk mendeteksi metode/aplikasi pembayaran asal pengirim (Seabank, OVO, DANA, BCA, dll).
*   **Live Token Validator & Alert Telegram (opsional)**: Uji coba token setiap 5 menit. Kegagalan Telegram tidak pernah menggagalkan pembayaran maupun penyimpanan transaksi.
*   **In-Memory Circular Logs**: 100 log terakhir tetap disimpan di RAM untuk `/api/logs` (log bukan data transaksi; lihat bagian "Apa yang sengaja tidak disimpan di database").
*   **Graceful Shutdown**: `SIGTERM`/`SIGINT` menghentikan server, menutup koneksi HTTP, lalu menutup pool PostgreSQL dengan rapi.

---

## 🛡️ Idempotency & Penanganan Kolisi Nominal Kembar

Bagian ini menjelaskan jaminan yang **benar-benar** diberikan oleh sistem, dan yang tidak.

### Lapisan perlindungan (berurutan)

1.  **Primary key `payment_transactions.transaction_id`** — satu `transactionId` ShopeePay hanya bisa ada satu baris. Klaim dilakukan dengan:

    ```sql
    INSERT INTO payment_transactions (transaction_id, invoice_id, amount, status, shopee_status, transacted_at, issuer, raw_payload)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
    ON CONFLICT (transaction_id) DO NOTHING
    RETURNING *;
    ```

    Hanya pemanggil yang mendapat `RETURNING` (row tertulis) yang boleh menjawab `paid: true`. Request lain — paralel, retry, atau dari instance server lain — mendapat konflik dan dijawab `paid: false`.

2.  **Transaksi database (`BEGIN` … `COMMIT`)** — klaim pembayaran dan perubahan status invoice terjadi atomik. Jika salah satu gagal, keduanya dibatalkan. Tidak ada kondisi "pembayaran tercatat tapi invoice masih pending".

3.  **`UNIQUE` index parsial pada `payment_transactions.invoice_id`** — jika `invoiceId` dikirim, satu invoice hanya bisa dilunasi satu transaksi. Baris invoice juga dikunci dengan `SELECT ... FOR UPDATE` sebelum klaim untuk menyerialisasi request yang berebut invoice yang sama.

4.  **Foreign key `invoice_id → invoices(id)`** — mencegah klaim merujuk invoice yang tidak ada; `ON DELETE SET NULL` menjaga riwayat pembayaran tetap ada.

Ini bukan "pengecekan di memori": kalau proses mati di tengah jalan, atau dua instance berjalan bersamaan di database yang sama, constraint di atas tetap berlaku.

### Skenario yang dijamin

| Skenario | Hasil |
| :--- | :--- |
| Dua request `/check-payment` bersamaan untuk transaksi yang sama | Tepat satu `paid: true`, sisanya `paid: false` |
| Retry setelah sukses (koneksi putus, timeout, atau user menekan ulang) | `paid: false` — tidak dikreditkan dua kali |
| Server restart / redeploy di antara dua pengecekan | `paid: false` — klaim tersimpan di database |
| Dua instance gateway (PM2 cluster / dua region) memakai database yang sama | Tetap satu klaim, karena `INSERT ... ON CONFLICT` dieksekusi database |
| Dua invoice berbeda berebut satu transaksi | Hanya satu invoice menjadi `paid`; invoice lain tetap `pending` |
| Proses crash tepat setelah `INSERT` sebelum response terkirim | Transaksi sudah tercatat; retry berikutnya `paid: false` (lihat catatan di bawah) |

### Batasan yang perlu Anda ketahui (jujur)

*   **"At-most-once credit", bukan "exactly-once delivery".** Kalau database sudah mencatat klaim tetapi response HTTP gagal sampai ke toko (timeout, koneksi putus), retry akan mendapat `paid: false`. Agar tidak kehilangan informasi, toko dapat memeriksa `GET /api/invoices/:id` atau `GET /api/payments/:transactionId` untuk memastikan status sebenarnya. Gateway tidak mengirim ulang `paid: true` untuk transaksi yang sama — itu disengaja agar pembayaran tidak dikreditkan dua kali.
*   **Pencocokan tanpa `invoiceId` masih berbasis nominal + rentang waktu.** Jika dua pelanggan berbeda membayar nominal identik dalam rentang `startTime` yang sama, transaksi pertama yang cocok akan diklaim oleh pengecek yang lebih dulu menang. Ini perilaku asli gateway. Kirim `invoiceId` (opsional, aditif) agar pembayaran terikat ke invoice tertentu, dan/atau gunakan kode unik nominal (Rp 1–99) di aplikasi toko.
*   **Klaim tidak kedaluwarsa.** Versi in-memory lama menghapus `transactionId` dari Map setelah 24 jam (agar RAM tidak penuh). Sekarang klaim permanen, sehingga transaksi yang sudah dikreditkan tidak akan pernah bisa diklaim lagi meski lewat 24 jam. Ini lebih aman, tetapi berarti data tumbuh — lihat bagian retensi di bawah.
*   **`GET /transactions` dan `GET /transactions/all` tidak mengklaim transaksi.** Keduanya hanya membaca data ShopeePay (sama seperti aslinya) dan tidak menulis ke `payment_transactions`, sehingga daftar mutasi tidak "mengunci" pembayaran yang belum benar-benar diverifikasi.
*   **Gateway tidak membuat jaminan keamanan.** Memakai PostgreSQL membuat data tahan restart dan klaim atomik; itu bukan berarti sistem otomatis "aman". Lihat bagian "Catatan Keamanan".

---

## 📋 Cara Mengambil `SHOPEE_TOKEN`

Untuk mendapatkan token internal ShopeePay (`SHOPEE_TOKEN`):
1.  Buka browser Anda dan login ke [ShopeePay Partner Portal](https://partner.shopee.co.id/).
2.  Buka **Developer Tools** (tekan `F12` atau `Ctrl+Shift+I`) lalu arahkan ke tab **Network**.
3.  Pilih filter **Fetch/XHR** dan lakukan refresh halaman transaksi.
4.  Cari request bernama `get-transaction-list`.
5.  Lihat bagian **Request Payload (JSON Body)** -> **data** -> **metadata** -> **token**.
6.  Salin nilai token tersebut (biasanya diawali dengan `B:`). Karakter inilah yang digunakan sebagai `SHOPEE_TOKEN`.

---

## 🛠️ Konfigurasi Environment (`.env`)

Salin template lalu isi nilainya:

```bash
cp .env.example .env
```

| Variabel | Wajib | Default | Keterangan |
| :--- | :---: | :--- | :--- |
| `SHOPEE_TOKEN` | ya | – | Token internal ShopeePay Partner (diawali `B:`). |
| `API_KEY` | ya | – | Kunci rahasia untuk header `X-API-Key` / query `?api_key=`. |
| `QRIS_STATIC` | ya (untuk `/create-qris`) | – | Payload QRIS statis merchant (EMVCo TLV). |
| `DATABASE_URL` | **ya** | – | Connection string PostgreSQL, mis. `postgresql://user:pass@ep-xxx-pooler.region.aws.neon.tech/neondb?sslmode=require`. |
| `PORT` | tidak | `4000` | Port HTTP server. |
| `TELEGRAM_BOT_TOKEN` | tidak | kosong | Notifikasi Telegram dinonaktifkan bila kosong. |
| `TELEGRAM_CHAT_ID` | tidak | kosong | Idem. |
| `DB_AUTO_MIGRATE` | tidak | `true` | Jalankan migrasi otomatis saat start. |
| `DB_POOL_MAX` | tidak | `5` | Ukuran maksimum pool `pg`. |
| `DB_CONNECT_TIMEOUT_MS` | tidak | `10000` | Timeout membuka koneksi. |
| `DB_IDLE_TIMEOUT_MS` | tidak | `30000` | Timeout koneksi idle. |
| `DB_STATEMENT_TIMEOUT_MS` | tidak | `15000` | Batas waktu satu query. |
| `SHUTDOWN_TIMEOUT_MS` | tidak | `10000` | Batas waktu graceful shutdown sebelum `exit 1`. |
| `PGSSLMODE` | tidak | dari `DATABASE_URL` | Paksa mode SSL (`disable` / `require` / `verify-full`). |
| `SHOPEEPAY_API_BASE_URL` | tidak | `https://shopeepay.shopee.co.id` | Hanya untuk testing/mocking. |
| `TOKEN_CHECK_INTERVAL_MS` | tidak | `300000` | Interval uji token (5 menit). |
| `TEST_DATABASE_URL` | tidak | – | Database khusus test (dipakai `npm test`). |

Contoh isi `.env` minimal:

```env
SHOPEE_TOKEN=B:xxxxxxxxxxxxxxxxxxxxxxxx
API_KEY=ganti-dengan-api-key-rahasia-anda
PORT=4000
QRIS_STATIC=00020101021126610016ID.CO.SHOPEE.WWW...
DATABASE_URL=postgresql://neondb_owner:password@ep-xxxx-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
```

**Aturan:** tidak ada credential, connection string, token, atau secret yang di-hardcode di source code. Semua diambil dari `process.env`; `.env` sudah masuk `.gitignore`.

> `DATABASE_URL` dengan `?channel_binding=require` (format yang baru ditambahkan Neon) tetap bisa dipakai — parameter yang tidak dikenal node-postgres diabaikan dengan aman. Password di connection string tidak pernah dicetak ke log; gunakan `redactDatabaseUrl()`/`describeTarget()` bila perlu menampilkan target koneksi.

---

## 🐘 Menyiapkan Neon PostgreSQL

1.  Daftar/masuk ke [neon.tech](https://neon.tech) dan buat **Project** (pilih region terdekat, mis. `ap-southeast-1`).
2.  Di dashboard project, buka **Connect** (atau **Connection Details**), pilih **Node.js**, lalu salin connection string. Bentuknya:
    ```text
    postgresql://neondb_owner:<password>@ep-xxxx-pooler.<region>.aws.neon.tech/neondb?sslmode=require
    ```
    Endpoint `-pooler` cocok untuk gateway ini. Endpoint langsung (tanpa `-pooler`) juga bekerja dan berguna untuk menjalankan migrasi/psql.
3.  Tempel ke `.env` sebagai `DATABASE_URL`. **Jangan commit nilainya.**
4.  Uji koneksi dan terapkan skema:
    ```bash
    npm run db:migrate
    ```
    Output yang diharapkan: `[INFO] applied migration 001_init` pada run pertama, dan `[INFO] Selesai. Skema sudah terbaru` pada run berikutnya.
5.  Jalankan aplikasi lalu cek kesehatan database:
    ```bash
    curl -H "X-API-Key: $API_KEY" http://localhost:4000/api/health/db
    # {"success":true,"data":{"database":"connected","latency_ms":123.45}}
    ```

Catatan Neon:

*   **Cold start**: setelah idle, compute Neon bisa butuh ~1–2 detik untuk bangun. Timeout koneksi default 10 detik sudah cukup; jangan turunkan di bawah ~5 detik.
*   **TLS**: `sslmode=require` memakai TLS tanpa verifikasi CA penuh. Gunakan `sslmode=verify-full` (atau `PGSSLMODE=verify-full`) bila Anda ingin validasi sertifikat ketat dan CA root tersedia di sistem.
*   **Migrasi**: dijalankan oleh `pg_advisory_xact_lock` + tabel `schema_migrations`, jadi aman dijalankan berulang, bersamaan, atau saat ada beberapa instance.
*   **Alternatif lokal**: PostgreSQL 14+ apa pun bisa dipakai. Contoh: `postgresql://postgres@127.0.0.1:5432/shoppepay_dev?sslmode=disable`.

---

## 🧱 Skema Database

Migrasi ada di `db/migrations/001_init.sql` dan seluruh statement-nya idempoten (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`).

### Tabel `invoices`

Satu baris untuk setiap QRIS dinamis dari `POST /create-qris`.

| Kolom | Tipe | Keterangan |
| :--- | :--- | :--- |
| `id` | `TEXT` (PK) | 8 karakter hex, dipakai pada URL publik `/qr/:id`. |
| `amount` | `NUMERIC(18,2)` NOT NULL, `CHECK (amount > 0)` | Nominal yang disuntikkan ke QRIS. |
| `qris_payload` | `TEXT` NOT NULL | Payload QRIS dinamis lengkap (termasuk CRC). |
| `status` | `TEXT` NOT NULL, `CHECK (status IN ('pending','paid','expired'))` | Status pembayaran invoice. |
| `expires_at` | `TIMESTAMPTZ` NOT NULL | Kedaluwarsa QR (15 menit). |
| `created_at` / `updated_at` | `TIMESTAMPTZ` NOT NULL DEFAULT `now()` | Timestamp. |
| `paid_at` | `TIMESTAMPTZ` | Diisi saat status menjadi `paid`; dijaga constraint `(status = 'paid') = (paid_at IS NOT NULL)`. |

Index: `invoices_pkey`, `invoices_expires_at_idx`, `invoices_status_idx`, `invoices_created_at_idx`.

### Tabel `payment_transactions`

Satu baris untuk setiap pembayaran ShopeePay yang **sudah diverifikasi dan diklaim**.

| Kolom | Tipe | Keterangan |
| :--- | :--- | :--- |
| `transaction_id` | `TEXT` (PK) | **Kunci idempotency** — nilai `transactionId` dari ShopeePay. |
| `invoice_id` | `TEXT` NULL, FK → `invoices(id)` ON DELETE SET NULL | Invoice yang dilunasi (opsional). |
| `amount` | `NUMERIC(18,2)` NOT NULL, `CHECK (amount >= 0)` | Nominal terverifikasi. |
| `status` | `TEXT` NOT NULL | Status hasil pemetaan (`success`, `failed`, …). |
| `shopee_status` | `SMALLINT` | Kode status numerik asli dari ShopeePay. |
| `transacted_at` | `TIMESTAMPTZ` | Waktu transaksi (`createTime` ShopeePay). |
| `issuer` | `TEXT` | Aplikasi/bank asal pembayaran (Seabank, OVO, …). |
| `source` | `TEXT` NOT NULL DEFAULT `'check-payment'` | Asal klaim. |
| `raw_payload` | `JSONB` | Payload transaksi asli dari ShopeePay untuk audit. |
| `claimed_at` / `created_at` / `updated_at` | `TIMESTAMPTZ` NOT NULL DEFAULT `now()` | Timestamp klaim. |

Constraint & index: `payment_transactions_pkey`, FK `invoice_id`, **partial unique index** `payment_transactions_invoice_id_uidx (invoice_id) WHERE invoice_id IS NOT NULL`, `payment_transactions_claimed_at_idx`, `payment_transactions_amount_idx`, `payment_transactions_transacted_at_idx`.

### Tabel `schema_migrations`

Dikelola otomatis oleh migration runner: `version` (PK), `checksum` SHA-256 isi file migrasi, `applied_at`. Migrasi yang sudah diterapkan lalu diubah isinya akan ditolak (`checksum mismatch`) — buat file migrasi baru, jangan edit yang lama.

### Menambah migrasi baru

1.  Buat `db/migrations/002_nama_perubahan.sql` (pakai `IF NOT EXISTS` bila memungkinkan).
2.  Jalankan `npm run db:migrate` atau restart aplikasi (jika `DB_AUTO_MIGRATE=true`).
3.  Seluruh migrasi dijalankan dalam satu transaksi: kalau ada yang gagal, semuanya di-rollback.

---

## 💻 Menjalankan Aplikasi

Prasyarat: Node.js 18+ dan database PostgreSQL (Neon).

```bash
# 1. Dependency
npm install

# 2. Konfigurasi
cp .env.example .env
# edit .env: SHOPEE_TOKEN, API_KEY, QRIS_STATIC, DATABASE_URL

# 3. Inisialisasi / migrasi skema (aman diulang)
npm run db:migrate

# 4. Jalankan
npm start            # atau: npm run dev  (nodemon)
```

Cek cepat:

```bash
curl http://localhost:4000/                       # Shoppe API Running
curl http://localhost:4000/api/health             # {"success":true,...}
curl -H "X-API-Key: $API_KEY" http://localhost:4000/api/health/db
curl -X POST http://localhost:4000/create-qris \
     -H "X-API-Key: $API_KEY" -H 'Content-Type: application/json' \
     -d '{"amount":15000}'
```

Jika `DATABASE_URL` kosong, tidak bisa di-parse, atau database tidak dapat dihubungi, proses berhenti dengan exit code 1 dan pesan yang jelas (tanpa mencetak password).

### Apa yang sengaja tidak disimpan di database

| Data | Lokasi | Alasan |
| :--- | :--- | :--- |
| `shopeeToken` hasil `POST /update-token` | memori proses | Menyimpan token sesi di database berarti menyimpan secret at-rest. Setelah restart, gateway kembali memakai `SHOPEE_TOKEN` dari `.env` — perilaku asli dipertahankan. Perbarui `.env` atau panggil `/update-token` lagi bila perlu. |
| `tokenValid` / status notifikasi Telegram | memori proses | Hasil probe terakhir; dihitung ulang setiap 5 menit. |
| 100 log terakhir (`/api/logs`) | memori proses (ring buffer) | Diagnostik, bukan data transaksi. Bisa hilang saat restart. |

### Retensi data

Invoice yang kedaluwarsa dan transaksi yang diklaim tidak dihapus otomatis. Untuk produksi, tambahkan pembersihan berkala sesuai kebijakan Anda, misalnya:

```sql
-- hapus invoice yang sudah kedaluwarsa lebih dari 30 hari dan tidak punya pembayaran
DELETE FROM invoices i
 WHERE i.status = 'expired'
   AND i.expires_at < now() - interval '30 days'
   AND NOT EXISTS (SELECT 1 FROM payment_transactions t WHERE t.invoice_id = i.id);
```

Jangan pernah menghapus baris `payment_transactions` yang masih Anda perlukan sebagai bukti klaim: menghapusnya akan membuka kemungkinan transaksi itu diklaim lagi.

---

## 🧪 Automated Tests

Test memakai test runner bawaan Node (`node:test`), tanpa dependency tambahan. Test yang menyentuh database memerlukan **database terpisah** lewat `TEST_DATABASE_URL` (test akan di-skip dengan pesan jelas bila variabel ini tidak diisi, sehingga `npm test` tetap bisa dijalankan tanpa database).

`npm test` menjalankan setiap file `tests/*.test.js` di proses terpisah secara berurutan (`scripts/run-tests.js`) agar pemakaian koneksi ke database test tetap rendah dan hasilnya mudah dibaca.

```bash
# siapkan database test (contoh dengan PostgreSQL lokal)
createdb shoppepay_test

TEST_DATABASE_URL='postgresql://postgres@127.0.0.1:5432/shoppepay_test?sslmode=disable' npm test
```

Atau isi `TEST_DATABASE_URL` di `.env`. Test tidak pernah melakukan `TRUNCATE`; setiap test memakai id acak sendiri, jadi aman dijalankan berulang di database yang sama.

Cakupan:

| File | Yang diuji |
| :--- | :--- |
| `tests/qris.test.js` | TLV parse/build, CRC16-CCITT (termasuk vektor uji standar), injeksi tag 54, penggantian nominal. |
| `tests/redact.test.js` | Redaksi API key/token/password DB dari log dan connection string. |
| `tests/api-baseline.test.js` | Kontrak API asli: `/`, `/api/health`, 401 tanpa API key, validasi nominal, `/update-token`, `/token-status`, `/transactions`, `/transactions/all`, `/api/logs` — semua tanpa database. |
| `tests/persistence.test.js` | Invoice & klaim bertahan setelah restart (server + pool ditutup lalu dibuat ulang), `/qr/:id` tetap 302, invoice kedaluwarsa 410, retry setelah restart `paid:false`. |
| `tests/idempotency.test.js` | Klaim ganda ditolak di level repository, unique index menolak dua pembayaran untuk invoice yang sama, mismatch nominal, validasi `invoiceId`, fallback ke transaksi berikutnya. |
| `tests/concurrency.test.js` | 10 request `/check-payment` paralel (dengan barrier) → tepat satu `paid:true`; 10 `claimPayment` paralel; rebutan invoice; dua invoice berebut satu transaksi; `/create-qris` paralel. |
| `tests/db-failure.test.js` | Database mati saat runtime → 503 dan tidak pernah `paid:true`; kegagalan `INSERT` di tengah proses; startup gagal cepat tanpa membocorkan password; rollback migrasi yang rusak; migrasi paralel. |
| `tests/bootstrap.test.js` | Menjalankan `server.js` sungguhan: koneksi, migrasi otomatis, `/api/health/db`, `/create-qris`, `/check-payment`, graceful shutdown `SIGTERM` (exit 0), restart memakai data lama, `npm run db:migrate` dua kali. |

---

## 📑 Referensi API Lengkap

Semua endpoint sensitif mewajibkan pengiriman API Key di header `X-API-Key: <API_KEY_KAMU>` atau query string `?api_key=<API_KEY_KAMU>`.

**Perilaku error baru (khusus lapisan database):** bila PostgreSQL tidak tersedia, endpoint mengembalikan **`503 Service Unavailable`** dengan body `{"success":false,"error":"Payment storage is temporarily unavailable, please retry"}` (atau teks `Service temporarily unavailable` untuk `/qr/:id`). Selama kondisi ini, `/check-payment` **tidak pernah** menjawab `paid: true`.

### 1. Status Kesehatan Server
*   **Endpoint**: `/api/health`
*   **Method**: `GET`
*   **Auth**: Tidak Butuh
*   **Response (200 OK)**:
    ```json
    {
      "success": true,
      "message": "ShopeePay API Service is running",
      "timestamp": "2026-07-15T02:14:10.091Z"
    }
    ```

### 2. Generate Dynamic QRIS
*   **Endpoint**: `/create-qris`
*   **Method**: `POST`
*   **Headers**: `Content-Type: application/json`, `X-API-Key: ...`
*   **Request Body**: `{"amount": 15000}`
*   **Response (200 OK)**:
    ```json
    {
      "success": true,
      "data": {
        "qris_url": "http://localhost:4000/qr/f3f050d4",
        "amount": 15000,
        "expires_at": "2026-07-15 09:29:25",
        "expires_in": "15 menit"
      }
    }
    ```
    QRIS kini juga tersimpan sebagai invoice (`invoices.id` = bagian akhir `qris_url`).

### 3. Tampilkan QR Code Image (Redirect)
*   **Endpoint**: `/qr/:id`
*   **Method**: `GET`
*   **Auth**: Tidak Butuh (Akses Publik untuk Pelanggan)
*   **Response**: `302` redirect ke gambar QR; `404` `QR not found`; `410` `QR expired`; `503` bila database tidak tersedia. Berlaku juga untuk QR yang dibuat sebelum restart.

### 4. Cek Validitas Token Saat Ini
*   **Endpoint**: `/token-status`
*   **Method**: `GET`
*   **Response (200 OK)**: `{"success": true, "data": {"token_status": "valid", "message": "Token is working"}}`

### 5. Verifikasi Pembayaran Instan
*   **Endpoint**: `/check-payment`
*   **Method**: `POST`
*   **Headers**: `Content-Type: application/json`, `X-API-Key: ...`, `X-Shopee-Token: B:...` (opsional, multi-store)
*   **Request Body**:
    ```json
    {
      "amount": 1008,
      "startTime": 1784050000,
      "invoiceId": "f3f050d4"
    }
    ```
    `invoiceId` **opsional dan aditif** (alias: `invoice_id`). Tanpa field ini, perilaku sama persis dengan versi sebelumnya. Bila dikirim:
    *   invoice harus ada (`400 Invoice not found`) dan nominalnya harus sama (`400 Invoice amount does not match request amount`);
    *   invoice yang sudah `paid` langsung dijawab `{"success": true, "paid": false}`;
    *   klaim yang berhasil mengubah invoice menjadi `paid` dan mengisi `paid_at`.
*   **Response (200 OK - Terbayar)**:
    ```json
    {
      "success": true,
      "paid": true,
      "transaction": {
        "transactionId": "264693445089687719",
        "amount": 1008,
        "status": "success",
        "time": "2026-07-15 00:42:21",
        "issuer": "Seabank"
      }
    }
    ```
*   **Response (200 OK - Belum ada / sudah diklaim)**: `{"success": true, "paid": false}`
*   **Idempotency**: satu `transactionId` hanya bisa menghasilkan `paid: true` satu kali (lihat bagian Idempotency).

### 6. Mutasi Transaksi Terbaru
*   **Endpoint**: `/transactions`
*   **Method**: `GET`
*   **Response (200 OK)**:
    ```json
    {
      "success": true,
      "total_amount": "409.662",
      "data": {
        "transactions": [
          { "amount": 9600, "status": "success", "time": "2026-07-13 14:12:41", "issuer": "OVO" }
        ]
      }
    }
    ```

### 7. Mutasi Transaksi Sebulan Penuh
*   **Endpoint**: `/transactions/all`
*   **Method**: `GET`

### 8. Perbarui Token Live
*   **Endpoint**: `/update-token`
*   **Method**: `POST`
*   **Catatan**: perubahan token hanya berlaku di memori proses ini; setelah restart gateway memakai `SHOPEE_TOKEN` dari `.env`.

### 9. Log Gateway (In-Memory)
*   **Endpoint**: `/api/logs`
*   **Method**: `GET`

### 10. Health Database — **baru**
*   **Endpoint**: `/api/health/db`
*   **Method**: `GET`
*   **Response (200 OK)**: `{"success": true, "data": {"database": "connected", "latency_ms": 12.34}}`
*   **Response (503)**: `{"success": false, "error": "Database unavailable"}`

### 11. Baca Invoice Tersimpan — **baru**
*   **Endpoint**: `/api/invoices/:id`
*   **Method**: `GET`
*   **Response (200 OK)**: `data.invoice` berisi `id`, `amount`, `qris_payload`, `status`, `expires_at`, `created_at`, `updated_at`, `paid_at`, `transaction_id`, `claimed_at`.

### 12. Baca Pembayaran Tersimpan — **baru**
*   **Endpoint**: `/api/payments/:transactionId`
*   **Method**: `GET`
*   **Response (200 OK)**: `data.payment` berisi `transaction_id`, `invoice_id`, `amount`, `status`, `shopee_status`, `transacted_at`, `issuer`, `source`, `claimed_at`.
*   Berguna untuk rekonsiliasi ketika response `paid: true` gagal terkirim ke toko.

---

## 💻 Contoh Integrasi Kode (Klien)

### PHP (Laravel / Native)
```php
<?php
// Silakan rujuk ke bagian integrasi PHP di atas untuk contoh verifikasi pembayaran lengkap.
```

---

## 🚀 Panduan Deployment Detail (Production)

Database eksternal (Neon) membuat gateway tidak bergantung pada disk lokal server, sehingga cocok untuk VPS, PaaS, maupun container yang sering di-redeploy.

---

### 🎛️ Opsi A: Deployment di VPS (Ubuntu / Debian)

Menggunakan VPS (DigitalOcean, Linode, Biznet, IDCloudHost, dll) dengan **PM2** agar server otomatis menyala kembali.

#### Langkah 1: Persiapan Awal
```bash
curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -
sudo apt-get install -y nodejs
sudo npm install -g pm2
```

#### Langkah 2: Clone & Install Proyek
```bash
cd /var/www/shoppepay-gateway      # atau clone dulu ke folder ini
npm ci --omit=dev
cp .env.example .env && nano .env  # isi SHOPEE_TOKEN, API_KEY, QRIS_STATIC, DATABASE_URL
npm run db:migrate                 # terapkan skema ke Neon
```
Script `deploy.sh` sudah menjalankan langkah clone/pull, `npm ci --omit=dev`, pengecekan `.env`/`DATABASE_URL`, migrasi, lalu PM2.

#### Langkah 3: Menjalankan Menggunakan PM2
```bash
pm2 start server.js --name "shoppepay-gateway"
pm2 startup
pm2 save
pm2 logs shoppepay-gateway
```
PM2 akan mengirim `SIGTERM` saat restart; gateway menutup koneksi HTTP dan pool database dengan rapi (timeout paksa 10 detik).

#### Langkah 4: Nginx Reverse Proxy & SSL (HTTPS)
```nginx
server {
    listen 80;
    server_name api.tokoanda.com; # Ganti dengan domain Anda

    location / {
        proxy_pass http://localhost:4000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }
}
```
```bash
sudo ln -s /etc/nginx/sites-available/shoppepay-gateway /etc/nginx/sites-enabled/
sudo systemctl restart nginx
sudo apt install certbot python3-certbot-nginx -y
sudo certbot --nginx -d api.tokoanda.com
```

---

### 🚀 Opsi B: Deployment di Render.com

1.  **Upload ke GitHub**: repository sudah berisi kode; jangan unggah `.env` atau `node_modules`.
2.  **Buat Web Service**: **New +** -> **Web Service** -> hubungkan repository.
3.  **Konfigurasi Build & Run**:
    -   **Build Command**: `npm ci`
    -   **Start Command**: `npm start` (`server.js` menjalankan migrasi otomatis bila `DB_AUTO_MIGRATE=true`)
4.  **Environment Variables** (tab **Environment**):
    -   `SHOPEE_TOKEN`, `API_KEY`, `QRIS_STATIC`, `DATABASE_URL`
    -   `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` (opsional)
    -   `DB_AUTO_MIGRATE` = `true`
5.  **Deploy**. Cek `https://<service>.onrender.com/api/health/db` setelah selesai.

> Karena state ada di Neon, instance Render yang di-restart/di-redeploy/scale tidak kehilangan invoice maupun klaim pembayaran. Untuk beberapa instance sekaligus, `INSERT ... ON CONFLICT` tetap menjamin satu klaim.

---

### 🛤️ Opsi C: Deployment di Railway.app

1.  **New Project** -> **Deploy from GitHub repo** -> pilih repository.
2.  Tab **Variables**: tambahkan semua variabel `.env` (minimal `DATABASE_URL`, `SHOPEE_TOKEN`, `API_KEY`, `QRIS_STATIC`).
3.  Railway mendeteksi `package.json` dan menjalankan `npm start`.
4.  Tab **Settings** -> **Generate Domain**.

---

### 📦 Opsi D: Container / platform lain

Perintah standar:

```bash
npm ci --omit=dev
npm run db:migrate      # atau biarkan DB_AUTO_MIGRATE=true
node server.js
```

Tidak ada volume persisten yang dibutuhkan. Pastikan platform mengirim `SIGTERM` (bukan `SIGKILL`) agar graceful shutdown berjalan, dan `DATABASE_URL` diisi lewat secret manager platform.

---

## 🔐 Catatan Keamanan

Menggunakan PostgreSQL **tidak** dengan sendirinya membuat sistem aman. Yang benar-benar berubah: data tahan restart dan klaim pembayaran atomik di level database. Sisanya tetap tanggung jawab operator:

*   **Rotasi credential yang pernah ter-commit.** `.env.example` di riwayat Git repository ini sebelumnya berisi token ShopeePay lengkap (`B:...`) dan API key asli. Anggap keduanya bocor: ambil token baru dari Partner Portal, ganti `API_KEY`, dan bila bot Telegram juga pernah terekspos, buat ulang token lewat BotFather. Riwayat Git lama masih menyimpan nilai tersebut sampai Anda menulis ulang history (mis. `git filter-repo`) — merotasi credential jauh lebih penting daripada itu.
*   **`.env` tidak boleh ikut ter-commit.** Sudah di-.gitignore beserta `.env.*` (kecuali `.env.example`). Periksa `git status` sebelum push.
*   **Transport ke database.** `sslmode=require` mengenkripsi koneksi; `sslmode=verify-full` menambah validasi sertifikat. Untuk Neon, batasi akses dengan IP Allow/Trusted Sources dan gunakan role dengan hak minimum.
*   **API key adalah kunci tunggal.** Semua endpoint sensitif memakai satu `API_KEY`; tidak ada rate limiting, audit per-pelanggan, atau rotasi otomatis. Tempatkan di belakang reverse proxy dengan rate limit/TLS bila menghadapi internet publik. `/qr/:id` memang publik (agar pelanggan bisa memindai) dan id-nya 8 hex acak.
*   **Log tidak memuat secret.** Semua pesan log dan error dilewatkan `src/redact.js`, dan `DATABASE_URL` tidak pernah dicetak utuh. Tetap jangan menambahkan `console.log(process.env)` atau mencetak token di kode baru.
*   **`/update-token` tidak persisten.** Token hasil endpoint ini hanya di memori; jangan mengandalkannya sebagai penyimpanan token. Jika proses di-restart, token kembali ke nilai `.env`.
*   **Kebenaran pembayaran bergantung pada data ShopeePay.** Gateway tidak memverifikasi tanda tangan data upstream; ia mempercayai respons `shopeepay.shopee.co.id` dengan token merchant Anda. Jangan arahkan `SHOPEEPAY_API_BASE_URL` ke pihak tidak tepercaya di produksi (variabel ini hanya untuk testing).
*   **Retensi & backup.** Atur retensi invoice kedaluwarsa (lihat bagian Retensi data) dan aktifkan backup/PITR di Neon sesuai kebutuhan bisnis.

---

## ⚡ Pemetaan Response & Penanganan Error

| Kode Status / Error | Keterangan | Solusi |
| :--- | :--- | :--- |
| `200 OK` | Permintaan sukses diproses | Baca properti data response. |
| `401 Unauthorized` | API Key tidak valid / kosong | Pastikan header `X-API-Key` atau query string `api_key` benar. |
| `400 Bad Request` | Parameter input salah / tidak lengkap (termasuk `Invoice not found`) | Cek JSON body / parameter URL. |
| `503 Service Unavailable` | PostgreSQL tidak dapat dihubungi / query gagal | Cek `DATABASE_URL`, kuota/limit Neon, dan `/api/health/db`; gateway tidak akan mengklaim pembayaran selama gangguan. |
| `410 Gone` | QR sudah kedaluwarsa (15 menit) | Buat QRIS baru. |
| `200020` (Shopee Code) | Token invalid / mati | Jalankan `POST /update-token` dengan token baru. |
| `EADDRINUSE` | Port server bentrok | Ganti `PORT` di `.env`. |

---

## 🔒 Lisensi
Proyek ini menggunakan lisensi **Proprietary (Komersial)**. Hak cipta dilindungi undang-undang. Dilarang keras menyebarluaskan, membongkar berkas biner (*reverse engineering*), mendekompilasi, atau memperjualbelikan kembali kode sumber/aplikasi ini tanpa izin tertulis dari pemilik hak cipta resmi.
