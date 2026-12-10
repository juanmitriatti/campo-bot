/**
 * field-people.handler.ts — el bot y las personas del campo (dueño, apoderado,
 * productor): listar los campos de una persona y la línea de la ficha del campo.
 *
 * El bot muestra SOLO nombre o razón social y rol: el contacto (DNI/CUIT,
 * teléfono, email, notas) no sale por acá nunca — las respuestas del bot vuelven
 * al modelo por el historial de la conversación.
 *
 * Todo resultado vacío o desvío se loguea (`[INTERCEPT]`): nada se descarta en
 * silencio (invariante 1).
 */
import { pool } from '../../config/db.js';
import { accessibleFieldsSql } from '../shared/accessible-fields.js';
import {
  compactEntityName, personSearchTokens, soundsLikeToken, sqlNormalizedName, splitPersonName,
  looksLikePersonName, looksLikeBusinessName,
} from '../../utils/entity-matcher.js';
import { isSocietyName, sameEntityAnswer } from '../../utils/lexicon.js';
import { dismissButton } from '../../middleware/dismiss-button.js';
import { isFieldOwner } from '../shared/field-access.js';
import { CROPS } from '../../constants/agro-terms.js';
import { callbackPayloadStore } from '../../middleware/callback-payload-store.js';
import { getUserFields, getFieldByName } from '../../services/expenses.js';
import { PeopleService, PeopleError } from './people.service.js';
import { personLabel, tidyPersonName } from './person-format.js';
import { ROLE_LABEL, ROLE_ORDER, DEFAULT_ROLE, type FieldPersonRole } from './roles.js';
import type { HandlerResponse, UserId, ParsedCommand } from '../../types/index.js';
import type { FieldPersonLinkRow, PersonInput } from './people.types.js';
import type { DeleteTarget } from '../../services/delete-target.js';

type FieldRow = Awaited<ReturnType<typeof getUserFields>>[number];

const MAX_SUGGESTIONS = 3;

/** Una línea de campo + (solo si tiene) su productor agropecuario debajo: nunca una línea vacía ni "sin productor". */
export function fieldLine(f: FieldRow | undefined, name: string, productors: readonly string[] = []): string {
  const loc = f?.city ? (f.province ? `${f.city}, ${f.province}` : f.city) : null;
  const ha = Number(f?.total_hectares) || 0;
  const extra = [loc, ha > 0 ? `${ha.toLocaleString('es-AR')} ha` : null].filter(Boolean).join(' · ');
  return `• *${name}*${extra ? ` — ${extra}` : ''}${productors.length ? `
  👤 Productor: ${productors.join(', ')}` : ''}`;
}

export class FieldPeopleHandler {
  constructor(private readonly people: PeopleService = new PeopleService()) {}

  /** Productores de CADA campo accesible en UNA query (sin N+1): nombre o razón social, nunca el contacto. */
  async productorsByField(userId: UserId): Promise<Map<number, string[]>> {
    const out = new Map<number, string[]>();
    try {
      for (const l of await this.people.listFieldPeople(Number(userId), null)) {
        const label = personLabel(l);
        const arr = out.get(l.field_id) ?? [];
        if (!arr.includes(label)) arr.push(label);
        out.set(l.field_id, arr);
      }
    } catch (err) {
      console.warn('[PEOPLE] no pude traer los productores de los campos:', (err as Error).message);
    }
    return out;
  }

  /** "Productor: Juan Pérez" para la ficha del campo, o null si no hay nadie. */
  async fieldPeopleLine(userId: UserId, fieldId: number): Promise<string | null> {
    try {
      const links = await this.people.listFieldPeople(Number(userId), [fieldId]);
      if (!links.length) return null;
      const byRole = new Map<FieldPersonRole, string[]>();
      for (const l of links) byRole.set(l.role, [...(byRole.get(l.role) ?? []), personLabel(l)]);
      const parts = [...byRole.entries()]
        .sort((a, b) => ROLE_ORDER[a[0]] - ROLE_ORDER[b[0]])
        .map(([role, names]) => `${ROLE_LABEL[role]}: ${names.join(', ')}`);
      return `👤 ${parts.join(' · ')}\n`;
    } catch (err) {
      console.warn('[PEOPLE] no pude armar la línea de personas de la ficha:', (err as Error).message);
      return null;
    }
  }

