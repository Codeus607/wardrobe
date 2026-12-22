#!/usr/bin/env python3
"""Wardrobe worker: runs on the home server, next to ComfyUI and Ollama.

It asks the website for new uploads, and for each one:
  1. keeps the original photo here (DATA_DIR/items/<id>/original.jpg),
  2. has ComfyUI (Qwen Image edit) turn it into a flat, ironed product shot,
  3. cuts the garment out (rembg) into a transparent PNG,
  4. lets a local vision model (Ollama) suggest tags,
  5. sends a web-sized cutout + tags back to the website.

The full-size files stay on this machine; the website only gets a web copy.
Once a day it also saves the website's item list (tags, sizes, outfits) here.
"""
import io
import json
import os
import random
import re
import sys
import time
import traceback
import uuid
from datetime import datetime
from pathlib import Path

import requests
from PIL import Image, ImageOps

SITE = os.environ["SITE_URL"].rstrip("/") + "/api.php"
TOKEN = os.environ["WORKER_TOKEN"]
COMFY = os.environ.get("COMFY_URL", "http://comfyui:8188").rstrip("/")
OLLAMA = os.environ.get("OLLAMA_URL", "http://ollama:11434").rstrip("/")
VISION_MODEL = os.environ.get("VISION_MODEL", "qwen2.5vl:7b")
REMBG_MODEL = os.environ.get("REMBG_MODEL", "birefnet-general")
DATA = Path(os.environ.get("DATA_DIR", "/data"))
POLL = int(os.environ.get("POLL_SECONDS", "20"))
WEB_MAX = 1000  # longest side of the web copy

ITEMS = DATA / "items"
H = {"Authorization": f"Bearer {TOKEN}"}

EDIT_PROMPT = (
    "Turn this photo into a professional online-shop product photo of only the {what}. "
    "Show it laid perfectly flat, front side up, seen straight from above, neatly ironed with no wrinkles or creases, "
    "symmetrical and centred, fully visible with some empty space around it, "
    "on a plain light grey seamless background with soft even studio lighting. "
    "Keep the garment exactly the same: same colour, fabric texture, cut, length, collar, print, logos, text, "
    "buttons, pockets, stitching, rips and wear. Keep the exact shape: never add or remove sleeves, "
    "never change the sleeve length, neckline or fit. "
    "Remove everything that is not the garment: bed, sheets, floor, hands, hangers, cables and other objects."
)
BACK_PROMPT = (
    "This photo shows the BACK of a {what}. Turn it into a professional online-shop product photo of the back of the garment: "
    "laid perfectly flat, back side up, seen straight from above, neatly ironed with no wrinkles or creases, "
    "symmetrical and centred, fully visible with some empty space around it, "
    "on a plain light grey seamless background with soft even studio lighting. "
    "Show the back: no front neckline, no front buttons. Keep the garment exactly the same: same colour, fabric, "
    "print, text, logos and wear. Keep the exact shape: never add or remove sleeves, never change the sleeve length or fit. "
    "Remove everything that is not the garment: bed, floor, hands, hangers and other objects."
)
SHOES_PROMPT = (
    "Turn this photo into a professional online-shop product photo of only the {what}: "
    "clean, side view, centred, fully visible, on a plain light grey seamless background with soft even studio lighting. "
    "Keep them exactly the same: same colour, material, logos, laces and sole. "
    "Remove everything else: floor, feet, hands, boxes and other objects."
)

SIM_SIZE = (832, 1216)
AVATAR_PROMPT = (
    "Create a full-body 3D character of the man shown in the reference images, in the style of a modern life-simulation "
    "video game: stylised soft 3D look, smooth clean shading, slightly simplified features, like a polished game avatar, "
    "not a photo. Keep his recognisable identity: the same face shape, his glasses if he wears them, eyes, nose, his hair "
    "style and hair colour, his beard, skin tone. Make him look fresh and youthful, around 30 years old, and give him an "
    "athletic, fit, slightly muscular build with broad shoulders and a flat stomach. He stands straight facing the camera "
    "in a relaxed confident pose with the arms slightly away from the body, with a friendly expression, wearing a plain "
    "light grey fitted t-shirt and plain light grey shorts, barefoot. Clean studio lighting, plain soft grey background, "
    "the whole body from head to feet visible and centred."
)
SLOT_WORDS = {
    "tops": "{the} from image {n}",
    "mid": "{the} from image {n} worn over the top",
    "outer": "{the} from image {n} worn open over everything",
    "bottom": "{the} from image {n}",
    "dress": "{the} from image {n}",
    "shoes": "{the} from image {n} on his feet",
    "head": "{the} from image {n} on his head",
    "other": "{the} from image {n}",
}
SLOT_ORDER = ["tops", "dress", "mid", "outer", "bottom", "shoes", "head", "other"]

