/**
 * /api/auth/livestock/import/* — importación de hacienda desde planilla.
 * Sin estado: cada paso manda el archivo y las decisiones; el servidor vuelve a
 * analizar todo. La prueba vencida lo corta `requireWriteAccess` (app.ts).
 */
import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { requireAuth } from '../middleware/auth.middleware.js';
import { requireFeature } from '../middleware/feature.middleware.js';
import { invalidateUserContext } from '../ai/user-context.service.js';
import { logError } from '../services/error-logger.js';
import { LivestockImportService, ImportConflictError } from '../domain/livestock/import/import.service.js';
import { ImportError, type ImportOptions } from '../domain/livestock/import/import-analyze.js';
import { SpreadsheetError, MAX_FILE_BYTES } from '../utils/spreadsheet.js';
import { asUserId } from '../types/index.js';

const router = Router();
const service = new LivestockImportService();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 5, fieldSize: 2 * 1024 * 1024 } });
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const BASE = '/livestock/import';
const gate = [requireAuth, requireFeature('livestock')];

function fail(err: unknown, res: Response): void {
  if (err instanceof ImportConflictError) { res.status(err.status).json({ error: err.message, code: err.code }); return; }
  if (err instanceof ImportError || err instanceof SpreadsheetError) { res.status(400).json({ error: err.message, code: 'IMPORT_INVALID' }); return; }
  if (err instanceof Error && (err.name === 'DuplicateIdentifierError' || err.name === 'LocationAccessError')) {
    res.status(409).json({ error: `${err.message} No se cargó nada.`, code: 'IMPORT_CHANGED' });
    return;
  }
  logError('livestock-import', 'ROUTE_ERROR', err as Error);
  console.error('[livestock-import]', err);
  res.status(500).json({ error: 'No pude procesar la planilla. No se cargó nada.' });
}

/** multer → archivo + opciones, con errores en castellano. */
function withFile(handler: (req: Request, res: Response, file: Buffer, name: string, options: ImportOptions) => Promise<void>) {
  return (req: Request, res: Response) => {
    upload.single('file')(req, res, (uploadError: unknown) => {
      if (uploadError) {
        const tooBig = (uploadError as { code?: string }).code === 'LIMIT_FILE_SIZE';
        res.status(400).json({ error: tooBig ? 'El archivo pesa más de 10 MB. Dividilo en partes.' : 'No pude recibir el archivo.', code: 'IMPORT_INVALID' });
        return;
      }
      void (async () => {
        try {
          if (!req.file) throw new ImportError('Elegí un archivo para importar.');
          let options: ImportOptions = {};
          if (req.body?.options) {
            try { options = JSON.parse(String(req.body.options)) as ImportOptions; }
            catch { throw new ImportError('Las opciones de importación no son válidas. Recargá la página.'); }
          }
          // El nombre llega en latin1 desde el navegador: se recupera el acento.
          const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8').slice(0, 200);
          await handler(req, res, req.file.buffer, name, options ?? {});
        } catch (err) {
          fail(err, res);
        }
      })();
    });
  };
}

router.post(`${BASE}/preview`, ...gate, withFile(async (req, res, file, name, options) => {
  res.json(await service.preview(req.auth!.userId, file, name, options));
}));

router.post(`${BASE}/errors-file`, ...gate, withFile(async (req, res, file, name, options) => {
  const out = await service.errorsFile(req.auth!.userId, file, name, options);
  res.setHeader('Content-Type', XLSX);
  res.setHeader('Content-Disposition', 'attachment; filename="filas-no-importadas.xlsx"');
  res.send(out);
}));

router.post(`${BASE}/commit`, ...gate, withFile(async (req, res, file, name, options) => {
  const summary = await service.commit(req.auth!.userId, file, name, options, {
    requestId: String(req.body?.request_id ?? ''),
    confirmPartial: req.body?.confirm_partial === 'true',
    signature: req.body?.signature ? String(req.body.signature) : undefined,
  });
  invalidateUserContext(asUserId(req.auth!.userId));
  res.json(summary);
}));

router.get(`${BASE}/template`, ...gate, (req, res) => {
  const kind = req.query.kind === 'group' ? 'group' : 'animal';
  res.setHeader('Content-Type', XLSX);
  res.setHeader('Content-Disposition', `attachment; filename="plantilla-hacienda-por-${kind === 'group' ? 'grupo' : 'animal'}.xlsx"`);
  res.send(service.template(kind));
});

router.get(`${BASE}/history`, ...gate, (req, res) => {
  service.list(req.auth!.userId).then((imports) => res.json({ imports })).catch((err) => fail(err, res));
});

router.post(`${BASE}/:id/undo`, ...gate, (req, res) => {
  service.undo(req.auth!.userId, String(req.params.id))
    .then((result) => { invalidateUserContext(asUserId(req.auth!.userId)); res.json(result); })
    .catch((err) => fail(err, res));
});

export default router;
