# Arquitectura de proveedores WhatsApp

Ultima actualizacion: 2026-08-20.

## Proposito

Este documento es la fuente de verdad para distinguir las tres implementaciones
de WhatsApp de Ristak. Debe leerse antes de modificar conexión, webhooks,
mensajes, historial, contactos, plantillas, media, fallback o soporte de
WhatsApp.

La regla principal es: **YCloud, Meta directo y Baileys no son sinónimos**. Dos
pueden usar la API oficial de Meta, mientras el tercero usa WhatsApp Web por QR.
Compartir el chat y algunas tablas no autoriza a mezclar credenciales, endpoints,
eventos ni IDs.

## Vocabulario obligatorio

| Campo | Valores | Significado |
| --- | --- | --- |
| `provider` | `ycloud`, `meta_direct`, `qr` | Relación/proveedor que posee la conexión del número. |
| `transport` | `api`, `qr` | Camino real usado para ese envío o captura. |
| `source_adapter` | `ycloud`, `meta_direct`, `baileys` | Código que interpretó o produjo el registro. |
| `origin` | Evento/campo del proveedor | Evento específico que originó el registro. No sustituye a `provider`. |

Ejemplos:

- Mensaje normal por YCloud: `provider=ycloud`, `transport=api`,
  `source_adapter=ycloud`.
- Mensaje normal por Cloud API: `provider=meta_direct`, `transport=api`,
  `source_adapter=meta_direct`.
- Fallback QR de un número oficial: conserva el `provider` propietario del
  número, pero usa `transport=qr` y `source_adapter=baileys`.
- Número únicamente QR: `provider=qr`, `transport=qr`,
  `source_adapter=baileys`.

Nunca etiquetar una captura de Baileys como `source_adapter=ycloud` o
`source_adapter=meta_direct`, aunque el mismo número también tenga API oficial.

## Autoridad de ruteo para envíos

La fila elegida en `whatsapp_api_phone_numbers` es la autoridad del envío. El
backend debe resolver en cada solicitud:

1. `phoneNumberId` enviado por el chat, automatización o flujo de producto;
2. si no viene, el número predeterminado guardado;
3. `provider`, teléfono emisor, WABA y disponibilidad API desde esa misma fila;
4. `transport=api` o el respaldo `transport=qr` asociado a ese número.

`whatsapp_api_provider` es una preferencia global histórica y de configuración.
No puede sobreescribir el `provider` de la fila seleccionada. En particular:

- una fila `provider=ycloud` siempre llama YCloud, aunque Meta directo esté
  conectado, revocado o haya quedado como preferencia global;
- una fila `provider=meta_direct` siempre llama Graph y nunca usa la API key de
  YCloud;
- una fila `provider=qr` sin conexión API oficial hermana sólo usa Baileys;
- desactivar o revocar una fila no debe apagar ni secuestrar las otras.

El frontend aplica el mismo contrato por fila. `status.connected` sólo describe
la conexión histórica de YCloud y no basta para decidir si un número puede usar
API: cada chat debe leer primero `phone.availability.apiAvailable` y, cuando ese
campo no exista por compatibilidad, resolver `phone.provider=meta_direct` contra
`status.metaDirect.connected`. Si el usuario eligió una fila nativa, esa fila
permanece autoritativa aunque HighLevel también esté conectado. HighLevel sólo
es ruta de WhatsApp cuando el usuario elige explícitamente `WhatsApp · HighLevel`;
nunca es respaldo silencioso de una fila Meta directo, YCloud o QR indisponible.
Cuando HighLevel está conectado, el selector conserva todas las filas nativas y
agrega una ruta `WhatsApp · HighLevel` y una fila por cada número SMS activo de
LC Phone. Una fila SMS manda su teléfono como `fromNumber`; WhatsApp HighLevel
nunca reutiliza el número nativo seleccionado. Si el OAuth instalado carece de
`phonenumbers.read` o el inventario viene vacío, aparece el fallback
`SMS · HighLevel` y la cuenta resuelve su remitente predeterminado.
Si el vínculo `ghl_contact_id` quedó obsoleto porque el contacto fue eliminado o
la cuenta cambió, el primer `CONVERSATIONS_CONTACT_NOT_FOUND` obliga a buscar o
recrear el contacto por teléfono/correo, guardar el vínculo nuevo y reintentar
una sola vez; otros errores no autorizan reintentos ciegos.

La ventana de `WhatsApp · HighLevel` pertenece al remitente HighLevel ligado a
la conversacion. Ristak deriva el `fromNumber` del ultimo inbound
`ghl_whatsapp` verificado; el inventario `/api/highlevel/phone-numbers` es
exclusivamente LC Phone/SMS (`source=lc_phone`, `channels=['sms']`) y nunca se
usa para inventar remitentes WhatsApp.
Sólo cuenta un inbound local `transport=ghl_whatsapp` cuyo `business_phone`
coincida con ese `fromNumber`, o la misma evidencia exacta obtenida en el export
de HighLevel. Un inbound Meta Direct, YCloud, QR o de otro numero no abre la
ventana. Fuera de 24 horas se rechaza el texto libre con
`HIGHLEVEL_WHATSAPP_REPLY_WINDOW_CLOSED`; si no se puede verificar, se usa
`HIGHLEVEL_WHATSAPP_REPLY_WINDOW_UNKNOWN`. Ninguno de los dos casos autoriza
convertir el envio a SMS.

HighLevel también puede copiar a `TYPE_CUSTOM_SMS` un mensaje que Ristak ya
recibió directamente por YCloud. En la conversación visible, esa copia se
colapsa sólo cuando trae una firma explícita `[Received on ...]` o
`Sent from another device (...)` y coinciden dirección, contacto, contenido,
ventana de 90 segundos y número del negocio. La fila cruda permanece para
soporte. Sin esa evidencia completa, dos textos iguales siguen siendo dos
mensajes reales y nunca se deduplican por parecido.

El sync HighLevel persiste la identidad real del payload (`from_phone`,
`to_phone`, `business_phone`) y el motivo limpio de `message.error`. Una
respuesta HTTP aceptada sin recibo durable, incluso `sent/pending/queued`, se queda pendiente hasta el acuse
durable; webhook/sync actualiza la misma fila y publica `chat_message` para que
las superficies reconcilien por SSE sin consultar al proveedor en polling.

Por lo tanto, seleccionar un número Meta directo sano mantiene el composer en
WhatsApp API y calcula su ventana de 24 horas con los mensajes entrantes de ese
mismo número. Si la ventana está abierta, el mensaje sale por la API oficial. Si
está cerrada o no existe un inbound comprobable y ese mismo número tiene un QR
listo, una solicitud que autoriza respaldo cambia a Baileys antes de tocar la
API. Si no existe QR usable, la UI ofrece plantillas. Este fallback nunca desvía
el texto libre a HighLevel. Adjuntos, audio, reacciones y mensajes programados
respetan la misma autoridad del número seleccionado y el flag
`allowQrFallback`.

Los compositores de escritorio y móvil no deben bloquear el texto libre ni la
programación sólo porque la API esté fuera de ventana cuando ese mismo remitente
tiene QR listo. En ese caso conservan la fila oficial seleccionada y dejan que el
backend haga el preflight y registre el cambio a QR; la plantilla se vuelve
obligatoria únicamente cuando no existe ese respaldo compatible.

Si una fila QR representa el mismo teléfono que una fila oficial sana, la fila
oficial toma la salida aunque el consumidor histórico haya solicitado
`transport=qr` mientras la ventana oficial esté abierta. QR es respaldo, no un
segundo remitente: toma el mensaje cuando la API está inequívocamente
indisponible o cuando el texto libre no puede salir por API porque la ventana de
24 horas está cerrada o es desconocida, siempre que la solicitud puntual lo
autorice y la sesión corresponda al mismo teléfono.

El orden de conexión no modifica esa autoridad. Al completar la conexión de
cualquier proveedor marcado como API oficial en el registro interno,
`promoteConnectedWhatsAppApiPhoneNumber` deja su fila como remitente principal,
actualiza la selección global compatible y retira `is_default_sender` de la fila
QR hermana del mismo teléfono sin cerrar, borrar ni reescribir su sesión. Por
eso conectar QR primero y API después debe producir el mismo ruteo que conectar
API primero y QR después. Todo adaptador oficial nuevo debe ejecutar esta
reconciliación al confirmar su conexión; HighLevel queda fuera porque es un canal
explícito separado, no un proveedor nativo de respaldo para estas filas.

Si Meta pierde permisos, además de marcar su fila `AUTHORIZATION_REQUIRED`, se
reconcilia la preferencia global a YCloud cuando esa conexión sigue disponible.
Esto protege rutas históricas, pero no sustituye la regla por fila.

El respaldo QR usa la sesión asignada expresamente al número emisor si está
disponible. En automático, busca exclusivamente una sesión del mismo teléfono,
incluso si API y QR están en filas distintas. La solicitud debe tener
`allowQrFallback=true` y el fallo debe confirmar pérdida
de conexión/autorización, suspensión, restricción o límite del transporte, o la
ventana de 24 horas cerrada/desconocida para contenido libre. El preflight evita
tocar la API cuando la evidencia local ya lo demuestra; si el proveedor devuelve
`131047` después de aceptar el request, Ristak conserva la autorización original,
reclama el mensaje con una barrera `at-most-once` y lo manda por QR durante los
primeros 15 minutos. Fotos, videos y documentos también pueden usar ese respaldo
cuando falla su carga al proveedor, antes de intentar `/messages`: un upload no
envía nada al destinatario y una respuesta perdida ahí no puede duplicar el
mensaje. Después de `/messages` sólo un rechazo multimedia definitivo
(`131052`/`131053`, o Graph `100` HTTP 400 que identifica un formato/MIME inválido)
autoriza esta excepción. Un webhook `failed` con `131052`/`131053` aplica el mismo
claim durante 15 minutos, con la autorización original y el archivo recuperable.
No aplica a plantilla no aprobada, destinatario bloqueado/opt-out ni a respuestas
ambiguas, timeout, red o HTTP 5xx del envío del mensaje. Las notas de voz conservan
su contrato propio y no usan la excepción multimedia. Campañas/broadcasts siempre
usan `allowQrFallback=false`. Existe otra excepción deliberadamente
estrecha para una plantilla que la API aceptó y el proveedor después rechazó por
validación estructural de variables, cuerpo, componentes o idioma. En esa
clasificación semántica el código numérico no decide porque cambia entre
proveedores y versiones: el mensaje del fallo debe contener tanto el elemento
estructural como una señal inequívoca de desajuste, ausencia o invalidez.
Además, `130472` es una excepción explícita: confirma que Meta no entregó la
plantilla por su experimento de destinatarios y autoriza el mismo respaldo QR;
no debe confundirse con un bloqueo u opt-out sólo porque el texto diga `User`.
Si el intento original autorizó QR, tiene texto renderizado, ocurrió hace menos
de 15 minutos y el respaldo está listo, Ristak manda ese mismo texto por QR.

