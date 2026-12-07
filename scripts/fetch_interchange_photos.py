import json
import os
import urllib.parse
import urllib.request
from PIL import Image

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(BASE_DIR, "assets", "interchanges")
os.makedirs(OUT_DIR, exist_ok=True)

HEADERS = {"User-Agent": "CS2PlanUrbanGuide/1.0 (https://github.com/cs2-plan; urbanplan@example.org) Python-urllib/3"}

TARGETS = {
    "trumpet": {
        "titles": [
            "File:BIAL trumpet interchange.JPG",
        ],
        "search": "trumpet interchange aerial OR autobahndreieck",
    },
    "roundabout_asym": {
        "titles": [
            "File:Place Charles de Gaulle, Paris 2012.jpg",
            "File:Aerial view of the Arc de Triomphe, Paris.jpg",
        ],
        "search": "roundabout aerial view",
    },
}


def api_get(params):
    url = "https://commons.wikimedia.org/w/api.php?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def get_thumb_url_for_title(title):
    data = api_get({
        "action": "query",
        "titles": title,
        "prop": "imageinfo",
        "iiprop": "url|mime|size",
        "iiurlwidth": 1100,
        "format": "json",
    })
    pages = data.get("query", {}).get("pages", {})
    for p in pages.values():
        if "imageinfo" in p:
            info = p["imageinfo"][0]
            mime = info.get("mime", "")
            if mime in ("image/jpeg", "image/png"):
                return info.get("thumburl") or info.get("url"), p.get("title", title)
    return None, None


def search_best_photo(query):
    data = api_get({
        "action": "query",
        "generator": "search",
        "gsrnamespace": 6,
        "gsrsearch": query + " filetype:bitmap",
        "gsrlimit": 12,
        "prop": "imageinfo",
        "iiprop": "url|mime|size",
        "iiurlwidth": 1100,
        "format": "json",
    })
    pages = list(data.get("query", {}).get("pages", {}).values())
    # Prefer landscape photos >= 800px wide
    candidates = []
    for p in pages:
        if "imageinfo" not in p:
            continue
        info = p["imageinfo"][0]
        mime = info.get("mime", "")
        w, h = info.get("width", 0), info.get("height", 0)
        t = p.get("title", "")
        if mime == "image/jpeg" and w >= 700 and h >= 400 and "map" not in t.lower() and "diagram" not in t.lower():
            candidates.append((w / max(h, 1), w, info.get("thumburl") or info.get("url"), t))
    candidates.sort(key=lambda x: (-abs(1.5 - x[0]), x[1]), reverse=True)
    if candidates:
        return candidates[0][2], candidates[0][3]
    return None, None


def download_image(url, out_path):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=25) as resp:
        data = resp.read()
    with open(out_path, "wb") as f:
        f.write(data)
    im = Image.open(out_path)
    im.verify()
    im = Image.open(out_path)
    return im.size


def main():
    meta = {}
    for key, cfg in TARGETS.items():
        url, title = None, None
        for t in cfg["titles"]:
            url, title = get_thumb_url_for_title(t)
            if url:
                break
        if not url:
            url, title = search_best_photo(cfg["search"])
        if not url:
            print(f"[MISS] {key}")
            continue
        out_path = os.path.join(OUT_DIR, f"{key}.jpg")
        size = download_image(url, out_path)
        meta[key] = {"file": f"{key}.jpg", "sourceTitle": title, "size": size}
        print(f"[OK] {key:16s} -> {out_path} {size} ({title})")

    with open(os.path.join(OUT_DIR, "sources.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