CATEGORIES = [
    "t-shirt", "long-sleeve", "tank top", "polo", "shirt",
    "sweater", "hoodie", "sweatshirt", "cardigan",
    "jacket", "coat", "blazer", "gilet",
    "jeans", "trousers", "chinos", "shorts", "joggers", "skirt", "dress",
    "sneakers", "shoes", "boots", "sandals",
    "cap", "hat", "beanie", "scarf", "belt", "bag", "other",
]
COLORS = ["black", "white", "grey", "navy", "blue", "light blue", "green", "olive", "khaki", "beige",
          "brown", "red", "burgundy", "pink", "purple", "orange", "yellow", "cream", "denim", "multicolour"]
OCCASIONS = ["sport", "lounge", "casual", "going out", "work", "formal"]
TAG_SCHEMA = {
    "type": "object",
    "properties": {
        "name": {"type": "string"},
        "category": {"type": "string", "enum": CATEGORIES},
        "colors": {"type": "array", "items": {"type": "string", "enum": COLORS}},
        "pattern": {"type": "string", "enum": ["solid", "striped", "checked", "printed", "graphic", "logo", "textured", "other"]},
        "material": {"type": "string"},
        "brand": {"type": "string"},
        "occasions": {"type": "array", "items": {"type": "string", "enum": OCCASIONS}},
        "seasons": {"type": "array", "items": {"type": "string", "enum": ["spring", "summer", "autumn", "winter"]}},
        "warmth": {"type": "integer", "minimum": 1, "maximum": 5},
    },
    "required": ["name", "category", "colors", "pattern", "material", "brand", "occasions", "seasons", "warmth"],
}
TAG_PROMPT = (
    "You are cataloguing a piece of clothing from a product photo. Describe ONLY the garment.\n"
    "- name: 2 to 5 words a person would use, e.g. 'Dark green logo tee', 'Light wash straight jeans'\n"
    "- category: the closest one from the list. Legwear (pants, trousers, track pants, sweatpants, jeans, shorts) "
    "is never a top: use jeans, trousers, chinos, joggers (also track pants and sweatpants) or shorts. "
    "long-sleeve means a long-sleeved T-shirt.\n"
    "- colors: main colour first, at most 3\n"
    "- material: your best guess in one or two words (cotton, denim, wool, leather, polyester, linen…)\n"
    "- brand: only if a brand name or logo is clearly readable on the garment, otherwise an empty string\n"
    "- occasions: where it can be worn. sport = gym/running, lounge = at home, casual = everyday out, "
    "going out = evening/bar/date, work = office, formal = suit occasions. "
    "Track pants, nylon sweatpants and gym wear are only sport and lounge.\n"
    "- seasons: when it is comfortable to wear\n"
    "- warmth: 1 = very light (tank top) … 5 = very warm (winter coat)\n"
    "Answer in JSON."
)

TAG_PROMPT_PHOTO = (
    "\nThe first image is the cleaned product photo, the second is the owner's original photo of the same garment: "
    "use the original to read small logos, brand names and labels."
)

_session = None  # rembg session, loaded on first use


def log(*a):
    print(datetime.now().strftime("%H:%M:%S"), *a, flush=True)


# ---------- website ----------

def site_get(action, **params):
    r = requests.get(SITE, params={"w": action, **params}, headers=H, timeout=60)
    r.raise_for_status()
    return r


def site_post(action, data=None, files=None):
    r = requests.post(SITE, params={"w": action}, data=data, files=files, headers=H, timeout=120)
    r.raise_for_status()
    return r.json()


# ---------- ComfyUI ----------

def comfy_upload(src) -> str:
    """src: a file path or a PIL image."""
    if isinstance(src, Image.Image):
        buf = io.BytesIO()
        src.convert("RGB").save(buf, "PNG")
        data = buf.getvalue()
    else:
        data = Path(src).read_bytes()
    r = requests.post(f"{COMFY}/upload/image", files={"image": (f"wardrobe_{uuid.uuid4().hex[:10]}.png", data)},
                      data={"overwrite": "true"}, timeout=60)
    r.raise_for_status()
    return r.json()["name"]