`131000` de Meta sigue siendo ambiguo por sí solo y nunca autoriza QR de forma
directa. Después de recibirlo en un envío, Ristak hace una sola lectura inocua
del `Phone Number ID`. Si esa lectura confirma `100/33`, `190` u otra pérdida
inequívoca de acceso al activo, marca la fila `AUTHORIZATION_REQUIRED` y puede
usar el QR autorizado para ese teléfono dentro de la solicitud original. Si el
número sigue accesible o la comprobación también es ambigua, conserva el fallo
API, no toca QR y explica que evitó el respaldo para no duplicar el mensaje. Los
demás HTTP 5xx mantienen la prohibición general.

La excepción semántica de plantilla excluye expresamente timeout, red, HTTP
408/429/5xx, errores temporales o reintentables, ventana de conversación,
destinatario bloqueado/opt-out y multimedia. La ventana tiene su propio fallback
anterior y nunca convierte una plantilla inválida en texto. También se excluye el estado local
pendiente/rechazado/no aprobado de una plantilla: el fallback no sirve para
saltarse la revisión de Meta. Un código desconocido con un error estructural
definitivo sí puede aplicar; un código conocido con texto ambiguo no.

Los nodos de WhatsApp en Automatizaciones y los recordatorios/avisos de Citas
autorizan este ruteo estricto automáticamente. En esas superficies,
`sendViaQr` y `qr_fallback_enabled` son campos legacy de compatibilidad y no
deciden el transporte: QR-only envía por QR; API-only envía por API; y el mismo
número con API+QR usa API cuando la ventana permite contenido libre y usa QR
cuando esa ventana está cerrada/desconocida o existe indisponibilidad inequívoca.
Las plantillas aprobadas continúan saliendo como plantillas oficiales cuando
existe API; estar pendientes/rechazadas nunca habilita QR. Campañas/broadcasts
conservan su prohibición explícita de fallback.

El webhook es un observador: persiste estados y puede marcar la API restringida
para solicitudes futuras; un `failed` posterior normalmente se conserva como
fallo API. Las excepciones demostrables son `131047` para contenido libre, los
rechazos multimedia anteriores y el rechazo estructural definitivo de plantilla.
Siempre requieren autorización original. `whatsapp_api_qr_fallback_attempts` reclama el mensaje antes de tocar
Baileys y deja una barrera `at-most-once`: webhooks duplicados o concurrentes no
pueden mandar una segunda copia. Un intento QR que falla después del claim no se
reintenta automáticamente porque ya no se puede probar con certeza que WhatsApp
Web no lo aceptó.

Los recordatorios de Citas agregan una reconciliación específica sobre ese
estado asíncrono. Si el request de plantilla fue aceptado pero el mensaje final
queda `failed`, el ID de `appointment_reminder_sends.sent_message_id` permite
regresar el recordatorio de `sent` a `error`, conservar el rechazo real, limpiar
su deadline de confirmación y reintentarlo después del enfriamiento normal.
Esto también cubre rechazos terminales como saldo insuficiente sin dejar una
entrega fantasma marcada como exitosa. Cuando el rechazo es por cantidad de
variables, la combinación `whatsapp_api_template_sends +
whatsapp_api_messages` conserva además el número de parámetros que Meta declaró
como esperado. Para la plantilla histórica
`confirmacion_cita_dia_anterior`, un contrato remoto de dos variables se
renderiza como nombre + hora; el contrato actual de tres usa nombre + fecha +
hora. El texto persistido y cualquier fallback QR usan el mismo contrato
aprendido, de modo que el chat no muestra una versión distinta a la entregada.
No se crea una variable de entorno ni se modifica a ciegas la plantilla aprobada.

### Diagnóstico de rechazos y respaldo QR

`backend/src/utils/whatsappProviderError.js` conserva el código real del proveedor
y el detalle de `error_data.details` tanto en respuestas síncronas como en
recibos Meta/YCloud. El estado HTTP (`400`, `403`, `500`) no debe sustituir al
código de WhatsApp que venga dentro de la respuesta.

El historial y las respuestas de envío de texto/plantilla explican estos casos
en español:

- `131042`: Meta rechazó ese intento por facturación de la cuenta de WhatsApp.
  Sólo se afirma que faltaba un método de pago cuando el detalle original lo
  confirma. Una tarjeta de anuncios o de otro portfolio no prueba que la WABA
  elegida tenga facturación habilitada. El diagnóstico describe el momento del
  rechazo; envíos posteriores entregados/leídos no borran el fallo histórico ni
  justifican tratarlo como un bloqueo todavía activo.
- `130472`: Meta no entregó la plantilla por un experimento sobre el destinatario,
  independiente del método de pago. Cuando el respaldo autorizado sí envía, el
  aviso empieza confirmando el envío por QR y la fila conserva su estado real.
  El historial adapta también el aviso legacy sin reenviar mensajes.
- `131049`: Meta aplicó límites de marketing al destinatario; no se recomienda
  reintentar inmediatamente.

La lectura aprovecha detalles que ya estaban guardados en `raw_payload_json` o
`deliveryReceipt`, sin migrar ni modificar filas históricas. Si un fallback QR
limpió `error_code`/`error_message`, no se resucita el rechazo API conservado para
auditoría. Errores `131042` y `BALANCE_INSUFFICIENT` quedan fuera de la heurística
de pérdida de autorización y del fallback por validación estructural, incluso
si su detalle menciona una restricción o un parámetro faltante. No habilitan
respaldos ni bloquean el número entero por esas palabras.

