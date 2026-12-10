# Productor agropecuario del campo (dic 2026)

Un campo puede tener asociados uno o varios **productores agropecuarios**: personas físicas o sociedades.
**Un solo rol visible** (decisión de producto): nunca se pregunta el rol ni hay botones de rol; "es de", "lo trabaja",
"cliente", "arrendatario", dueño y apoderado asignan TODOS como productor. La columna `role` y su CHECK
(dueno|apoderado|productor) quedan en la base por si se reactivan los otros roles (`SINGLE_ROLE_MODE` y
`DEFAULT_ROLE` en `domain/people/roles.ts`; reactivar = apagar el flag y devolver el rol al schema de la tool,
al formulario y al panel), pero hoy solo se escribe `productor`. Sirve para listar y filtrar los campos por nombre, apellido o razón social, desde el
panel y desde WhatsApp/Telegram. Antes solo existía texto libre (`fields.senasa_titular`) y el "grupo"
de los lotes (`plots.grupo`, que sigue siendo otra cosa: titularidad/sociedad de los **lotes**).

## Modelo (migración 151)

- `people` — la **agenda** de cada usuario. `kind` = `persona` (nombre y apellido obligatorios) o
  `sociedad` (razón social obligatoria; nombre y apellido del contacto opcionales). Opcionales: DNI/CUIT
  (7-8 dígitos o 11 con dígito verificador; una sociedad solo CUIT), teléfono (canónico `549…`), email, notas.
  `name_key` la calcula JS (`personNameKey`, `utils/entity-matcher.ts`) y es lo único que se compara:
  "Pérez, Juan" = "juan PEREZ" = "Juan Pérez"; "S.A." = "sa".
- `field_people` — el vínculo campo-persona (`role` siempre `productor` hoy). Una persona puede estar en varios
  campos y un campo puede tener varios productores.
- Índices únicos **parciales** (solo entre vivos): misma persona = mismo `name_key` y mismo DNI/CUIT
  (o ninguno); un DNI/CUIT identifica a una sola persona por agenda. Dos "Juan Pérez" con distinto DNI son
  homónimos válidos; sin DNI en alguno de los dos no se pueden distinguir y se tratan como la misma.
- `user_id` de ambas tablas es el **autor** (la purga de cuentas lo encuentra por esa columna).
- Borrar un campo NO toca `field_people`: el filtro de `accessibleFieldsSql` lo esconde y restaurar el
  campo trae a las personas de vuelta.

## Permisos

| Acción | Quién |
|---|---|
| Ver productores **y datos de contacto** de un campo | dueño y miembros (`accessibleFieldsSql`) |
| Vincular / desvincular una persona | solo el **dueño del campo** (`assertFieldOwner`; el formulario lo valida con `ownedFieldsSql`) |
| Editar / borrar una persona de la agenda | solo quien la cargó |

Un campo ajeno es 404, nunca 403 con nombres. **El bot muestra solo nombre o razón social**: el
contacto (DNI/CUIT, teléfono, email, notas) nunca sale por el chat, ni va al contexto del agente ni al
análisis de datos (las respuestas del bot vuelven al modelo por el historial de la conversación).

## Código

- `src/domain/people/` — `people.repository.ts` (SQL), `people.service.ts` (reglas; UN servicio para
  panel, bot y formulario), `field-people.handler.ts` (bot), `roles.ts`, `person-format.ts`.
- Validación: `domain/auth/edit-validation.ts` (`validPersonName`, `validBusinessName`, `validTaxIdOrNull`,
  `validPhoneOrNull`, `validEmailOrNull`, `validNotesOrNull`, `validFieldPersonRole`): una sola para el
  panel, el bot y los formularios.
- Normalización de nombres: solo `entity-matcher.ts` (`personNameKey`, `personSearchTokens`,
  `splitPersonName`, `looksLikePersonName`, `looksLikeBusinessName`). Sinónimos y frases: solo `lexicon.ts`
  (`fieldPersonRoleCue` —en modo un-solo-rol devuelve siempre `productor`—, `FIELDS_OF_PERSON_RES`, `isSocietyName`, `FIELD_IS_OF_RE`).
- API: `src/routes/field-people.routes.ts` (`/api/auth/people`, `/fields/:id/people`), gate `fields` (free).
  `/fields-tree` trae las personas de cada campo (**sin contacto**) y filtra por `?q=` y `?person_ids=`;
  `/map-data` suma `people_label` para el selector de la barra.
- Panel: `FieldPeople.tsx` (**selector de productor por campo**, ver abajo), `PeoplePanel.tsx` (sub-tab Productores), `PersonFormFields.tsx`,
  buscador en `FieldsTab`, línea y buscador (8+ campos) en `ContextPickers`. El filtro por persona **no**
  cambia el alcance de todo el dashboard: el selector de arriba sigue eligiendo UN campo.

## Dashboard — selector de productor

En Campos y lotes cada campo tiene un selector "Productor agropecuario" (`FieldPeople.tsx`): lista **solo la agenda
propia** (personas y sociedades, ordenada por apellido / razón social, con buscador si hay más de 6; los ya
asignados no se repiten). Elegir uno lo asigna al toque (`POST /fields/:id/people`). Lo asignado se ve como chips
"Juan Pérez · Productor" con × (quitar, con confirmación) y el mismo selector para sumar otro. Al pie:
"Sin productor" (quita, con confirmación) y "+ Nuevo productor…" (nombre y apellido, o razón social: lo crea y lo
asigna). **Solo el dueño** (`can_edit_people`) ve el selector y las ×; un miembro ve los chips en solo lectura.
Optimista, con rollback y un error claro en español (`productorErrorMessage`) si la API falla. Al cambiar, se
refrescan el selector de la barra superior (`notifyMutation` → `useUserFields`) y las listas.

