#!/usr/bin/env python3
"""Build the loadable / Chrome-store copy of Rekey from THIS folder (the only source).

Usage:  python3 build.py
Output: rekey-chrome-store/   (load this folder in chrome://extensions)
        rekey-chrome-store.zip (upload this to the Chrome Web Store)

It refuses to build if any file the extension needs is missing, so the
store copy can never silently drift from the tested source again.
"""
import json, os, re, shutil, sys, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "rekey-chrome-store")
ZIP = OUT + ".zip"
SKIP_PREFIX = ("test-", "test.")

def runtime_files():
    """Start from the manifest and follow every reference (html src, js imports)."""
    man = json.load(open(os.path.join(HERE, "manifest.json")))
    todo = {"manifest.json", man["background"]["service_worker"], man["action"]["default_popup"],
            man["options_ui"]["page"]}
    todo |= set(man["icons"].values())
    for cs in man.get("content_scripts", []):
        todo |= set(cs["js"])
    for w in man.get("web_accessible_resources", []):
        todo |= set(w["resources"])
    seen, missing = set(), []
    while todo:
        f = todo.pop()
        if f in seen:
            continue
        seen.add(f)
        p = os.path.join(HERE, f)
        if not os.path.isfile(p):
            missing.append(f); continue
        if f.endswith(".css"):
            todo |= set(re.findall(r"url\(([\w./-]+)\)", open(p, encoding="utf-8").read()))
        if f.endswith((".js", ".html")):
            txt = open(p, encoding="utf-8").read()
            refs = re.findall(r"""(?:from|import)\s*\(?\s*['"]\./([^'"]+)['"]""", txt)
            refs += re.findall(r"""src=["']([^"':]+)["']""", txt)
            refs += re.findall(r"""getURL\(\s*['"]([^'"]+)['"]""", txt)
            refs += re.findall(r"""href=["']([\w./-]+\.(?:html|css))["']""", txt)
            refs += re.findall(r"""url: ['"]([\w./-]+\.html)['"]""", txt)  # the hidden page that clears the clipboard
            for r in refs:
                r = r.lstrip("./")
                if re.fullmatch(r"[\w./-]+\.(js|html|css|png|svg|json)", r) and not r.startswith(SKIP_PREFIX):
                    todo.add(r)
    return man["version"], sorted(seen), missing

def main():
    version, files, missing = runtime_files()
    if missing:
        sys.exit("BUILD FAILED, missing files: " + ", ".join(missing))
    if os.path.isdir(OUT):
        shutil.rmtree(OUT)
    for f in files:
        dst = os.path.join(OUT, f)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy2(os.path.join(HERE, f), dst)
    if os.path.exists(ZIP):
        os.remove(ZIP)
    with zipfile.ZipFile(ZIP, "w", zipfile.ZIP_DEFLATED) as z:
        for f in files:
            z.write(os.path.join(OUT, f), f)
    built = json.load(open(os.path.join(OUT, "manifest.json")))["version"]
    assert built == version, "version mismatch"
    print(f"BUILT Rekey {version}: {len(files)} files -> rekey-chrome-store/ and rekey-chrome-store.zip")
    for f in files:
        print("  " + f)

if __name__ == "__main__":
    main()
