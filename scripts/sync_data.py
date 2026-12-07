import json
import os

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(BASE_DIR, "data")

DATASETS = [
    ("strategy", "CS2_STRATEGY"),
    ("traffic", "CS2_TRAFFIC"),
    ("zoning", "CS2_ZONING"),
]


def main():
    for name, js_var in DATASETS:
        jp = os.path.join(DATA_DIR, f"{name}.json")
        jsp = os.path.join(DATA_DIR, f"{name}.js")
        if not os.path.exists(jp):
            print(f"Skip missing: {jp}")
            continue
        with open(jp, "r", encoding="utf-8") as f:
            data = json.load(f)
        with open(jsp, "w", encoding="utf-8") as f:
            f.write(f"window.{js_var} = ")
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write(";\n")
        print(f"Synced {name}.json -> {name}.js")


if __name__ == "__main__":
    main()
