"""Rebuild the variable UI subset. Full original remains available for other text."""
from pathlib import Path
from fontTools import subset
from fontTools.ttLib import TTFont

fonts = Path("public/fonts")
font = TTFont(fonts / "MPLUS2-Variable.woff2")
chars = set()
for path in sorted(Path("src").rglob("*.tsx")):
    if not {"_legacy_pages", "_archive"}.intersection(path.parts):
        chars.update(path.read_text(encoding="utf-8"))
options = subset.Options()
options.name_IDs = ["*"]
options.name_languages = ["*"]
options.layout_features = ["*"]
job = subset.Subsetter(options)
job.populate(unicodes={ord(c) for c in chars if ord(c) >= 128})
job.subset(font)
font.recalcTimestamp = False
font.save(fonts / "MPLUS2-UI.woff2")
