# Instalación autónoma mediante un agente de IA

SIAC Autoevaluación gestiona la elaboración colaborativa de informes para programas académicos.

El agente debe comenzar preguntando:

> ¿Dónde deseas instalar SIAC?
>
> 1. Google Apps Script, con Google Sheets y Drive.
> 2. Node.js, en un equipo o servidor propio.

Ejecuta solo la opción elegida. No reutilices recursos, credenciales ni IDs de otra instalación. Pide el correo del primer administrador, la configuración de almacenamiento y si se autorizan correos. Pide las credenciales únicamente por el mecanismo privado del proveedor, no por chat, Git ni logs. Si un paso no puede verificarse, detente en ese paso.

### Google Apps Script

El perfil operativo publicado mantiene Google OAuth (`ANYONE`, no anónimo) y un padrón SIAC privado. El backend incorpora soporte para correos autorizados no Gmail, códigos temporales de 6 dígitos, cambio obligatorio de contraseña, recuperación por correo, cuatro perfiles acumulativos y cola durable de correo (`SIAC_MAIL_QUEUE` + `SIAC_LOCAL_AUTH` sellados en Google Sheets); el acceso sin sesión Google y los formularios de contraseña/perfiles en la interfaz quedan sujetos a autorización de UI y puerta de acceso segura (no cambiar a `ANYONE_ANONYMOUS` en el proyecto custodio).

1. Instala Node.js 22.13+ y Git. Desde el clon ejecuta `npm ci`. Una copia pública no incluye derivados institucionales cuya redistribución no esté autorizada. Sin `src/Catalog.gs`, `src/DocumentAssets.gs`, `src/Programs.gs` y `profiles/gmail43/src/Siac43CatalogData.gs`, el paquete completo, la suite completa y la demo no son reproducibles. Solicita esos archivos al custodio por un canal privado; si no están disponibles, no continúes. No inventes catálogos.
2. Ejecuta `npx --no-install clasp login` con la cuenta custodia. En Google, habilita la API de Apps Script, vincula el proyecto Cloud propio y habilita las APIs de Sheets y Drive. Crea una carpeta nueva **fuera del repositorio** para el paquete. Desde el clon, prepara los archivos (la ruta de salida no debe existir y su carpeta padre debe existir):

   ```sh
   npm test
   node scripts/stage-siac43-gmail.cjs /ruta/privada/siac-content --with-mail
   ```

   `--with-mail` añade el permiso `script.send_mail` al manifiesto para habilitar `MailApp` y la cola persistente `SIAC_MAIL_QUEUE`. Antes de activar `SIAC_GMAIL_MAIL_ENABLED=true`, el custodio (`USER_DEPLOYING`) debe consentir el permiso `script.send_mail` en el editor de Apps Script y verificar cuota/entrega a un destinatario autorizado. No hay SMTP ni servicio de pago en este perfil.

3. En una carpeta privada de trabajo, usa el `clasp` instalado en el clon (`node /ruta/del/clon/node_modules/@google/clasp/build/src/index.js`), o uno ya disponible en `PATH`. Ejecuta `clasp create-script --type standalone --title "SIAC Autoevaluación"` o usa la configuración del proyecto nuevo autorizado. En el `.clasp.json` de **esa carpeta**, ajusta `rootDir` al paquete preparado. Para el primer despliegue cambia **solo en esa copia** `webapp.access` a `MYSELF`. Verifica el `scriptId` antes de `clasp push`. `clasp create-version "Instalación SIAC"` y `clasp create-deployment --versionNumber <versión>` preparan el destino; sustituye `<versión>` por el número devuelto. Registra el callback `/exec` exacto en OAuth antes de cambiar el acceso. Para habilitar cuentas Google autorizadas, sube la versión con `ANYONE` (no anónimo) y actualiza ese mismo despliegue.
4. Aprovisiona un libro Sheets nativo y dos carpetas Drive nativas y privadas, accesibles por la aplicación bajo su permiso `drive.file`. No compartas esos activos con los usuarios de SIAC. El aprovisionador existente `node scripts/provision-siac42-google.cjs --dry-run` valida preparación local; su flujo de editor se aplica solo a recursos nuevos de la instalación elegida. **Un dry-run no crea ni certifica almacenamiento.** Si no puedes demostrar ACL y custodia, no inicialices ni amplíes el permiso de Drive.
5. Configura las propiedades del script, bajo el prefijo `SIAC_GMAIL_`: `OWNER_EMAIL`, `FOUNDER_EMAIL`, `SPREADSHEET_ID`, `JOURNAL_ID`, `EVIDENCE_FOLDER_ID`, `DOCS_FOLDER_ID`, `SECRET` (32 bytes aleatorios en hexadecimal), `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `OAUTH_REDIRECT_URI` y `POLICY_JSON` con `separateDuties: true`, `allowCoassignment` explícito y las secciones requeridas aprobadas. Para la inicialización usa `ENABLED=false`, `SETUP_ENABLED=true` y `MAIL_ENABLED=false`. Para una instalación nueva del perfil vigente, ejecuta `siacGmailInitializeFromEditor_` como custodio y, con `SIAC_GMAIL_FOUNDER_JSON` indicando `requestId`, `email` y `fullName`, `siac43FounderBootstrapFromEditor_`. No ejecutes la inicialización de nuevo sobre un libro existente. El fundador debe vincularse por Google OIDC; ejecutar como custodio no concede una sesión SIAC.
6. Habilita la operación autorizada (`ENABLED=true`, desarma setup tras vincular al fundador). Comprueba en `/exec` que una cuenta no admitida no obtiene datos; que el fundador entra con su cuenta registrada; que se ven los catálogos y que la revisión no permite la autoaprobación. Conserva en privado una copia verificada del libro, del código y de la relación de recursos. Los sellos pertenecen al libro original: una copia en Drive no es restaurable en caliente sobre otro ID.

Para actualizar una instalación respaldada, prepara un paquete nuevo, ejecuta las pruebas y verifica los dos IDs; tras `clasp push` y `clasp create-version`, usa `clasp update-deployment <deployment-id> --versionNumber <versión>`. Mantén los permisos, el padrón y el despliegue actual hasta verificar la actualización y su recuperación.

### Node.js

**Instalación independiente no disponible.** `npm run dev` abre una demostración local con identidades simuladas; no cumple los requisitos de inicio de sesión real, permisos administrativos revocables ni recuperación SMTP. No la instales como servidor de producción, no solicites credenciales SMTP y no uses datos reales. Si el usuario eligió Node.js, comunica este bloqueo; no instales Apps Script en su lugar.

## Usuarios y perfiles

Consulta la [guía de usuario](docs/guia-usuario.md). Los permisos y asignaciones de una instalación existente no se migran automáticamente a perfiles más amplios.