def comfy_edit(srcs, prompt: str, size=None) -> Image.Image:
    """Qwen Image edit. srcs: one or more reference images (paths or PIL images).
    size: (w, h) for a fixed output size, else the size of the first image."""
    if not isinstance(srcs, (list, tuple)):
        srcs = [srcs]
    names = [comfy_upload(x) for x in srcs]
    g = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "qwen_image_2.1_turbo_int8_convrot.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen3vl_8b_int8_convrot.safetensors", "type": "qwen_image", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "qwen_image_2.1_vae_bf16.safetensors"}},
        "4": {"class_type": "QwenImage21Cache", "inputs": {"model": ["1", 0], "device": "auto", "dtype": "default"}},
        "6": {"class_type": "TextEncodeQwenImage21", "inputs": {"clip": ["2", 0], "vae": ["3", 0], "prompt": prompt,
                                                                "negative_prompt": "", "resolution": 1024}},
        "7": {"class_type": "CFGGuider", "inputs": {"model": ["4", 0], "positive": ["6", 0], "negative": ["6", 1], "cfg": 1}},
        "8": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "euler"}},
        "9": {"class_type": "ManualSigmas", "inputs": {"sigmas": "1.0, 0.978453, 0.95418, 0.926626, 0.89508, 0.845148, 0.704534, 0.414568, 0"}},
        "10": {"class_type": "RandomNoise", "inputs": {"noise_seed": random.randint(1, 1 << 40)}},
        "11": {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["10", 0], "guider": ["7", 0], "sampler": ["8", 0],
                                                                 "sigmas": ["9", 0], "latent_image": ["6", 2]}},
        "12": {"class_type": "VAEDecode", "inputs": {"samples": ["11", 0], "vae": ["3", 0]}},
        "13": {"class_type": "SaveImage", "inputs": {"images": ["12", 0], "filename_prefix": "wardrobe/edit"}},
    }
    for n, name in enumerate(names, 1):
        g[f"L{n}"] = {"class_type": "LoadImage", "inputs": {"image": name}}
        g["6"]["inputs"][f"images.image_{n}"] = [f"L{n}", 0]
    if size:
        g["14"] = {"class_type": "EmptyLatentImage", "inputs": {"width": size[0], "height": size[1], "batch_size": 1}}
        g["11"]["inputs"]["latent_image"] = ["14", 0]
    r = requests.post(f"{COMFY}/prompt", json={"prompt": g}, timeout=60)
    if r.status_code != 200:
        raise RuntimeError(f"ComfyUI refused the job: {r.text[:500]}")
    pid = r.json()["prompt_id"]
    deadline = time.time() + 900
    while time.time() < deadline:
        h = requests.get(f"{COMFY}/history/{pid}", timeout=30).json()
        if pid in h:
            out = h[pid].get("outputs", {}).get("13")
            if not out:
                raise RuntimeError("ComfyUI failed: " + json.dumps(h[pid].get("status"))[:500])
            img = out["images"][0]
            b = requests.get(f"{COMFY}/view", params={"filename": img["filename"], "subfolder": img["subfolder"], "type": "output"}, timeout=60)
            b.raise_for_status()
            return Image.open(io.BytesIO(b.content)).convert("RGB")
        time.sleep(2)
    raise RuntimeError("ComfyUI took longer than 15 minutes")


def comfy_free():
    try:
        requests.post(f"{COMFY}/free", json={"unload_models": True, "free_memory": True}, timeout=30)
    except requests.RequestException:
        pass


# ---------- cut-out ----------

def cutout(img: Image.Image) -> Image.Image:
    global _session
    from rembg import new_session, remove
    if _session is None:
        _session = new_session(REMBG_MODEL)
    out = remove(img, session=_session)
    bbox = out.getchannel("A").point(lambda a: 255 if a > 16 else 0).getbbox()
    if not bbox:
        raise RuntimeError("the cut-out came back empty")
    out = out.crop(bbox)
    pad = round(max(out.size) * 0.03)
    canvas = Image.new("RGBA", (out.width + 2 * pad, out.height + 2 * pad), (0, 0, 0, 0))
    canvas.paste(out, (pad, pad))
    return canvas


