-- Personas del campo (dic 2026): quién es el dueño, el apoderado o el productor
-- agropecuario de un campo. Antes solo había texto libre (`fields.senasa_titular`)
-- y el "grupo" de los lotes (`plots.grupo`): no se podía listar ni filtrar los
-- campos de una persona.
--
--   - `people`: la agenda de cada usuario. Una persona física lleva nombre y
--     apellido (obligatorios); una sociedad lleva razón social (nombre y apellido
--     opcionales). DNI/CUIT, teléfono, email y notas son opcionales.
--   - `field_people`: el vínculo campo-persona con su rol. Una persona puede estar
--     en varios campos, un campo puede tener varias personas, y la misma persona
--     puede tener dos roles en un campo (dos filas).
--
-- `name_key` la calcula JS (entity-matcher.personNameKey), nunca SQL: el TRANSLATE
-- de SQL no cubre el apóstrofe de "D'Angelo". Los índices únicos son PARCIALES
-- (solo entre vivos), igual que la 131: lo borrado se puede volver a crear.
-- `user_id` de ambas tablas es el AUTOR (la purga de cuentas encuentra todo por
-- esa columna). No se toca ninguna tabla existente.
CREATE TABLE IF NOT EXISTS people (
  id            SERIAL PRIMARY KEY,
  user_id       INT NOT NULL REFERENCES users(id),
  kind          VARCHAR(10) NOT NULL DEFAULT 'persona' CHECK (kind IN ('persona', 'sociedad')),
  first_name    VARCHAR(60),
  last_name     VARCHAR(60),
  business_name VARCHAR(120),
  name_key      VARCHAR(260) NOT NULL CHECK (btrim(name_key) <> ''),
  tax_id        VARCHAR(11) CHECK (tax_id IS NULL OR tax_id ~ '^([0-9]{7,8}|[0-9]{11})$'),
  phone         VARCHAR(13),
  email         VARCHAR(254),
  notes         VARCHAR(500),
  created_at    TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMP NOT NULL DEFAULT NOW(),
  deleted_at    TIMESTAMP,
  CONSTRAINT people_persona_needs_names CHECK (
    kind <> 'persona' OR (btrim(COALESCE(first_name, '')) <> '' AND btrim(COALESCE(last_name, '')) <> '')
  ),
  CONSTRAINT people_sociedad_needs_business CHECK (
    kind <> 'sociedad' OR (btrim(COALESCE(business_name, '')) <> '' AND (tax_id IS NULL OR tax_id ~ '^[0-9]{11}$'))
  )
);

COMMENT ON TABLE people IS 'Agenda de personas y sociedades de cada usuario (dueño/apoderado/productor de sus campos). user_id = autor.';
COMMENT ON COLUMN people.name_key IS 'entity-matcher.personNameKey(): razón social + apellido + nombre normalizados. Lo calcula JS.';

-- Misma persona = mismo nombre normalizado y mismo DNI/CUIT (o ninguno); y un
-- DNI/CUIT identifica a UNA persona por agenda.
CREATE UNIQUE INDEX IF NOT EXISTS people_user_name_live
  ON people (user_id, name_key, COALESCE(tax_id, '')) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS people_user_taxid_live
  ON people (user_id, tax_id) WHERE tax_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_people_user_live ON people (user_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS field_people (
  id         SERIAL PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id),
  field_id   INT NOT NULL REFERENCES fields(id),
  person_id  INT NOT NULL REFERENCES people(id),
  role       VARCHAR(12) NOT NULL CHECK (role IN ('dueno', 'apoderado', 'productor')),
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMP
);

COMMENT ON COLUMN field_people.user_id IS 'Autor del vínculo (quien lo cargó). El acceso se decide por el campo, no por esta columna.';

CREATE UNIQUE INDEX IF NOT EXISTS field_people_live
  ON field_people (field_id, person_id, role) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_field_people_field  ON field_people (field_id)  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_field_people_person ON field_people (person_id) WHERE deleted_at IS NULL;
