import { describe, it, expect } from 'vitest';
import { validateToolCall } from '../agent-output-validator.js';

describe('validateToolCall — base behavior', () => {
  it('passthrough when no options set', () => {
    const input = { crop: 'maíz', plot: '1B', hectares: 33 };
    const result = validateToolCall({
      toolName: 'sow_crop',
      input,
      originalText: 'sembramos 33 hectareas',
    });
    expect(result.input).toEqual(input);
    expect(result.droppedFields).toEqual([]);
  });

  it('handles empty input', () => {
    const result = validateToolCall({
      toolName: 'sow_crop',
      input: {},
      originalText: 'sembramos',
    });
    expect(result.input).toEqual({});
    expect(result.droppedFields).toEqual([]);
  });

  it('handles unknown tool name (no-op)', () => {
    const input = { foo: 'bar' };
    const result = validateToolCall({
      toolName: 'made_up_tool',
      input,
      originalText: 'hola',
    });
    expect(result.input).toEqual(input);
  });

  it('does not mutate the original input object', () => {
    const input = { crop: 'maíz', hectares: 3 };
    validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembramos 3 ha' },
      { validateCrop: true },
    );
    expect(input.crop).toBe('maíz'); // original untouched
  });
});

describe('validateToolCall — crop rule (Phase 2)', () => {
  it('strips crop when user text mentions no crop', () => {
    // Target case: "sembramos 3 hectareas" with agent hallucinating crop=maíz
    const input = { crop: 'maíz', hectares: 3 };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembramos 3 hectareas' },
      { validateCrop: true },
    );
    expect(result.input.crop).toBeUndefined();
    expect(result.input.hectares).toBe(3);
    expect(result.droppedFields).toContain('crop');
  });

  it('preserves crop when user text mentions it', () => {
    const input = { crop: 'soja', hectares: 20 };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembré soja en 20 has' },
      { validateCrop: true },
    );
    expect(result.input.crop).toBe('soja');
    expect(result.droppedFields).toEqual([]);
  });

  it('preserves crop when user uses an English anglicismo (soybean → soja)', () => {
    const input = { crop: 'soja' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembramos soybean en lote 1A' },
      { validateCrop: true },
    );
    expect(result.input.crop).toBe('soja');
  });

  it('preserves crop when user uses a Spanish synonym (choclo → maíz)', () => {
    const input = { crop: 'maíz' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembramos choclo' },
      { validateCrop: true },
    );
    expect(result.input.crop).toBe('maíz');
  });

  it('handles accent and case differences', () => {
    const input = { crop: 'Maíz' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembramos MAIZ' },
      { validateCrop: true },
    );
    expect(result.input.crop).toBe('Maíz');
  });

  it('strips crop when agent crop and user crop diverge (target bug)', () => {
    // Real failure mode: user says "sembré soja" but agent infers crop=maíz
    // from active_crop on the plot. Validator must catch the mismatch.
    const input = { crop: 'maíz' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembré soja' },
      { validateCrop: true },
    );
    expect(result.input.crop).toBeUndefined();
    expect(result.droppedFields).toContain('crop');
  });

  it('does not strip when validateCrop flag is off (gradual rollout)', () => {
    const input = { crop: 'maíz', hectares: 3 };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembramos 3 hectareas' },
      { validateCrop: false },
    );
    expect(result.input.crop).toBe('maíz');
  });

  it('only validates crop on crop-aware tools (does not touch unrelated tools)', () => {
    // log_expense doesn't carry a `crop` param in our schema, but if some
    // future tool input has a string field happening to be named `crop`,
    // the rule shouldn't apply.
    const input = { crop: 'maíz', amount: 100 };
    const result = validateToolCall(
      { toolName: 'log_expense', input, originalText: 'gasté 100' },
      { validateCrop: true },
    );
    expect(result.input.crop).toBe('maíz');
  });

  it('preserves the __last__ pronoun sentinel even when validateCrop is on', () => {
    // crop="__last__" doesn't exist in our flows today, but the rule must
    // be defensive against any pronoun sentinel reaching the validator.
    const input = { crop: '__last__' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembré ahí' },
      { validateCrop: true },
    );
    expect(result.input.crop).toBe('__last__');
  });
});