def web_copy(img: Image.Image, fmt: str, quality: int, size: int = WEB_MAX) -> bytes:
    img = img.copy()
    img.thumbnail((size, size), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, fmt, quality=quality, method=6) if fmt == "WEBP" else img.save(buf, fmt, quality=quality)
    return buf.getvalue()


# ---------- tagging ----------

def tag(img_rgba: Image.Image, original: Path = None) -> dict:
    import base64
    flat = Image.new("RGB", img_rgba.size, "white")
    flat.paste(img_rgba, mask=img_rgba.getchannel("A"))
    images = [flat]
    if original:
        images.append(Image.open(original).convert("RGB"))
    b64 = []
    for im in images:
        im = im.copy()
        im.thumbnail((1024, 1024))
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=90)
        b64.append(base64.b64encode(buf.getvalue()).decode())
    r = requests.post(f"{OLLAMA}/api/chat", timeout=600, json={
        "model": VISION_MODEL, "stream": False, "format": TAG_SCHEMA, "keep_alive": "1m",
        "options": {"temperature": 0.1},
        "messages": [{"role": "user", "content": TAG_PROMPT + (TAG_PROMPT_PHOTO if original else ""), "images": b64}],
    })
    r.raise_for_status()
    t = json.loads(r.json()["message"]["content"])
    t["colors"] = [c for c in t.get("colors", []) if c in COLORS][:3]
    t["warmth"] = min(5, max(1, int(t.get("warmth", 3))))
    t["occasions"] = [o for o in t.get("occasions", []) if o in OCCASIONS]
    t["brand"] = (t.get("brand") or "").strip()[:40]
    if t.get("category") not in CATEGORIES:
        t["category"] = "other"
    fix_category(t)
    return t


# the model's own name is usually right even when its category is not: the name wins.
# Order matters: outerwear and specific words first ("jean jacket" is a jacket, "polo shirt" a polo).
NAME_HINTS = [
    (r"blazer|sport coat|suit jacket", "blazer"), (r"jacket|bomber|windbreaker|anorak", "jacket"),
    (r"coat|parka|trench", "coat"), (r"gilet|vest|bodywarmer", "gilet"), (r"hoodie|hooded", "hoodie"),
    (r"sweatshirt|crewneck", "sweatshirt"), (r"cardigan", "cardigan"), (r"sweater|jumper|knit|pullover", "sweater"),
    (r"track ?pants?|sweat ?pants?|joggers?|jogging", "joggers"), (r"jeans?\b", "jeans"), (r"chinos?", "chinos"),
    (r"\bshorts\b", "shorts"), (r"pants|trousers|slacks", "trousers"), (r"skirt", "skirt"), (r"dress\b", "dress"),
    (r"tank|sleeveless|singlet", "tank top"), (r"polo", "polo"), (r"long[- ]sleeve", "long-sleeve"),
    (r"\btee\b|t-shirt|tshirt", "t-shirt"), (r"shirt", "shirt"),
    (r"sneakers?|trainers?", "sneakers"), (r"boots?\b", "boots"), (r"sandals?|slides?", "sandals"),
    (r"beanie", "beanie"), (r"\bcap\b", "cap"),
]


def fix_category(t: dict) -> None:
    name = t.get("name", "").lower()
    for pattern, cat in NAME_HINTS:
        if re.search(pattern, name):
            t["category"] = cat
            return


def ollama_unload():
    try:
        requests.post(f"{OLLAMA}/api/generate", json={"model": VISION_MODEL, "keep_alive": 0}, timeout=60)
    except requests.RequestException:
        pass


# ---------- jobs ----------

def item_dir(i: int) -> Path:
    d = ITEMS / str(i)
    d.mkdir(parents=True, exist_ok=True)
    return d


def fetch_original(job) -> Path:
    d = item_dir(job["id"])
    orig = d / "original.jpg"
    if job["kind"] == "new" or not orig.exists():
        r = site_get("raw", id=job["id"])
        img = ImageOps.exif_transpose(Image.open(io.BytesIO(r.content))).convert("RGB")
        if orig.exists():  # a new photo for an existing item: keep the old one
            orig.rename(d / f"original-{int(time.time())}.jpg")
        img.save(orig, "JPEG", quality=95)
    return orig


