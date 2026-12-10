import { describe, it, expect } from 'vitest';
import {
  normalizeEntityName,
  compactEntityName,
  stripLeadingArticle,
  entityNameCandidates,
  sqlNormalizedName,
  soundsLikeToken,
} from '../entity-matcher.js';

describe('entity-matcher — normalización canónica', () => {
  // Tabla de la clase de bugs que motivó el módulo
  const EQUAL_PAIRS: Array<[string, string]> = [
    ['El Bajo', 'el bajo'],
    ['La Cañada', 'la canada'],
    ['El Trébol', 'el trebol'],
    ['Ñandú', 'nandu'],
    ['11 d', '11D'],
    ['11  D', '11d'],
    ['Lote  Norte', 'lote norte'],
    ['  Sur  ', 'sur'],
  ];

  it('compactEntityName: pares que DEBEN matchear', () => {
    for (const [a, b] of EQUAL_PAIRS) {
      expect(compactEntityName(a), `"${a}" vs "${b}"`).toBe(compactEntityName(b));
    }
  });

  it('normalizeEntityName conserva separación de palabras (para aliases)', () => {
    expect(normalizeEntityName('Lote  Norte')).toBe('lote norte');
    expect(normalizeEntityName('Ñandú')).toBe('nandu');
    expect(normalizeEntityName('El Trébol')).toBe('el trebol');
  });

  it('stripLeadingArticle pela solo el artículo de apertura', () => {
    expect(stripLeadingArticle('el norte')).toBe('norte');
    expect(stripLeadingArticle('La Loma')).toBe('Loma');
    expect(stripLeadingArticle('norte')).toBe('norte');
    expect(stripLeadingArticle('el')).toBe('el'); // nunca vacío
    expect(stripLeadingArticle('Losada')).toBe('Losada'); // "los" solo como palabra
  });

  it('entityNameCandidates: literal primero, artículo-pelado después', () => {
    expect(entityNameCandidates('El Bajo')).toEqual(['El Bajo', 'Bajo']);
    expect(entityNameCandidates('norte')).toEqual(['norte']);
  });

  it('nombres distintos NO colisionan', () => {
    expect(compactEntityName('Norte')).not.toBe(compactEntityName('Norte 2'));
    expect(compactEntityName('A1')).not.toBe(compactEntityName('A2'));
  });
});

// Paridad JS ↔ SQL: corre solo si hay DB disponible (local Docker o CI).
// La invariante crítica: compactEntityName(x) === resultado de sqlNormalizedName sobre x.
describe('entity-matcher — paridad JS/SQL', () => {
  it('sqlNormalizedName produce EXACTAMENTE compactEntityName para el set español', async () => {
    let pool;
    try {
      ({ pool } = await import('../../config/db.js'));
      await pool.query('SELECT 1');
    } catch {
      console.warn('[entity-matcher.test] DB no disponible — salteando paridad SQL');
      return;
    }
    const samples = ['El Bajo', 'La Cañada', 'El Trébol', 'Ñandú', '11 d', 'ÁÉÍÓÚÜÑ áéíóúüñ', 'Lote  Norte'];
    for (const s of samples) {
      const { rows } = await pool.query(`SELECT ${sqlNormalizedName('$1::text')} AS n`, [s]);
      expect(rows[0].n, `SQL vs JS para "${s}"`).toBe(compactEntityName(s));
    }
  });
});

describe('soundsLikeToken — tolerancia fonética para audio', () => {
  it('rehue ≈ regue (h muda vs g), bendicion ≈ vendision, esperanza ≈ esperansa', () => {
    expect(soundsLikeToken('regue', 'rehue')).toBe(true);
    expect(soundsLikeToken('vendision', 'bendicion')).toBe(true);
    expect(soundsLikeToken('esperansa', 'esperanza')).toBe(true);
    expect(soundsLikeToken('Esperanza', 'esperanza')).toBe(true);
  });
  it('no confunde nombres distintos ni palabras cortas', () => {
    expect(soundsLikeToken('norte', 'rehue')).toBe(false);
    expect(soundsLikeToken('bendicion', 'rehue')).toBe(false);
    expect(soundsLikeToken('sud', 'sur')).toBe(false);
    expect(soundsLikeToken('loma', 'lomas')).toBe(true); // plural: una edición
    expect(soundsLikeToken('junin', 'lincoln')).toBe(false);
  });
});

