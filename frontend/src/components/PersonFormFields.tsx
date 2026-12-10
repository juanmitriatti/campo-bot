/**
 * Formulario de una persona o sociedad (dueño, apoderado, productor).
 * Obligatorios: nombre y apellido (persona) o razón social (sociedad). Lo demás
 * —DNI/CUIT, teléfono, email, notas— va en "Más datos". La validación real la
 * hace el servidor (un solo lugar); acá solo se orienta al usuario.
 */
import { useState } from 'react';
import type { PersonForm } from '../api/fieldPeople';

const input = 'w-full border border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100 rounded-md px-2 py-1.5 text-sm focus:ring-2 focus:ring-campo-500 outline-none';
const label = 'text-xs text-gray-500 dark:text-gray-400';

export default function PersonFormFields({ value, onChange, autoFocus = false }: {
  value: PersonForm;
  onChange: (next: PersonForm) => void;
  autoFocus?: boolean;
}) {
  const hasExtra = !!(value.taxId || value.phone || value.email || value.notes);
  const [more, setMore] = useState(hasExtra);
  const set = (patch: Partial<PersonForm>) => onChange({ ...value, ...patch });
  const sociedad = value.kind === 'sociedad';

  return (
    <div className="space-y-2">
      <div className="flex gap-2 text-xs" role="radiogroup" aria-label="Tipo">
        {(['persona', 'sociedad'] as const).map(k => (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={value.kind === k}
            onClick={() => set({ kind: k })}
            className={`px-3 py-1 rounded-full border ${
              value.kind === k
                ? 'bg-campo-600 text-white border-campo-600'
                : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'
            }`}
          >
            {k === 'persona' ? 'Persona' : 'Sociedad / empresa'}
          </button>
        ))}
      </div>

      {sociedad && (
        <label className="block">
          <span className={label}>Razón social *</span>
          <input value={value.businessName} onChange={e => set({ businessName: e.target.value })} className={input}
            placeholder="Ej: La Esperanza S.A." maxLength={120} autoFocus={autoFocus} />
        </label>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <label className="block">
          <span className={label}>{sociedad ? 'Nombre del contacto' : 'Nombre *'}</span>
          <input value={value.firstName} onChange={e => set({ firstName: e.target.value })} className={input}
            placeholder="Ej: Juan" maxLength={60} autoFocus={autoFocus && !sociedad} />
        </label>
        <label className="block">
          <span className={label}>{sociedad ? 'Apellido del contacto' : 'Apellido *'}</span>
          <input value={value.lastName} onChange={e => set({ lastName: e.target.value })} className={input}
            placeholder="Ej: Pérez" maxLength={60} />
        </label>
      </div>

      {!more ? (
        <button type="button" onClick={() => setMore(true)} className="text-xs text-campo-700 dark:text-campo-400 hover:underline">
          + Más datos (DNI o CUIT, teléfono, email, notas)
        </button>
      ) : (
        <div className="space-y-2 border-l-2 border-gray-100 dark:border-gray-700 pl-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="block">
              <span className={label}>{sociedad ? 'CUIT (11 dígitos)' : 'DNI o CUIT/CUIL'}</span>
              <input value={value.taxId} onChange={e => set({ taxId: e.target.value })} className={input} inputMode="numeric" maxLength={14} />
            </label>
            <label className="block">
              <span className={label}>Teléfono</span>
              <input value={value.phone} onChange={e => set({ phone: e.target.value })} className={input} inputMode="tel"
                placeholder="Con código de área" maxLength={25} />
            </label>
          </div>
          <label className="block">
            <span className={label}>Email</span>
            <input value={value.email} onChange={e => set({ email: e.target.value })} className={input} type="email" maxLength={254} />
          </label>
          <label className="block">
            <span className={label}>Notas</span>
            <textarea value={value.notes} onChange={e => set({ notes: e.target.value })} className={input} rows={2} maxLength={500} />
          </label>
        </div>
      )}
    </div>
  );
}
