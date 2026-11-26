"""Extract the 41 requirements and apply the iteration's scope classification."""

import argparse
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
S = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
MODULES = (
    (5, "Parametrización de modelos"),
    (8, "Usuarios, roles y permisos"),
    (12, "Gestión del proceso de autoevaluación"),
    (19, "Repositorio de evidencias y anexos"),
    (22, "Información cuantitativa e indicadores"),
    (24, "Apreciación de actores (encuestas)"),
    (27, "Valoración y juicios de calidad"),
    (33, "Redacción asistida y generación del informe"),
    (36, "Plan de mejoramiento"),
    (41, "Seguimiento, reportes y auditoría"),
)
SCOPE = {
    1: "Se seleccionan las tres macroestructuras de programas; no se configuran los ámbitos unidad/institucional ni se editan las plantillas en la UI.",
    2: "Cada informe fija versión y copia estructura; interfaz de administración de nuevas versiones pendiente.",
    5: "Guía de aspectos extraída de la plantilla; faltan sugerencias parametrizables de evidencias, indicadores, fuentes y asignación por defecto.",
    6: "Coordinador y responsable en el piloto; matriz completa de roles y acceso institucional pendientes.",
    7: "Acceso por sección asignada; grupos funcionales y ámbito completo de programa/campus pendientes.",
    8: "Reasignación por coordinador; no hay delegación autónoma.",
    9: "Programa, macroestructura, informe y periodo; ficha completa del ciclo, tipos de trámite y fechas clave pendientes.",
    11: "Asignación por sección (incluye aspectos y características) y vencimiento opcional; flujo completo de estados y avance pendiente.",
    28: "Las tres plantillas se aplican al crear el informe para programas. No certifica conformidad con lineamientos nuevos.",
    29: "Borrador consolidado solo desde texto guardado; no hay redacción automática a partir de evidencia, indicadores o juicios.",
    30: "Edición colaborativa por asignación y revisión optimista; faltan comentarios, comparación visual de cambios y bloqueo editorial.",
    40: "Bitácora técnica de mutaciones del recorrido; faltan consulta de auditoría, exportación y auditoría transversal.",
}


def extract(path):
    with ZipFile(path) as file:
        book = ET.fromstring(file.read("xl/workbook.xml"))
        rels = {rel.get("Id"): rel.get("Target") for rel in ET.fromstring(file.read("xl/_rels/workbook.xml.rels"))}
        sheet = next(entry for entry in book.find(S + "sheets") if entry.get("name") == "Requisitos")
        target = rels[sheet.get(R + "id")]
        target = target[1:] if target.startswith("/") else "xl/" + target
        cells = ET.fromstring(file.read(target)).iter(S + "c")
        shared = (["".join(t.text or "" for t in item.iter(S + "t"))
                   for item in ET.fromstring(file.read("xl/sharedStrings.xml"))]
                  if "xl/sharedStrings.xml" in file.namelist() else [])
    values = {}
    for cell in cells:
        value = cell.findtext(S + "v") or ""
        values[cell.get("r")] = (shared[int(value)] if cell.get("t") == "s" else
                                 "".join(t.text or "" for t in cell.iter(S + "t"))
                                 if cell.get("t") == "inlineStr" else value)
    return [values[f"A{row}"] for row in range(2, 43)]


def render(values):
    lines = [
        "# Inventario de requisitos de Planeación",
        "",
        "Fuente: `Requisitos_funcionales_app_autoevaluacion.xlsx`, hoja `Requisitos`, A2:A42 (41 filas).",
        "Los identificadores RF se asignan por orden de fila para trazabilidad: no estaban en la lista.",
        "Los módulos corresponden a la hoja `Resumen`; los límites se infieren por temática.",
        "La clasificación **Parcial**, **Implementado** o **Pendiente** corresponde a esta iteración técnica,",
        "no a una prioridad MoSCoW aprobada. Las celdas B4:G14 de `Resumen` tienen `#REF!`.",
        "",
        "| ID | Celda | Módulo | Texto del Excel | Estado de la primera iteración | Alcance / diferencia |",
        "|---|---|---|---|---|---|",
    ]
    for index, value in enumerate(values, 1):
        module = next(name for upper, name in MODULES if index <= upper)
        state = "Implementado" if index == 28 else "Parcial" if index in SCOPE else "Pendiente"
        cleaned = " ".join(value.split()).replace("|", r"\|")
        lines.append(f"| RF-{index:02d} | A{index + 1} | {module} | {cleaned} | {state} | {SCOPE.get(index, 'Fuera del recorrido mínimo.')} |")
    return "\n".join([*lines, ""])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="comprueba la matriz sin reescribirla")
    args = parser.parse_args()
    result = render(extract(ROOT / "docs" / "fuentes" / "Requisitos_funcionales_app_autoevaluacion.xlsx"))
    path = ROOT / "docs" / "requisitos-excel.md"
    if args.check:
        if not path.is_file() or path.read_text(encoding="utf-8") != result:
            raise SystemExit("La matriz no coincide; no se realizaron cambios.")
    else:
        path.write_text(result, encoding="utf-8", newline="\n")
    print("41 requisitos de A2:A42.")


if __name__ == "__main__":
    main()
