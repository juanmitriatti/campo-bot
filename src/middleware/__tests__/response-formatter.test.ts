import { describe, it, expect } from 'vitest';
import { formatObservationResponse } from '../response-formatter.js';
import type { ObservationCategory } from '../../types/index.js';

describe('formatObservationResponse', () => {
  it('sanidad category shows bug emoji, recommendation, and fumigaci\u00f3n suggestion', () => {
    const result = formatObservationResponse({
      locationLabel: 'general > Lote 3',
      plotName: '3',
      category: 'sanidad',
      observationText: 'Presencia de pulg\u00f3n',
    });

    expect(result).toContain('\ud83d\udc1b Sanidad');
    expect(result).toContain('\u26a0\ufe0f *Recomendaci\u00f3n*');
    expect(result).toContain('Monitorear en los pr\u00f3ximos d\u00edas');
    expect(result).toContain('fumigaci\u00f3n lote 3');
    expect(result).toContain('otra observaci\u00f3n lote 3');
  });

  it('malezas category shows herb emoji, recommendation, and fumigaci\u00f3n suggestion', () => {
    const result = formatObservationResponse({
      locationLabel: 'general > Lote 2',
      plotName: '2',
      category: 'malezas',
      observationText: 'Rama negra presente',
    });

    expect(result).toContain('\ud83c\udf3f Malezas');
    expect(result).toContain('herbicida');
    expect(result).toContain('fumigaci\u00f3n lote 2');
  });

  it('nutricion category shows fertilizaci\u00f3n suggestion', () => {
    const result = formatObservationResponse({
      locationLabel: 'campo norte > Lote 1',
      plotName: '1',
      category: 'nutricion',
      observationText: 'Clorosis en hojas',
    });

    expect(result).toContain('\ud83e\uddea Nutrici\u00f3n');
    expect(result).toContain('fertilizaci\u00f3n lote 1');
    expect(result).toContain('an\u00e1lisis foliar');
    expect(result).not.toContain('fumigaci\u00f3n');
  });

  it('fenologia category shows correct label and recommendation', () => {
    const result = formatObservationResponse({
      locationLabel: 'general > Lote 5',
      plotName: '5',
      category: 'fenologia',
      observationText: 'Estado V3',
    });

    expect(result).toContain('\ud83c\udf31 Fenolog\u00eda');
    expect(result).toContain('seguimiento fenol\u00f3gico');
  });

  it('general category has no recommendation section', () => {
    const result = formatObservationResponse({
      locationLabel: 'General',
      plotName: null,
      category: 'general',
      observationText: 'Todo bien',
    });

    expect(result).toContain('\ud83d\udcdd General');
    expect(result).not.toContain('\u26a0\ufe0f *Recomendaci\u00f3n*');
    expect(result).toContain('otra observaci\u00f3n');
  });

  it('null plotName shows suggestions without lote suffix', () => {
    const result = formatObservationResponse({
      locationLabel: 'General',
      plotName: null,
      category: 'sanidad',
      observationText: 'Chinches',
    });

    expect(result).toContain('fumigaci\u00f3n');
    expect(result).not.toContain('fumigaci\u00f3n lote');
    expect(result).toContain('otra observaci\u00f3n');
    expect(result).not.toContain('otra observaci\u00f3n lote');
  });
});