describe('entity-matcher — personas del campo', async () => {
  const { personNameKey, personSearchTokens, splitPersonName, looksLikePersonName, looksLikeBusinessName } =
    await import('../entity-matcher.js');

  it('personNameKey: el orden y los acentos no cambian la persona', () => {
    const a = personNameKey({ firstName: 'Juan', lastName: 'Pérez' });
    expect(a).toBe('perez juan');
    expect(personNameKey({ firstName: 'JUAN', lastName: 'PEREZ' })).toBe(a);
    expect(personNameKey({ firstName: '  juan ', lastName: 'pérez  ' })).toBe(a);
  });

  it('personNameKey: ñ, apóstrofe y guion', () => {
    expect(personNameKey({ firstName: 'Nicolás', lastName: 'Núñez' })).toBe('nunez nicolas');
    expect(personNameKey({ firstName: 'Ana', lastName: "D'Angelo" })).toBe('dangelo ana');
    expect(personNameKey({ firstName: 'María-José', lastName: 'Ruiz' })).toBe('ruiz maria jose');
  });

  it('personNameKey: una sociedad entra por su razón social ("S.A." = "sa")', () => {
    expect(personNameKey({ kind: 'sociedad', businessName: 'La Esperanza S.A.' })).toBe('la esperanza sa');
    expect(personNameKey({ kind: 'sociedad', businessName: 'LA ESPERANZA SA' })).toBe('la esperanza sa');
  });

  it('personSearchTokens: sin conectores ni palabras de 1 letra, en cualquier orden', () => {
    expect(personSearchTokens('Pérez')).toEqual(['perez']);
    expect(personSearchTokens('Pérez, Juan')).toEqual(['perez', 'juan']);
    expect(personSearchTokens('Juan de la Fuente')).toEqual(['juan', 'fuente']);
    expect(personSearchTokens('La Esperanza S.A.')).toEqual(['esperanza', 'sa']);
    expect(personSearchTokens('  ')).toEqual([]);
  });

  it('una búsqueda matchea la clave de la persona (cada token contenido)', () => {
    const key = personNameKey({ firstName: 'Juan', lastName: 'Pérez' });
    for (const q of ['perez', 'Pérez Juan', 'juan p', 'JUAN']) {
      expect(personSearchTokens(q).every((t) => key.includes(t)), q).toBe(true);
    }
    expect(personSearchTokens('García').every((t) => key.includes(t))).toBe(false);
  });

  it('splitPersonName: nombre y apellido, coma, partículas y ambiguos', () => {
    expect(splitPersonName('Juan Pérez')).toEqual({ firstName: 'Juan', lastName: 'Pérez' });
    expect(splitPersonName('Pérez, Juan')).toEqual({ firstName: 'Juan', lastName: 'Pérez' });
    expect(splitPersonName('Juan de la Fuente')).toEqual({ firstName: 'Juan', lastName: 'de la Fuente' });
    expect(splitPersonName('Juan')).toBeNull();
    expect(splitPersonName('')).toBeNull();
    const amb = splitPersonName('María Elena Pérez');
    expect(amb && 'ambiguous' in amb ? amb.ambiguous.length : 0).toBe(2);
  });

  it('looksLikePersonName / looksLikeBusinessName: una medida o una frase no son nombres', () => {
    expect(looksLikePersonName('Juan Pérez')).toBe(true);
    expect(looksLikePersonName("Ana D'Angelo")).toBe(true);
    expect(looksLikePersonName('300 ha')).toBe(false);
    expect(looksLikePersonName('fumigué el norte con glifosato ayer a la tarde')).toBe(false);
    expect(looksLikeBusinessName('Agro 2000 S.A.')).toBe(true);
    expect(looksLikeBusinessName('Hnos. Pérez y Cía')).toBe(true);
    expect(looksLikeBusinessName('300 ha')).toBe(false);
    expect(looksLikeBusinessName('50 kg')).toBe(false);
  });
});
