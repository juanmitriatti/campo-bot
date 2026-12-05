import { describe, it, expect } from 'vitest';
import { deflateRawSync, crc32 } from 'node:zlib';
import iconv from 'iconv-lite';
import { readSpreadsheet, writeXlsx, SpreadsheetError } from '../../../utils/spreadsheet.js';
import { readDate, readAnimalId, readCategory, readBreed } from '../import/import-values.js';

const texts = (rows: Array<Array<{ text: string }>>) => rows.map((r) => r.map((c) => c.text));
const csv = (s: string) => readSpreadsheet(Buffer.from(s, 'utf8'), 'x.csv')[0];

/** Un .xlsx como lo guarda Excel: textos compartidos, formato de fecha, fórmula, error, hoja oculta. */
function excelLike(sheetXml: string): Buffer {
  const files: Record<string, string> = {
    'xl/workbook.xml': '<workbook xmlns:r="r"><sheets><sheet name="Oculta" sheetId="2" state="hidden" r:id="r2"/><sheet name="Rodeo" sheetId="1" r:id="r1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/><Relationship Id="r2" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>Caravana</t></si><si><r><t>Vaca</t></r><r><t xml:space="preserve"> &amp; cía</t></r></si></sst>',
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy;@"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${sheetXml}</sheetData></worksheet>`,
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData/></worksheet>',
  };
  const parts: Buffer[] = [];
  const dir: Buffer[] = [];
  let offset = 0;
  for (const [name, body] of Object.entries(files)) {
    const n = Buffer.from(name);
    const raw = Buffer.from(body);
    const data = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(crc32(raw) >>> 0, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(offset, 42);
    parts.push(local, n, data); dir.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const d = Buffer.concat(dir);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(d.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, d, end]);
}

describe('lector de CSV', () => {
  it('separador ;, comillas, saltos dentro de comillas y coma decimal', () => {
    const s = csv('Lote;Peso;Obs\r\nNorte;398,5;"mansa; con ""marca""\nen la oreja"\r\n');
    expect(texts(s.rows)).toEqual([['Lote', 'Peso', 'Obs'], ['Norte', '398,5', 'mansa; con "marca"\nen la oreja']]);
  });

  it('separador coma, tabulador y la línea sep=', () => {
    expect(texts(csv('a,b\n1,2').rows)).toEqual([['a', 'b'], ['1', '2']]);
    expect(texts(csv('a\tb\n1,5\t2').rows)).toEqual([['a', 'b'], ['1,5', '2']]);
    expect(texts(csv('sep=|\na|b\n1|2').rows)).toEqual([['a', 'b'], ['1', '2']]);
  });

  it('CSV ANSI de Windows y UTF-8 con BOM conservan los acentos', () => {
    const ansi = readSpreadsheet(iconv.encode('Categoría;Raza\nVaca;Ñandú', 'windows-1252'), 'a.csv')[0];
    const bom = readSpreadsheet(Buffer.from('﻿Categoría;Raza\nVaca;Ñandú', 'utf8'), 'b.csv')[0];
    const utf16 = readSpreadsheet(Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode('Categoría\tRaza\nVaca\tÑandú', 'utf16-le')]), 'c.csv')[0];
    for (const s of [ansi, bom, utf16]) expect(texts(s.rows)).toEqual([['Categoría', 'Raza'], ['Vaca', 'Ñandú']]);
  });

  it('marca los errores de fórmula y entiende ="..."', () => {
    const s = csv('Kg;Caravana\n#¡DIV/0!;="032010012345601"\n#N/A;1');
    expect(s.rows[1][0].error).toMatch(/error de Excel/);
    expect(s.rows[2][0].error).toMatch(/error de Excel/);
    expect(s.rows[1][1].text).toBe('032010012345601');
  });

  it('un separador suelto en un texto no cambia el separador del archivo', () => {
    expect(texts(csv('Lote,Obs\nNorte,vacunada; preñada\nSur,ok').rows)[1]).toEqual(['Norte', 'vacunada; preñada']);
    expect(texts(csv('a;b\n1,5;2,5\n3,0;4,1').rows)[1]).toEqual(['1,5', '2,5']);
  });

  it('explica lo que no se puede leer', () => {
    expect(() => csv('a;b\n"sin cerrar;1')).toThrow(/comilla sin cerrar/);
    expect(() => readSpreadsheet(Buffer.alloc(0), 'x.csv')).toThrow(/vacío/);
    expect(() => readSpreadsheet(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), 'viejo.xls')).toThrow(/\.xlsx/);
    expect(() => readSpreadsheet(Buffer.from('%PDF-1.4 hola'), 'factura.pdf')).toThrow(/No es una planilla/);
    expect(() => readSpreadsheet(Buffer.from('esto no es zip'), 'x.xlsx')).toThrow(SpreadsheetError);
    expect(() => readSpreadsheet(Buffer.alloc(11 * 1024 * 1024, 97), 'x.csv')).toThrow(/10 MB/);
  });
});

