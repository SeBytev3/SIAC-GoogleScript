// Invented exclusively for a private mechanics pilot. No institutional equivalence.
function siacCatalog_() {
  return [
    ['situacional', 'Situacional', ['Contexto de prueba', 'Hallazgos simulados', 'Acciones de muestra']],
    ['condiciones', 'Condiciones', ['Descripción de muestra', 'Recursos de ejemplo', 'Seguimiento simulado', 'Cierre de muestra']],
    ['alta', 'Alta', ['Perfil de ejemplo', 'Método de muestra', 'Resultados simulados', 'Contraste ficticio', 'Mejoras de muestra']],
  ].map(([key, title, sections]) => ({
    id: `piloto-${key}-v1`,
    title: `${title} — estructura sintética de piloto`,
    year: 2026,
    source: 'Fixture inventado para el piloto, sin equivalencia institucional',
    applicationStatus: 'Sólo piloto sintético',
    validity: null,
    nodes: sections.map((section, index) => ({
      id: `s${index + 1}`,
      title: section,
      kind: 'sección',
      parentId: index === 1 ? 's1' : null,
      guidance: 'Use únicamente texto y anexos inventados para la prueba.',
    })),
  }));
}
