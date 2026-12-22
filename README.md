# Wardrobe

A private, self-hosted digital wardrobe. Photograph each piece of clothing with your phone, however wrinkled. A worker on your home server turns every photo into a clean, ironed-looking product shot, cuts it out, and suggests tags. Then a 3D game-style Sim of you, made from your own photos, wears any outfit you pick from your real clothes.

Everything runs locally: image editing in ComfyUI, tagging with a vision model in Ollama. No paid APIs.

## How it works

```
phone ──upload──▶ website (PHP + SQLite)  ◀──polls every 20 s── home-server worker (Docker)
                  raw photo waits in a queue                       ├─ keeps the original
                                                                    ├─ ComfyUI: Qwen Image edit → flat, ironed product shot
                                                                    ├─ rembg (BiRefNet): cut-out with transparent background
                                                                    ├─ Ollama qwen2.5vl: name, category, colours, brand, occasion…
                  web copy + tags  ◀────────────────────────────────┘
```

- **The home server is the master copy.** Originals, the AI product shots and the full-size cut-outs stay in the worker's data folder. The website only keeps a web copy (≤ 1000 px WebP cut-out and a small copy of your photo), so the app still works when the home server is off.
- The website never calls the home server: the worker polls it with a token, so the home server needs no open ports.
- New uploads wait in the queue while the home server is offline and are processed when it comes back.

## Using it

1. **+ add**: take or choose photos (several at once). Choose *iron it with AI* (product shot) or *just cut it out*.
2. **review**: each processed item shows the cut-out, your original photo and the suggested tags. Set the size (quick M / L buttons), fix anything wrong, then *looks good ✓*.
   - **more… → iron again**, optionally with a hint for the AI ("keep the rip on the left knee").
   - **just cut out my photo** if the AI changed a detail you care about.
   - **front and back**: upload both photos, then on the back photo tap *is the back of…* and pick the front. Or open an item and use *add back photo*.
3. **closet**: everything, filtered by type, searchable (colour, brand, size, occasion…).
4. **dress up**: the first time, upload 1–3 full-body photos of yourself: the home server turns them into your Sim (stylised 3D game character, same face/glasses/hair/beard). Then pick a top, sweater, jacket, bottom, shoes, hat from your closet and tap **✨ dress me**: about a minute later your Sim wears exactly those pieces. Save it as an outfit (saved outfits keep their picture, so browsing them is instant), or **↻ regenerate** with a note ("tuck the shirt in"). No shoes picked = plain white sneakers. **my sim** at the bottom: regenerate your Sim with a note ("less muscular") or from new photos.

Tags: name, category, size, brand, material, colour, occasion (sport / lounge / casual / going out / work / formal), season, warmth (1–5), notes. The AI fills in the empty ones the first time. Your edits are never overwritten.

## Layout

| Path | What |
|---|---|
| `public/` | the web app, deployed to the subdomain folder |
| `public/api.php` | JSON API for the app and the worker |
| `worker/` | the home-server worker: `wardrobe_worker.py`, Dockerfile, compose file |
| `deploy.sh` | rsync `public/` to the server |

## Hosting the website

PHP 8.1+ with pdo_sqlite, HTTPS, and a private data folder outside the web root. `config.php` sits next to `api.php` and is written by `deploy.sh` on the first deploy:

```php
<?php
define("DATA_DIR", "/home/you/wardrobe-data");
define("AUTH_FILE", "/home/you/fitness-data/auth.json"); // password file (shared with the fitness app)
define("TIMEZONE", "Europe/Brussels");
define("WORKER_TOKEN", "64 hex characters");           // the worker's key
```

## Running the worker

Needs Docker, ComfyUI with the Qwen Image 2.1 edit models (`qwen_image_2.1_turbo_int8_convrot`, `qwen3vl_8b_int8_convrot`, `qwen_image_2.1_vae_bf16`), and Ollama with `qwen2.5vl:7b` (`ollama pull qwen2.5vl:7b`). Both must be on the same Docker network (`ollama_ollama-net` in the compose file).

```sh
cd worker
cp .env.example .env    # set SITE_URL and WORKER_TOKEN (from config.php)
docker compose up -d --build
docker compose logs -f
```

Data goes to `/opt/docker/appdata/wardrobe` (change with `WARDROBE_DATA`):

- `items/<id>/original.jpg`, `clean.png` (AI product shot), `cutout.png` (full-size transparent)
- `wardrobe.json` + `backups/wardrobe-YYYY-MM-DD.json`: the item list with all tags and outfits, saved daily (60 days)
- `trash/`: files of items deleted in the app (moved here, never deleted)
- `avatar/photos/` (your photos), `avatar/avatar.png` (your Sim) + `avatar/history/`, `renders/<id>.png` (outfit pictures)

Speed on an RTX 4060: about 30–60 s per photo for the product shot plus a few seconds for tags; 50–90 s for your Sim in an outfit (the avatar plus each garment's cut-out go to Qwen Image edit as reference images). While a batch runs the worker frees ComfyUI's VRAM before tagging, so the vision model fits.

Test without the website: `docker compose run --rm wardrobe-worker python /app/wardrobe_worker.py test /data/photo.jpg`
