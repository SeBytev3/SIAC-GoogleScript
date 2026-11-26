"""Build the pilot's versioned catalog from the three local DOCX sources."""

import argparse
import json
from pathlib import Path
import re
from xml.etree import ElementTree as ET
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
HEADING = re.compile(r"(?:Heading|Ttulo)([123])$")
ASPECTS = re.compile(r"aspectos(?: por evaluar)?\s*[:.]?$", re.I)
RESULTS = re.compile(r"^2\.2\.\d+\.?\s+(Condición|Factor)\s", re.I)
SOURCES = (
    ("situacional-2025", "Informe situacional", "Plantilla informe situacional para programas 2025.docx", None),
    ("condiciones-2025", "Autoevaluación de condiciones de calidad", "Macroestructura evaluación de programas condiciones de calidad 2025.docx", None),
    ("alta-2025", "Autoevaluación de alta calidad", "Macroestructura evaluación de programas alta calidad 2025.docx",
     "Acuerdo 02 de 2020 (referencia de la plantilla)"),
)


def paragraphs(name):
    with ZipFile(ROOT / "docs" / "fuentes" / name) as file:
        doc = ET.fromstring(file.read("word/document.xml"))
    for number, paragraph in enumerate(doc.iter(W + "p"), 1):
        style = paragraph.find(f"{W}pPr/{W}pStyle")
        parts = []
        for item in paragraph.iter():
            if item.tag == W + "t":
                parts.append(item.text or "")
            elif item.tag in (W + "tab", W + "br"):
                parts.append(" ")
        text = " ".join("".join(parts).split())
        if text:
            yield number, style.get(W + "val", "") if style is not None else "", text


def section_catalog(source):
    version, title, filename, reference = source
    result = {"id": version, "title": title, "year": 2025, "source": filename,
              "validity": None, "applicationStatus": "unconfirmed"}
    if reference:
        result["normativeReference"] = reference
    nodes = []
    general = {"chapter": None, "program": None, "results": None, "group": None}
    subject = None
    in_aspects = False
    qualifier = None
    aspect_number = 0

    def add(key, parent, label, kind, paragraph, guidance=None):
        node = {"id": key, "parentId": parent, "title": label, "kind": kind, "sourceParagraph": paragraph}
        if guidance:
            node["guidance"] = guidance
        nodes.append(node)
        return key

    for number, style, raw in paragraphs(filename):
        heading = HEADING.fullmatch(style)
        if in_aspects and not heading and not raw.upper().startswith("FUENTES DE VERIFICACI"):
            if raw == "Para programas profesionales universitarios:":
                qualifier = raw
                continue
            aspect_number += 1
            add(f"{subject}-aspecto-{aspect_number}", subject, f"Aspecto {aspect_number}", "aspect", number,
                f"{qualifier} {raw}" if qualifier else raw)
            qualifier = None
            continue
        if ASPECTS.fullmatch(raw) and subject:
            in_aspects, aspect_number, qualifier = True, 0, None
            continue
        if not heading:
            in_aspects = False
            continue
        in_aspects = False
        subject = None
        text = re.sub(r" +[Xx]{3,}\b", "", raw.lstrip("… "))
        if text.startswith("(este numeral aplica"):
            continue
        key = f"p{number}"
        match = RESULTS.match(text)
        level = int(heading.group(1))
        if level == 1:
            general = dict(chapter=add(key, None, text, "chapter", number),
                           program=None, results=None, group=None)
        elif match:
            kind = {"condición": "condition", "factor": "factor"}[match.group(1).lower()]
            general["group"] = add(key, general["results"], text, kind, number)
        elif level == 3:
            kind = "criterion" if text.startswith("Criterio ") else "characteristic"
            subject = add(key, general["group"], text, kind, number)
        elif text == "Aspectos generales del programa":
            general["program"] = add(key, general["chapter"], text, "section", number)
        elif re.match(r"^2\.2\s+Resultados", text):
            general["results"] = add(key, general["chapter"], text, "section", number)
        else:
            if text.startswith(("Pertinencia,", "Autorregulación")):
                general["program"] = None
            add(key, general["program"] or general["chapter"], text, "section", number)

    result["nodes"] = nodes
    return result


def render(catalog):
    def encode(value):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

    lines = [
        "// Generado desde docs/fuentes por scripts/build_catalog.py. No editar manualmente.",
        "function siacCatalog_() {",
        "  return [",
    ]
    for macro in catalog:
        lines.extend(("    {", *(f"      {key}: {encode(value)}," for key, value in macro.items() if key != "nodes"),
                      "      nodes: ["))
        lines.extend("        " + encode(node) + "," for node in macro["nodes"])
        lines.extend(("      ],", "    },"))
    return "\n".join([*lines, "  ];", "}", ""])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="comprueba que el catálogo coincide con las fuentes")
    args = parser.parse_args()
    path = ROOT / "src" / "Catalog.gs"
    catalog = [section_catalog(source) for source in SOURCES]
    text = render(catalog)
    if args.check:
        if not path.is_file() or path.read_text(encoding="utf-8") != text:
            raise SystemExit("El catálogo no coincide; no se realizaron cambios.")
    else:
        path.write_text(text, encoding="utf-8", newline="\n")
    for macro in catalog:
        print(f"{macro['id']}: {len(macro['nodes'])} secciones")


if __name__ == "__main__":
    main()
