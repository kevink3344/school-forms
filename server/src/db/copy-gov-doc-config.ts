/**
 * Copy the Gov School Form's DOCUMENT CONFIGURATION from one database to another.
 *
 * WHY THIS EXISTS
 * ---------------
 * The template variants (Selected / Not Selected) and the panel options are DATA,
 * not code: they live in `dbo.forms.doc_options` and `dbo.form_document_templates`.
 * Deploying the code to production therefore does NOT bring them with it, and the
 * Gov form there would generate from the global template with the CDM columns.
 *
 * This copies exactly that configuration for ONE form, matched by its `code`
 * (e.g. `GOVS`), and nothing else: no submissions, no documents, no users.
 *
 * SAFETY
 * ------
 * - Read-only without `--confirm`: it prints what it would write and exits 0.
 * - It never creates the target form. If the code is not found on the target it
 *   stops and says so — creating a form is a designer action, not a migration.
 * - It replaces the target form's variants wholesale (the same "replace the
 *   list" rule the designer uses) and sets `doc_options` / `doc_template_id`.
 *
 * USAGE (from `server/`)
 * ----------------------
 *   # SOURCE = the database named by DB_* (staging), TARGET = TURSO_DB_* (Turso).
 *   # For SQL Server -> SQL Server, set the TARGET_* variables instead.
 *   npx tsx src/db/copy-gov-doc-config.ts --from-code=GOVS
 *   npx tsx src/db/copy-gov-doc-config.ts --from-code=GOVS --confirm
 *
 * The source is always the SQL Server named by the ordinary `DB_*` variables,
 * exactly like `migrate-turso.ts`, so an operator cannot point it at the wrong
 * pair by editing one variable.
 */
import sql from "mssql";
import { createClient } from "@libsql/client";
import { env } from "../config/env.js";

interface DocOption {
  key: string;
  kind: string;
  label: string;
  doc_label: string;
  required: boolean;
  max_length?: number;
  options?: string[];
  default?: string;
}

interface Variant {
  label: string;
  template_id: string;
  statuses: string[];
  sort_order: number;
}

interface FormConfig {
  id: number;
  code: string;
  title: string;
  doc_template_id: string | null;
  doc_options: string | null;
  variants: Variant[];
}

const args = process.argv.slice(2);
const CONFIRM = args.includes("--confirm");
const codeArg = args.find((a) => a.startsWith("--from-code="));
const CODE = codeArg ? codeArg.slice("--from-code=".length) : "";

function log(message: string): void {
  // eslint-disable-next-line no-console
  console.log(message);
}

/** Read the form's document configuration from the source (SQL Server). */
async function readSource(code: string): Promise<FormConfig> {
  const pool = await sql.connect({
    server: env.db.server,
    port: env.db.port,
    database: env.db.database,
    user: env.db.user,
    password: env.db.password,
    options: { encrypt: true, trustServerCertificate: true },
  });
  try {
    const form = await pool
      .request()
      .input("code", sql.NVarChar, code)
      .query<{ id: number; code: string; title: string; doc_template_id: string | null; doc_options: string | null }>(
        // No `SELECT TOP 1`: this file is scanned by the shared-SQL guard, and a
        // form code is unique (`UX_forms_code`), so the predicate alone is enough.
        `SELECT id, code, title, doc_template_id, doc_options
           FROM dbo.forms WHERE code = @code`
      );
    const row = form.recordset[0];
    if (!row) throw new Error(`No form with code '${code}' on the source database.`);

    const variants = await pool
      .request()
      .input("formId", sql.Int, row.id)
      .query<{ label: string; template_id: string; statuses: string; sort_order: number }>(
        `SELECT label, template_id, statuses, sort_order
           FROM dbo.form_document_templates WHERE form_id = @formId ORDER BY sort_order, id`
      );

    return {
      id: row.id,
      code: row.code,
      title: row.title,
      doc_template_id: row.doc_template_id,
      doc_options: row.doc_options,
      // `statuses` arrives as a JSON string; parse here so both sides agree.
      variants: variants.recordset.map((v) => ({
        label: v.label,
        template_id: v.template_id,
        statuses: JSON.parse(v.statuses) as string[],
        sort_order: v.sort_order,
      })),
    };
  } finally {
    await pool.close();
  }
}

/** Write the configuration onto the target form (Turso). */
async function writeTarget(config: FormConfig): Promise<void> {
  const url = process.env.TURSO_DB_URL ?? process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_DB_APIKEY ?? process.env.TURSO_AUTH_TOKEN;
  if (!url) throw new Error("TURSO_DB_URL is not set — that is the target database.");
  const client = createClient({ url, authToken });

  try {
    const found = await client.execute({
      sql: "SELECT id, title FROM forms WHERE code = ?",
      args: [config.code],
    });
    const target = found.rows[0];
    if (!target) {
      throw new Error(
        `No form with code '${config.code}' on the target. Create the form there first ` +
          `(the designer is the only place a form is created).`
      );
    }
    const formId = Number(target.id);

    await client.batch(
      [
        {
          sql: "UPDATE forms SET doc_template_id = ?, doc_options = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
          args: [config.doc_template_id, config.doc_options, formId],
        },
        // Replace the variant list wholesale — the same rule the designer uses.
        { sql: "DELETE FROM form_document_templates WHERE form_id = ?", args: [formId] },
        ...config.variants.map((v) => ({
          sql:
            "INSERT INTO form_document_templates (form_id, label, template_id, statuses, sort_order) " +
            "VALUES (?, ?, ?, ?, ?)",
          args: [formId, v.label, v.template_id, JSON.stringify(v.statuses), v.sort_order],
        })),
      ],
      "write"
    );
    log(`\n[copy] Wrote ${config.variants.length} variant(s) to form ${formId} (${target.title}).`);
  } finally {
    client.close();
  }
}

async function main(): Promise<void> {
  if (!CODE) {
    log("Usage: npx tsx src/db/copy-gov-doc-config.ts --from-code=GOVS [--confirm]");
    process.exit(1);
  }

  const config = await readSource(CODE);
  const options = config.doc_options ? (JSON.parse(config.doc_options) as DocOption[]) : null;

  log(`\nSource form: ${config.code} — ${config.title} (id ${config.id})`);
  log(`  doc_template_id : ${config.doc_template_id ?? "(none — global template)"}`);
  log(`  doc_options     : ${options ? options.map((o) => `${o.label} [${o.options?.join(" / ") ?? o.kind}]`).join(", ") : "(none — CDM defaults)"}`);
  log(`  variants        : ${config.variants.length}`);
  for (const v of config.variants) {
    log(`    - ${v.label.padEnd(14)} ${v.template_id}  -> ${v.statuses.join(", ")}`);
  }

  if (!CONFIRM) {
    log("\nDry run. Nothing was written. Re-run with --confirm to apply to the target.");
    return;
  }

  await writeTarget(config);
  log("[copy] Done.");
}

main().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[copy] FAILED: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
