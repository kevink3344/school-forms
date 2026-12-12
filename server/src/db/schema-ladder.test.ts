import { describe, it, expect } from "vitest";
import { SQLSERVER_DDL_STATEMENTS } from "./schema.js";

// -----------------------------------------------------------------------------
// The SQL Server schema ladder is the thing that puts `documents.report_status`
// on a database. When it does not, every read of the documents panel fails with
// "Invalid column name 'report_status'" — a message that reads like a query bug,
// which is exactly how it cost a debugging session on staging.
//
// These cases assert the ladder's CONTRACT rather than its SQL text: every
// column the documents code selects must be declared by a statement the ladder
// actually runs, and no statement may touch a table before the statement that
// creates it. They are the SQL Server sibling of the Turso `addColumns` check in
// driver/libsql.test.ts.
// -----------------------------------------------------------------------------

/** Every column `db/documents.ts` reads or writes on `documents`. */
const DOCUMENT_COLUMNS = [
  "id",
  "submission_id",
  "course_title",
  "report_status",
  "document_id",
  "folder_path",
  "file_name",
  "status",
  "created_by",
  "created_at",
  "updated_at",
  "error",
];

/**
 * Does the ladder declare `column` on `table`, in a form that runs on a database
 * that already has the table?
 *
 * Two shapes count, and both are what the ladder actually uses:
 *   - the column is in the `CREATE TABLE` body (a brand-new database), and
 *   - a `COL_LENGTH`-guarded `ALTER TABLE … ADD <column>` (an existing one).
 */
function ladderDeclares(table: string, column: string): boolean {
  const create = SQLSERVER_DDL_STATEMENTS.find((s) =>
    new RegExp(`CREATE TABLE dbo\\.${table}\\b`, "i").test(s)
  );
  if (create) {
    const body = create.slice(create.indexOf("("));
    // A column line starts with the identifier; avoid matching it inside another
    // column's name (e.g. `course_title` vs `course_title_id`).
    if (new RegExp(`^\\s*${column}\\s`, "im").test(body)) return true;
  }
  return SQLSERVER_DDL_STATEMENTS.some(
    (s) =>
      new RegExp(`COL_LENGTH\\('dbo\\.${table}', '${column}'\\)`, "i").test(s) &&
      new RegExp(`ALTER TABLE dbo\\.${table} ADD ${column}\\b`, "i").test(s)
  );
}

describe("SQL Server schema ladder — documents columns", () => {
  it.each(DOCUMENT_COLUMNS)("declares documents.%s", (column) => {
    expect(ladderDeclares("documents", column), `documents.${column}`).toBe(true);
  });

  it("adds the columns the documents panel needs through a guarded ALTER, not only a CREATE", () => {
    // A database created before these columns existed only gains them from the
    // ALTER. If a future edit moved one into the CREATE TABLE alone, an existing
    // deployment would silently lose it — which is the staging failure.
    for (const column of ["course_title", "report_status", "folder_path", "file_name"]) {
      const alter = SQLSERVER_DDL_STATEMENTS.find((s) =>
        new RegExp(`ALTER TABLE dbo\\.documents ADD ${column}\\b`, "i").test(s)
      );
      expect(alter, `ALTER for documents.${column}`).toBeDefined();
      // Guarded, so re-running the ladder on a database that already has it is a
      // no-op rather than an error that would abort the batch.
      expect(alter).toMatch(new RegExp(`COL_LENGTH\\('dbo\\.documents', '${column}'\\) IS NULL`));
    }
  });
});