describe('validateToolCall — plot/field rule (Phase 3)', () => {
  const userPlots = ['1A', '1B', '1C', 'Norte', 'Sur'];
  const userFields = ['Don Pedro', 'La Esperanza'];
  const opts = { validatePlotField: true, userPlots, userFields };

  it('strips plot when not mentioned in user text (target bug)', () => {
    // "sembramos 3 hectareas" + agent infers plot="1B" from prefix → strip
    const input = { plot: '1B', hectares: 3 };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembramos 3 hectareas' },
      opts,
    );
    expect(result.input.plot).toBeUndefined();
    expect(result.droppedFields).toContain('plot');
  });

  it('preserves plot when user names it explicitly', () => {
    const input = { plot: '1B', crop: 'soja' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembré soja en lote 1B' },
      opts,
    );
    expect(result.input.plot).toBe('1B');
  });

  it('preserves plot with accent/case variation in user text', () => {
    const input = { plot: 'Norte' };
    const result = validateToolCall(
      { toolName: 'log_spraying', input, originalText: 'fumigué el lote norte' },
      opts,
    );
    expect(result.input.plot).toBe('Norte');
  });

  it('preserves __last__ when user wrote a pronoun (ahí)', () => {
    const input = { plot: '__last__', product: 'glifosato' };
    const result = validateToolCall(
      { toolName: 'log_spraying', input, originalText: 'fumigué ahí con glifosato' },
      opts,
    );
    expect(result.input.plot).toBe('__last__');
  });

  it('preserves __last__ for "ese lote"', () => {
    const input = { plot: '__last__' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembré soja en ese lote' },
      opts,
    );
    expect(result.input.plot).toBe('__last__');
  });

  it('strips __last__ when user did NOT use a pronoun', () => {
    const input = { plot: '__last__' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembré 3 hectareas' },
      opts,
    );
    expect(result.input.plot).toBeUndefined();
    expect(result.droppedFields).toContain('plot');
  });

  it('strips plot when value is not a known plot of the user', () => {
    // Agent invented plot="Tommy" — not in user's plot list → strip
    const input = { plot: 'Tommy' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembré en Tommy' },
      opts,
    );
    expect(result.input.plot).toBeUndefined();
  });

  it('strips field when user did not mention it', () => {
    const input = { field: 'Don Pedro', hectares: 5 };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembré 5 ha' },
      opts,
    );
    expect(result.input.field).toBeUndefined();
  });

  it('preserves field with multi-word name when in text', () => {
    const input = { field: 'Don Pedro' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembré soja en don pedro' },
      opts,
    );
    expect(result.input.field).toBe('Don Pedro');
  });

  it('does NOT validate plot for entity-creation tools (add_plot)', () => {
    // add_plot creates a NEW plot, so the plot name isn't in user's list yet
    const input = { plotName: 'tommy', field: 'Don Pedro' };
    const result = validateToolCall(
      { toolName: 'add_plot', input, originalText: 'agregar lote tommy en don pedro' },
      opts,
    );
    expect(result.input).toEqual(input); // untouched
  });

  it('does NOT validate plot for rename_plot', () => {
    const input = { oldName: '1A', newName: 'Sur', field: 'Don Pedro' };
    const result = validateToolCall(
      { toolName: 'rename_plot', input, originalText: 'renombrar lote 1A a Sur' },
      opts,
    );
    expect(result.input).toEqual(input);
  });

  it('does NOT strip plot when validatePlotField flag is off', () => {
    const input = { plot: '1B' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembramos 3 ha' },
      { validatePlotField: false, userPlots, userFields },
    );
    expect(result.input.plot).toBe('1B');
  });

  it('does NOT strip plot when userPlots list is empty (cannot validate safely)', () => {
    const input = { plot: '1B' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembré 3 ha' },
      { validatePlotField: true, userPlots: [], userFields: [] },
    );
    expect(result.input.plot).toBe('1B');
  });

  it('word-boundary match: plot "1B" does not falsely match "1B12"', () => {
    const input = { plot: '1B' };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'algo 1B12 nada que ver' },
      opts,
    );
    expect(result.input.plot).toBeUndefined();
  });

  it('strips both plot and field when neither is in text', () => {
    const input = { plot: '1B', field: 'Don Pedro', hectares: 3 };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembré 3 hectareas' },
      opts,
    );
    expect(result.input.plot).toBeUndefined();
    expect(result.input.field).toBeUndefined();
    expect(result.input.hectares).toBe(3);
    expect(result.droppedFields).toEqual(expect.arrayContaining(['plot', 'field']));
  });

  it('crop and plot/field rules compose without interference', () => {
    const input = { crop: 'maíz', plot: '1B', hectares: 3 };
    const result = validateToolCall(
      { toolName: 'sow_crop', input, originalText: 'sembramos 3 hectareas' },
      { validateCrop: true, validatePlotField: true, userPlots, userFields },
    );
    expect(result.input.crop).toBeUndefined();
    expect(result.input.plot).toBeUndefined();
    expect(result.input.hectares).toBe(3);
    expect(result.droppedFields).toEqual(expect.arrayContaining(['crop', 'plot']));
  });

  it('cuantificador colectivo ("en cada lote"): lote REAL no literal en el texto se ACEPTA', () => {
    // "murieron 5 vacas en cada lote" → el agente distribuye nombrando cada
    // lote; strippearlos colapsaba las N tools en una por el dedup del compound.
    const result = validateToolCall(
      { toolName: 'record_livestock_death', input: { plot: '1B', count: 5 }, originalText: 'se murieron 5 vacas en cada lote' },
      opts,
    );
    expect(result.input.plot).toBe('1B');
    expect(result.droppedFields).toEqual([]);
  });

  it('cuantificador colectivo NO salva un lote INVENTADO (no está en userPlots)', () => {
    const result = validateToolCall(
      { toolName: 'record_livestock_death', input: { plot: 'Fantasma', count: 5 }, originalText: 'se murieron 5 vacas en cada lote' },
      opts,
    );
    expect(result.input.plot).toBeUndefined();
    expect(result.droppedFields).toContain('plot');
  });
});

