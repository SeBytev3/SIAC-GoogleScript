# Guía de usuario

SIAC 4.4 muestra cuatro perfiles acumulativos. Los permisos históricos de coordinación, revisión y aprobación se reconocen como equivalentes a Gestor de Planeación y tienen el mismo acceso administrativo que ese perfil.

| Perfil | Qué puede hacer |
| --- | --- |
| Consultor (`consultor`) | Consultar en solo lectura los informes, ediciones o secciones dentro de su ámbito autorizado; no puede editar ni exportar. |
| Autor (`autor`) | Consultar los informes y secciones que tiene asignados, editar esas secciones, adjuntar evidencias y enviarlas a revisión. |
| Gestor de Planeación (`gestor_planeacion`) | Invitar usuarios, administrar perfiles y estados, importar el padrón, gestionar programas, modelo, informes, asignaciones y revisiones. La cuenta principal y la transferencia de propiedad quedan bajo control del Superadministrador. |
| Superadministrador (`superadministrador`) | Control global sobre programas, informes, modelo y usuarios. El titular es la única persona que puede asignar, retirar o suspender Superadministradores adicionales y proponer una transferencia de propiedad. La autoaprobación sigue prohibida y los cambios esenciales de programas requieren doble autorización. |

En **Administración → Usuarios y gobierno**, los permisos y perfiles pueden agregarse, modificarse o retirarse sin perder asignaciones ni historial; cualquier cambio de privilegios invalida sesiones previas en servidor. En **Programas académicos**, los cambios esenciales requieren solicitud y aprobación de una segunda persona autorizada.

El correo institucional mediante `MailApp`, cuando el custodio lo autoriza y habilita (`SIAC_GMAIL_MAIL_ENABLED=true`), utiliza la cola persistente `SIAC_MAIL_QUEUE` y nunca sustituye las notificaciones internas ni concede permisos.
