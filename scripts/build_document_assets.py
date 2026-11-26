"""Derive structural export metadata and the untouched UCC/SIAC lockup from local DOCX files."""

import argparse
import base64
from collections import defaultdict
from hashlib import sha256
import json
import re
import unicodedata
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from build_catalog import ROOT, SOURCES, W, section_catalog


CAPTION = re.compile(r"^Tabla\s+(?:\d+|X+)(?:[.:]|\s|$)", re.I)
RATING = re.compile(r"\bValoraci[oó]n\s+(Factor|Condici[oó]n)\s+(\d+)\b", re.I)
LEADING_NUMBER = re.compile(r"^(\d+(?:\.\d+)*)\.?\s+")
LOGO_HASH = "9f6ceb5afaf8540bda9fa9dc60283e886e1169d50d25be5bdc14a34b3cbe580e"
OUTPUT = ROOT / "src" / "DocumentAssets.gs"


def text(element):
    parts = []
    for child in element.iter():
        if child.tag == W + "t":
            parts.append(child.text or "")
        elif child.tag in (W + "tab", W + "br"):
            parts.append(" ")
    return " ".join("".join(parts).split())


def style(paragraph):
    item = paragraph.find(f"{W}pPr/{W}pStyle")
    return item.get(W + "val", "") if item is not None else ""


def normalized_title(raw):
    raw = LEADING_NUMBER.sub("", raw.lstrip("… "))
    raw = re.sub(r"\bX{2,}\b", "", raw, flags=re.I)
    letters = unicodedata.normalize("NFKD", raw)
    return " ".join(re.findall(r"[a-z0-9]+", "".join(
        char.lower() for char in letters if not unicodedata.category(char).startswith("M")
    )))


def toc_numbers(body):
    numbers = defaultdict(set)
    for paragraph in body.iter(W + "p"):
        if not re.fullmatch(r"(?:TDC|TOC)[1-3]", style(paragraph)):
            continue
        segments = [""]
        for item in paragraph.iter():
            if item.tag == W + "tab":
                segments.append("")
            elif item.tag == W + "t":
                segments[-1] += item.text or ""
        segments = [segment.strip() for segment in segments if segment.strip()]
        if not segments or not re.fullmatch(r"\d+", segments[-1]):
            continue
        title = " ".join(segments[:-1])
        explicit = LEADING_NUMBER.match(title)
        numbers[normalized_title(title)].add(explicit.group(1) if explicit else "")
    return {label: next(iter(values)) for label, values in numbers.items() if len(values) == 1}


def headers_for(table, has_caption):
    grid = table.find(W + "tblGrid")
    width = len(grid.findall(W + "gridCol")) if grid is not None else 0
    rows = table.findall(W + "tr")
    if width < 1 or not rows:
        raise ValueError("La estructura de una tabla requiere revisión manual.")
    # Captions identify intentionally tabular content. For other grids only use
    # explicit header rows: the first cell can otherwise contain example prose.
    header = rows[0] if has_caption else next(
        (row for row in rows if row.find(f"{W}trPr/{W}tblHeader") is not None), None,
    )
    names = [""] * width
    if header is not None:
        before = header.find(f"{W}trPr/{W}gridBefore")
        position = int(before.get(W + "val")) if before is not None else 0
        for cell in header.findall(W + "tc"):
            raw = " ".join(value for paragraph in cell.iter(W + "p") if (value := text(paragraph)))
            label = re.sub(r"\bX{2,}\b", "", raw, flags=re.I).strip(" :;–-")
            if (position < width and label and not re.search(r"(?:https?://|@)", label, re.I)):
                names[position] = label
            span = cell.find(f"{W}tcPr/{W}gridSpan")
            position += int(span.get(W + "val")) if span is not None else 1
    return [label or f"Columna {index + 1}" for index, label in enumerate(names)]


