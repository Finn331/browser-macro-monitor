# HANDOVER Teknis

Dokumen ini menjelaskan desain implementasi supaya bisa dilanjutkan oleh AI/developer lain tanpa kehilangan konteks.

## Ringkasan Perilaku Macro

Script: `src/monitor.js`

Untuk setiap site aktif di `config/sites.json`, macro melakukan:
1. Buka halaman target.
2. Kumpulkan semua kandidat elemen interaktif (`button`, `a`, `[role=button]`, dll).
3. Jalankan button sweep satu per satu.
4. Sebelum klik tiap tombol, halaman di-reset ke URL awal agar state konsisten.
5. Jika ada tab/window baru terbuka, otomatis ditutup.
6. Kumpulkan event error selama proses.
7. Jika satu langkah menghasilkan event error, langkah ditandai `error` dan screenshot diambil.
8. Jika `global.fingerprintRotation.enabled=true`, satu profil fingerprint acak dibuat per run/cycle dan dipakai ke semua site di run tersebut.

## Jenis Error yang Ditangkap

- `page_error`: JavaScript runtime error (`page.on('pageerror')`).
- `console_error` / `console_warning`: dari console browser.
- `request_failed`: network request gagal.
- `http_error_response`: response status >= 400.
- `click_exception`: exception saat aksi klik.
- `site_run_exception`: exception level site.
- `popup_opened`, `popup_auto_closed`, `popup_close_failed`.
- `domain_out_of_scope*`: URL keluar dari domain pattern yang diizinkan.

Setiap event punya `severity`:
- `error`: dihitung sebagai kegagalan tombol/site.
- `warning` dan `info`: dicatat untuk observabilitas, tapi tidak membuat run gagal.

## Keamanan Klik (Safe Mode)

- `safeMode=true`: tombol dengan keyword berisiko di-skip.
- Keyword dicek dari gabungan teks tombol/atribut (`text`, `aria-label`, `title`, `name`, `value`, `href`).
- Daftar keyword di `global.blacklistKeywords`.

## Catatan Auto-Close Window/Tab

- Listener `context.on('page')` mendeteksi popup/tab baru.
- Popup langsung ditutup jika `closeExtraPages=true`.
- Fungsi `closeExtraPages(...)` juga dipanggil setelah klik untuk cleanup tambahan.

## Catatan Fingerprint Rotation

- Implementasi ada di `src/monitor.js` (`buildRunFingerprintProfile`).
- Profil acak dipilih per run: `userAgent`, `viewport`, `locale`, `timezoneId`, `colorScheme`, `deviceScaleFactor`.
- Profil terakhir disimpan di `output/playwright/live/last-fingerprint-profile.json` untuk mencegah profil yang sama dipakai dua run berurutan (anti-repeat).
- Override tambahan `navigator.*` (`platform`, `hardwareConcurrency`, `deviceMemory`, `languages`) diterapkan via `context.addInitScript(...)`.
- Nilai profil yang dipakai disimpan di `report.fingerprintProfile` dan `siteResult.fingerprintProfile`.
- Karena scheduler mode `cycle` menjalankan run baru tiap siklus, fingerprint otomatis ikut berganti setiap siklus.

## Lokasi File Penting

- Konfigurasi: `config/sites.json`
- Script utama: `src/monitor.js`
- Script dashboard: `src/dashboard.js`
- UI dashboard: `public/dashboard.html`
- Report run: `output/playwright/reports/*.json`
- Summary latest: `output/playwright/reports/latest-summary.txt`
- Screenshot error: `output/playwright/screenshots/*.png`

## Dashboard Lokal (Port 3001)

Jalankan:
```powershell
npm.cmd run dashboard
```

Akses:
- `http://127.0.0.1:3001`
- `http://127.0.0.1:3001/dashboard`

## Menjalankan Via Docker

File:
- `Dockerfile`
- `docker-compose.yml`

Command utama:
```powershell
docker compose pull
docker compose up -d
docker compose logs -f browser-macro-dashboard
docker compose down
```

Catatan:
- Port container expose `3001`.
- `config` dan `output` dimount sebagai volume agar setting dan report persist.
- Image registry: `carlomuzaqi/browser-macro-monitor:latest`.

Endpoint:
- `GET /api/health`
- `GET /api/config`
- `POST /api/config`
- `POST /api/tasks`
- `DELETE /api/tasks/:name`
- `POST /api/run-now`
- `POST /api/stop-run`
- `POST /api/restart-run`
- `GET /api/run-status`
- `GET /api/live-preview-state`
- `GET /api/live-preview-timeline`
- `GET /api/scheduler`
- `POST /api/scheduler`
- `GET /api/fingerprint-rotation`
- `POST /api/fingerprint-rotation`
- `GET /api/analytics`
- `GET /api/network-info`
- `GET /api/reports`
- `GET /api/reports/:runId`
- `GET /api/latest-summary`
- `GET /screenshots/:fileName`
- `GET /live-preview.png`
- `GET /live/timeline/:fileName`

Fungsi UI dashboard:
- Buat/ubah task macro dari form (name, url, maxButtons, allowed domain).
- Hapus task dari UI.
- Trigger run macro langsung (`Run Now` atau `Dry Run`).
- Hentikan run aktif via `Stop Macro`.
- Jalankan ulang dari task pertama via `Restart From Start`.
- Pantau status run realtime (PID, waktu start/finish, exit code, report path).
- Pantau `Live Log` realtime dari stdout/stderr proses macro.
- Pantau `Live Vision Preview` realtime (screenshot halaman aktif saat macro berjalan).
- Pantau timeline frame realtime untuk replay visual langkah macro.
- Atur scheduler berkala dari UI (enabled, interval, dry-run).
- Toggle fingerprint rotation dari UI (`Enabled`) tanpa edit manual JSON.
- Lihat analytics trend (success rate, top failing, flapping).
- Mode scheduler `cycle` didukung: run selama N menit lalu rest (rest + extraRest) dan ulang.
- Klik tombol memakai mode human-like mouse movement (configurable delay/jitter).
- Tersedia panel network realtime (public IP + local interfaces) dan random MAC preview.
- Random MAC preview tidak mengubah adapter MAC asli OS.

## Cara Extend

1. Tambah rule khusus per site:
- Tambahkan field baru di site config (misalnya `preActions`, `auth`, dll).
- Implement parser di `mergeSiteConfig(...)`.

2. Tambah notifikasi:
- Setelah `writeArtifacts(report)`, kirim ke Telegram/Discord/Email.
- Trigger notifikasi hanya jika `sitesWithErrors > 0` atau `totalFailedButtons > 0`.

3. Peningkatan akurasi tombol:
- Saat ini selector kandidat berbasis CSS path statis.
- Untuk SPA kompleks, bisa ditingkatkan dengan strategi locator yang lebih kuat (data-testid, role+name, dsb).

## Known Limitation

- Klik elemen tertentu bisa mengubah data jika blacklist belum cukup ketat.
- Untuk web dengan login/session kompleks, perlu menambah flow autentikasi.
- CSS path bisa berubah jika DOM sangat dinamis.
- Visual regression saat ini membandingkan screenshot halaman awal site ke baseline.

## Operasional Cepat

Install:
```powershell
npm.cmd install
npx.cmd playwright install chromium
```

Run:
```powershell
npm.cmd run monitor
```

Dry run:
```powershell
npm.cmd run monitor:dry
```