describe("SQL Server schema ladder — ordering", () => {
  /**
   * Every table the ladder creates, and the index of the statement that creates
   * it. A statement that touches a table before this index only works on a
   * database where the table already exists — which is exactly the staging
   * failure: `ALTER TABLE dbo.submissions` ran before `CREATE TABLE
   * dbo.submissions`, threw "Cannot find the object", and aborted the batch so
   * the documents columns were never added.
   */
  const createIndex = new Map<string, number>();
  SQLSERVER_DDL_STATEMENTS.forEach((statement, index) => {
    const match = /CREATE TABLE dbo\.(\w+)/i.exec(statement);
    if (match && !createIndex.has(match[1])) createIndex.set(match[1], index);
  });

  it("creates every table the ladder alters", () => {
    // A table that is only ever ALTERed would mean its CREATE lives outside this
    // ladder, and the ordering check below could not see it.
    const touched = new Set<string>();
    for (const statement of SQLSERVER_DDL_STATEMENTS) {
      for (const m of statement.matchAll(/(?:ALTER TABLE|UPDATE|INSERT INTO)\s+dbo\.(\w+)/gi)) {
        touched.add(m[1]);
      }
    }
    const missing = [...touched].filter((table) => !createIndex.has(table));
    expect(missing, `tables touched but never created here: ${missing.join(", ")}`).toEqual([]);
  });

  it("never touches a table before the statement that creates it", () => {
    const offenders: string[] = [];
    SQLSERVER_DDL_STATEMENTS.forEach((statement, index) => {
      for (const m of statement.matchAll(/(?:ALTER TABLE|UPDATE|INSERT INTO)\s+dbo\.(\w+)/gi)) {
        const table = m[1];
        const created = createIndex.get(table);
        if (created !== undefined && index < created) {
          offenders.push(`statement ${index + 1} touches dbo.${table} (created at ${created + 1})`);
        }
      }
    });
    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  it("adds documents.report_status after the documents table exists", () => {
    const indexOf = (needle: RegExp) => SQLSERVER_DDL_STATEMENTS.findIndex((s) => needle.test(s));
    const createDocuments = indexOf(/CREATE TABLE dbo\.documents\b/i);
    const addReportStatus = indexOf(/ALTER TABLE dbo\.documents ADD report_status\b/i);
    expect(createDocuments).toBeGreaterThanOrEqual(0);
    expect(addReportStatus).toBeGreaterThan(createDocuments);
  });

  /**
   * A CREATE TABLE must not declare a foreign key INLINE.
   *
   * Staging's database was not created by this ladder and declares its ids as
   * `BIGINT`. A foreign key between an `INT` and a `BIGINT` column is refused
   * outright (error 1750), and because that refusal fails the whole CREATE
   * TABLE, the table never appears — every query naming it then answers
   * "Invalid object name 'dbo.form_document_templates'". That is exactly what
   * happened on staging with `test_assignments` and `form_document_templates`.
   *
   * The rule is therefore: declare the table with plain columns, then add each
   * FK in its own batch behind `fkGuard` + `isSameTypeAs`, so a database whose
   * key types differ gets the TABLE and simply skips the constraint.
   *
   * Tables created before this rule existed are exempt (they already exist on
   * every deployed database, so their guarded CREATE never runs again); the
   * allow-list below names them so a NEW inline FK cannot slip in unnoticed.
   */
  it("declares no inline foreign key on a table created after the rule", () => {
    const legacy = new Set([
      "users",
      "forms",
      "form_fields",
      "submissions",
      "submission_values",
      "submission_adhoc_fields",
      "documents",
      "report_views",
      "user_form_view_columns",
      "submission_attachments",
      "submission_links",
    ]);
    const offenders: string[] = [];
    for (const statement of SQLSERVER_DDL_STATEMENTS) {
      const match = /CREATE TABLE dbo\.(\w+)\s*\(([\s\S]*?)\n\s*\);/i.exec(statement);
      if (!match) continue;
      const [, table, body] = match;
      if (legacy.has(table)) continue;
      if (/FOREIGN KEY/i.test(body)) offenders.push(table);
    }
    expect(
      offenders,
      `these tables declare an inline FK, which fails the whole CREATE TABLE on a ` +
        `database whose key types differ (error 1750): ${offenders.join(", ")}`
    ).toEqual([]);
  });
});