describe('lector de .xlsx', () => {
  const file = excelLike(
    '<row r="1"><c r="A1" t="s"><v>0</v></c></row>'
    + '<row r="3"><c r="A3"><v>3.2010012345603E+13</v></c><c r="B3" s="1"><v>44816</v></c><c r="C3" s="2"><v>45000</v></c>'
    + '<c r="E3" t="s"><v>1</v></c><c r="F3"><f>1+1</f></c><c r="G3" t="e"><v>#DIV/0!</v></c>'
    + '<c r="H3"><v>398.49999999999994</v></c><c r="I3" t="inlineStr"><is><t>en línea</t></is></c></row>',
  );

  it('lee textos compartidos, fechas, números largos sin notación científica y deja la fila vacía', () => {
    const [sheet, ...rest] = readSpreadsheet(file, 'rodeo.xlsx');
    expect(sheet.name).toBe('Rodeo');
    expect(rest).toHaveLength(0); // la hoja oculta no se ofrece
    expect(sheet.rows[1]).toEqual([]);
    const row = sheet.rows[2];
    expect(row[0].text).toBe('32010012345603');
    expect(row[1].date).toBe('2022-09-12');
    expect(row[2].date).toBe('2023-03-15');
    expect(row[3].text).toBe('');
    expect(row[4].text).toBe('Vaca & cía');
    expect(row[5].error).toMatch(/fórmula sin resultado/);
    expect(row[6].error).toMatch(/error de Excel/);
    expect(row[7].text).toBe('398.5');
    expect(row[8].text).toBe('en línea');
  });

  it('un archivo armado para colgar el servidor se rechaza rápido', () => {
    const t = Date.now();
    expect(() => readSpreadsheet(excelLike('<row r="1">'.repeat(200_000)), 'bomba.xlsx')).toThrow(/dañado/);
    expect(Date.now() - t).toBeLessThan(3000);
  });

  it('lo que escribe writeXlsx se vuelve a leer igual (la caravana queda como texto)', () => {
    const rows = [['Caravana', 'Motivo'], ['032010012345601', '=HYPERLINK("x") <ok> & "más"']];
    const [sheet] = readSpreadsheet(writeXlsx('Errores', rows), 'e.xlsx');
    expect(texts(sheet.rows)).toEqual(rows);
  });
});

describe('lectura de valores', () => {
  const today = '2026-11-29';
  it('fechas argentinas, ISO, serie de Excel y las imposibles', () => {
    const d = (text: string) => readDate({ text }, today);
    expect(d('12/09/2022').iso).toBe('2022-09-12');
    expect(d('3-4-24').iso).toBe('2024-04-03');
    expect(d('2024-10-03').iso).toBe('2024-10-03');
    expect(d('12-sep-2022').iso).toBe('2022-09-12');
    expect(d('44812').iso).toBe('2022-09-08');
    expect(d('30/02/2020').error).toMatch(/no existe/);
    expect(d('03/25/2024').error).toMatch(/mes antes que el día/);
    expect(d('marzo').error).toMatch(/No entiendo/);
  });

  it('caravanas: repone el cero y rechaza la notación científica', () => {
    expect(readAnimalId('32010012345601', 'rfid')).toMatchObject({ value: '032010012345601', warning: expect.stringMatching(/repuse/) });
    expect(readAnimalId('3,201E+13', 'rfid').error).toMatch(/notación científica/);
    expect(readAnimalId('sin número', 'visual').error).toMatch(/no es una caravana/);
    // Una caravana corta guardada como número perdió ceros: no se adivina.
    expect(readAnimalId('12345', 'rfid', true).error).toMatch(/perdido ceros/);
    expect(readAnimalId('12345', 'visual', true).value).toBe('12345');
  });

  it('categorías y razas de planilla', () => {
    expect(readCategory('VQ')).toBe('vaquillona');
    expect(readCategory('Vaq.')).toBe('vaquillona');
    expect(readCategory('VACAS')).toBe('vaca');
    expect(readCategory('TERN')).toBe('by_sex');
    expect(readCategory('Caballos')).toBeNull();
    expect(readBreed('AA')).toEqual({ name: 'Angus', known: true });
    expect(readBreed('Wagyu')).toEqual({ name: 'Wagyu', known: false });
  });
});
