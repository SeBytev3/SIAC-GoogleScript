# SIAC Autoevaluación — Instrucciones para agentes

## Objetivo
Construir una aplicación web para gestionar la elaboración
colaborativa de informes de autoevaluación de programas
académicos de la Universidad Cooperativa de Colombia.

Fecha objetivo de entrega: 27 de noviembre de 2026.

## Fuentes de verdad
1. Transcripción de la reunión del 19 de noviembre de 2026.
2. Requisitos_funcionales_app_autoevaluacion.xlsx.
3. Macroestructura de condiciones de calidad 2025.
4. Macroestructura de alta calidad 2025.
5. Plantilla de informe situacional 2025.
6. Manual de imagen corporativa UCC.
7. Documentación SIAC anterior, como referencia secundaria.

Las necesidades expresadas por Planeación tienen prioridad
sobre las decisiones técnicas del MVP anterior.

## Alcance principal
- Programas académicos.
- Macroestructuras versionadas.
- Creación y gestión de informes.
- Asignaciones de secciones a responsables.
- Diligenciamiento colaborativo.
- Evidencias y anexos.
- Revisión y devolución.
- Consolidación documental.
- Exportación Word/PDF.
- Dashboard de seguimiento.
- Historial y auditoría.

## Tecnología
- Backend: Google Apps Script.
- Frontend: HTML, CSS y JavaScript.
- Datos de piloto: Google Sheets.
- Documentos: Google Drive y Google Docs.
- Despliegue: clasp.
- Versionamiento: Git.
- Pruebas locales: Node.js.

## Reglas
- No desarrollar una aplicación por programa o plantilla.
- No trasladar literalmente las 64 tablas del diseño antiguo.
- Separar lógica de negocio, persistencia e interfaz.
- No inventar datos ni decisiones institucionales.
- No confundir información de prueba con información real.
- Validar identidad y autorización en servidor.
- Mantener historial y trazabilidad.
- No guardar secretos ni tokens en Git.
- No subir documentos institucionales privados a repositorios públicos.
- No desplegar públicamente sin autorización.
- No modificar el MVP anterior.
- No enviar correos reales durante pruebas sin autorización.

## Calidad
- Cada módulo debe tener pruebas reproducibles.
- Ejecutar pruebas antes de integrar cambios.
- Corregir errores de compilación y pruebas.
- Documentar limitaciones verificadas.
- Mantener un registro de decisiones técnicas.
- Reportar qué funciona y qué sigue pendiente.

## Autonomía
El agente puede crear y editar código, ejecutar pruebas,
refactorizar y documentar dentro del proyecto.

Las operaciones destructivas, la publicación externa,
el cambio de permisos y los accesos institucionales
requieren aprobación humana.

## Primera prioridad
Crear el recorrido:
Programa -> Macroestructura -> Informe -> Secciones ->
Asignación -> Contenido -> Borrador documental.

No construir módulos secundarios antes de demostrar
este recorrido funcional.