// Prod (Tomás, 6 sep 2026): "fumigué el lote del campo El Rehue" por audio →
// Whisper: "el regue". El agente resolvió el campo real; el validador lo vetó.
describe('validateToolCall — tolerancia fonética para nombres dictados', () => {
  const userFields = ['el rehue', 'La bendición'];
  const userPlots = ['Lote 1', 'Lote 2'];
  const opts = { validatePlotField: true, userPlots, userFields };

  it('mantiene field="el rehue" cuando el texto dice "el regue" (h muda ≈ g)', () => {
    const r = validateToolCall(
      { toolName: 'log_spraying', input: { field: 'el rehue' }, originalText: 'fumigue el lote del campo el regue' },
      opts,
    );
    expect(r.input.field).toBe('el rehue');
    expect(r.droppedFields).toEqual([]);
  });

  it('b/v y s/z también cuentan como la misma palabra', () => {
    const r = validateToolCall(
      { toolName: 'log_spraying', input: { field: 'La bendición' }, originalText: 'fumigue en la vendision' },
      opts,
    );
    expect(r.droppedFields).toEqual([]);
  });

  it('sigue dropeando un campo real que NO suena en el texto', () => {
    const r = validateToolCall(
      { toolName: 'log_spraying', input: { field: 'el rehue' }, originalText: 'fumigue con glifosato' },
      opts,
    );
    expect(r.droppedFields).toContain('field');
  });

  it('no aplica a tokens cortos (Sur vs sud no se acepta por fonética)', () => {
    const r = validateToolCall(
      { toolName: 'log_spraying', input: { plot: 'Sur' }, originalText: 'fumigue el sud' },
      { validatePlotField: true, userPlots: ['Sur', 'Norte'], userFields },
    );
    expect(r.droppedFields).toContain('plot');
  });
});

// QA prod (8 sep 2026): "sembré en el Sur" → el agente preguntó el cultivo por
// respond_text → "maíz" → sow_crop(plot=Sur) → el validador dropeaba Sur porque
// no estaba en "maíz" y la siembra caía en el lote del contexto (Norte).
describe('validateToolCall — respuesta corta conserva el lote dicho el turno anterior', () => {
  const userPlots = ['Norte', 'Sur'];
  const userFields = ['Establecimiento Roma'];
  const opts = { validatePlotField: true, userPlots, userFields, recentText: 'sembré soja en el Norte\nsembré en el Sur' };

  it('"maíz" + recentText con "el Sur" → plot=Sur se queda', () => {
    const r = validateToolCall({ toolName: 'sow_crop', input: { crop: 'maíz', plot: 'Sur' }, originalText: 'maíz' }, opts);
    expect(r.droppedFields).toEqual([]);
    expect(r.input.plot).toBe('Sur');
  });

  it('un mensaje largo con acción propia NO hereda el lote del turno anterior', () => {
    const r = validateToolCall(
      { toolName: 'log_spraying', input: { product: 'glifosato', plot: 'Sur' }, originalText: 'fumigué con 2 litros de glifosato por hectárea hoy a la mañana' },
      opts,
    );
    expect(r.droppedFields).toContain('plot');
  });

  // Prod 5 dic 2026: "cuánto llovió esta semana" salía filtrada por «lote Norte»,
  // heredado de una conversación anterior. Una consulta o una acción nueva no es
  // una respuesta, por corta que sea.
  it('una consulta corta NO hereda el lote de turnos anteriores', () => {
    const r = validateToolCall({ toolName: 'rainfall_report', input: { period: 'week', plot: 'Norte' }, originalText: 'cuánto llovió esta semana' }, opts);
    expect(r.droppedFields).toContain('plot');
  });
  it('una acción corta tampoco ("fumigué con glifosato")', () => {
    const r = validateToolCall({ toolName: 'log_spraying', input: { product: 'glifosato', plot: 'Sur' }, originalText: 'fumigué con glifosato' }, opts);
    expect(r.droppedFields).toContain('plot');
  });

  it('sin recentText la respuesta corta sigue dropeando el lote no mencionado', () => {
    const r = validateToolCall({ toolName: 'sow_crop', input: { crop: 'maíz', plot: 'Sur' }, originalText: 'maíz' }, { validatePlotField: true, userPlots, userFields });
    expect(r.droppedFields).toContain('plot');
  });
});

