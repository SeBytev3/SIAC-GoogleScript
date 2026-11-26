# Guía de usuario

SIAC 4.4 admite cuatro perfiles acumulativos en el padrón del servidor y conserva la compatibilidad con los permisos históricos por ámbito sin ampliarlos automáticamente.

| Perfil | Qué puede hacer |
| --- | --- |
| Consultor (`consultor`) | Consultar en solo lectura los informes, ediciones o secciones dentro de su ámbito autorizado; no puede editar ni exportar. |
| Autor (`autor`) | Leer todos los informes institucionales activos, editar las secciones que tiene asignadas, adjuntar evidencias y enviarlas a revisión. |
| Gestor de Planeación (`gestor_planeacion`) | Gestionar informes, modelo de evaluación, usuarios operativos, asignaciones, revisiones y solicitudes de programas (con capacidades separables de asignación y revisión y separación de funciones). |
| Superadministrador (`superadministrador` / `owner_admin`) | Control global sobre programas, informes, modelo, usuarios, designación de administradores/gestores y transferencia de administración, conservando la prohibición de autoaprobación y la doble autorización. |

En **Administración → Usuarios y gobierno**, los permisos y perfiles pueden agregarse, modificarse o retirarse sin perder asignaciones ni historial; cualquier cambio de privilegios invalida sesiones previas en servidor. En **Programas académicos**, los cambios esenciales requieren solicitud y aprobación de una segunda persona autorizada.

El correo institucional mediante `MailApp`, cuando el custodio lo autoriza y habilita (`SIAC_GMAIL_MAIL_ENABLED=true`), utiliza la cola persistente `SIAC_MAIL_QUEUE` y nunca sustituye las notificaciones internas ni concede permisos.