Fuentes del contrato: [errores y recibos de YCloud](https://docs.ycloud.com/reference/whatsapp-errors)
y [referencia de errores del proveedor 360dialog](https://docs.360dialog.com/docs/support/api-error-message-list).
El código, detalle y estado guardados del intento son la evidencia operativa;
revisar facturación actual exige la cuenta de WhatsApp correspondiente en Meta.

## Matriz de implementaciones

| Implementación | API oficial | Intermediario | Coexistence | Entrada principal | Autenticación |
| --- | --- | --- | --- | --- | --- |
| YCloud | Sí | YCloud | Sí, cuando la cuenta lo habilita | `POST /webhook/whatsapp-api/ycloud` | `YCloud-Signature` con secreto del endpoint |
| Meta directo | Sí | Ninguno para Graph; Installer coordina el onboarding y retransmite webhooks por instalación | Sí | `POST /api/whatsapp-api/meta/webhook-relay` | Firma HMAC interna de Installer |
| WhatsApp QR | No; usa WhatsApp Web | Baileys | No es Coexistence oficial | Eventos del socket Baileys | Estado de vinculación QR cifrado |

Meta directo construye todas sus URLs con la versión compartida de Graph que
expone `getMetaApiVersion()`; actualmente es `v25.0`. No usa una versión
independiente desde `META_GRAPH_VERSION`, porque eso permitiría que WhatsApp
quedara rezagado respecto al resto de la integración Meta.

Meta directo puede dejar de usar el relay de Installer cuando cada instalación
tenga callback público directo y verificación Meta completa. Ese cambio debe
crear un endpoint explícito de Meta; jamás debe reutilizar el endpoint de YCloud.

## Identificadores y base de datos

### Mensajes

`whatsapp_api_messages` es el historial canónico compartido. Las columnas
neutrales son:

- `provider`: proveedor dueño del número.
- `source_adapter`: implementación que procesó el mensaje.
- `provider_message_id`: ID devuelto por ese proveedor/adaptador.
- `wamid`: ID original de WhatsApp cuando exista. En Coexistence, el WAMID
  oficial y el `key.id` de Baileys no son cadenas iguales.
- `protocol_message_key_id`: identidad interna que WhatsApp incluye dentro del
  WAMID oficial y que Baileys entrega directamente como `key.id`. Es la llave
  exacta para reconciliar ambos adaptadores sin comparar contenido ni tiempo.
- `transport`: `api` o `qr`.
- `origin`: evento concreto (`whatsapp.message.updated`, `messages`, `history`,
  `smb_message_echoes`, etc.).

Un eco SMB de Meta observa un envío; no prueba que Graph lo haya realizado. Si
la fila existente salió por el respaldo QR y conserva su motivo, el eco agrega
la identidad oficial pero mantiene `transport=qr`, `source_adapter=baileys` y
`routing_reason`, también en la respuesta/SSE. Los acuses de Baileys pueden
encontrarla por `protocol_message_key_id` aunque su WAMID ya sea el del eco.
En QR, `delivered/read` prevalecen sobre un fallo transitorio como `479` y borran
el error anterior. Un `sent/pending` no borra un rechazo y un error tardío no
revierte una entrega/lectura probada; el UPDATE aplica esa prioridad de forma
atómica para acuses concurrentes. Un mensaje eliminado sigue siendo terminal.

Para medir la recepción por QR, filtrar por `transport=qr` y distinguir
`whatsapp.qr.message.received` de `whatsapp.qr.message.synced`. El primero
registra un entrante. El segundo refleja en Ristak un envío observado en
WhatsApp Web. Comparar la hora de WhatsApp (con precisión de segundos) con
`created_at` mide el registro en Ristak. El primer `receivedAt` de
`chat_message` para ese ID indica cuándo el servidor produjo el aviso para el
chat. Para acreditar la entrega al destinatario, usar el acuse de WhatsApp
del mismo mensaje. La hora en que apareció en una pantalla requiere una
medición en ese dispositivo.

Compatibilidad histórica:

- `ycloud_message_id` solo guarda IDs de YCloud por transporte API.
- `meta_message_id` solo guarda IDs de Meta directo por transporte API.
- Código nuevo debe leer primero `provider + provider_message_id` y `wamid`; las
  columnas específicas existen para compatibilidad y diagnóstico.
- Un ID de Meta jamás se debe escribir en `ycloud_message_id`.
- Un ID de Baileys jamás se debe escribir en `ycloud_message_id` ni
  `meta_message_id`.
- `protocol_message_key_id` tiene unicidad local cuando la reparación histórica
  terminó. El upsert sin target de conflicto cierra la carrera en la que webhook
  y socket intentan insertar el mismo mensaje al mismo tiempo.

### Eventos, envíos de plantilla y contactos

- `whatsapp_api_webhook_events.provider` separa eventos YCloud y Meta directo.
- `whatsapp_api_template_sends` conserva `provider`, `source_adapter` y
  `provider_message_id` además de los campos legacy.
- `whatsapp_api_template_sends.qr_fallback_authorized` congela la autorización
  de la solicitud original; nunca se infiere después por tener un QR conectado.
- `whatsapp_api_qr_fallback_attempts` es el claim y auditoría durable de los
  fallbacks asíncronos demostrables: `131047` de contenido libre,
  `131052`/`131053` de fotos/videos/documentos y validación estructural definitiva
  de plantilla. Su PK es el mensaje API canónico. `raw_payload_json.qrFallbackPolicy`
  conserva la autorización y, cuando existe, el ID del asset original; nunca los
  bytes del archivo ni credenciales.
- `whatsapp_api_contacts` conserva teléfono y, cuando el proveedor los entregue,
  `whatsapp_user_id`, `parent_whatsapp_user_id` y `username`.
- Después del rollout de BSUID, no se debe asumir que el teléfono es el único
  identificador estable. Los campos BSUID son opcionales y se rellenan sin
  invalidar contactos históricos.

### Plantillas

Las plantillas comparten el contenido de negocio (`name`, `language`,
`category`, componentes, variables y ejemplos), pero **no comparten el contrato
de administración del proveedor**.

| Operación | YCloud | Meta directo |
| --- | --- | --- |
| Crear | `POST /v2/whatsapp/templates`; `wabaId` viaja en el body | `POST /{WABA_ID}/message_templates`; el WABA viaja en la ruta y no en el body |
| Listar | `GET /v2/whatsapp/templates` con `items`/`data` y paginación YCloud | `GET /{WABA_ID}/message_templates` con `data` y cursores Graph |
| Consultar | Ruta por `wabaId/name/language` | Por `TEMPLATE_ID` o filtro `name` sobre el WABA |
| Editar | `PATCH /v2/whatsapp/templates/{wabaId}/{name}/{language}` | `POST /{TEMPLATE_ID}` |
| Eliminar | Ruta por `wabaId/name/language` | `DELETE /{WABA_ID}/message_templates?name=...`; puede incluir `hsm_id` para una versión concreta |
| Estado | Payload/eventos YCloud normalizados | `message_template_status_update`, `template_category_update` y `message_template_quality_update` |

Modelo local neutral:

- `whatsapp_message_templates.template_provider` dice quién administra la copia
  remota actual: `ycloud` o `meta_direct`.
- `provider_template_name`, `provider_template_id`, `provider_status`,
  `provider_reason`, `provider_status_update_event`, `provider_quality_rating`,
  `provider_raw_payload_json`, `provider_submitted_at` y `provider_synced_at`
  son el contrato que debe usar código nuevo.
- Las columnas `ycloud_*` se conservan para compatibilidad y diagnóstico. Solo
  se actualizan cuando `template_provider=ycloud`. Un ID de Meta jamás se guarda
  en `ycloud_template_id`.
- El código compartido usa nombres neutrales (`submitToActiveProvider`,
  `providerStatus`, `providerTemplateId`, `providerTemplateName`). No se permiten
  aliases genéricos con nombre YCloud. La rama `meta_direct` nunca consulta
  `ycloud_status`, `ycloud_template_id`, `ycloud_template_name` ni payloads
  YCloud para decidir si puede crear, editar, mostrar, probar o enviar una
  plantilla.
- `whatsapp_api_templates` conserva `provider`, `source_adapter` y
  `provider_template_id`. `official_template_id` sigue disponible como alias
  histórico del ID remoto.
- Cambiar de YCloud a Meta directo migra el contenido, no la identidad remota.
  Ristak lista primero el WABA Meta activo y adopta una coincidencia exacta por
  `name + language`; sólo si no existe crea una plantilla nueva y la manda a
  revisión. Nunca se manda un ID YCloud al endpoint Graph ni se conserva su
  `APPROVED` como si fuera aprobación Meta.
- El catálogo operativo se limita a pares `provider + WABA` que tengan una fila
  oficial activa. Los snapshots de un proveedor o WABA desconectado no aparecen
  en Chat, Automatizaciones, estado ni conteos, aunque se conserve auditoría
  histórica fuera de ese catálogo.
- Crear, enviar a revisión, sincronizar y probar una plantilla desde
  Configuración o desde Chat transporta el `phoneNumberId` elegido. El backend
  resuelve desde esa fila su proveedor y WABA; la preferencia global histórica
  nunca puede cambiar el destino silenciosamente. Una fila QR sin contraparte
  API oficial o una fila API inactiva se rechaza con un error accionable.
- Si una plantilla local conserva identidad remota de otro WABA y el usuario la
  envía para el número seleccionado, Ristak no edita el ID anterior. Crea o
  adopta la copia correspondiente dentro del WABA elegido y reemplaza la
  asociación operativa sólo después de una respuesta válida del proveedor.
- Borrar explícitamente una plantilla predeterminada registra su supresión en
  `whatsapp_default_template_suppressions_v1`. Los procesos de arranque,
  reparación y reconexión respetan esa decisión y no vuelven a fabricar una
  ficha local huérfana con el mismo nombre.
- El envío manual valida proveedor **y WABA** de la plantilla contra la fila
  seleccionada. Una plantilla YCloud no se intenta por un número Meta directo,
  ni una plantilla de otro WABA por el número actual. La interfaz debe pedir
  elegir o cambiar el canal correspondiente; no debe afirmar que "WhatsApp no
  está conectado" cuando otra fila API sí está sana.
- Si un envío por nombre e idioma no encuentra su snapshot operativo, Ristak
  consulta una sola vez la plantilla exacta en el proveedor y WABA del remitente,
  comparte esa recuperación entre envíos simultáneos y repite la búsqueda local.
  El snapshot recuperado todavía debe ser `APPROVED`; este mecanismo no permite
  enviar una plantilla pendiente/rechazada ni reutilizar una copia de otro canal.
- Un error histórico de catálogo no gobierna para siempre el estado visual de un
  recordatorio. Una sincronización posterior del mismo proveedor, WABA, nombre e
  idioma que deje la plantilla `APPROVED` resuelve ese indicador, sin modificar
  ni borrar `appointment_reminder_sends`. Los errores de contenido, autorización
  o entrega conservan su estado hasta una recuperación real.
- `{{1}}`, `{{2}}`, etc. se materializan con `variable_bindings_json` justo
  antes de enviar. Los bindings de contacto leen el contacto actual y los de
  `cita.*` usan la próxima cita activa del contacto, formateada en la zona del
  negocio. Los ejemplos configurados pertenecen a revisión/preview y al envío
  de prueba explícito: nunca sustituyen datos reales faltantes en un envío
  productivo. Si falta el contacto, la cita o un campo requerido, el envío se
  detiene con el nombre del dato faltante.
- Un encabezado de texto se valida después de materializar sus parámetros: copy
  fijo más datos dinámicos no puede exceder 60 caracteres. Si una fecha y hora
  larga rebasa el límite, Ristak omite primero el año y conserva día, mes y hora;
  si otro valor sigue siendo excesivo, aplica un recorte Unicode-seguro que
  preserva la hora final cuando existe. El mismo constructor gobierna los
  envíos manuales, avisos de Citas, recordatorios y reintentos legacy para que
  Meta/YCloud no reciban payloads que ya se sabe que rechazarán.
- El POST de plantilla devuelve `renderedText`, que es el mismo texto persistido
  y entregado. Desktop y móvil muestran un estado neutral mientras se resuelve
  el request y reemplazan ese estado con `renderedText`; nunca presentan el
  cuerpo crudo con placeholders numéricos como si hubiera sido enviado.

En la interfaz los nombres también son deliberadamente distintos:
**WhatsApp API con Meta** identifica la conexión directa y **YCloud** identifica
al intermediario. La llave, los botones de conexión, las confirmaciones y la
ruta de envío visible no deben llamar "WhatsApp API" a YCloud.

Encabezados multimedia:

- YCloud acepta `example.header_url` en el payload que hoy construye el editor.
- Meta directo exige `example.header_handle`, obtenido mediante una carga previa
  a Graph. `header_url` y `header_handle` no son equivalentes.
- Ristak guarda el handle Meta por separado en
  `whatsapp_message_templates.meta_header_handle`. El adaptador Meta rechaza una
  URL YCloud con el código `META_TEMPLATE_HEADER_HANDLE_REQUIRED` en lugar de
  enviar un payload incorrecto.
- Cuando se conecte la carga multimedia directa, su responsabilidad será obtener
  el handle y llenar `meta_header_handle`; no debe reemplazar
  `header_media_url`, porque esa URL sigue siendo útil para preview y YCloud.

Coexistence no cambia estos endpoints. Sirve para mantener WhatsApp Business App
y Cloud API sobre el mismo número, pero las plantillas siguen perteneciendo al
WABA y se administran mediante el proveedor activo una sola vez.

Al completar una conexión o refresco oficial, Ristak prepara las siete plantillas
default y las envía al proveedor que acaba de quedar activo. Con Meta directo,
la tarea posterior al ACK desvincula primero la identidad operativa YCloud,
actualiza la definición local, sincroniza el WABA y adopta las coincidencias;
después envía a revisión únicamente las faltantes. El arranque repite esta
reconciliación de forma idempotente cuando Meta directo ya está conectado para
reparar instalaciones migradas antes de existir este contrato. Una identidad
histórica YCloud no cuenta como identidad Meta ni puede impedir el envío. La
plantilla `cita_programada` usa un encabezado de texto sin emoji porque Meta no
admite emojis ni caracteres de formato en ese componente.

Después de completar Embedded Signup de Meta directo, Configuración > WhatsApp
muestra un solo aviso de pagos por conexión. **Configurar ahora** cierra el aviso
y abre la pantalla de la cuenta correcta en otra pestaña de Meta usando el
`business_id` y el WABA de la conexión. **Configurar después** cierra el aviso y
la misma liga permanece en Más acciones. La tarjeta se registra solo en Meta.
Este paso no usa IDs, estados ni credenciales YCloud.

## Contratos de webhook

La identidad del número que entrega el adaptador manda también en la entrada.
Meta directo usa `metadata.phone_number_id`; Baileys conserva el ID de la fila
de su sesión. Nunca se reemplaza ese ID por la primera fila que comparta teléfono.
Si un evento API no trae ID, la búsqueda por teléfono se limita a su proveedor.
La compuerta de desconexión consulta esa misma fila, aunque esté inactiva: una
fila QR hermana no bloquea Meta conectado ni permite saltarse una API retirada.
El orden en que se conectaron API y QR no cambia la recepción del chat ni de IA.

### YCloud

YCloud entrega un evento propio con `id`, `type`, `apiVersion`, `createTime` y
un objeto específico como `whatsappMessage` o `whatsappInboundMessage`.
Ristak necesita al menos:

- `whatsapp.inbound_message.received` para entradas.
- `whatsapp.message.updated` para estados salientes.
- `whatsapp.smb.history` para historial compartido en Coexistence.
- `whatsapp.smb.message.echoes` para mensajes enviados desde WhatsApp Business o
  dispositivos companion.

El ID de YCloud y el `wamid` son cosas distintas. Se guardan por separado.

La media entrante de YCloud no puede exponerse directamente al navegador. Sus
campos `image.link`, `video.link`, `audio.link`, `document.link` y equivalentes
apuntan a `/v2/whatsapp/media/download/...`, requieren `X-API-Key` y tienen
retención limitada por el proveedor. El backend valida estrictamente que la URL
pertenezca al endpoint de descarga de YCloud, la descarga con la API key cifrada
y la guarda de inmediato mediante `mediaStorageService`. La URL persistida en el
mensaje y en su payload normalizado es la URL pública estable del asset; la API
key y la URL firmada del proveedor nunca se entregan al frontend ni se guardan en
los metadatos del asset. Si el negocio conectó su propia cuenta Bunny.net, esa
cuenta tiene prioridad sobre el storage administrado.

La migración de imágenes y stickers YCloud históricos reutiliza el cron de
integración `whatsapp-api-history-backfill`: procesa lotes acotados, guarda un
cursor versionado en `whatsapp_api_ycloud_media_rehost_state` y sólo corre
mientras YCloud siga conectado. Cada descarga usa una clave de idempotencia por
mensaje/media para que reintentos y webhooks duplicados no creen archivos
repetidos. Una URL que ya venció en YCloud se registra como no recuperable y el
cursor avanza; no se puede reconstruir un archivo que el proveedor ya eliminó.

### Meta directo

Meta entrega el envelope `object=whatsapp_business_account` con
`entry[].changes[]`. El adaptador de Meta debe interpretar por separado:

- `value.messages[]`: mensajes entrantes normales.
- `value.statuses[]`: estados de mensajes salientes.
- `value.smb_message_echoes[]` o `value.message_echoes[]`: mensajes enviados
  desde la app WhatsApp Business durante Coexistence.
- `value.history[]`: lotes históricos aceptados durante onboarding.

#### Anulación de mensajes

`value.messages[].type=revoke` identifica un aviso de anulación, no una burbuja
nueva. El destino es `revoke.original_message_id`, nunca el `id` del aviso.
Meta documenta este webhook sólo para números de WhatsApp Business en
Coexistence. Si un eco entrega la misma estructura se procesa igual, conservando
la dirección del mensaje existente; la disponibilidad de ese eco depende de
Meta y no se presume para Cloud API sin Coexistence.

`captureWhatsAppMessageDeletion` verifica número de negocio y participante,
resuelve WAMID/ID del proveedor o llave de protocolo exacta y cambia las filas
correspondientes a `status=removed`, `message_type=text`, `Mensaje eliminado`.
Retira media, texto original, contexto, referral y payload del mensaje; conserva
ID, contacto, dirección y fecha. Las respuestas de conversación filtran además
representaciones enriquecidas que pudieran reconstruir el adjunto o texto.

Si aún no existe el original, se registra una marca mínima sin contacto. Los
acuses, el historial, los ecos y el enriquecimiento posterior respetan ese
estado terminal. Un aviso repetido es idempotente. Se publica un refresh live
con `isNew=false`, sin nuevos no leídos, automatizaciones ni agente. Los trabajos
pendientes de entrega/enriquecimiento de ese mensaje se completan sin contenido,
y el worker comprueba el estado antes de enviar una notificación pendiente.
No se puede retirar una notificación que ya fue entregada al dispositivo.

No se agregan secrets, permisos, tablas ni crons para este flujo: utiliza la
integración conectada y sus webhooks actuales. No se deduce anulación a partir
de un acuse de entrega, un payload vacío ni un borrado local para uno mismo.

Un mensaje multimedia puede llegar con su ID y además con una URL firmada de
`lookaside.fbsbx.com`/CDN de Meta. Esa URL no cuenta como media persistida: es
temporal, requiere autorización fuera del navegador y debe resolverse de nuevo
con el token de Meta para copiar el archivo a `mediaStorageService`. El outbox
`meta_enrichment` sólo considera completada la media cuando `media_url` ya apunta
a storage estable. El mismo worker detecta filas antiguas que terminaron con URL
temporal, revive únicamente su job terminal y reemplaza la URL en la misma fila;
no crea otra burbuja ni otro cron y sólo corre mientras Meta directo siga
conectado.

`value.statuses[]` es un recibo de entrega, no un mensaje visible. Debe buscar la
fila saliente por `wamid`/`meta_message_id`, actualizar únicamente estado y error,
y publicar un refresh con `isNew=false`. Nunca debe pasar por el alta normal de
mensajes ni crear una burbuja vacía. Si el ACK llega antes de que termine el POST
a Graph, se permite guardar temporalmente una fila `message_type=status` sin
contacto; esa fila es invisible para conversación, bandeja y conteos, y el
INSERT del envío la convierte en el mensaje real usando el mismo `wamid`.

Los formatos entrantes se normalizan antes de construir el journey. Además de
texto, media, ubicación estática/en vivo, reacción, botones, interactivos y
plantillas, el extractor compartido lee `contacts`, `order`, `product`, encuestas,
eventos, pagos, respuestas de botón/lista/Flow, `system` y el mensaje anidado de
`edit`. QR/Baileys conserva además vCard, pedido, producto, encuesta, evento,
solicitud de pago, invitación a grupo, solicitud de teléfono y paquete de
stickers cuando son contenido visible; recibos técnicos y mutaciones cifradas
no crean globos independientes. En particular, `contacts` dentro del ACK que
Graph devuelve al enviar texto sólo describe al destinatario resuelto; no se
presenta como contacto compartido salvo que el tipo del mensaje o el contenido
QR declare explícitamente una tarjeta de contacto.

`message_presentation` es la frontera pública: `{kind, header, body, footer,
buttons, sections}`. Una sección contiene solo título y filas
`{kind,label,value}`. No expone URL accionable, teléfono accionable, payload,
invite code, token de Flow, firma, nonce ni ID interno. Si una fila histórica
tiene `message_text` vacío o el placeholder `[object Object]`, el GET vuelve a
extraer el texto desde `raw_payload_json`; no exige reescribir ni borrar el
evento original. Un `edit` sin contenido y un `status` son controles, no
burbujas visibles.

La moneda de pedidos/pagos pertenece al payload externo. Solo se formatea si el
proveedor incluyó un código ISO explícito; nunca se rellena con un default de
cuenta, país o navegador. Los eventos compartidos no reinterpretan horas desde
la zona del dispositivo: mientras el payload no cruce por los helpers de zona
del negocio, la tarjeta muestra nombre, descripción, ubicación y enlace, pero no
inventa una hora local.

`type=unsupported`/`unknown` y los errores `131051` o `131060` significan que el
proveedor no entregó el contenido a Ristak; no demuestran que WhatsApp haya
perdido el mensaje ni tienen relación con el método de pago. El payload se conserva
para soporte. Si hay QR del mismo número, Ristak intenta recuperar esa copia por
identidad exacta. Mientras no la tenga, la interfaz muestra `Contenido no disponible`
y explica que WhatsApp no entregó el contenido. No inventa texto, media ni tipo.
El `error_message` de una entrada es diagnóstico
del proveedor y nunca equivale a un fallo de envío del negocio. Los indicadores
rojos y el detalle de rechazo se reservan para salidas realmente fallidas.

Los controles `edit`/`system` y el contenido no entregado por el proveedor se
persisten y publican para refrescar el historial, pero no se pasan a citas,
automatizaciones ni al agente conversacional como una respuesta nueva.

### Recuperación de contenido inbound mediante QR

La API conserva la autoridad y su fila canónica. La única excepción al descarte
de inbound vivo de Baileys es **enriquecer contenido que la API no entregó**:

- `whatsapp_qr_inbound_backups` conserva hasta 1,000 copias pendientes por número,
  hasta 512 KiB por copia y con caducidad de siete días. Se purga al capturar otra copia; no necesita cron
  ni secretos nuevos. La tabla vive en la DB del cliente, contiene sólo contenido
  de mensajes/metadata de protocolo y desaparece al eliminar el número asociado.
- Si QR llega primero, esa copia no crea burbuja, contacto, unread, push ni
  automatización. Si el webhook llega primero, QR puede completar esa misma fila.
- Deben coincidir `protocol_message_key_id`, Phone Number ID oficial, número del
  negocio e interlocutor normalizado. Nunca se busca por texto o cercanía de hora.
- La recuperación conserva ID, WAMID, proveedor, adaptador oficial, transporte,
  contacto y hora original. `raw_payload_json.qrInboundRecovery` registra la fuente
  Baileys y el payload oficial original; los errores de contenido desaparecen de
  las columnas visibles. Un replay de `unsupported` no borra el contenido completo.
- La actualización publica SSE como enriquecimiento (`isNew=false`), no suma
  unread ni envía otro push. Si el push original sigue pendiente, se completa con
  el texto recuperado. `business_effects_claimed` reserva una sola ejecución de
  citas/automatizaciones/agente cuando la recuperación corresponde a tráfico vivo.
  Un import o recuperación de historial nunca activa esos efectos.
- Los archivos sólo se descargan cuando se demuestra una entrada oficial sin
  contenido. Si QR llegó primero, el outbox Meta existente descarga después del
  ACK y conserva reintentos; el raw recuperado permite descargar aunque la copia
  temporal ya haya caducado. El archivo usa el storage normal de chat.
- Al recibir un webhook sin contenido, o abrir de nuevo una conexión QR, se pide
  al teléfono vinculado la copia exacta con `requestPlaceholderResend` de Baileys.
  Es una lectura interna, no un reenvío al cliente. Exige licencia activa, QR
  habilitado/conectado y el mismo número; respeta un cooldown de cinco minutos.
  Al conectar se revisan hasta veinte entradas pendientes de los últimos siete
  días y las respuestas se marcan como historial para evitar acciones antiguas.
  Si en diez segundos no llega la copia individual, se pide una sola página de
  hasta cincuenta mensajes con `fetchMessageHistory`, anclada en el ID real y su
  timestamp de proveedor en milisegundos. La fila se vuelve a comprobar antes
  de la consulta; no se pide historial si ya se recuperó, se eliminó, la licencia
  bloqueó WhatsApp o QR se desconectó/deshabilitó/cambió de número. El timer es
  de un solo uso, se cancela al cerrar el socket y no agrega un cron.
  Antes del historial, si Baileys conoce un LID y su mapping inverso confirma el
  mismo teléfono del contacto, también se solicita esa copia por la identidad
  interna del chat. La consulta de historial conserva el PN; jamás se inventan
  LIDs a partir de un teléfono. El claim de solicitud recuerda si era histórico
  aunque la respuesta tarde y Baileys ya haya vencido su cache de metadata.
  Si el teléfono no devuelve el contenido, se conserva el aviso honesto.

Todo envío de texto aceptado por Graph debe persistirse de inmediato con el texto
visible, la autorización original de fallback, `provider=meta_direct`,
`source_adapter=meta_direct`,
`meta_message_id`, `wamid`, `contact_id` y `localMessageId`. Los ACK posteriores
se fusionan con esa misma fila. Texto, plantillas, interactivos, ubicación,
foto, documento, video y audio seleccionados para Meta Direct salen por Graph y
nunca usan el endpoint de mensajes ni el upload de YCloud. El fallback QR aplica
con las mismas reglas estrictas de indisponibilidad que YCloud.

Las fotos, videos y documentos recién adjuntados se cargan como bytes al endpoint
de media del proveedor seleccionado y `/messages` recibe su Media ID. La foto se
normaliza a JPEG y el video a MP4 H.264/AAC. El preview del historial se guarda
por separado: que Storage no pueda dar una URL pública HTTPS no bloquea un upload
oficial exitoso. Las referencias públicas externas legacy conservan su envío por
enlace HTTPS validado. Un `mediaAssetId` de Chat o de Media se lee desde Storage
para enviar los bytes, evitando que un WebP generado por la biblioteca termine
como un enlace de imagen incompatible para Meta. Media exige usuario autenticado,
lectura de `settings_media` y licencia del módulo; Chat conserva su acceso propio.
Los assets deben estar listos, pertenecer al negocio y no estar eliminados.
La biblioteca administrativa histórica `module=media, business_id=default` de
la base aislada también pertenece a la instalación actual; sólo se admite ese
namespace al resolver el negocio configurado, nunca otro negocio ni Chat en
`default`. El resolver de documentos privados y el respaldo QR posterior usan
la misma frontera de propiedad y mantienen sus respectivas autorizaciones.
Automatizaciones/Sites no se convierten en referencias de Chat por este cambio.
Los documentos privados mantienen su resolver autorizado y nunca se publican
para enviarse; su ID permite recuperar los bytes para un respaldo posterior.

El formato de un documento tambien forma parte de la frontera de proveedor. La
lista oficial de WhatsApp Business Platform incluye TXT, PDF y formatos de
Microsoft Office, pero no XML ni ZIP. Ristak permite seleccionar esos dos
formatos porque WhatsApp QR/Baileys y otros canales si pueden transportarlos;
cuando la fila seleccionada resuelve a Meta directo o YCloud y autoriza respaldo,
Ristak envía XML/ZIP por el QR conectado del mismo teléfono sin intentar el upload
oficial. Conserva bytes, filename y MIME `application/xml`/`application/zip`, y
registra el motivo del transporte. Sin ese QR o con `allowQrFallback=false`, se
detiene con un error accionable. La ruta `whatsapp_api` de HighLevel conserva su
bloqueo: no puede desviarse a un QR nativo de otro canal por reflejo.

Meta directo también conserva el contrato conversacional nativo. Una respuesta
saliente usa `context.message_id`; una reacción usa `type=reaction` con
`reaction.message_id` y `reaction.emoji`; al abrir el chat, el visto se manda por
Graph con `POST /{PHONE_NUMBER_ID}/messages`, `status=read` y el `wamid` entrante.
Ese acuse se resuelve por la fila real `provider=meta_direct`: nunca debe caer al
endpoint `markAsRead` de YCloud por una preferencia global vieja. Si el número
tiene QR como respaldo, Baileys tampoco manda un segundo visto mientras
`api_send_enabled=1`.

Un error de lectura Graph `100/33` no desactiva la conexión ni cambia el
proveedor, incluso si su texto menciona el Phone Number ID: también puede
significar que esa operación no está soportada. El acuse fallido conserva el
estado remoto pendiente y se registra en logs; sólo un token inválido (`190`)
marca reconexión desde esta ruta. Los envíos mantienen su detección completa de
permisos y registro del número. El contrato POST también está implementado en
el [SDK oficial de Meta](https://github.com/WhatsApp/WhatsApp-Nodejs-SDK/blob/main/src/api/messages.ts)
(`status` usa `send`, cuyo método común es POST).

La suscripción `/{WABA_ID}/subscribed_apps` se crea al conectar. Si el relay no
ha recibido eventos durante al menos 30 minutos, el siguiente envío Meta Direct
renueva esa suscripción de forma idempotente antes de mandar el mensaje. Los
intentos se limitan a uno cada seis horas mediante
`whatsapp_meta_direct_last_subscription_refresh_at`; un fallo al renovar se
registra, pero no cambia de proveedor ni derrama el envío hacia QR.

Los mensajes Click to WhatsApp llegan en `value.messages[].referral`. Meta
entrega el contrato plano `source_id`, `source_url`, `source_type`, `headline`,
`body`, `media_type`, `image_url`, `video_url` y `thumbnail_url`. El adaptador
debe conservar ese objeto sin renombrarlo como evento YCloud; la capa neutral
extrae los mismos campos `detected_*`, crea el touch en
`whatsapp_api_attribution`, actualiza la atribución del contacto y expone el
preview por mensaje. Si la URL visual es temporal de Meta, se re-hospeda antes
de guardarla.

No se deben renombrar estos campos como eventos YCloud. Ambos pipelines terminan
en el mismo modelo interno, pero conservan `provider`, `source_adapter`,
`origin`, payload crudo e IDs propios.

### Baileys

Baileys procesa `messages.upsert`, `messaging-history.set` y ACKs del socket.
Es transporte QR y fallback; no es un proveedor de Cloud API, no usa las
credenciales de Meta/YCloud y no debe consumir sus webhooks. Mientras la API
oficial del mismo número esté operativa, `captureQrChatMessage` omite el tráfico
vivo como fuente de mensajes. HistorySync puede importarse en paralelo y las
copias inbound QR pueden completar una entrada oficial sin contenido bajo el
contrato de recuperación anterior; nunca crean una segunda burbuja viva.
La excepción de control es una anulación explícita: `messages.update` con
`messageStubType=REVOKE` o un `protocolMessage` de tipo `REVOKE` retira el mensaje
identificado por la llave original. Puede actualizar su copia API por identidad
exacta sin crear otra burbuja ni cambiar su proveedor. `messages.delete` no se usa
para esto porque también representa eliminaciones locales. Un ACK posterior no
restaura un mensaje anulado.
La disponibilidad oficial se resuelve con el contrato neutral de la fila
seleccionada: YCloud exige su API key y Meta directo exige su conexión/token
propios. Nunca se puede declarar Meta directo inactivo por no tener una API key
de YCloud. Si HistorySync trae un WAMID que ya pertenece a una fila API oficial,
la importación se omite y conserva `provider`, `source_adapter`, `transport` y
`origin` oficiales.

Cuando QR/Baileys sí es el transporte activo, los bytes entrantes se descargan
desde el socket y se rehospedan por `mediaStorageService` antes de persistir el
mensaje. La subida usa el WAMID y el número conectado como clave idempotente; el
historial y los reintentos ven la misma URL estable de Bunny en vez de duplicar
el archivo o depender de la sesión de WhatsApp Web.

### Relevo de conexiones QR durante una actualización

El watchdog de QR intenta reabrir las sesiones al arrancar. Si encuentra una
línea ocupada, `whatsappQrDeployment.js` revisa sólo las pendientes en una consulta
por segundo durante un máximo de 150 segundos. El proceso que dirige el arranque
renueva su propio lease y comprueba el plan antes de solicitar un relevo o
reanudar. Las demás líneas se abren sin esperar a la ocupada. Al apagar la
integración o iniciar el cierre del servicio se cancela la espera.

En PostgreSQL, el watchdog usa un cliente dedicado de `LISTEN` para todas las
líneas de la instalación mientras está activo. El aviso `ristak_whatsapp_qr_deploy`
identifica los dos procesos, la versión y el id interno de línea. Sólo se acepta
si la versión solicitante es posterior según `APP_VERSION`, ambos leases están
vigentes y la línea sigue autorizada. La instancia anterior conserva la conexión
mientras procesa envíos, entradas, historial o cambios de credenciales. Cuando
queda libre, cierra el socket sin logout, libera su propio lease y deja diez
segundos de prioridad al relevo. Si falta el aviso, la versión no es posterior
o el proceso anterior no implementa este protocolo, se espera la liberación
normal o el vencimiento del lease. Sigue vigente la revisión cada cuatro minutos.

Una apertura en curso se comparte por línea dentro del proceso. Entre procesos
siempre se requiere la adquisición atómica del lease de sesión. Ante un error de
base de datos se omite la apertura. El nuevo propietario relee el estado y las
credenciales guardadas después de adquirirlo. El relevo no reenvía mensajes
ni introduce secretos o ajustes de despliegue adicionales.

Al ceder el QR o cerrar el proceso con sesiones activas, el servidor anterior
termina sus conexiones de eventos del chat. Escritorio y móvil web reconectan
el stream y actualizan la bandeja y el hilo abierto. De otro modo, los latidos
del proceso anterior podrían ocultar que los avisos ya salen del nuevo.

### Reconexión y emparejamiento manual

El botón manual de conexión también es la autoridad sobre el backoff de pairing.
Si existe un timer de reconexión sin socket activo, el clic conserva el lease, el
deferred y la condición de emparejamiento fresco del intento anterior, cancela la
espera y abre el siguiente socket de inmediato. No debe responder con un estado
`reconnecting` viejo que deje el modal sin código, ni cerrar/reemplazar un socket
sano o uno que ya esté generando QR.

La revisión de WhatsApp Web usa por defecto la versión compatible incluida en la
versión fijada de Baileys. Ristak no consulta ni fuerza la revisión más nueva en
cada socket, porque eso puede adelantar el protocolo a los protobufs instalados.
La excepción automática es un cierre `405` durante el handshake: ese código
puede indicar que WhatsApp rechazó la revisión cliente. Ristak consulta primero
la revisión publicada por Baileys. Si no obtiene una revisión vigente, posterior
y de la misma familia `major.secondary`, consulta la de WhatsApp Web. Las
sesiones comparten la consulta en curso, con timeout y cooldown por fuente. Si
hay candidata, se adopta en memoria y se reintenta de inmediato sin interrumpir
otros sockets sanos. Si ninguna sirve, el modal muestra el error 405 con la
opción de reintentar. Tanto el reintento manual como la reanudación automática de
sesiones guardadas conservan las credenciales. `WHATSAPP_WEB_VERSION` mantiene prioridad
como override manual de emergencia y desactiva esta recuperación automática;
no se requiere ningún secret, cron ni configuración nueva para el flujo normal.

## Reglas de Coexistence

En Embedded Signup v4, Meta activa este flujo automáticamente cuando el usuario
ingresa un número que ya está activo en la app de WhatsApp Business. Un número
nuevo sigue el flujo estándar de Cloud API.

1. Un número puede seguir activo en WhatsApp Business y en una API oficial.
2. `history` es importación, no tráfico nuevo. Se persiste y publica para
   refrescar UI, pero no incrementa no leídos ni dispara push, confirmaciones,
   automatizaciones o agente conversacional.
3. `smb_message_echoes` sí es tráfico nuevo enviado manualmente desde la app y
   debe aparecer como única fila oficial. Con API operativa, la captura viva
   `fromMe` de Baileys se omite antes de persistir. La identidad
   `protocol_message_key_id` queda para reconciliar históricos demostrables;
   nunca se compara texto, minuto, tipo de media o parecido visual.
   Un eco humano nuevo de Meta directo/YCloud pausa por 24 horas al chatbot
   asignado en WhatsApp. QR aplica la misma regla cuando es el transporte activo,
   antes de descargar media. El plazo durable se cuenta desde el mensaje en UTC
   y se renueva con cada respuesta externa nueva, únicamente si la pausa anterior
   también vino de WhatsApp Business. Historial, duplicados, controles técnicos,
   pausas manuales, tomas de mando y cierres no alteran ese plazo. Los envíos QR
   propios reservan número emisor + ID de protocolo antes de tocar Baileys, de
   modo que su eco oficial de Coexistence tampoco dispara la pausa. Al vencer,
   el mecanismo existente de estados pausados reactiva al chatbot; los controles
   manuales dentro de Ristak conservan su comportamiento. Si no queda un agente
   activo en ese canal, no se asigna otro automático durante una pausa de origen
   `whatsapp_business`; una reactivación humana explícita sigue teniendo efecto.
4. El historial puede llegar por lotes grandes, duplicado o fuera de orden. El
   procesamiento debe ser idempotente y asíncrono cuando el volumen lo exija.
5. No existe un endpoint Graph genérico para volver a descargar toda la cuenta
   cuando se quiera. `syncMetaDirectHistory` debe seguir reportando
   `not_available`; la carga histórica depende de los webhooks de onboarding.
6. YCloud y Meta directo pueden quedar configurados en la misma instalación,
   pero solo un proveedor API debe ser el remitente activo para un número en un
   momento dado. No se debe enviar el mismo request por ambos “por seguridad”.
7. Baileys puede ser fallback explícito. El resultado final debe registrar
   `transport=qr` y `source_adapter=baileys`. Para `131047` en texto libre, el
   `130472` explícito o un rechazo asíncrono estructural y definitivo de
   plantilla, debe actualizar la misma fila canónica, preservar el ID oficial en
   `ycloud_message_id`/`meta_message_id` y reclamar primero
   `whatsapp_api_qr_fallback_attempts`. El código identifica la ventana; en la
   excepción semántica de plantilla se audita, pero no gobierna la
   clasificación; `130472` sí es una excepción exacta y deliberada.
8. La preferencia global del tenant no decide el proveedor de salida. Cada
   mensaje usa el proveedor de la fila `phoneNumberId` elegida.
9. Al arrancar una versión que introduce la identidad de protocolo, Ristak
   rellena esa llave y fusiona sólo pares históricos QR + eco SMB demostrables.
   Dos mensajes iguales o dos envíos del mismo archivo permanecen separados si
   WhatsApp les asignó identidades distintas.
10. La persistencia compartida debe funcionar igual en PostgreSQL y SQLite.
    Cuando todavía no existe una fila conocida, hace `INSERT ... ON CONFLICT DO
    NOTHING`, resuelve la fila canónica por ID de proveedor, WAMID o
    `protocol_message_key_id`, y sólo entonces actualiza por la llave primaria
    con `ON CONFLICT(id) DO UPDATE`. Nunca se usa una actualización de conflicto
    sin objetivo: PostgreSQL la rechaza y el mensaje quedaría enviado por el
    proveedor pero marcado como error dentro de Ristak.
11. El ID oficial del proveedor manda. En tráfico nuevo con API operativa no se
    crea la fila espejo de Baileys; YCloud/Meta produce la única fila y sus
    estados `accepted`, `sent`, `delivered` y `read` la actualizan. La fusión por
    `protocol_message_key_id` repara/importa históricos exactos y permite completar
    una entrada oficial sin contenido. No se
    permite resolver ningún caso por texto, hora, teléfono aproximado ni
    deduplicación visual. El mantenimiento de arranque también restaura una
    plantilla Meta que una versión anterior hubiera etiquetado como QR sólo
    cuando `whatsapp_api_template_sends` prueba el envío oficial y no existe un
    claim en `whatsapp_api_qr_fallback_attempts`; un fallback QR real nunca se
    reescribe como API. Si el índice único ya posee una identidad de protocolo,
    el backfill deja cualquier fila histórica conflictiva sin materializar y la
    reporta para auditoría; esa condición nunca debe impedir el arranque.
12. `(provider, provider_message_id)` es una identidad única. El mantenimiento
    de arranque fusiona duplicados históricos demostrables antes de crear el
    índice único parcial; si encuentra un conflicto entre conversaciones
    distintas, no borra nada y deja una advertencia para revisión manual.

## Embedded Signup centralizado

La pantalla `Configuración > WhatsApp` prepara el onboarding con Ristak
Installer por llamadas backend-to-backend. El botón **Conectar WhatsApp** navega
la misma pestaña a `/meta/whatsapp/connect` en el dominio central autorizado;
ahí se ejecuta el SDK y se abre únicamente la ventana oficial de Meta. Al
terminar, la pestaña regresa
al mismo origen y a `/settings/whatsapp/numbers`, conservando la sesión desde la
que inició el usuario aunque la instalación tenga dominio personalizado y dominio
Render. El origen se toma del request, se firma en `state` y Installer lo valida
contra `installations.app_url` y `installations.app_origin_url`; nunca se acepta
un destino arbitrario enviado por el navegador. El SDK nunca corre desde dominios variables como
`*.onrender.com`, por lo que no depende de registrar cada cliente como dominio
JSSDK en la app de Meta. La instalación crea un `state` firmado con su licencia y
TTL de 15 minutos; el navegador no recibe tokens ni App Secret.

Si el tenant nació directamente desde el Blueprint y no tiene licencia ni variables de
Installer, crea una identidad técnica central con prueba Ed25519 de su URL pública y usa esa
credencial para este mismo onboarding. No se muestra un paso extra, no se copian secrets al
servicio y el token de Meta sigue terminando cifrado únicamente en la base del tenant. Una
instalación gestionada siempre reutiliza su `license_key` e `installation_id`; el fallback no
duplica la conexión ni altera el contrato de relay.

Installer es dueño de `meta_app_id`, `meta_app_secret`,
`whatsapp_business_login_config_v4_id` y del webhook central. La clave v4 es
obligatoria; la configuración v2 anterior sólo permanece como referencia y no
se usa como fallback. Meta detecta Coexistence o Cloud API según el número
ingresado. El JavaScript SDK usa
`featureType=whatsapp_business_app_onboarding` para mantener disponible
Coexistence. Recibe el `code` y los IDs de la sesión, y el backend central:

1. valida firma, licencia, instalación, dominio y expiración;
2. canjea el `code` y valida `app_id`, permisos, WABA y Phone Number contra Graph;
3. entrega el token en tránsito al endpoint firmado
   `/api/whatsapp-api/meta/connect/complete` de esa instalación;
4. confirma, con otro callback HMAC y los IDs exactos, que el tenant dejó
   habilitados `meta_direct`, el número oficial y `installer_relay`;
5. activa una ruta exclusiva `waba_id -> installation_id`;
6. retransmite `object=whatsapp_business_account` por la cola durable existente
   hacia `/api/whatsapp-api/meta/webhook-relay`.

El sitio web es obligatorio por defecto en el portfolio comercial. La casilla
para declarar que el negocio no tiene sitio ni página de perfil sólo se habilita
a Solution Partners Select o Premier aprobados para Partner-led Business
Verification. No depende del número ni puede habilitarse desde Ristak. Si Meta
aprueba a Ristak, Installer deberá procesar el `account_update` con
`PARTNER_CLIENT_CERTIFICATION_NEEDED` y certificar al cliente antes de permitir
el envío de mensajes.

Fuentes de este contrato: [Meta — sitio web opcional](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/website-optional/)
y [Meta — Embedded Signup v4](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/version-4/).

La conexión no se considera operativa sólo porque Meta devolvió un token o
porque `/{WABA_ID}/subscribed_apps` respondió. Antes de guardar `connected`, el
tenant debe listar `/{WABA_ID}/phone_numbers` con el token recibido y comprobar
que el `Phone Number ID` seleccionado está en esa respuesta. El Installer valida
además que el token sea `SYSTEM_USER`, no esté vencido y conserve
`whatsapp_business_management` y `whatsapp_business_messaging`. Una autorización
de Meta Ads, Facebook o Instagram nunca puede sustituir el token cifrado de
`whatsapp_meta_direct_*`, aunque pertenezca a la misma app y al mismo negocio.

Meta puede retirar permisos o acceso al activo después del onboarding. Si Graph
responde `code=100/subcode=33`, `code=190`, `code=133010` (`Account not
registered`) o un error equivalente al operar el WABA/número o hacer un envío
real, Ristak cambia la conexión a
`reconnect_required`, desactiva el envío API de esa fila y muestra una instrucción
corta para reconectar. `133010` no se presenta como un token vencido: indica que
el número debe volver a vincularse/registrarse mediante Embedded Signup. Las
operaciones auxiliares no tienen esa autoridad: un
`100/33` aislado al marcar un mensaje como leído puede referirse sólo a ese WAMID
o a su contexto de Coexistence y no debe apagar el remitente. La excepción es un
`100/33` cuyo texto identifica exactamente al `Phone Number ID` configurado y
confirma que ese objeto no existe, no puede cargarse o perdió permisos: esa señal
sí pertenece al remitente completo. En esa ruta un `code=190` también cambia el
estado global porque confirma que el token dejó de ser válido.
No debe seguir presentando un token realmente revocado como conectado ni exponer
el error crudo de Graph al usuario. La reconexión explícita vuelve a validar el
activo y reactiva la misma fila; no borra historial, plantillas ni contactos.

En `Configuración > WhatsApp > Números`, las columnas **Envío oficial** y
**Respaldo QR** siempre representan estados independientes. La columna oficial
nunca muestra `WhatsApp Web`: una fila Meta sana dice `API de Meta conectada`,
una autorización perdida dice `Reconectar Meta` y una fila únicamente QR dice
`Sin API oficial`. Cuando `meta_direct.status=reconnect_required`, la pantalla
muestra además el error normalizado y una acción directa para iniciar de nuevo
Embedded Signup. `connected_at` es histórico y no puede ocultar el estado
operativo actual. El QR conserva su propio badge y puede seguir conectado como
respaldo sin hacer pasar a la API por sana.

Las columnas **Calidad** y **Límite compartido** aplican únicamente a una
conexión oficial. Meta directo consulta `quality_rating` y el campo vigente
`whatsapp_business_manager_messaging_limit`; `messaging_limit_tier` es legado y
no debe usarse en llamadas nuevas. La calidad pertenece al número, mientras que
el límite corresponde al Business Portfolio y se comparte entre sus números,
aunque Graph permita consultarlo desde cada Phone Number ID. Al conectar y al
presionar **Sincronizar**, Ristak vuelve a consultar cada proveedor oficial,
persiste esos valores y no borra un valor conocido porque un payload parcial lo
omita. Una fila sólo QR muestra `No aplica` en ambas columnas. En una fila API,
`NA`/`UNKNOWN` significa `Aún sin calificación`; la ausencia inesperada del campo
se muestra como `No disponible`, no como si QR y API fueran equivalentes.

El token termina cifrado sólo en la base del tenant. Installer conserva metadata
de sesión y ruteo; un payload de entrega pendiente queda cifrado temporalmente y
se destruye al recibir el ACK. Si el tenant estuvo caído, el siguiente state
válido de la misma instalación adopta esa entrega pendiente y vuelve a enviarla
sin canjear otro code ni reabrir OAuth. YCloud y Baileys no participan en este
flujo.

El callback firmado `/meta/connect/complete` responde el ACK inmediatamente
después de validar Meta, guardar el token cifrado, activar el número y elegirlo
como remitente principal. Esa escritura reactiva también
`whatsapp_api_enabled=1`: una desconexión anterior de YCloud no puede dejar la
conexión Meta en verde mientras el detector genérico permanece apagado. Los
valores críticos se guardan en un solo lote para no convertir la latencia de la
base en un falso timeout. La creación/revisión de plantillas default y la
sincronización de tareas de la integración se ejecutan después, en segundo
plano: son importantes, pero no pueden retrasar el ACK ni hacer que Installer
muestre una entrega fallida cuando la conexión crítica ya quedó operativa.
La misma promoción vuelve ese número la autoridad global compatible; cuando es
el único número local disponible queda marcado automáticamente como remitente
principal, junto con su proveedor, WABA y Phone Number ID.

Si la respuesta del ACK se pierde o vence el timeout después de que el tenant ya
terminó, Installer consulta el callback firmado
`/meta/connect/readiness`. Sólo acepta `ready=true` cuando coinciden WABA y Phone
Number ID, el token sigue configurado, el proveedor activo es `meta_direct`, la
API general está habilitada, el número permite envío oficial y el modo es
`installer_relay`. Una respuesta HTTP aislada nunca basta para activar el ruteo.

Los callbacks Installer -> tenant (`/meta/connect/complete`,
`/meta/connect/readiness`, `/meta/setup-prefill` y `/meta/webhook-relay`) están antes de la autenticación
humana del router porque usan HMAC, timestamp, nonce e installation ID. Todas las
rutas operadas por una persona están después de `router.use(requireAuth)`. No se
debe volver a montar `requireAuth` sobre todo `/api/whatsapp-api`, porque eso
bloquea los callbacks firmados antes de validarlos. `costsRoutes` se monta sólo
en `/api/costs`: su autenticación y permiso de costos no pueden bloquear rutas
de WhatsApp, chatbot ni callbacks de otros módulos.

Al finalizar, `meta_direct` pasa a ser el proveedor API activo. La configuración
YCloud permanece guardada para un cambio explícito posterior; nunca se hacen dos
envíos simultáneos.

Al desconectar una conexión que usa `installer_relay`, Ristak exige primero el
ACK de `/api/license/whatsapp/meta/disconnect`; sólo entonces elimina el token
local. Así no queda un WABA central activo enviando eventos a un tenant que ya
se considera desconectado.

## Número principal, respaldos y desconexión desde Ristak

En **Configuración → WhatsApp → Números**, el primer número conectado se vuelve
principal y se identifica con una estrella. **Convertir en predeterminado**,
desde el menú de tres puntos, cambia el remitente para envíos que no tienen un
número asignado. Los números adicionales muestran su posición. Una sesión QR y
una API del mismo teléfono representan el mismo número del negocio. Al conectar
la API de ese mismo número, se prefiere la API y se conserva su posición.

Las conversaciones y las automatizaciones con remitente elegido conservan su
selección. Para elegir una excepción al respaldo automático, abre **Configurar
respaldo QR** en la fila API o **Usar como respaldo QR** en la fila que enviará
por QR. La opción **Automático · QR del mismo número** restaura la selección por
teléfono. Si no hay un QR autorizado disponible, el envío sigue las reglas de
error del canal y Ristak no elige un número ajeno.

La selección principal usa `whatsapp_api_phone_numbers.is_default_sender` y
cada número API guarda su asignación explícita en
`whatsapp_api_phone_numbers.qr_fallback_phone_number_id`. El cambio de
principal usa `POST /api/whatsapp-api/phone-numbers/default` y la asignación usa
`PUT /api/whatsapp-api/phone-numbers/:phoneNumberId/qr-fallback`.

El contenedor **Pausas automáticas para QR** sólo aparece cuando al menos un
número de la cuenta tiene una sesión con estado `connected`. Una cuenta que
únicamente usa WhatsApp API, o cuyos QR están pendientes, apagados o
desconectados, no muestra ese ajuste.

La última columna de cada fila en `Configuración > WhatsApp > Números` es la
autoridad para retirar una conexión individual. La acción siempre nombra el
proveedor o transporte y exige escribir `DESCONECTAR`. En este flujo
**desconectar no significa borrar ni dar de baja el número real**:

- YCloud: la fila deja de ofrecerse para enviar y sus nuevos eventos se ignoran
  localmente. Ristak no llama una operación remota para borrar el número real.
  Si todavía tiene un QR recuperable, la fila se convierte en `provider=qr` y
  pierde WABA, métricas, payload e identidad YCloud; si no tiene QR recuperable,
  la fila local y su sesión/auth QR muerta se eliminan. Las preferencias de
  contactos y mensajes programados se mueven a una fila oficial del mismo
  teléfono cuando existe. Si era el último número YCloud activo,
  primero bloquea globalmente la entrada YCloud y deshabilita todas sus filas;
  después exige que el endpoint remoto confirme `disabled`/`inactive` antes de
  limpiar la API key, secreto e identificadores locales. Si YCloud falla, la
  entrada permanece bloqueada, el estado queda `disconnect_pending` y se
  conservan llave e ID para reintentar; Ristak no reporta una limpieza remota
  que no pudo comprobar.
- Meta directo: se desactiva el ruteo central de Installer, se elimina el token
  local cifrado y la fila queda inactiva. El número sigue registrado en Meta y
  Coexistence no se cancela ni se desregistra remotamente.
- QR/Baileys: se cierra la sesión WhatsApp Web y se eliminan únicamente el auth
  state y la fila local QR. No se elimina la cuenta ni el número en WhatsApp.
- Si una fila oficial tiene respaldo QR, las dos conexiones se desconectan con
  acciones separadas. Retirar QR no toca API; retirar API no toca el QR.

Mensajes, contactos, plantillas, eventos e IDs históricos permanecen para
auditoría aunque desaparezca la fila operativa YCloud. En plantillas esto
significa conservar el contenido editable y los campos `ycloud_*` de diagnóstico,
pero vaciar la propiedad neutral `template_provider/provider_*`, retirar los
snapshots YCloud de `whatsapp_api_templates` y liberar sus referencias de envío;
no siguen disponibles para operar. También se retiran el saldo y las alertas
operativas propias de esa conexión. Una sincronización normal no puede reactivar
YCloud sin integración y credencial activas; una conexión explícita posterior
vuelve a crear/sincronizar las filas vigentes del proveedor.
Al arrancar, una reparación idempotente retira filas YCloud heredadas que ya no
tienen credenciales, ejecuta la misma limpieza de plantillas y conserva
únicamente sus QR recuperables como filas QR.
Una fila convertida a QR que después quede `reconnecting` sin auth guardado se
considera huérfana y también se elimina, aunque conserve el marcador histórico
de su conversión desde YCloud.
También revisa el último resultado operativo de Meta: si quedó persistido un
`133010` sin un éxito posterior, marca `reconnect_required` antes de habilitar
crones o nuevos envíos.

El receptor público YCloud responde de forma inerte y no persiste evento,
mensaje ni contacto cuando falta cualquiera de estas condiciones locales:
integración habilitada, API key guardada, endpoint configurado y al menos una
fila YCloud con `api_send_enabled=1`. YCloud no garantiza un header con el ID del
endpoint; si una entrega o relay sí lo incluye, Ristak exige que coincida, y la
firma `YCloud-Signature` sigue siendo la identidad criptográfica cuando existe
el secreto. Esto corta los webhooks huérfanos que un proveedor remoto todavía
intente entregar después de una desconexión. La respuesta HTTP sigue siendo
`200` para evitar reintentos infinitos del proveedor, pero el payload no entra
al CRM.

## Credenciales y configuración

Las credenciales viven cifradas en configuración interna/base de datos. No se
documentan valores reales y no se copian a código o Git.

YCloud usa las claves `whatsapp_api_ycloud_api_key_encrypted` y
`whatsapp_api_webhook_secret_encrypted`, además de IDs/estado con prefijo
`whatsapp_api_*`.

Meta directo usa claves con prefijo `whatsapp_meta_direct_*`, incluyendo token
de system user cifrado, WABA ID, Phone Number ID, Business ID, App ID, modo de
webhook y bandera de Coexistence.

Baileys usa las tablas/estado de sesión QR. Nunca debe leer el token de system
user de Meta ni la API key de YCloud.

## Mapa de código

- Registro y reglas neutrales:
  `backend/src/services/whatsapp/providers/providerRegistry.js`.
- Adaptador de webhook Meta directo:
  `backend/src/services/whatsapp/providers/metaDirectWebhookAdapter.js`.
- Payloads y normalización de plantillas Meta directo:
  `backend/src/services/whatsapp/providers/metaDirectTemplateAdapter.js`.
- Orquestación compartida, persistencia, envíos y compatibilidad:
  `backend/src/services/whatsappApiService.js`.
- Socket QR/Baileys: `backend/src/services/whatsappQrService.js`.
- Endpoints API/autenticados: `backend/src/routes/whatsappApi.routes.js`.
- Endpoint público YCloud: `backend/src/routes/webhooks.routes.js`.
- Esquema compatible con instalaciones existentes:
  `backend/src/config/database.js` y
  `backend/migrations/versioned/031_whatsapp_provider_foundation.sql` más
  `032_whatsapp_template_provider_foundation.sql`. El claim idempotente del
  fallback de plantillas vive en
  `135_whatsapp_template_qr_fallback.sqlite.sql` /
  `135a_whatsapp_template_qr_fallback.postgres.sql`.

## Checklist operativo de Meta directo

Antes de declarar lista la conexión directa:

1. Confirmar que Installer tiene App ID, App Secret, WhatsApp Config ID y verify
   token, sin exponer sus valores.
2. Validar WABA, Phone Number ID, Business ID, App ID y scopes sin copiar
   secretos al repositorio.
   El token debe depurarse como `SYSTEM_USER`, no estar vencido y poder listar
   el Phone Number ID dentro de `/{WABA_ID}/phone_numbers` justo antes del ACK.
3. Suscribir la app al WABA y verificar recepción real de `messages`, estados,
   `history`, `smb_app_state_sync` y `smb_message_echoes` según los permisos
   aprobados.
4. Implementar/validar sincronización de contactos de `smb_app_state_sync`,
   incluidos BSUID, parent BSUID y username opcionales.
5. Confirmar dedupe cruzado por `wamid` cuando el mismo mensaje aparezca como
   respuesta Graph, status, echo de Coexistence o captura QR.
   El status debe actualizar una fila existente o quedar como recibo invisible
   hasta que llegue el INSERT del envío; nunca debe aparecer como `Mensaje`.
6. Probar texto, plantilla, botones, reacción, imagen, video, documento, audio y
   nota de voz con estados `sent`, `delivered`, `read` y `failed`.
   Probar además respuesta a un `wamid`, reacción entrante/saliente y visto
   saliente por `PUT /{PHONE_NUMBER_ID}/messages`. Probar además que un `100/33`
   de ese acuse no desactiva el envío y que un `190` sí exige reconexión.
7. Probar un lote `history` real y demostrar que no dispara efectos vivos.
8. Probar mensaje manual desde WhatsApp Business y demostrar un solo
   `business_echo` en Ristak.
9. Probar cambio controlado del proveedor activo YCloud a Meta directo y vuelta
   atrás sin perder historial.
10. Verificar soporte con consultas filtradas por `provider`, `source_adapter`,
    `origin`, `provider_message_id` y `wamid`.
11. Probar creación, consulta, edición, eliminación y webhooks de estado de una
    plantilla de texto por Meta directo.
12. Probar una plantilla con imagen/documento/video usando un `header_handle`
    real y confirmar que `header_media_url` no se manda a Graph como sustituto.
13. Probar un mensaje CTWA real por Meta directo y verificar `source_id`,
    headline, body, preview visual y un solo touch por mensaje.
14. Confirmar que cada opción del selector de envío muestra el teléfono exacto,
    aunque dos números compartan nombre verificado o etiqueta.

## Diagnóstico de soporte

Antes de culpar a “WhatsApp”, responder en este orden:

1. ¿Cuál es el `provider` del número y cuál está activo para enviar?
2. ¿Cuál es el `source_adapter` del mensaje?
3. ¿Llegó por `transport=api` o `transport=qr`?
4. ¿Qué `origin` y webhook event lo crearon?
5. ¿Cuál es el `provider_message_id` y cuál el `wamid`?
6. ¿Es `history`, `business_echo`, entrada o status?
7. ¿Existe el mismo `wamid` en otra fila/evento?

No borrar ni “reparar” IDs específicos sin contestar esas preguntas.

## Fuentes externas

- [Meta: webhook de anulación de mensajes (Coexistence)](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/revoke/)
- [Meta: WhatsApp Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-api/overview)
- [Meta: colección oficial de WhatsApp Business Platform](https://www.postman.com/meta/whatsapp-business-platform/overview)
- [Meta: tipos MIME oficiales para documentos de WhatsApp](https://www.postman.com/meta/whatsapp-business-platform/folder/13382743-ecb27be5-4d27-4763-bbee-6a8002c04bf3)
- [Meta: colección oficial de administración de WhatsApp Business](https://www.postman.com/meta/whatsapp-business-platform/documentation/3kru5r6/moved-whatsapp-business-management-api)
- [Meta: plantilla con encabezado de imagen y `header_handle`](https://www.postman.com/meta/whatsapp-business-platform/request/zwo15hw/create-template-w-image-header-text-body-text-footer-and-2-call-to-action-buttons)
- [Meta: Resumable Upload API](https://developers.facebook.com/docs/graph-api/guides/upload/)
- [Meta: referencia oficial de payloads webhook](https://www.postman.com/meta/whatsapp-business-platform/folder/13382743-83ff049c-d89c-4d54-904c-c77964653d6d)
- [YCloud: crear una plantilla](https://docs.ycloud.com/reference/whatsapp_template-create)
- [YCloud: editar una plantilla](https://docs.ycloud.com/reference/whatsapp_template-edit)
- [YCloud: configurar webhooks](https://docs.ycloud.com/reference/configure-webhooks)
- [YCloud: listar números de WhatsApp](https://docs.ycloud.com/reference/whatsapp_phone_number-list)
- [YCloud: eventos webhook y eliminación remota](https://docs.ycloud.com/reference/webhook-events-payloads)
- [YCloud: enviar mensajes](https://docs.ycloud.com/reference/whatsapp_message-send)
- [YCloud: ejemplos y tipos de documentos WhatsApp](https://docs.ycloud.com/reference/whatsapp-messaging-examples)
- [YCloud: ecos enviados desde WhatsApp Business](https://docs.ycloud.com/reference/whatsapp-business-app-sent-message-sync-webhook-examples)
- [YCloud: cambios BSUID](https://docs.ycloud.com/reference/webhook-updates-bsuid)

Las fuentes externas describen contratos del proveedor; este documento manda
sobre cómo se representan dentro de Ristak.
