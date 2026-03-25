# Browser Macro Monitor

Macro browser otomatis berbasis Playwright untuk:
- Mengecek website secara berkala.
- Klik tombol/elemen interaktif satu per satu (button sweep).
- Deteksi error JavaScript, console error/warning, request gagal, dan HTTP status >= 400.
- Menutup otomatis popup/tab/window tambahan yang terbuka.
- Rotasi fingerprint browser acak per run/cycle (UA, viewport, locale, timezone, dll) dengan anti-repeat antar run berurutan.
- Menyimpan report JSON dan screenshot saat error.
- Event `warning/info` tetap dicatat di report tetapi tidak dianggap gagal.

## Struktur Proyek

- `config/sites.json`: konfigurasi global dan daftar website.
- `src/monitor.js`: script utama macro.
- `output/playwright/reports/`: hasil report per run.
- `output/playwright/screenshots/`: screenshot ketika error.
- `docs/HANDOVER.md`: dokumentasi teknis untuk lanjutan/AI lain.

## Prasyarat

- Node.js 18+ (di mesin Anda saat ini sudah ada Node 24).
- NPM.

Jika PowerShell memblokir `npm` (`npm.ps1`), gunakan `npm.cmd`.

## Instalasi

```powershell
npm.cmd install
npx.cmd playwright install chromium
```

## Menjalankan Macro

Run normal:

```powershell
npm.cmd run monitor
```

Dry run (hanya scan kandidat tombol, tanpa klik):

```powershell
npm.cmd run monitor:dry
```

## Menjalankan Dashboard UI (Port 3001)

```powershell
npm.cmd run dashboard
```

Lalu buka:
- `http://127.0.0.1:3001`
- `http://127.0.0.1:3001/dashboard`

## Jalankan Dengan Docker Compose (Untuk Komputer Lain)

File yang disediakan:
- `Dockerfile`
- `docker-compose.yml`

Di komputer lain:

```powershell
git clone <repo-anda>
cd BrowserMacro
docker compose pull
docker compose up -d
```

Image Docker Hub:
- `carlomuzaqi/browser-macro-monitor:latest`
- `carlomuzaqi/browser-macro-monitor:2026.03.26`

Cek status:

```powershell
docker compose ps
docker compose logs -f browser-macro-dashboard
```

Stop:

```powershell
docker compose down
```

Akses UI:
- `http://127.0.0.1:3001`

Volume yang dipersist:
- `./config` -> `/app/config`
- `./output` -> `/app/output`

API yang tersedia:
- `GET /api/health`
- `GET /api/config`
- `POST /api/config`
- `POST /api/tasks`
- `DELETE /api/tasks/<taskName>`
- `POST /api/run-now`
- `POST /api/stop-run`
- `POST /api/restart-run`
- `GET /api/run-status`
- `GET /api/live-preview-state`
- `GET /api/live-preview-timeline?limit=32`
- `GET /api/scheduler`
- `POST /api/scheduler`
- `GET /api/fingerprint-rotation`
- `POST /api/fingerprint-rotation`
- `GET /api/analytics?days=14`
- `GET /api/network-info`
- `GET /api/reports?limit=50`
- `GET /api/reports/<runId>`
- `GET /api/latest-summary`
- `GET /screenshots/<file.png>`
- `GET /live-preview.png`
- `GET /live/timeline/<file.jpg>`

Fitur UI:
- Tambah/update task macro langsung dari form dashboard.
- Hapus task dari daftar task.
- Tombol `Run Now` dan `Dry Run` langsung dari dashboard.
- Tombol `Stop Macro` dan `Restart From Start` dari dashboard.
- Status run realtime (running/completed/failed).
- Panel `Live Log` realtime (stdout/stderr proses macro).
- Panel `Live Vision Preview` realtime (gambar web yang sedang dibuka macro).
- Panel `Vision Timeline` untuk replay frame terbaru.
- Scheduler run berkala langsung dari UI.
- Toggle fingerprint rotation langsung dari UI.
- Analytics trend (success rate, top failing sites, flapping sites).
- Panel network realtime (public IP, local interfaces, MAC terdeteksi, random MAC preview).

## Konfigurasi Utama (`config/sites.json`)

Bagian `global`:
- `headless`: jalankan tanpa UI browser.
- `navigationTimeoutMs`: timeout navigasi.
- `postClickWaitMs`: jeda setelah klik.
- `safeMode`: jika `true`, tombol berisiko (berdasarkan keyword blacklist) tidak diklik.
- `retrySiteAttempts`: retry level site jika run gagal.
- `retryButtonAttempts`: retry klik per tombol sebelum dianggap gagal.
- `flappingWindowSize`: jumlah window run untuk deteksi flapping.
- `liveVisionTimelineLimit`: jumlah frame timeline yang disimpan.
- `humanLikeClick`: klik dengan pergerakan mouse lebih natural.
- `humanPreClickDelayMinMs`/`humanPreClickDelayMaxMs`: jeda acak sebelum klik.
- `humanMouseJitterPx`: variasi titik klik mouse.
- `blacklistKeywords`: daftar kata kunci tombol berbahaya.
- `closeExtraPages`: auto-close tab/window tambahan.
- `screenshotOnError`: screenshot saat error.
- `visualRegression`: pengaturan baseline/diff visual.
- `scheduler`: pengaturan run berkala dari dashboard.
: mode `cycle` mendukung pola `runDurationMinutes` + `restMinutes` + `extraRestMinutes` (contoh 3 + 7 + 1 menit).
- `fingerprintRotation`: rotasi profil fingerprint per run/cycle.
  Opsi minimal: `enabled`.
  Opsi pool tambahan: `userAgents`, `viewports`, `locales`, `timezones`, `colorSchemes`, `deviceScaleFactors`, `hardwareConcurrency`, `deviceMemory`, `platforms`, `languageSets`.

Catatan:
- `random MAC` di dashboard adalah **preview/generator** saja.
- Mengubah MAC adapter asli tidak bisa dilakukan dari UI dashboard ini (butuh level OS/admin).
- Fingerprint rotation hanya berlaku di browser context macro, tidak mengubah OS adapter/network card.

Bagian `sites[]`:
- `name`: nama website.
- `url`: URL yang dicek.
- `enabled`: aktif/nonaktifkan situs.
- `maxButtons`: batas jumlah tombol yang dites.
- `onlySelectors`: selector elemen interaktif target.
- `ignoreSelectors`: selector elemen yang diabaikan.
- `allowedDomainPatterns`: domain yang dianggap in-scope.

## Menjadwalkan Otomatis (Windows Task Scheduler)

Contoh tiap 15 menit:

```powershell
schtasks /Create /SC MINUTE /MO 15 /TN "BrowserMacroMonitor" /TR "cmd /c cd /d \"C:\Users\carlo\OneDrive\Documents\Web Project\BrowserMacro\" && npm.cmd run monitor" /F
```

Lihat task:

```powershell
schtasks /Query /TN "BrowserMacroMonitor" /V /FO LIST
```

Hapus task:

```powershell
schtasks /Delete /TN "BrowserMacroMonitor" /F
```

## Output

- Report JSON: `output/playwright/reports/<timestamp>.json`
- Summary terbaru: `output/playwright/reports/latest-summary.txt`
- Screenshot error: `output/playwright/screenshots/*.png`

Exit code:
- `0`: tidak ada temuan error.
- `1`: ada error atau macro gagal dijalankan.