**Dónde se lista el productor**: debajo de cada campo, solo si tiene (nombres o razón social, separados por coma; ni
línea vacía ni "sin productor"): "mis campos" y los listados por persona del bot, Campos y lotes, el selector de
campo de la barra (`people_label` de `/map-data`), y Compartir (`productors` de `/sharing/overview`, UNA consulta
para todos los campos). `/fields-tree` y `/map-data` reutilizan `people`/`people_label`: sin N+1.

## Bot

- **Listar**: "los campos de Pérez", "cuántos campos tiene García", "campos donde Pérez es apoderado / del productor Pérez" →
  `list_fields(person)`, ruteado por regex **antes** del `list_fields` genérico (cuyo regex sin
  anclar listaba todo ignorando el nombre). Si el nombre no es una persona se prueba localidad, cultivo,
  miembro con acceso y error de tipeo (botón); cada desvío loguea `[INTERCEPT]`.
- **Ficha y listados**: `field_info` agrega "👤 Productor: …"; "mis campos" y los listados por persona muestran bajo cada campo "👤 Productor: Juan Pérez" (solo si hay).
- **Asignar**: `set_field_person(field, person, remove?)`. Una sola tool nueva (presupuesto del
  bloque de tools); sin parámetro de rol: "queda como *productor agropecuario* de *La Esperanza*". Sin apellido: pending `lastName` (con un único
  parecido en la agenda se ofrece con botón); nombre de 3+ palabras ambiguo: botones con las lecturas.
  El validador descarta un `person` que no está en el texto expandido (`AI_VALIDATOR DROP person`).
- **Quitar**: `remove:true` el mapper lo manda a `unlink_field_person`, un comando **destructivo**
  (`destructive-commands.ts` + `delete-target.ts`): la confirmación dice quién y de dónde, y fija el vínculo
  (`_linkId`) para quitar ESE: "Pérez ya no trabaja La Esperanza" / "sacale a Pérez de La Esperanza" (basta el apellido). Con varias coincidencias no adivina. La persona queda en la agenda.
- **Guarda de `remove_field_member`**: "sacá a Pérez del campo X" no echa a un miembro si Pérez es el
  titular cargado y no una cuenta con acceso.
- **Datos de contacto por chat**: solo por el formulario `field_person` (el camino seguro: un submit,
  validado, sin pasar por el modelo). Se ofrece con el botón "Agregar datos" tras cargar una persona nueva,
  o con "formulario de productor" / el picker; "cargale el teléfono y el CUIT a Juan Pérez" abre el formulario precargado (el modelo nunca ve el dato). Sin `WHATSAPP_FLOW_ID_FIELD_PERSON` se completa por chat, paso a
  paso (colector conversacional); con el Flow publicado en Meta sale como Flow.

## Sin duplicados

Antes de crear un productor (chat, formulario y panel) se compara con la agenda propia (`compareProducerNames`,
`entity-matcher.ts`):

- **Mismo** salvo acentos, mayúsculas, orden o la forma societaria que a uno le falta ("Agro Sur" = "Agro Sur SA") →
  se reutiliza.
- **Parecido** (tipeo o audio "Juan Peres", espacios, u otra forma societaria SA/SRL) → `409 PERSON_SIMILAR`: el bot
  pregunta "Ya tenés a *Juan Pérez*. ¿Es el mismo?" [Sí, es ese] [No, es otro] (pending `samePerson`, también se
  contesta escribiendo); el panel muestra "¿Quisiste decir …?" con [Usar] / [Crear igual] (`allow_similar`).
- En un mensaje compuesto no se frena: no se crea y se avisa. Un DNI/CUIT distinto = otra persona.

## Una asignación nueva reemplaza la pregunta abierta

"El campo X lo trabaja Y" (`isFieldPersonAssignment`, con el campo) nunca es la respuesta a una pregunta pendiente:
la reemplaza avisando ("Dejé sin hacer lo anterior…"). "lo trabaja Y" a secas sigue contestando "¿quién es?".

## Descubrimiento

- Tras crear un campo: botón "👤 Asignar productor" (`cmd_asignar_productor`) → "¿Quién trabaja *X*?" como pending.
- Tip único tras "mis campos" si ningún campo tiene productor, con un campo real (`productor_campo`).
- Dos ejemplos en la ayuda de Campos y Lotes. La landing / guía no se tocaron.

## Privacidad

- Exportación de datos: `people.csv` y `field_people.csv` (la agenda propia, con contacto).
- Baja de cuenta: se anonimizan las personas de la agenda (nombre, DNI/CUIT, teléfono, email, notas) y se
  cierran los vínculos (la purga está apagada por defecto, así que no se espera a ella).

## Regresiones

`src/domain/people/__tests__/`, `src/routes/__tests__/field-people.routes.test.ts`,
`src/utils/__tests__/field-people-lexicon.test.ts`, `src/ai/__tests__/field-people-tools-registration.test.ts`,
`frontend/src/components/FieldPeople.test.ts` (render del selector) y `pipeline.integration.test.ts` § "personas del campo".
