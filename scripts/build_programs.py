"""Generate the local Apps Script seed using only the program names from Planeación."""

import argparse
from hashlib import sha256
import json
from pathlib import Path, PurePosixPath
import unicodedata
from xml.etree import ElementTree as ET
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "docs" / "fuentes" / "programasCarreras.xlsx"
OUTPUT = ROOT / "src" / "Programs.gs"
S = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
CELLS = [f"A{row}" for row in range(1, 22)]


def normalize(name):
    decomposed = unicodedata.normalize("NFKD", name)
    unaccented = "".join(char for char in decomposed if not unicodedata.category(char).startswith("M"))
    return " ".join(unaccented.lower().split())


def read_programs():
    with ZipFile(SOURCE) as file:
        book = ET.fromstring(file.read("xl/workbook.xml"))
        sheet = next(item for item in book.find(S + "sheets") if item.get("name") == "Hoja1")
        rels = ET.fromstring(file.read("xl/_rels/workbook.xml.rels"))
        target = next(relative.attrib["Target"] for relative in rels if relative.get("Id") == sheet.get(R + "id"))
        worksheet = target.lstrip("/") if target.startswith("/") else str(PurePosixPath("xl") / target)
        cells = ET.fromstring(file.read(worksheet)).iter(S + "c")
        shared = [
            "".join(section.text or "" for section in item.iter(S + "t"))
            for item in ET.fromstring(file.read("xl/sharedStrings.xml"))
        ] if "xl/sharedStrings.xml" in file.namelist() else []

    by_cell = {}
    for cell in cells:
        ref = cell.get("r")
        if ref not in CELLS:
            continue
        value = cell.findtext(S + "v")
        if cell.find(S + "f") is not None or cell.get("t") not in ("s", "inlineStr"):
            raise ValueError(f"{ref}: se esperaba un nombre literal.")
        by_cell[ref] = shared[int(value)] if cell.get("t") == "s" else "".join(
            section.text or "" for section in cell.iter(S + "t")
        )
    seen = set()
    for ref in CELLS:
        name = by_cell.get(ref)
        key = normalize(name) if name else ""
        if not key or key in seen:
            raise ValueError(f"{ref}: nombre ausente o duplicado tras normalizar.")
        seen.add(key)
        yield {"id": "prog-" + sha256(key.encode("utf-8")).hexdigest()[:24], "name": name}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="comprueba la semilla sin modificarla")
    args = parser.parse_args()
    programs = list(read_programs())
    records = [f"    {json.dumps(record, ensure_ascii=False, separators=(',', ':'))}," for record in programs]
    rendered = "\n".join([
        "// Generado por scripts/build_programs.py desde programasCarreras.xlsx, Hoja1!A1:A21.",
        "function siacProgramSeed_() {",
        "  return [",
        *records,
        "  ];",
        "}",
        "",
    ])
    if args.check:
        if not OUTPUT.is_file() or OUTPUT.read_text(encoding="utf-8") != rendered:
            raise SystemExit("La semilla no coincide; no se realizaron cambios.")
    else:
        OUTPUT.write_text(rendered, encoding="utf-8", newline="\n")
    print(f"{len(programs)} nombres de Hoja1!A1:A21, sin duplicados normalizados.")


if __name__ == "__main__":
    main()