def make_images(job) -> Image.Image:
    """Steps 1-3. Returns the full-size cut-out (also saved here)."""
    d = item_dir(job["id"])
    orig = fetch_original(job)
    if job["mode"] == "cutout":
        clean = Image.open(orig).convert("RGB")
    else:
        cat = job.get("category") or ""
        shoes = cat in ("sneakers", "shoes", "boots", "sandals")
        what = cat if cat and cat != "other" else ("pair of shoes" if shoes else "garment")
        prompt = (SHOES_PROMPT if shoes else BACK_PROMPT if job.get("back") else EDIT_PROMPT).format(what=what)
        if job.get("hint"):
            prompt += " Also: " + job["hint"].strip()
        clean = comfy_edit(orig, prompt)
    clean.save(d / "clean.png")
    cut = cutout(clean)
    cut.save(d / "cutout.png")
    return cut


def on_white(path: Path) -> Image.Image:
    c = Image.open(path).convert("RGBA")
    bg = Image.new("RGBA", c.size, "white")
    bg.alpha_composite(c)
    return bg.convert("RGB")


def make_avatar(job):
    d = DATA / "avatar"
    photos = d / "photos"
    if job["photos"]:  # new photos: keep the old ones aside
        if photos.exists():
            photos.rename(d / f"photos-{int(time.time())}")
        photos.mkdir(parents=True)
        for n in range(1, job["photos"] + 1):
            r = site_get("avatar_raw", n=n)
            ImageOps.exif_transpose(Image.open(io.BytesIO(r.content))).convert("RGB").save(photos / f"photo-{n}.jpg", quality=95)
    refs = sorted(photos.glob("photo-*.jpg"))
    if not refs:
        raise RuntimeError("no photos of you on the home server: upload some first")
    prompt = AVATAR_PROMPT + (" Also: " + job["hint"].strip() if job.get("hint") else "")
    img = comfy_edit(refs, prompt, SIM_SIZE)
    if (d / "avatar.png").exists():
        (d / "history").mkdir(exist_ok=True)
        (d / "avatar.png").rename(d / "history" / f"avatar-{int(time.time())}.png")
    img.save(d / "avatar.png")
    return img


def make_render(job):
    avatar = DATA / "avatar" / "avatar.png"
    if not avatar.exists():
        raise RuntimeError("make your Sim first")
    items = sorted(job["items"], key=lambda i: SLOT_ORDER.index(i["slot"]) if i["slot"] in SLOT_ORDER else 99)
    refs, parts = [Image.open(avatar).convert("RGB")], []
    for it in items:
        cut = item_dir(it["id"]) / "cutout.png"
        if not cut.exists():
            raise RuntimeError(f"no picture for item {it['id']} on the home server")
        refs.append(on_white(cut))
        desc = " ".join(filter(None, ["/".join(it.get("colors", [])[:2]), it.get("name") or it.get("category") or "garment"]))
        parts.append(SLOT_WORDS.get(it["slot"], SLOT_WORDS["other"]).format(the="the " + desc, n=len(refs)))
    slots = {i["slot"] for i in items}
    if "shoes" not in slots:
        parts.append("plain white sneakers")
    if not slots & {"tops", "dress", "mid", "outer"}:
        parts.append("his plain light grey t-shirt")
    if not slots & {"bottom", "dress"}:
        parts.append("his plain light grey shorts")
    prompt = (
        "Dress the character from image 1 in these clothes: " + "; ".join(parts) + ". "
        "Keep the character exactly the same: same face, glasses, hair, beard, body, proportions, pose, stylised 3D game "
        "style, lighting and plain grey background. Copy each garment faithfully from its image: same colour, fabric, "
        "pattern, print, logos, cut and details, fitted naturally to his body. Whole body from head to feet visible."
    )
    if job.get("hint"):
        prompt += " Also: " + job["hint"].strip()
    img = comfy_edit(refs, prompt, SIM_SIZE)
    out = DATA / "renders"
    out.mkdir(exist_ok=True)
    img.save(out / f"{job['id']}.png")
    return img


def sim_jobs(data):
    """Avatar and outfit renders: GPU work, done before the GPU goes to the tagger."""
    if data.get("avatar"):
        try:
            site_post("avatar_claim")
            t = time.time()
            img = make_avatar(data["avatar"])
            site_post("avatar_result", files={"avatar": ("avatar.webp", web_copy(img, "WEBP", 88, 1400), "image/webp")})
            log(f"new Sim ready in {time.time() - t:.0f} s")
        except Exception as e:
            traceback.print_exc()
            site_post("avatar_fail", {"error": str(e)[:300]})
    for job in data.get("renders", []):
        try:
            site_post("render_claim", {"id": job["id"]})
            t = time.time()
            img = make_render(job)
            site_post("render_result", {"id": job["id"]}, files={"render": ("render.webp", web_copy(img, "WEBP", 88, 1400), "image/webp")})
            log(f"outfit render {job['id']} ready in {time.time() - t:.0f} s")
        except Exception as e:
            traceback.print_exc()
            site_post("render_fail", {"id": job["id"], "error": str(e)[:300]})