def extract_layout(source):
    macro = section_catalog(source)
    with ZipFile(ROOT / "docs" / "fuentes" / macro["source"]) as archive:
        root = ET.fromstring(archive.read("word/document.xml"))
    body = root.find(W + "body")
    nodes = {node["sourceParagraph"]: node for node in macro["nodes"]}
    paragraph_positions = {p: idx for idx, p in enumerate(root.iter(W + "p"), 1)}
    toc = toc_numbers(body)
    layout = {}
    for node in macro["nodes"]:
        title = node["title"]
        explicit = LEADING_NUMBER.match(title)
        if explicit:
            layout[node["id"]] = {"number": explicit.group(1)}
        elif node["kind"] in {"criterion", "characteristic", "aspect"}:
            # Their source labels already contain their own ordinal.
            layout[node["id"]] = {"number": ""}
        elif normalized_title(title) in toc:
            layout[node["id"]] = {"number": toc[normalized_title(title)]}

    prior = None
    current = None
    owner = None
    groups = {}
    count = without_caption = 0
    for child in body:
        if child.tag == W + "p":
            if paragraph_positions[child] in nodes:
                node = nodes[paragraph_positions[child]]
                current = node["id"]
                if node["kind"] != "aspect":
                    owner = current
                if node["kind"] in {"condition", "factor"}:
                    group = re.search(r"\b(Factor|Condici[oó]n)\s+(\d+)\b", node["title"], re.I)
                    if group:
                        groups[(normalized_title(group.group(1)), group.group(2))] = current
            line = text(child)
            if line:
                prior = line if CAPTION.match(line) else None
        elif child.tag == W + "tbl":
            count += 1
            if current is None:
                raise ValueError(f"{macro['id']}: tabla {count} sin contexto de sección.")
            if prior is None:
                without_caption += 1
            title = prior or f"Tabla sin rótulo en la fuente (posición {count})"
            target = owner or current
            summary = RATING.search(title)
            if summary:
                target = groups.get((normalized_title(summary.group(1)), summary.group(2)), target)
            descriptor = {
                "id": f"t{count:03d}",
                "title": title,
                "headers": headers_for(child, bool(prior)),
            }
            if target != current:
                descriptor["anchorId"] = current
            layout.setdefault(target, {}).setdefault("tables", []).append(descriptor)
            prior = None
    print(f"{macro['id']}: {count} tablas de cuerpo, {without_caption} sin rótulo previo inequívoco; "
          f"{sum('number' in node for node in layout.values())} nodos con tratamiento de numeración de origen.")
    return layout


def render(logo, layouts):
    def js(obj):
        return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")

    lines = ["// Generado por scripts/build_document_assets.py; no contiene resultados de evaluación.",
             "function siacDocumentLayouts_() {", "  return {"]
    for version, nodes in layouts.items():
        lines.append(f"    {js(version)}: {{")
        for node, details in nodes.items():
            lines.append(f"      {js(node)}: {js(details)},")
        lines.append("    },")
    lines.extend(["  };", "}", "", "function siacDocumentLogoBase64_() {"])
    chunks = [logo[index:index + 120] for index in range(0, len(logo), 120)]
    lines.extend(f"  {'return ' if index == 0 else '       '}{js(chunk)}{' +' if index < len(chunks) - 1 else ';'}"
                 for index, chunk in enumerate(chunks))
    return "\n".join([*lines, "}", ""])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    with ZipFile(ROOT / "docs" / "fuentes" / SOURCES[0][2]) as archive:
        logo = archive.read("word/media/image1.png")
    if sha256(logo).hexdigest() != LOGO_HASH:
        raise SystemExit("El original del co-branding no coincide; no se modificó ningún archivo.")
    result = render(base64.b64encode(logo).decode("ascii"), {source[0]: extract_layout(source) for source in SOURCES})
    if args.check:
        if not OUTPUT.is_file() or OUTPUT.read_text(encoding="utf-8") != result:
            raise SystemExit("Los recursos generados difieren de los documentos originales.")
    else:
        OUTPUT.write_text(result, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
