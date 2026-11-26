function siacDocumentLayouts_() {
  return Object.fromEntries(siacCatalog_().map(template => {
    const layout = Object.fromEntries(template.nodes.map(({ id, parentId }, i) =>
      [id, { number: parentId === 's1' ? '1.1' : String(i === 0 ? 1 : i) }]));
    layout.s1.tables = [{
      id: 't001',
      title: 'Datos inventados de ejemplo',
      headers: ['Elemento', 'Valor simulado', 'Nota de prueba'],
      anchorId: 's2',
    }];
    return [template.id, layout];
  }));
}

function siacDocumentLogoBase64_() {
  // Neutral white/gray divider, not a logo. PNG, indexed 1 bit, 2322 × 246.
  // The V4 renderer requires this exact canvas size even for this pilot.
  return 'iVBORw0KGgoAAAANSUhEUgAACRIAAAD2AQMAAACamHsFAAAABlBMVEX///+bpKi24tZYAAAAaklEQVR42u3QQREAAAgDoPUvrRF874QIJAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFBmuDhy5MiRI0eOnh0BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAmQXgdg9whhSPFgAAAABJRU5ErkJggg==';
}