def process(jobs):
    done = []
    for job in jobs:
        try:
            site_post("claim", {"id": job["id"]})
            log(f"item {job['id']}: {job['kind']} ({job['mode']})")
            t = time.time()
            done.append((job, make_images(job)))
            log(f"item {job['id']}: image ready in {time.time() - t:.0f} s")
        except Exception as e:
            traceback.print_exc()
            report_fail(job, e)
    if not done:
        return
    comfy_free()  # give the GPU to the vision model
    for job, cut in done:
        try:
            tags = {}
            if job.get("tag"):
                t = time.time()
                tags = tag(cut, item_dir(job["id"]) / "original.jpg")
                log(f"item {job['id']}: tagged in {time.time() - t:.0f} s: {tags.get('name')}")
            orig = Image.open(item_dir(job["id"]) / "original.jpg")
            site_post("result", {"id": job["id"], "tags": json.dumps(tags)}, files={
                "cutout": ("cutout.webp", web_copy(cut, "WEBP", 88), "image/webp"),
                "photo": ("photo.jpg", web_copy(orig, "JPEG", 80, 600), "image/jpeg"),
            })
        except Exception as e:
            traceback.print_exc()
            report_fail(job, e)
    ollama_unload()


def report_fail(job, e):
    try:
        site_post("fail", {"id": job["id"], "error": str(e)[:300]})
    except Exception:
        traceback.print_exc()


# ---------- daily backup of the item list ----------

def backup():
    stamp = DATA / "backups" / f"wardrobe-{datetime.now():%Y-%m-%d}.json"
    if stamp.exists():
        return
    stamp.parent.mkdir(parents=True, exist_ok=True)
    data = site_get("export").json()
    tmp = stamp.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False))
    tmp.rename(stamp)
    (DATA / "wardrobe.json").write_text(json.dumps(data, indent=1, ensure_ascii=False))
    # items deleted on the website: move their files aside, never delete them
    live = {str(i["id"]) for i in data["items"]}
    trash = DATA / "trash"
    for d in ITEMS.glob("*"):
        if d.is_dir() and d.name not in live:
            trash.mkdir(exist_ok=True)
            d.rename(trash / f"{d.name}-{int(time.time())}")
            log(f"item {d.name} was deleted on the website: files moved to trash/")
    for old in sorted(stamp.parent.glob("wardrobe-*.json"))[:-60]:
        old.unlink()
    log("saved the daily backup of the item list")


def main():
    ITEMS.mkdir(parents=True, exist_ok=True)
    log(f"wardrobe worker started: {SITE}, vision {VISION_MODEL}, cut-out {REMBG_MODEL}")
    while True:
        try:
            data = site_get("jobs").json()
            jobs = data["jobs"]
            if data.get("avatar") or data.get("renders"):
                sim_jobs(data)
                if not jobs:
                    comfy_free()
                continue
            if jobs:
                process(jobs)
                continue  # look again straight away: more may have arrived
            backup()
        except requests.RequestException as e:
            log("website unreachable:", e)
        except Exception:
            traceback.print_exc()
        time.sleep(POLL)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "test":
        # local test without the website: wardrobe_worker.py test photo.jpg [cutout]
        src = Path(sys.argv[2])
        mode = sys.argv[3] if len(sys.argv) > 3 else "clean"
        ITEMS.mkdir(parents=True, exist_ok=True)
        d = item_dir(0)
        Image.open(src).convert("RGB").save(d / "original.jpg")
        t = time.time()
        cut = make_images({"id": 0, "kind": "redo", "mode": mode, "back": len(sys.argv) > 4, "category": sys.argv[4] if len(sys.argv) > 4 else ""})
        log(f"image {time.time() - t:.0f} s")
        comfy_free()
        t = time.time()
        print(json.dumps(tag(cut, d / "original.jpg"), indent=1))
        log(f"tags {time.time() - t:.0f} s")
        ollama_unload()
    else:
        main()