  /** `set_field_person` (asignar) y `unlink_field_person` (quitar, ya confirmado por el pipeline). */
  async handleCommand(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse | null> {
    switch (cmd.command) {
      case 'set_field_person': {
        const r = await this.handleSet(cmd, userId);
        // Si lo contestó un botón (o terminó), la pregunta abierta de este comando se cierra: sin esto el
        // próximo mensaje del usuario se tragaba como respuesta a una pregunta que ya no existe.
        if (!r.sideEffects?.setPendingActivity) r.sideEffects = { ...(r.sideEffects ?? {}), closePendingActivity: 'set_field_person' };
        return r;
      }
      case 'unlink_field_person': return this.handleUnlink(cmd, userId);
      default: return null;
    }
  }

  /** Botón que re-entra por el router con el MISMO comando más un dato nuevo (de un solo uso, atado al usuario). */
  private tokenButton(cmd: ParsedCommand, patch: Record<string, unknown>, title: string): { id: string; title: string } {
    const base = { ...(cmd as Record<string, unknown>) };
    delete base._bulkMode;
    return { id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ ...base, ...patch }))}`, title: title.slice(0, 20) };
  }

  /** Pregunta con pending machine-readable (invariante 5): la respuesta escrita llena el slot; los botones, también. */
  private ask(cmd: ParsedCommand, slot: string, body: string, buttons: Array<{ id: string; title: string }>): HandlerResponse {
    const data = { ...(cmd as Record<string, unknown>) };
    delete data._bulkMode;
    return {
      messages: buttons.length ? [] : [body],
      ...(buttons.length ? { interactive: { type: 'buttons' as const, body, buttons: buttons.slice(0, 3) } } : {}),
      sideEffects: { setPendingActivity: { command: String(cmd.command), data, missing: [slot], askPrompt: body } },
    };
  }

  /**
   * "Cargale el teléfono y el CUIT a Juan Pérez": abre el formulario `field_person` con esa persona (y su
   * campo/rol si es uno solo) por el camino de offerForm de siempre. Nunca texto suelto, y el contacto no
   * pasa por el modelo ni por el historial. Con varias personas parecidas, botones.
   */
  private async offerContactForm(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const uid = Number(userId);
    const c = cmd as Record<string, unknown>;
    let person: Awaited<ReturnType<PeopleService['findPeople']>>[number] | undefined;
    const personId = Number(c.personId);
    const found = await this.people.findPeople(uid, String(c.person ?? ''));
    const matches = Number.isInteger(personId) && personId > 0 ? found.filter((p) => p.id === personId) : found;
    if (matches.length === 0) {
      console.log(`[INTERCEPT] set_field_person contactForm: «${String(c.person ?? '')}» no está en la agenda`);
      return { messages: [`No encontré a «${String(c.person ?? '').slice(0, 40)}» en tus personas. Primero cargalo, por ejemplo: *el campo La Esperanza es de Juan Pérez*, y después le sumamos los datos.`] };
    }
    if (matches.length > 1) {
      const body = '🤔 ¿A cuál de estas personas le cargo los datos?';
      return this.ask(cmd, 'person', body, matches.slice(0, 3).map((p) => this.tokenButton(cmd, { personId: p.id }, personLabel(p))));
    }
    person = matches[0];
    const owned: typeof person.fields = [];
    for (const f of person.fields) if (await isFieldOwner(uid, f.field_id)) owned.push(f);
    const one = owned.length === 1 ? owned[0] : null;
    console.log(`[FORM] set_field_person: formulario de datos de contacto para persona ${person.id} user=${uid}`);
    return {
      messages: [],
      sideEffects: {
        offerForm: {
          action: 'field_person',
          prefill: {
            ...(one ? { fieldName: one.field_name } : {}),
            personKind: person.kind, firstName: person.first_name, lastName: person.last_name, businessName: person.business_name,
          },
          explicit: true,
        },
      },
    };
  }

  private async handleSet(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const uid = Number(userId);
    const c = cmd as Record<string, unknown>;
    const text = String(c.originalText ?? '');
    if (c.contactForm === true) return this.offerContactForm(cmd, userId);
    if (c.askProductor === true) return this.askWhoWorks(cmd, userId);

    // Respuesta escrita a "Ya tenés a X. ¿Es el mismo?" (los botones traen el dato resuelto).
    const similarIds = Array.isArray(c.__similarIds) ? (c.__similarIds as number[]) : [];
    if (similarIds.length && typeof c.samePerson === 'string' && !c.personId && c.__allowSimilar !== true) {
      const answer = sameEntityAnswer(c.samePerson);
      const next: Record<string, unknown> = { ...c, samePerson: null };
      if (answer === 'yes' && similarIds.length === 1) next.personId = similarIds[0];
      else if (answer === 'no') next.__allowSimilar = true;
      else console.log(`[INTERCEPT] set_field_person: «${c.samePerson.slice(0, 30)}» no elige entre ${similarIds.length} parecidos — re-pregunto`);
      return this.handleSet(next as ParsedCommand, userId);
    }

    // 1. Campo: el que nombró, o el único que tiene; con varios se pregunta cuál.
    const fieldName = String(c.fieldName ?? c.field ?? '').trim();
    let field: { id: number; name: string } | null = null;
    if (fieldName && fieldName !== '__last__') {
      field = await getFieldByName(uid, fieldName);
      if (!field) {
        console.log(`[INTERCEPT] set_field_person: campo «${fieldName}» inexistente`);
        return { messages: [`No encontré el campo *${fieldName}*. Escribí *mis campos* para ver los que tenés.`] };
      }
    } else {
      const all = await getUserFields(uid);
      if (all.length === 0) return { messages: ['Todavía no tenés campos. Creá uno así: *agregar campo La Esperanza*.'] };
      if (all.length === 1) field = { id: all[0].id, name: all[0].name };
      else {
        const body = '📍 ¿De qué campo?';
        return this.ask(cmd, 'field', body, all.slice(0, 3).map((f) => this.tokenButton(cmd, { fieldName: f.name }, f.name)));
      }
    }

    // 2. Solo el dueño del campo carga sus personas (un miembro con acceso, no).
    if (!(await isFieldOwner(uid, field.id))) {
      console.log(`[INTERCEPT] set_field_person: user=${uid} no es dueño del campo ${field.id}`);
      return { messages: ['Solo quien compartió el campo puede cargar a su productor agropecuario.'] };
    }

    // 3. Persona: ya elegida (botón), estructurada (formulario) o dicha en texto.
    const extras = {
      taxId: c.taxId ?? null, phone: c.phone ?? null, email: c.email ?? null, notes: c.notes ?? null,
    };
    let target: { personId: number } | { person: PersonInput };
    if (Number.isInteger(Number(c.personId)) && Number(c.personId) > 0) {
      target = { personId: Number(c.personId) };
    } else if (c.personKind === 'sociedad' && typeof c.businessName === 'string' && c.businessName.trim()) {
      target = { person: { kind: 'sociedad', businessName: c.businessName, firstName: c.firstName ?? null, lastName: c.lastName ?? null, ...extras } };
    } else if (typeof c.firstName === 'string' && typeof c.lastName === 'string' && c.firstName.trim() && c.lastName.trim()) {
      target = { person: { kind: 'persona', firstName: c.firstName, lastName: c.lastName, ...extras } };
    } else {
      const said = String(c.person ?? '').trim();
      if (!said) return this.ask(cmd, 'person', '👤 ¿Quién es? Decime el nombre y el apellido (o la razón social).', []);
      // ¿Ya está en la agenda con ese nombre (salvo acentos o la forma societaria)? "Agro Sur" es "Agro Sur SA",
      // no una persona de nombre Agro y apellido Sur; "Cargill" no necesita apellido.
      const known = (await this.people.matchByName(uid, said)).same;
      if (known.length === 1) {
        target = { personId: known[0].id };
      } else if (isSocietyName(said)) {
        if (!looksLikeBusinessName(said)) return { messages: [`«${said}» no parece el nombre de una sociedad. Decime la razón social, por ejemplo: *La Esperanza S.A.*`] };
        target = { person: { kind: 'sociedad', businessName: tidyPersonName(said), ...extras } };
      } else {
        const withLast = typeof c.lastName === 'string' && c.lastName.trim() && !said.includes(' ') ? `${said} ${c.lastName.trim()}` : said;
        if (!looksLikePersonName(withLast)) {
          console.log(`[INTERCEPT] set_field_person: «${said.slice(0, 40)}» no tiene forma de nombre de persona`);
          return { messages: [`«${said.slice(0, 40)}» no parece un nombre. Decime nombre y apellido, por ejemplo: *Juan Pérez*.`] };
        }
        const split = splitPersonName(withLast);
        if (!split) {
          // Una sola palabra: falta el apellido. Con UN solo parecido en la agenda se ofrece con botón.
          const first = tidyPersonName(withLast);
          const sameFirst = c.__askLastName === true ? [] : (await this.people.findPeople(uid, first)).filter((p) => p.kind === 'persona');
          if (sameFirst.length === 1) {
            const body = `👤 ¿Es ${personLabel(sameFirst[0])}?`;
            return this.ask(cmd, 'lastName', body, [
              this.tokenButton(cmd, { personId: sameFirst[0].id }, personLabel(sameFirst[0])),
              this.tokenButton(cmd, { __askLastName: true }, `Es otro ${first}`),
            ]);
          }
          return this.ask(cmd, 'lastName', `🧑 ¿Cuál es el apellido de ${first}?`, []);
        }
        if ('ambiguous' in split) {
          const body = `🤔 ¿Cuál es el apellido de «${withLast}»?`;
          return this.ask(cmd, 'person', body, split.ambiguous.map((a) =>
            this.tokenButton(cmd, { person: null, firstName: tidyPersonName(a.firstName), lastName: tidyPersonName(a.lastName) }, `${a.firstName} ${a.lastName}`)));
        }
        target = { person: { kind: 'persona', firstName: split.firstName, lastName: split.lastName, ...extras } };
      }
    }

    // 4. Rol: nunca se pregunta. Hoy la única figura es el productor agropecuario (roles.ts, SINGLE_ROLE_MODE):
    // "es de", "lo trabaja", "cliente", "arrendatario", "dueño"… todo se asigna como productor.
    const role: FieldPersonRole = DEFAULT_ROLE;

    // 5. Guardar (el servicio valida, reutiliza la agenda y completa lo que faltaba).
    try {
      const res = await this.people.assignToField(uid, field.id, target, role, { allowSimilar: c.__allowSimilar === true });
      const who = personLabel(res.person);
      const roleText = 'productor agropecuario';
      // Desde el formulario, lo que escribió gana sobre lo que ya había (el formulario ES la confirmación).
      if (c.__fromForm === true && res.person.user_id === uid) {
        const patch: PersonInput = {};
        for (const k of ['taxId', 'phone', 'email', 'notes'] as const) if (typeof c[k] === 'string' && (c[k] as string).trim()) patch[k] = c[k];
        if (Object.keys(patch).length) await this.people.updatePerson(uid, res.person.id, patch);
      }
      if (res.alreadyLinked) {
        console.log(`[INTERCEPT] set_field_person: ${who} ya figuraba como ${role} de ${field.name}`);
        return { messages: [`ℹ️ ${who} ya figuraba como ${roleText} de *${field.name}*. No cambié nada.`], alreadyRecorded: true };
      }
      const msg = `✅ *${who}* queda como *${roleText}* de *${field.name}*.${res.createdPerson ? '\n_Lo sumé a tu agenda de personas._' : ''}`;
      const bulk = (c._bulkMode === true);
      if (res.createdPerson && c.__fromForm !== true && !bulk) {
        const open = this.tokenButton(
          { command: 'open_form_field_person' } as ParsedCommand,
          { prefill: { fieldName: field.name, personKind: res.person.kind, firstName: res.person.first_name, lastName: res.person.last_name, businessName: res.person.business_name } },
          'Agregar datos',
        );
        return {
          messages: [],
          interactive: { type: 'buttons', body: `${msg}\n\n¿Querés cargarle DNI o CUIT, teléfono o email? Se hace con un formulario.`, buttons: [open, dismissButton('Así está bien', '👌 Listo.')] },
        };
      }
      return { messages: [msg] };
    } catch (err) {
      if (err instanceof PeopleError && err.code === 'PERSON_SIMILAR') {
        return this.askSamePerson(cmd, field, (err.extra.candidates ?? []) as Array<{ id: number; label: string }>);
      }
      if (err instanceof PeopleError && err.code === 'PERSON_AMBIGUOUS') {
        const ids = (err.extra.candidateIds as number[] | undefined) ?? [];
        const links = await this.people.findPeople(uid, String(c.person ?? ''));
        const cands = links.filter((p) => ids.includes(p.id)).slice(0, 3);
        console.log(`[INTERCEPT] set_field_person: «${String(c.person ?? '')}» es ambiguo (${ids.length} en la agenda)`);
        const lines = cands.map((p, i) => `${i + 1}) ${personLabel(p)} — ${p.fields.length ? p.fields.map((f) => f.field_name).join(', ') : 'sin campos'}`).join('\n');
        const body = `🤔 Tenés más de una persona con ese nombre:\n${lines}\n¿Cuál es?`;
        return this.ask(cmd, 'person', body, cands.map((p, i) => this.tokenButton(cmd, { personId: p.id }, `${personLabel(p)} (${i + 1})`)));
      }
      if (err instanceof PeopleError || (err as Error)?.name === 'EditValidationError' || (err as Error)?.name === 'FieldAccessError') {
        console.log(`[INTERCEPT] set_field_person: rechazado — ${(err as Error).message}`);
        return { messages: [`⚠️ ${(err as Error).message}`] };
      }
      throw err;
    }
  }

  /**
   * Hay alguien parecido en la agenda: se pregunta antes de crear (nunca un duplicado dudoso). En un compuesto
   * no se frena (invariante 7): no se carga y se dice cómo hacerlo. Desde un formulario van solo los botones,
   * sin pending (los datos de contacto no pueden quedar donde el modelo los lea).
   */
  private askSamePerson(cmd: ParsedCommand, field: { id: number; name: string }, candidates: Array<{ id: number; label: string }>): HandlerResponse {
    const c = cmd as Record<string, unknown>;
    const said = String(c.person ?? c.businessName ?? [c.firstName, c.lastName].filter(Boolean).join(' ')).trim();
    const names = candidates.map((p) => `*${p.label}*`).join(' y a ');
    if (c._bulkMode === true) {
      console.log(`[INTERCEPT] set_field_person en compuesto: «${said.slice(0, 40)}» se parece a la agenda — no se creó`);
      return { messages: [`⚠️ No anoté a «${said}» en *${field.name}*: ya tenés a ${names} y no sé si es el mismo. Mandámelo aparte y te pregunto.`] };
    }
    const base = { ...c, fieldName: field.name, samePerson: null } as unknown as ParsedCommand;
    const shown = candidates.slice(0, 2);
    const body = shown.length === 1 && candidates.length === 1
      ? `👤 Ya tenés a ${names}. ¿Es el mismo?`
      : `👤 Ya tenés a ${names}. ¿Es alguno de ellos?`;
    const buttons = [
      ...shown.map((p) => this.tokenButton(base, { personId: p.id }, candidates.length === 1 ? 'Sí, es ese' : p.label)),
      this.tokenButton(base, { __allowSimilar: true }, candidates.length === 1 ? 'No, es otro' : 'Es otro'),
    ];
    if (c.__fromForm === true) return { messages: [], needsConfirmation: true, interactive: { type: 'buttons', body, buttons } };
    return this.ask({ ...base, __similarIds: candidates.map((p) => p.id) } as ParsedCommand, 'samePerson', body, buttons);
  }

  /** Botón "Asignar productor" (tras crear un campo): deja la pregunta abierta sobre el campo más nuevo sin productor. */
  private async askWhoWorks(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const uid = Number(userId);
    const productors = await this.productorsByField(userId);
    const owned: FieldRow[] = [];
    for (const f of await getUserFields(uid)) if (await isFieldOwner(uid, f.id)) owned.push(f);
    owned.sort((a, b) => Number(productors.has(a.id)) - Number(productors.has(b.id)) || b.id - a.id);
    const field = owned[0];
    if (!field) return { messages: ['Todavía no tenés un campo propio. Creá uno así: *agregar campo La Esperanza*.'] };
    const { askProductor: _drop, ...rest } = cmd as Record<string, unknown>;
    return this.ask({ ...rest, fieldName: field.name } as unknown as ParsedCommand, 'person',
      `👤 ¿Quién trabaja *${field.name}*? Decime el nombre y apellido, o la razón social.`, []);
  }

  private async handleUnlink(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const c = cmd as Record<string, unknown>;
    const linkId = Number(c._linkId);
    const fieldId = Number(c._unlinkFieldId);
    // Solo se ejecuta lo que el pipeline mostró y el usuario confirmó (`_targetKey` fija ese vínculo).
    if (!Number.isInteger(linkId) || !Number.isInteger(fieldId) || !String(c._targetKey ?? '').startsWith('fieldperson:')) {
      console.log('[INTERCEPT] unlink_field_person: sin confirmación previa — no se quitó nada');
      return { messages: ['No quité nada: tengo que mostrarte primero a quién se quita. Probá de nuevo, por ejemplo: *Pérez ya no trabaja La Esperanza*.'] };
    }
    try {
      const r = await this.people.unlink(Number(userId), fieldId, linkId);
      return { messages: [`🗑️ Listo: *${personLabel(r.person)}* ya no figura como ${ROLE_LABEL[r.role].toLowerCase()} del campo. Sigue en tu agenda.`] };
    } catch (err) {
      if (err instanceof PeopleError || (err as Error)?.name === 'FieldAccessError') {
        console.log(`[INTERCEPT] unlink_field_person: rechazado — ${(err as Error).message}`);
        return { messages: [`⚠️ ${(err as Error).message}`] };
      }
      throw err;
    }
  }

  /** `list_fields` con `person`: los campos de una persona, o de la localidad / cultivo que en realidad nombró. */
  async listFieldsByPerson(cmd: ParsedCommand, userId: UserId): Promise<HandlerResponse> {
    const uid = Number(userId);
    const said = String(cmd.person ?? '').trim();
    const roleFilter = (['dueno', 'apoderado', 'productor'] as const).find((r) => r === cmd.role) ?? null;
    const tokens = personSearchTokens(said);
    if (!tokens.length) {
      console.log(`[INTERCEPT] list_fields person: «${said}» no tiene un nombre usable → listado normal`);
      return { messages: ['¿De quién? Decime el nombre o el apellido, por ejemplo: *los campos de Pérez*.'] };
    }

    const [matches, fields] = await Promise.all([this.people.findPeople(uid, said), getUserFields(uid)]);
    const fieldBy = new Map<number, FieldRow>(fields.map((f: FieldRow) => [f.id, f]));
    const productors = await this.productorsByField(userId);

    if (matches.length) {
      const ids = new Set(matches.map((m) => m.id));
      const links = (await this.people.listFieldPeople(uid, null)).filter((l) => ids.has(l.id) && (!roleFilter || l.role === roleFilter));
      const blocks: string[] = [];
      for (const p of matches) {
        const mine = links.filter((l) => l.id === p.id).sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
        if (!mine.length) continue;
        const lines = mine.map((l: FieldPersonLinkRow) => fieldLine(fieldBy.get(l.field_id), fieldBy.get(l.field_id)?.name ?? `campo ${l.field_id}`, productors.get(l.field_id) ?? []));
        blocks.push(`👤 *${personLabel(p)}* (${mine.length} ${mine.length === 1 ? 'campo' : 'campos'}):\n${lines.join('\n')}`);
      }
      if (blocks.length) return { messages: [blocks.join('\n\n')] };

      // Existen, pero no con ese rol (o todavía no están en ningún campo): se dice qué sí figura.
      console.log(`[INTERCEPT] list_fields person: «${said}» existe pero sin campos${roleFilter ? ` como ${roleFilter}` : ''}`);
      const p0 = matches[0];
      const where = p0.fields.length
        ? p0.fields.map((f) => `${ROLE_LABEL[f.role].toLowerCase()} de ${f.field_name}`).join(', ')
        : null;
      return {
        messages: [where
          ? `${personLabel(p0)} no figura como ${roleFilter ? ROLE_LABEL[roleFilter].toLowerCase() : 'nada'} en ningún campo. Figura como: ${where}.`
          : `${personLabel(p0)} está en tu agenda pero todavía no figura en ningún campo.`],
      };
    }

    // No es una persona de la agenda: ¿es una localidad de alguno de sus campos?
    const wanted = compactEntityName(said);
    const byPlace = fields.filter((f: FieldRow) =>
      [f.city, f.province].filter(Boolean).some((v) => compactEntityName(String(v)).includes(wanted)));
    if (byPlace.length) {
      console.log(`[INTERCEPT] list_fields person: «${said}» no es una persona, es una localidad → ${byPlace.length} campo/s`);
      const lines = byPlace.map((f: FieldRow) => fieldLine(f, f.name, productors.get(f.id) ?? []));
      return { messages: [`📍 No tengo a nadie con ese nombre, pero estos campos están en *${said}*:\n${lines.join('\n')}`] };
    }

    // ¿Es un cultivo? ("campos de soja")
    if (CROPS[wanted]) {
      console.log(`[INTERCEPT] list_fields person: «${said}» es un cultivo, no una persona`);
      return { messages: [`«${said}» es un cultivo, no el nombre de nadie. Para ver dónde tenés ${CROPS[wanted].toLowerCase()} escribí *${wanted}?*`] };
    }

    // Un miembro del campo (con acceso) que todavía no figura como dueño/apoderado/productor.
    const member = await this.findMemberLike(uid, tokens);
    if (member) {
      console.log(`[INTERCEPT] list_fields person: «${said}» es miembro de «${member.fieldName}», no figura como persona`);
      return { messages: [`${member.name} tiene acceso a *${member.fieldName}*, pero no figura cargado como productor agropecuario. Podés cargarlo diciendo: *el campo ${member.fieldName} es de ${member.name}*.`] };
    }

    // ¿Un error de tipeo? Un único parecido (fonético) se ofrece con botón.
    const all = await this.people.listPeople(uid);
    if (all.length === 0) {
      console.log(`[INTERCEPT] list_fields person: «${said}» sin personas cargadas`);
      return { messages: ['Todavía no cargaste productores agropecuarios. Decime, por ejemplo: *el campo La Esperanza es de Juan Pérez*.'] };
    }
    const near = all
      .filter((p) => p.name_key.split(' ').some((w) => tokens.some((t) => soundsLikeToken(t, w))))
      .slice(0, MAX_SUGGESTIONS);
    console.log(`[INTERCEPT] list_fields person: «${said}» sin coincidencias (${near.length} parecidos)`);
    if (near.length) {
      const body = `No encontré a nadie con «${said}». ¿Querías decir alguno de estos?`;
      return {
        messages: [body],
        interactive: {
          type: 'buttons',
          body,
          buttons: near.map((p) => ({
            id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ command: 'list_fields', person: personLabel(p), ...(roleFilter ? { role: roleFilter } : {}) }))}`,
            title: personLabel(p).slice(0, 20),
          })),
        },
      };
    }
    return { messages: [`No encontré a nadie con «${said}» entre los productores agropecuarios de tus campos.\n\nEscribí *mis campos* para ver los que tenés.`] };
  }

  /**
   * Guarda de `remove_field_member`: "sacá a Pérez del campo X" puede referirse al TITULAR (productor
   * agropecuario cargado) y no a una cuenta con acceso. Si el nombre coincide con una persona
   * del campo y NO con un miembro, no se echa a nadie: se explica. Devuelve el mensaje, o null si el
   * pedido sigue su camino normal (es un teléfono, o es un miembro).
   */
  async guardRemoveMember(userId: UserId, fieldId: number, fieldName: string, identifier: string): Promise<string | null> {
    if (/^[+\d\s().-]+$/.test(identifier.trim())) return null; // un teléfono: es un miembro
    const tokens = personSearchTokens(identifier);
    if (!tokens.length) return null;
    const links = await this.people.listFieldPeople(Number(userId), [fieldId]);
    const asPerson = links.filter((l) => tokens.every((t) => l.name_key.includes(t)));
    if (!asPerson.length) return null;
    const asMember = await this.findMemberLike(Number(userId), tokens, fieldId);
    if (asMember) return null; // hay un miembro con ese nombre: se quita al miembro, como siempre
    const l = asPerson[0];
    const role = ROLE_LABEL[l.role].toLowerCase();
    console.log(`[INTERCEPT] remove_field_member: «${identifier}» es ${l.role} de ${fieldName}, no un miembro → no se quita a nadie`);
    return `${personLabel(l)} figura como ${role} de *${fieldName}*: es un dato del campo, no una cuenta con acceso, así que no hay nadie para quitar. Para sacarlo de ahí podés decirme: *${personLabel(l)} ya no es ${role} de ${fieldName}* (o hacerlo desde el panel, en Campos).`;
  }

  /** Miembro de un campo accesible (o de `fieldId`) cuyo nombre contiene todos los tokens. */
  private async findMemberLike(userId: number, tokens: string[], fieldId?: number): Promise<{ name: string; fieldName: string } | null> {
    const params: unknown[] = [userId];
    const conds = tokens.map((t) => {
      params.push(`%${t}%`);
      return `${sqlNormalizedName(`COALESCE(u.name, '') || COALESCE(u.last_name, '')`)} LIKE $${params.length}`;
    });
    if (fieldId) {
      params.push(fieldId);
      conds.push(`f.id = $${params.length}`);
    }
    const { rows } = await pool.query(
      `SELECT concat_ws(' ', u.name, u.last_name) AS name, f.name AS field_name
         FROM field_members fm
         JOIN users u ON u.id = fm.user_id AND u.deleted_at IS NULL
         JOIN fields f ON f.id = fm.field_id AND f.deleted_at IS NULL
        WHERE fm.role = 'member' AND fm.user_id <> $1 AND f.id IN (${accessibleFieldsSql(1)})
          AND ${conds.join(' AND ')}
        ORDER BY f.name LIMIT 1`,
      params,
    );
    return rows[0] ? { name: String(rows[0].name).trim(), fieldName: String(rows[0].field_name) } : null;
  }
}

