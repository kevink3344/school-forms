import { getDbKind } from "./pool.js";
import { getDialect } from "./dialect/index.js";
import { execute } from "./queries.js";
import type { TestAssignment, TestAssignedValue } from "./schema.js";

/** Statement builders for the active dialect (see db/dialect/). */
function dialect() {
  return getDialect(getDbKind());
}

// -----------------------------------------------------------------------------
// Test Assigned data layer (docs/plans/test-assigned.md §3).
//
// One row per (Course Title, Assigned) PAIR on a submission — a repeating group,
// so a child table rather than a form field. Pure DB persistence; the feature
// switch and the access rule live in the routes.
// -----------------------------------------------------------------------------

const COLUMNS = `id, submission_id, course_title, assigned, created_by, created_at, updated_at`;

/** One submission's rows, oldest first — the order staff entered them. */
export async function listTestAssignments(submissionId: number): Promise<TestAssignment[]> {
  return execute<TestAssignment>(
    `SELECT ${COLUMNS}
     FROM dbo.test_assignments
     WHERE submission_id = @submissionId
     ORDER BY id`,
    { submissionId }
  );
}

/**
 * One row by id, scoped to its submission.
 *
 * The submission id is part of the WHERE rather than checked afterwards: a row
 * fetched by id alone and then compared in JS is a check that can be forgotten,
 * and this is the shape that makes it impossible.
 */
export async function getTestAssignment(
  submissionId: number,
  id: number
): Promise<TestAssignment | null> {
  const rows = await execute<TestAssignment>(
    `SELECT ${COLUMNS}
     FROM dbo.test_assignments
     WHERE id = @id AND submission_id = @submissionId`,
    { id, submissionId }
  );
  return rows[0] ?? null;
}

export async function createTestAssignment(input: {
  submissionId: number;
  courseTitle: string;
  assigned: TestAssignedValue;
  createdBy: number;
}): Promise<TestAssignment> {
  const rows = await execute<TestAssignment>(
    dialect().insertReturning({
      table: "test_assignments",
      columns: ["submission_id", "course_title", "assigned", "created_by"],
      returning: [
        "id",
        "submission_id",
        "course_title",
        "assigned",
        "created_by",
        "created_at",
        "updated_at",
      ],
      values: "@submissionId, @courseTitle, @assigned, @createdBy",
    }),
    {
      submissionId: input.submissionId,
      courseTitle: input.courseTitle,
      assigned: input.assigned,
      createdBy: input.createdBy,
    }
  );
  return rows[0];
}

/**
 * Edit a row in place.
 *
 * Unlike a `documents` row — which freezes once it has produced a file — this one
 * is plain working data with nothing pointing at it, so a correction is allowed
 * at any time. Returns null when the id does not belong to the submission.
 */
export async function updateTestAssignment(input: {
  submissionId: number;
  id: number;
  courseTitle: string;
  assigned: TestAssignedValue;
}): Promise<TestAssignment | null> {
  const rows = await execute<TestAssignment>(
    dialect().updateReturning({
      table: "test_assignments",
      set: "course_title = @courseTitle, assigned = @assigned, updated_at = SYSUTCDATETIME()",
      where: "id = @id AND submission_id = @submissionId",
      returning: [
        "id",
        "submission_id",
        "course_title",
        "assigned",
        "created_by",
        "created_at",
        "updated_at",
      ],
    }),
    {
      id: input.id,
      submissionId: input.submissionId,
      courseTitle: input.courseTitle,
      assigned: input.assigned,
    }
  );
  return rows[0] ?? null;
}

/** Delete a row, scoped to its submission. False when nothing matched. */
export async function deleteTestAssignment(submissionId: number, id: number): Promise<boolean> {
  const rows = await execute<{ id: number }>(
    dialect().deleteReturning({
      table: "test_assignments",
      where: "id = @id AND submission_id = @submissionId",
      returning: ["id"],
    }),
    { id, submissionId }
  );
  return rows.length > 0;
}