describe('animal_ref — el agente nunca reescribe una caravana (QA ganadería 9 sep 2026)', () => {
  it('"dónde está la 12?" con animal_ref=0000000013 → se reemplaza por lo que dijo el usuario', () => {
    const r = validateToolCall({ toolName: 'query_animal', input: { animal_ref: '0000000013', view: 'ficha' }, originalText: 'dónde está la 12?' });
    expect(r.input.animal_ref).toBe('12');
    expect(r.input.view).toBe('ficha');
    expect(r.droppedFields).toEqual([]);
  });

  it('ref corta que SÍ está en el texto se conserva tal cual ("la 10" → 0000010)', () => {
    const r = validateToolCall({ toolName: 'record_livestock_death', input: { category: 'vaca', count: 1, animal_ref: '0000010' }, originalText: 'se murió la vaca 10' });
    expect(r.input.animal_ref).toBe('0000010');
  });

  it('CII escrito con espacios respalda la forma compacta', () => {
    const r = validateToolCall({ toolName: 'query_animal', input: { animal_ref: '032010000000010' }, originalText: 'qué pasó con la 032 01 0000000010?' });
    expect(r.input.animal_ref).toBe('032010000000010');
  });

  it('sin ningún número en el texto y ref inventada → se dropea (el handler pregunta)', () => {
    const r = validateToolCall({ toolName: 'query_animal', input: { animal_ref: '0000000013' }, originalText: 'dónde está el toro nuevo?' });
    expect(r.input.animal_ref).toBeUndefined();
    expect(r.droppedFields).toContain('animal_ref');
  });

  it('animal_refs: se filtran las que no están en el texto y se conservan las nombradas', () => {
    const r = validateToolCall({ toolName: 'log_health_event', input: { health_type: 'vacunacion', animal_refs: ['0000001', '0000002', '0000009'] }, originalText: 'vacuné la 1 y la 2 contra aftosa' });
    expect(r.input.animal_refs).toEqual(['0000001', '0000002']);
  });

  it('animal_refs: ninguna respaldada y un solo número en el texto → ese número', () => {
    const r = validateToolCall({ toolName: 'log_health_event', input: { health_type: 'vacunacion', animal_refs: ['0000000013'] }, originalText: 'vacuné la 12 contra carbunclo' });
    expect(r.input.animal_refs).toEqual(['12']);
  });

  // Prod 12 oct 2026: "movelos al corral 2" tras una lectura → las 4 caravanas
  // del agente se reemplazaban por «2», que es el corral.
  it.each(['movelos al corral 2', 'pasalos al lote 5', 'llevalos al potrero nº 3'])(
    'animal_refs: el número de una ubicación ("%s") nunca reemplaza las caravanas',
    (text) => {
      const r = validateToolCall({ toolName: 'move_animals', input: { animal_refs: ['032010000000010', '0000000013'] }, originalText: text });
      expect(r.input.animal_refs).toBeUndefined();
    },
  );

  // Eval oct 2026: el usuario dice el NII de 10 dígitos y el modelo completa el
  // CII de 15 (032 + especie). El número del animal está en el texto: se conserva.
  it('CII completado por el modelo sobre un NII que el usuario dijo → se conserva', () => {
    const r = validateToolCall({
      toolName: 'identify_animal',
      input: { animal_ref: '032 01 0000000077', new_rfid: '032 01 0000000078' },
      originalText: 'la vaca 0000000077 perdió la caravana, le puse la 032 01 0000000078',
    });
    expect(r.input.animal_ref).toBe('032 01 0000000077');
    const m = validateToolCall({
      toolName: 'move_animals',
      input: { animal_refs: ['032 01 0000000077', '032 01 0000000088'] },
      originalText: 'mové la caravana 0000000077 y la 0000000088 al lote Sur',
    });
    expect(m.input.animal_refs).toEqual(['032 01 0000000077', '032 01 0000000088']);
  });

  it('CII cuyo NII NO está en el texto → se sigue vetando', () => {
    const r = validateToolCall({
      toolName: 'query_animal',
      input: { animal_ref: '032 01 0000000013' },
      originalText: 'qué pasó con la 0000000012 y la 0000000099',
    });
    expect(r.input.animal_ref).toBeUndefined();
  });

  it('sin animal_ref es passthrough (las tools de grupo no cambian)', () => {
    const input = { category: 'vaca', count: 50, plot: 'Norte' };
    const r = validateToolCall({ toolName: 'transfer_livestock', input, originalText: 'mové 50 vacas al Norte' });
    expect(r.input).toEqual(input);
  });
});