/**
 * Vista previa de "quitar a una persona de un campo" (la usa la confirmación de los borrados,
 * services/delete-target.ts). Busca el vínculo por persona (y campo / rol si los dijo), exige ser el
 * DUEÑO del campo y fija el vínculo en el comando (`_linkId`, `_unlinkFieldId`) para quitar ESE al confirmar.
 * Si hay más de uno no adivina: lista las opciones y pide decir cuál (nada se quita).
 */
export async function resolveUnlinkTarget(cmd: ParsedCommand, userId: UserId): Promise<DeleteTarget> {
  const uid = Number(userId);
  const c = cmd as Record<string, unknown>;
  const none = (message: string): DeleteTarget => ({ status: 'none', message });
  const people = new PeopleService();
  const tokens = personSearchTokens(String(c.person ?? ''));
  if (!tokens.length) return none('Decime a quién quitar, por ejemplo: *Pérez ya no trabaja La Esperanza*. No quité nada.');

  const fieldName = String(c.fieldName ?? c.field ?? '').trim();
  let fieldId: number | null = null;
  if (fieldName) {
    const f = await getFieldByName(uid, fieldName);
    if (!f) return none(`No encontré el campo *${fieldName}*. No quité nada.`);
    fieldId = f.id;
  }
  const role = (['dueno', 'apoderado', 'productor'] as const).find((r) => r === c.role) ?? null;
  const links = (await people.listFieldPeople(uid, fieldId ? [fieldId] : null))
    .filter((l) => tokens.every((t) => l.name_key.includes(t)) && (!role || l.role === role));
  if (links.length === 0) {
    console.log(`[INTERCEPT] unlink_field_person: «${String(c.person)}» no figura${fieldName ? ` en ${fieldName}` : ''}${role ? ` como ${role}` : ''}`);
    return none(`No encontré a «${String(c.person)}» entre los productores agropecuarios${fieldName ? ` de ${fieldName}` : ' de tus campos'}${role ? ` como ${ROLE_LABEL[role].toLowerCase()}` : ''}. No quité nada.`);
  }
  if (links.length > 1) {
    const fields = await getUserFields(uid);
    const name = (id: number) => fields.find((f) => f.id === id)?.name ?? `campo ${id}`;
    const lines = links.slice(0, 6).map((l) => `• ${personLabel(l)} — ${ROLE_LABEL[l.role].toLowerCase()} de ${name(l.field_id)}`).join('\n');
    console.log(`[INTERCEPT] unlink_field_person: «${String(c.person)}» figura en ${links.length} lugares — se pide precisar`);
    const base = { ...c } as Record<string, unknown>;
    delete base._bulkMode; delete base._targetKey; delete base._linkId; delete base._unlinkFieldId;
    const buttons = links.slice(0, 3).map((l) => ({
      id: `cmdtok_${callbackPayloadStore.set(JSON.stringify({ ...base, person: personLabel(l), fieldName: name(l.field_id), role: l.role }))}`,
      title: `${personLabel(l)} · ${name(l.field_id)}`.slice(0, 20),
    }));
    return {
      status: 'none',
      message: `«${String(c.person)}» figura en varios lugares:\n${lines}\n\n¿A cuál querés quitar? No quité nada todavía.`,
      buttons,
    };
  }
  const l = links[0];
  if (!(await isFieldOwner(uid, l.field_id))) return none('Solo quien compartió el campo puede quitar a su productor agropecuario. No quité nada.');
  const fields = await getUserFields(uid);
  const fname = fields.find((f) => f.id === l.field_id)?.name ?? `campo ${l.field_id}`;
  c._linkId = l.link_id;
  c._unlinkFieldId = l.field_id;
  const roleText = ROLE_LABEL[l.role].toLowerCase();
  return {
    status: 'found',
    key: `fieldperson:${l.link_id}`,
    what: `a ${personLabel(l)} como ${roleText} de ${fname}`,
    verb: 'quitar',
    line: `👤 ${personLabel(l)} deja de figurar como ${roleText} de *${fname}*.\nSigue en tu agenda: podés volver a asignarlo cuando quieras.`,
  };
}
