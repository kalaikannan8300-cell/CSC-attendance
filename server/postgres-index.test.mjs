import assert from "node:assert/strict"

import {
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
} from "node:crypto"

import { readFile } from "node:fs/promises"

import { Writable } from "node:stream"

import { after, before, describe, test } from "node:test"

import { v2 as cloudinary } from "cloudinary"

import pg from "pg"

import { businessDate } from "./business-date.mjs"

import {
  createPostgresApiServer,
  processCloudinaryCleanup,
  processSyncQueue,
} from "./postgres-index.mjs"

const { Pool } = pg

const configuredUrl = process.env.TEST_DATABASE_URL

const credentials = {
  username: "test-admin",
  password: "integration-test-password-123",
}

let registerNumber = "PGTEST1001"

const schemaName = `attendance_test_${randomBytes(5).toString("hex")}`

let adminPool

let pool

let server

let baseUrl

let cookie

let studentCookie

let studentId

let attendanceId

test("PostgreSQL DATE values remain ISO calendar-date strings", () => {
  assert.equal(pg.types.getTypeParser(1082)("2026-10-13"), "2026-10-13")
})

function hashPassword(password) {
  const salt = randomBytes(16).toString("hex")

  return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`
}

async function startApi() {
  const result = createPostgresApiServer({
    pool,

    adminUsername: credentials.username,

    adminPassword: credentials.password,

    startWorker: false,
  })

  server = result.server

  await new Promise((resolve, reject) => {
    server.once("error", reject)

    server.listen(0, "127.0.0.1", resolve)
  })

  baseUrl = `http://127.0.0.1:${server.address().port}`

  const login = await api("/api/admin/login", {
    method: "POST",
    body: credentials,
  })

  assert.equal(login.response.status, 200)

  cookie = login.response.headers.get("set-cookie").split(";")[0]
}

async function stopApi() {
  if (!server) return

  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })

  server = undefined
}

async function api(
  path,
  {
    method = "GET",
    body,
    authenticated = false,
    studentAuthenticated = false,
  } = {},
) {
  const requestBody =
    path === "/api/attendance" && method === "POST" && body
      ? { ...body, attemptId: body.attemptId ?? randomUUID() }
      : body
  const response = await fetch(`${baseUrl}${path}`, {
    method,

    headers: {
      "X-Requested-With": "CSCAttendance",

      ...(requestBody ? { "Content-Type": "application/json" } : {}),

      ...(authenticated && cookie ? { Cookie: cookie } : {}),
      ...(studentAuthenticated && studentCookie
        ? { Cookie: studentCookie }
        : {}),
    },

    body: requestBody ? JSON.stringify(requestBody) : undefined,
  })

  if (path === "/api/attendance" && response.headers.get("set-cookie")) {
    studentCookie = response.headers.get("set-cookie").split(";")[0]
  }

  return { response, payload: await response.json() }
}

async function createLegacyExitRequest(attendanceId, studentId) {
  const result = await pool.query(
    "INSERT INTO login_requests(attendance_id,student_id) VALUES($1,$2) RETURNING id",
    [attendanceId, studentId],
  )
  return Number(result.rows[0].id)
}

const testDatabaseName = configuredUrl
  ? decodeURIComponent(new URL(configuredUrl).pathname.slice(1))
  : ""

const testDatabaseIsExplicit = /(?:^|[_-])test(?:$|[_-])/i.test(
  testDatabaseName,
)

describe(
  "PostgreSQL attendance workflows",
  { skip: !configuredUrl || !testDatabaseIsExplicit },
  () => {
    before(async () => {
      adminPool = new Pool({ connectionString: configuredUrl })

      await adminPool.query(`CREATE SCHEMA "${schemaName}"`)

      pool = new Pool({
        connectionString: configuredUrl,
        options: `-c search_path=${schemaName}`,
      })

      await pool.query(
        await readFile(
          new URL("./postgres-schema.sql", import.meta.url),
          "utf8",
        ),
      )

      await pool.query(
        "INSERT INTO admins(username,password_hash) VALUES($1,$2)",

        [credentials.username, hashPassword(credentials.password)],
      )

      await startApi()
    })

    after(async () => {
      await stopApi()

      await pool?.end()

      await adminPool?.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)

      await adminPool?.end()
    })

    test("schema upgrade replaces legacy daily uniqueness without deleting attendance history", async () => {
      const student = await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2) RETURNING id",
        ["PGMIGRATION1001", "Migration History Student"],
      )
      const attendance = await pool.query(
        `INSERT INTO attendance(student_id,attendance_date,entry_time,exit_time,status)
         VALUES($1,$2,clock_timestamp()-INTERVAL '2 hours',
                clock_timestamp()-INTERVAL '1 hour','completed')
         RETURNING id`,
        [student.rows[0].id, businessDate()],
      )
      const request = await pool.query(
        `INSERT INTO second_checkin_requests(
           student_id,attendance_date,original_attendance_id,status,processed_at
         ) VALUES($1,$2,$3,'completed',clock_timestamp()) RETURNING id`,
        [student.rows[0].id, businessDate(), attendance.rows[0].id],
      )
      const secondary = await pool.query(
        `INSERT INTO attendance_second_checkins(
           student_id,attendance_date,original_attendance_id,request_id,
           entry_time,exit_time
         ) VALUES($1,$2,$3,$4,clock_timestamp()-INTERVAL '45 minutes',
                  clock_timestamp()-INTERVAL '30 minutes')
         RETURNING id`,
        [
          student.rows[0].id,
          businessDate(),
          attendance.rows[0].id,
          request.rows[0].id,
        ],
      )

      await pool.query(
        `ALTER TABLE attendance_second_checkins
         ADD CONSTRAINT attendance_second_checkins_student_id_attendance_date_key
         UNIQUE(student_id,attendance_date)`,
      )
      await pool.query(
        `CREATE UNIQUE INDEX idx_one_pending_second_checkin_per_day
         ON second_checkin_requests(student_id,attendance_date)
         WHERE status='pending'`,
      )
      await pool.query(
        await readFile(
          new URL("./postgres-schema.sql", import.meta.url),
          "utf8",
        ),
      )

      const history = await pool.query(
        `SELECT id,request_id,exit_time
         FROM attendance_second_checkins WHERE id=$1`,
        [secondary.rows[0].id],
      )
      assert.equal(history.rowCount, 1)
      assert.equal(Number(history.rows[0].request_id), Number(request.rows[0].id))
      assert.ok(history.rows[0].exit_time)

      const constraints = await pool.query(
        `SELECT 1 FROM pg_constraint
         WHERE conrelid='attendance_second_checkins'::regclass
           AND conname='attendance_second_checkins_student_id_attendance_date_key'`,
      )
      assert.equal(constraints.rowCount, 0)
      const indexes = await pool.query(
        `SELECT indexname,indexdef FROM pg_indexes
         WHERE schemaname=current_schema()
           AND indexname IN (
             'idx_one_pending_second_checkin_per_day',
             'idx_one_active_second_checkin_per_day'
           )`,
      )
      assert.deepEqual(
        indexes.rows.map((row) => row.indexname).sort(),
        ["idx_one_active_second_checkin_per_day"],
      )
      assert.match(indexes.rows[0].indexdef, /WHERE \(exit_time IS NULL\)/i)
      const version = await pool.query(
        "SELECT 1 FROM schema_migrations WHERE version=7",
      )
      assert.equal(version.rowCount, 1)
      const checkoutAttempt = await pool.query(
        `INSERT INTO student_login_attempts(
           attempt_id,student_id,attendance_date,attendance_id,result_status
         ) VALUES($1,$2,$3,$4,'checked_out')
         RETURNING result_status`,
        [
          randomUUID(),
          student.rows[0].id,
          businessDate(),
          attendance.rows[0].id,
        ],
      )
      assert.equal(checkoutAttempt.rows[0].result_status, "checked_out")
    })

    test("daily dashboard is Admin-protected and returns roster-aware present, absent, and closure data", async () => {
      const addStudent = async (registerNumber, name, active = true) => {
        const result = await pool.query(
          `INSERT INTO students(register_number,name,course,active,created_at)
           VALUES($1,$2,'Office', $3, '2019-01-01T00:00:00Z') RETURNING id`,
          [registerNumber, name, active],
        )
        return Number(result.rows[0].id)
      }

      const presentId = await addStudent("PGDASH0001", "Dashboard Present")
      const absentId = await addStudent("PGDASH0002", "Dashboard Absent")
      const leaveId = await addStudent("PGDASH0003", "Dashboard Leave")
      const inactiveId = await addStudent(
        "PGDASH0004",
        "Dashboard Inactive",
        false,
      )
      await pool.query(
        `INSERT INTO attendance(student_id,attendance_date,entry_time)
         VALUES($1,'2020-02-03','2020-02-03 09:00:00+05:30')`,
        [presentId],
      )
      await pool.query(
        `INSERT INTO approved_student_leaves(student_id,leave_date)
         VALUES($1,'2020-02-03')`,
        [leaveId],
      )
      await pool.query(
        `INSERT INTO calendar_events(
           title,event_type,start_date,end_date,full_day,start_time,end_time,
           affects_attendance,leave_scope
         ) VALUES(
           'Partial class closure','csc_closed','2020-02-03','2020-02-03',
           FALSE,'10:00','12:00',FALSE,'class_closed'
         )`,
      )

      const unauthorized = await api(
        "/api/admin/dashboard-attendance?date=2020-02-03",
      )
      assert.equal(unauthorized.response.status, 401)

      const daily = await api(
        "/api/admin/dashboard-attendance?date=2020-02-03",
        { authenticated: true },
      )
      assert.equal(daily.response.status, 200)
      assert.equal(daily.payload.totalActiveStudents, 3)
      assert.equal(daily.payload.isEligibleWorkingDay, true)
      assert.equal(daily.payload.isFullDayClassClosure, false)
      assert.deepEqual(
        daily.payload.presentStudents.map((student) => ({
          registerNumber: student.registerNumber,
          status: student.status,
          exitTime: student.exitTime,
        })),
        [{ registerNumber: "PGDASH0001", status: "PRESENT", exitTime: null }],
      )
      assert.deepEqual(
        daily.payload.absentStudents.map((student) => student.registerNumber),
        ["PGDASH0002"],
      )

      await pool.query(
        `INSERT INTO calendar_events(
           title,event_type,start_date,end_date,full_day,affects_attendance,
           leave_scope
         ) VALUES(
           'Full-day class closure','csc_closed','2020-02-04','2020-02-04',
           TRUE,TRUE,'class_closed'
         )`,
      )
      const closure = await api(
        "/api/admin/dashboard-attendance?date=2020-02-04",
        { authenticated: true },
      )
      assert.equal(closure.payload.isFullDayClassClosure, true)
      assert.deepEqual(closure.payload.absentStudents, [])
      await pool.query(
        "DELETE FROM calendar_events WHERE title IN ('Partial class closure','Full-day class closure')",
      )
      await pool.query(
        "DELETE FROM attendance WHERE student_id=ANY($1::bigint[])",
        [[presentId, absentId, leaveId, inactiveId]],
      )
      await pool.query(
        "DELETE FROM approved_student_leaves WHERE student_id=ANY($1::bigint[])",
        [[presentId, absentId, leaveId, inactiveId]],
      )
      await pool.query(
        "DELETE FROM students WHERE id=ANY($1::bigint[])",
        [[presentId, absentId, leaveId, inactiveId]],
      )
    })

    test("valid first login creates one server-timestamped attendance row; invalid, inactive, and malformed requests fail", async () => {
      const student = await pool.query(
        "INSERT INTO students(register_number,name,active) VALUES($1,$2,TRUE) RETURNING id",

        [registerNumber, "Test Student"],
      )

      studentId = student.rows[0].id

      const invalid = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber: "UNKNOWN" },
      })

      assert.equal(invalid.response.status, 404)

      const malformed = await api("/api/attendance", {
        method: "POST",
        body: {},
      })

      assert.equal(malformed.response.status, 400)

      assert.equal(
        (await pool.query("SELECT COUNT(*)::int AS count FROM attendance"))
          .rows[0].count,
        0,
      )

      const date = businessDate()
      const staffLeave = await pool.query(
        `INSERT INTO calendar_events(
           title,event_type,start_date,end_date,full_day,affects_attendance,leave_scope
         ) VALUES('Staff leave','emergency_leave',$1,$1,TRUE,FALSE,'staff')
         RETURNING id`,
        [date],
      )
      const classClosure = await pool.query(
        `INSERT INTO calendar_events(
           title,event_type,start_date,end_date,full_day,affects_attendance,leave_scope
         ) VALUES('Class closed','csc_closed',$1,$1,TRUE,TRUE,'class_closed')
         RETURNING id`,
        [date],
      )
      const blocked = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })
      assert.equal(blocked.response.status, 403)
      assert.equal(blocked.payload.code, "CLASS_CLOSED_LEAVE")
      assert.match(blocked.payload.error, /contact Admin\/Staff/i)
      assert.equal(
        (await pool.query("SELECT COUNT(*)::int AS count FROM attendance"))
          .rows[0].count,
        0,
      )
      await pool.query("DELETE FROM calendar_events WHERE id=$1", [
        classClosure.rows[0].id,
      ])

      const first = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })

      assert.equal(first.response.status, 201)

      assert.equal(first.payload.attendance.exitTime, null)

      assert.ok(first.payload.attendance.markedAt)

      attendanceId = first.payload.attendance.id

      const saved = await pool.query(
        "SELECT attendance_date FROM attendance WHERE id=$1",
        [attendanceId],
      )
      const adminRecords = await api(
        `/api/admin/attendance?date=${saved.rows[0].attendance_date}`,
        { authenticated: true },
      )

      assert.equal(adminRecords.response.status, 200)
      assert.equal(adminRecords.payload.attendance.length, 1)
      assert.equal(adminRecords.payload.attendance[0].id, attendanceId)
      assert.equal(
        adminRecords.payload.attendance[0].register_number,
        registerNumber,
      )
      assert.equal(adminRecords.payload.attendance[0].name, "Test Student")
      assert.equal(adminRecords.payload.attendance[0].status, "present")
      assert.equal(adminRecords.payload.attendance[0].exit_time, null)
      await pool.query("DELETE FROM calendar_events WHERE id=$1", [
        staffLeave.rows[0].id,
      ])
      assert.ok(
        Number.isFinite(
          new Date(adminRecords.payload.attendance[0].entry_time).getTime(),
        ),
      )

      await pool.query("UPDATE students SET active=FALSE WHERE id=$1", [
        studentId,
      ])

      const inactive = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })

      assert.equal(inactive.response.status, 403)
    })

    test("repeated check-ins request approval without duplicating attendance or altering legacy exit requests", async () => {
      registerNumber = "PGTEST1002"

      const student = await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2) RETURNING id",
        [registerNumber, "Test Student"],
      )

      const first = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })

      assert.equal(first.response.status, 201)
      const pendingRequestId = await createLegacyExitRequest(
        first.payload.attendance.id,
        student.rows[0].id,
      )
      const duplicateAttemptId = randomUUID()

      const results = await Promise.all([
        api("/api/attendance", {
          method: "POST",
          body: { registerNumber, attemptId: duplicateAttemptId },
        }),

        api("/api/attendance", {
          method: "POST",
          body: { registerNumber, attemptId: duplicateAttemptId },
        }),
      ])

      assert.deepEqual(
        results.map((result) => result.response.status),
        [202, 202],
      )

      assert.equal(
        results[0].payload.secondCheckInRequest.id,
        results[1].payload.secondCheckInRequest.id,
      )
      assert.equal(results[0].payload.attendance.status, "second_check_in_pending")

      const counts = await pool.query(
        `SELECT (SELECT COUNT(*) FROM attendance WHERE student_id=$1)::int AS attendance,
                (SELECT COUNT(*) FROM login_requests WHERE student_id=$1 AND status='pending')::int AS exit_pending,
                (SELECT COUNT(*) FROM second_checkin_requests WHERE student_id=$1 AND status='pending')::int AS second_pending`,
        [student.rows[0].id],
      )

      assert.deepEqual(counts.rows[0], {
        attendance: 1,
        exit_pending: 1,
        second_pending: 1,
      })
      const pendingRequest = await pool.query(
        "SELECT status FROM login_requests WHERE id=$1",
        [pendingRequestId],
      )
      assert.equal(pendingRequest.rows[0].status, "pending")
    })

    test("concurrent first check-ins preserve one daily attendance row without approving an active check-in", async () => {
      registerNumber = "PGCONCURRENT1001"
      const student = await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2) RETURNING id",
        [registerNumber, "Concurrent Login Student"],
      )
      const [firstAttemptId, secondAttemptId] = [randomUUID(), randomUUID()]

      const results = await Promise.all([
        api("/api/attendance", {
          method: "POST",
          body: { registerNumber, attemptId: firstAttemptId },
        }),
        api("/api/attendance", {
          method: "POST",
          body: { registerNumber, attemptId: secondAttemptId },
        }),
      ])

      assert.deepEqual(
        results.map(({ response }) => response.status).sort(),
        [200, 201],
      )
      const counts = await pool.query(
        `SELECT
           (SELECT COUNT(*)::int FROM attendance
            WHERE student_id=$1 AND attendance_date=$2) AS attendance_count,
           (SELECT COUNT(*)::int FROM student_login_attempts
            WHERE student_id=$1 AND attendance_date=$2) AS attempt_count,
           (SELECT COUNT(*)::int FROM second_checkin_requests
            WHERE student_id=$1 AND attendance_date=$2) AS request_count`,
        [student.rows[0].id, businessDate()],
      )
      assert.deepEqual(counts.rows[0], {
        attendance_count: 1,
        attempt_count: 2,
        request_count: 0,
      })
    })

    test("legacy session without a request link fails safely and recovers only with a fresh approval", async () => {
      registerNumber = "PGLEGACY1001"
      const student = await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2) RETURNING id",
        [registerNumber, "Legacy Approval Student"],
      )
      const first = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })
      assert.equal(first.response.status, 201)
      const checkout = await api("/api/attendance/check-out", {
        method: "POST",
        studentAuthenticated: true,
      })
      assert.equal(checkout.response.status, 200)

      const legacyAttempt = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: randomUUID() },
      })
      assert.equal(legacyAttempt.response.status, 202)
      const legacyRequestId = legacyAttempt.payload.secondCheckInRequest.id
      const legacyApproval = await api(
        `/api/admin/second-check-in-requests/${legacyRequestId}/approve`,
        { method: "POST", authenticated: true },
      )
      assert.equal(legacyApproval.response.status, 200)

      const sessionToken = studentCookie.slice("csc_student_session=".length)
      const sessionTokenHash = createHash("sha256")
        .update(sessionToken)
        .digest("hex")
      await pool.query(
        `UPDATE student_sessions SET second_checkin_request_id=NULL
         WHERE token_hash=$1`,
        [sessionTokenHash],
      )

      const restoredSession = await api("/api/attendance/session", {
        studentAuthenticated: true,
      })
      assert.equal(restoredSession.response.status, 409)
      assert.equal(
        restoredSession.payload.code,
        "LEGACY_APPROVAL_SESSION_UNLINKED",
      )
      const unsafeCompletion = await api(
        "/api/attendance/second-check-in/complete",
        { method: "POST", studentAuthenticated: true },
      )
      assert.equal(unsafeCompletion.response.status, 409)
      assert.equal(
        unsafeCompletion.payload.code,
        "LEGACY_APPROVAL_SESSION_UNLINKED",
      )
      assert.equal(
        (
          await pool.query(
            "SELECT status FROM second_checkin_requests WHERE id=$1",
            [legacyRequestId],
          )
        ).rows[0].status,
        "approved",
      )
      assert.equal(
        (
          await pool.query(
            "SELECT COUNT(*)::int AS count FROM attendance_second_checkins WHERE student_id=$1",
            [student.rows[0].id],
          )
        ).rows[0].count,
        0,
      )

      const freshAttempt = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: randomUUID() },
      })
      assert.equal(freshAttempt.response.status, 202)
      const freshRequestId = freshAttempt.payload.secondCheckInRequest.id
      assert.notEqual(freshRequestId, legacyRequestId)
      const freshApproval = await api(
        `/api/admin/second-check-in-requests/${freshRequestId}/approve`,
        { method: "POST", authenticated: true },
      )
      assert.equal(freshApproval.response.status, 200)
      const completion = await api(
        "/api/attendance/second-check-in/complete",
        { method: "POST", studentAuthenticated: true },
      )
      assert.equal(completion.response.status, 201)
      const recorded = await pool.query(
        `SELECT id,request_id FROM attendance_second_checkins
         WHERE student_id=$1`,
        [student.rows[0].id],
      )
      assert.equal(recorded.rowCount, 1)
      assert.equal(Number(recorded.rows[0].request_id), freshRequestId)
      assert.equal(
        (
          await pool.query(
            "SELECT COUNT(*)::int AS count FROM attendance WHERE student_id=$1 AND attendance_date=$2",
            [student.rows[0].id, businessDate()],
          )
        ).rows[0].count,
        1,
      )
    })

    test("checkout then second-login request, rejection, approval, duplicate prevention, and next-day attendance", async () => {
      registerNumber = "PGSECOND1001"
      const student = await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2) RETURNING id",
        [registerNumber, "Second Check-In Student"],
      )
      const studentId = student.rows[0].id

      const firstAttemptId = randomUUID()
      const first = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: firstAttemptId },
      })
      assert.equal(first.response.status, 201)
      const retriedFirst = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: firstAttemptId },
      })
      assert.equal(retriedFirst.response.status, 200)
      assert.equal(
        retriedFirst.payload.attendance.id,
        first.payload.attendance.id,
      )
      assert.equal(
        (
          await pool.query(
            "SELECT COUNT(*)::int AS count FROM second_checkin_requests WHERE student_id=$1",
            [student.rows[0].id],
          )
        ).rows[0].count,
        0,
      )
      const checkoutAttemptId = randomUUID()
      const activeAttempt = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: checkoutAttemptId },
      })
      assert.equal(activeAttempt.response.status, 200)
      assert.equal(activeAttempt.payload.attendance.status, "checked_out")
      assert.ok(activeAttempt.payload.attendance.exitTime)
      const replayedCheckout = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: checkoutAttemptId },
      })
      assert.equal(replayedCheckout.response.status, 200)
      assert.equal(replayedCheckout.payload.attendance.status, "checked_out")
      assert.equal(
        replayedCheckout.payload.attendance.exitTime,
        activeAttempt.payload.attendance.exitTime,
      )
      assert.equal(
        (
          await pool.query(
            "SELECT COUNT(*)::int AS count FROM second_checkin_requests WHERE student_id=$1",
            [studentId],
          )
        ).rows[0].count,
        0,
      )
      const originalEntryTime = first.payload.attendance.markedAt
      const originalAttendanceId = first.payload.attendance.id
      const originalExitTime = activeAttempt.payload.attendance.exitTime
      const firstAttendanceAfterCheckOut = await pool.query(
        "SELECT exit_time,status FROM attendance WHERE id=$1",
        [originalAttendanceId],
      )
      assert.equal(
        firstAttendanceAfterCheckOut.rows[0].exit_time.toISOString(),
        new Date(originalExitTime).toISOString(),
      )
      assert.equal(firstAttendanceAfterCheckOut.rows[0].status, "completed")

      studentCookie = undefined
      const unauthenticatedCompletion = await api(
        "/api/attendance/second-check-in/complete",
        { method: "POST", studentAuthenticated: true },
      )
      assert.equal(unauthenticatedCompletion.response.status, 401)
      const secondAttemptId = randomUUID()
      const secondAttempt = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: secondAttemptId },
      })
      assert.equal(secondAttempt.response.status, 202)
      assert.equal(
        secondAttempt.payload.attendance.status,
        "second_check_in_pending",
      )
      const rejectedRequestId =
        secondAttempt.payload.secondCheckInRequest.id
      const repeatedSecondAttempt = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: secondAttemptId },
      })
      assert.equal(repeatedSecondAttempt.response.status, 202)
      assert.equal(
        repeatedSecondAttempt.payload.secondCheckInRequest.id,
        rejectedRequestId,
      )
      const pendingSession = await api("/api/attendance/session", {
        studentAuthenticated: true,
      })
      assert.equal(
        pendingSession.payload.secondCheckInRequest.id,
        rejectedRequestId,
      )
      assert.equal(
        pendingSession.payload.secondCheckInRequest.status,
        "pending",
      )
      assert.equal(pendingSession.payload.attendance.status, "completed")
      const polledPendingSession = await api("/api/attendance/session", {
        studentAuthenticated: true,
      })
      assert.equal(
        polledPendingSession.payload.secondCheckInRequest.id,
        rejectedRequestId,
      )

      const pendingAttempts = await Promise.all([
        api("/api/attendance", {
          method: "POST",
          body: { registerNumber, attemptId: secondAttemptId },
        }),
        api("/api/attendance", {
          method: "POST",
          body: { registerNumber, attemptId: secondAttemptId },
        }),
      ])
      assert.deepEqual(
        pendingAttempts.map(({ response }) => response.status),
        [202, 202],
      )
      assert.deepEqual(
        pendingAttempts.map(
          ({ payload }) => payload.secondCheckInRequest.id,
        ),
        [rejectedRequestId, rejectedRequestId],
      )
      assert.equal(
        (
          await pool.query(
            `SELECT COUNT(*)::int AS count
             FROM second_checkin_requests
             WHERE student_id=$1 AND status='pending'`,
            [studentId],
          )
        ).rows[0].count,
        1,
      )
      const prematureCompletion = await api(
        "/api/attendance/second-check-in/complete",
        { method: "POST", studentAuthenticated: true },
      )
      assert.equal(prematureCompletion.response.status, 409)
      assert.equal(prematureCompletion.payload.code, "SECOND_CHECK_IN_PENDING")

      const unauthenticatedList = await api(
        "/api/admin/second-check-in-requests",
      )
      assert.equal(unauthenticatedList.response.status, 401)
      const unauthenticatedApproval = await api(
        `/api/admin/second-check-in-requests/${rejectedRequestId}/approve`,
        { method: "POST" },
      )
      assert.equal(unauthenticatedApproval.response.status, 401)

      const firstPendingList = await api(
        "/api/admin/second-check-in-requests",
        { authenticated: true },
      )
      const listedRequest = firstPendingList.payload.requests.find(
        ({ id }) => id === rejectedRequestId,
      )
      assert.equal(listedRequest.name, "Second Check-In Student")
      assert.equal(listedRequest.register_number, registerNumber)
      assert.ok(listedRequest.requested_at)
      assert.equal(listedRequest.status, "pending")

      const reject = await api(
        `/api/admin/second-check-in-requests/${rejectedRequestId}/reject`,
        { method: "POST", authenticated: true },
      )
      assert.equal(reject.response.status, 200)
      const unchanged = await pool.query(
        `SELECT entry_time,exit_time,status FROM attendance
         WHERE student_id=$1 AND id=$2`,
        [studentId, originalAttendanceId],
      )
      assert.equal(
        unchanged.rows[0].entry_time.toISOString(),
        new Date(originalEntryTime).toISOString(),
      )
      assert.equal(
        unchanged.rows[0].exit_time.toISOString(),
        new Date(originalExitTime).toISOString(),
      )
      assert.equal(unchanged.rows[0].status, "completed")
      const rejectedSession = await api("/api/attendance/session", {
        studentAuthenticated: true,
      })
      assert.equal(
        rejectedSession.payload.secondCheckInRequest.id,
        rejectedRequestId,
      )
      assert.equal(
        rejectedSession.payload.secondCheckInRequest.status,
        "rejected",
      )
      const replayRejectedAttempt = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: secondAttemptId },
      })
      assert.equal(replayRejectedAttempt.response.status, 403)
      assert.equal(replayRejectedAttempt.payload.code, "SECOND_CHECK_IN_REJECTED")
      assert.equal(
        (
          await pool.query(
            "SELECT COUNT(*)::int AS count FROM attendance_second_checkins WHERE student_id=$1",
            [studentId],
          )
        ).rows[0].count,
        0,
      )

      const retryAfterReject = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })
      assert.equal(retryAfterReject.response.status, 202)
      assert.notEqual(
        retryAfterReject.payload.secondCheckInRequest.id,
        rejectedRequestId,
      )
      const retryReject = await api(
        `/api/admin/second-check-in-requests/${retryAfterReject.payload.secondCheckInRequest.id}/reject`,
        { method: "POST", authenticated: true },
      )
      assert.equal(retryReject.response.status, 200)

      registerNumber = "PGSECOND1002"
      const approvedStudent = await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2) RETURNING id",
        [registerNumber, "Approved Second Check-In Student"],
      )
      const approvedStudentId = approvedStudent.rows[0].id
      const approvedFirst = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })
      assert.equal(approvedFirst.response.status, 201)
      const approvedOriginalAttendanceId = approvedFirst.payload.attendance.id
      const approvedOriginalEntryTime = approvedFirst.payload.attendance.markedAt
      const approvedFirstCheckOut = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: randomUUID() },
      })
      assert.equal(approvedFirstCheckOut.response.status, 200)
      assert.equal(
        approvedFirstCheckOut.payload.attendance.status,
        "checked_out",
      )
      const approvedOriginalExitTime =
        approvedFirstCheckOut.payload.attendance.exitTime
      const approvedSecondAttempt = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })
      assert.equal(approvedSecondAttempt.response.status, 202)
      const approvedRequestId =
        approvedSecondAttempt.payload.secondCheckInRequest.id

      const approve = await api(
        `/api/admin/second-check-in-requests/${approvedRequestId}/approve`,
        { method: "POST", authenticated: true },
      )
      assert.equal(approve.response.status, 200)
      const duplicateApprove = await api(
        `/api/admin/second-check-in-requests/${approvedRequestId}/approve`,
        { method: "POST", authenticated: true },
      )
      assert.equal(duplicateApprove.response.status, 404)
      const approvedSession = await api("/api/attendance/session", {
        studentAuthenticated: true,
      })
      assert.equal(
        approvedSession.payload.secondCheckInRequest.id,
        approvedRequestId,
      )
      assert.equal(
        approvedSession.payload.secondCheckInRequest.status,
        "completed",
      )
      assert.equal(approvedSession.payload.attendance.status, "present")

      const secondRecord = await pool.query(
        `SELECT id,entry_time,exit_time,request_id
         FROM attendance_second_checkins
         WHERE student_id=$1 AND attendance_date=$2`,
        [approvedStudentId, businessDate()],
      )
      assert.equal(secondRecord.rowCount, 1)
      assert.equal(
        Number(secondRecord.rows[0].request_id),
        approvedRequestId,
      )
      assert.equal(
        Number(approvedSession.payload.attendance.id),
        Number(secondRecord.rows[0].id),
      )
      assert.ok(secondRecord.rows[0].entry_time)
      assert.equal(secondRecord.rows[0].exit_time, null)
      assert.equal(
        (
          await pool.query(
            "SELECT entry_time FROM attendance WHERE id=$1",
            [approvedOriginalAttendanceId],
          )
        ).rows[0].entry_time.toISOString(),
        new Date(approvedOriginalEntryTime).toISOString(),
      )
      assert.equal(
        (
          await pool.query(
            "SELECT status FROM second_checkin_requests WHERE id=$1",
            [approvedRequestId],
          )
        ).rows[0].status,
        "completed",
      )

      const secondSession = await api("/api/attendance/session", {
        studentAuthenticated: true,
      })
      assert.equal(
        secondSession.payload.attendance.id,
        approvedSession.payload.attendance.id,
      )
      assert.equal(secondSession.payload.attendance.status, "present")
      assert.equal(secondSession.payload.secondCheckInRequest.status, "completed")

      const secondCheckOut = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: randomUUID() },
      })
      assert.equal(secondCheckOut.response.status, 200)
      assert.equal(secondCheckOut.payload.attendance.status, "checked_out")
      assert.ok(secondCheckOut.payload.attendance.exitTime)
      const afterSecondCheckOut = await pool.query(
        `SELECT a.exit_time AS original_exit,s.exit_time AS second_exit
         FROM attendance a
         JOIN attendance_second_checkins s ON s.original_attendance_id=a.id
         WHERE a.id=$1`,
        [approvedOriginalAttendanceId],
      )
      assert.equal(
        afterSecondCheckOut.rows[0].original_exit.toISOString(),
        new Date(approvedOriginalExitTime).toISOString(),
      )
      assert.ok(afterSecondCheckOut.rows[0].second_exit)

      const thirdAttemptId = randomUUID()
      const thirdAttempt = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: thirdAttemptId },
      })
      assert.equal(thirdAttempt.response.status, 202)
      const thirdRequestId = thirdAttempt.payload.secondCheckInRequest.id
      assert.notEqual(thirdRequestId, approvedRequestId)
      const thirdApprove = await api(
        `/api/admin/second-check-in-requests/${thirdRequestId}/approve`,
        { method: "POST", authenticated: true },
      )
      assert.equal(thirdApprove.response.status, 200)
      const thirdApprovedSession = await api("/api/attendance/session", {
        studentAuthenticated: true,
      })
      assert.equal(
        thirdApprovedSession.payload.secondCheckInRequest.id,
        thirdRequestId,
      )
      assert.equal(
        thirdApprovedSession.payload.secondCheckInRequest.status,
        "completed",
      )
      assert.equal(thirdApprovedSession.payload.attendance.status, "present")
      assert.equal(
        (
          await pool.query(
            "SELECT COUNT(*)::int AS count FROM attendance_second_checkins WHERE student_id=$1",
            [approvedStudentId],
          )
        ).rows[0].count,
        2,
      )
      const thirdRecord = await pool.query(
        `SELECT id,request_id,entry_time,exit_time
         FROM attendance_second_checkins
         WHERE request_id=$1`,
        [thirdRequestId],
      )
      assert.equal(thirdRecord.rowCount, 1)
      assert.equal(
        Number(thirdRecord.rows[0].id),
        Number(thirdApprovedSession.payload.attendance.id),
      )
      assert.ok(thirdRecord.rows[0].entry_time)
      assert.equal(thirdRecord.rows[0].exit_time, null)
      assert.notEqual(
        Number(thirdRecord.rows[0].id),
        Number(secondRecord.rows[0].id),
      )
      assert.equal(Number(thirdRecord.rows[0].request_id), thirdRequestId)
      const replayThirdAttempt = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: thirdAttemptId },
      })
      assert.equal(replayThirdAttempt.response.status, 200)
      assert.equal(
        replayThirdAttempt.payload.secondCheckInRequest.id,
        thirdRequestId,
      )
      assert.equal(
        replayThirdAttempt.payload.attendance.status,
        "already_checked_in",
      )
      assert.equal(
        replayThirdAttempt.payload.secondCheckInRequest.status,
        "completed",
      )
      assert.equal(
        (
          await pool.query(
            "SELECT status FROM second_checkin_requests WHERE id=$1",
            [thirdRequestId],
          )
        ).rows[0].status,
        "completed",
      )
      const reusedThirdApproval = await api(
        "/api/attendance/second-check-in/complete",
        { method: "POST", studentAuthenticated: true },
      )
      assert.equal(reusedThirdApproval.response.status, 409)
      assert.equal(
        reusedThirdApproval.payload.code,
        "SECOND_CHECK_IN_ALREADY_USED",
      )

      const thirdCheckOut = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: randomUUID() },
      })
      assert.equal(thirdCheckOut.response.status, 200)
      assert.equal(thirdCheckOut.payload.attendance.status, "checked_out")
      assert.ok(thirdCheckOut.payload.attendance.exitTime)

      const fourthAttemptId = randomUUID()
      const fourthAttempt = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: fourthAttemptId },
      })
      assert.equal(fourthAttempt.response.status, 202)
      const fourthRequestId = fourthAttempt.payload.secondCheckInRequest.id
      assert.notEqual(fourthRequestId, thirdRequestId)
      assert.notEqual(fourthRequestId, approvedRequestId)
      const fourthApprove = await api(
        `/api/admin/second-check-in-requests/${fourthRequestId}/approve`,
        { method: "POST", authenticated: true },
      )
      assert.equal(fourthApprove.response.status, 200)
      const fourthSession = await api("/api/attendance/session", {
        studentAuthenticated: true,
      })
      assert.equal(fourthSession.payload.attendance.status, "present")
      assert.equal(
        fourthSession.payload.secondCheckInRequest.status,
        "completed",
      )
      const allSameDayCheckins = await pool.query(
        `SELECT request_id FROM attendance_second_checkins
         WHERE student_id=$1 AND attendance_date=$2 ORDER BY id`,
        [approvedStudentId, businessDate()],
      )
      assert.equal(allSameDayCheckins.rowCount, 3)
      assert.deepEqual(
        allSameDayCheckins.rows.map((row) => Number(row.request_id)),
        [approvedRequestId, thirdRequestId, fourthRequestId],
      )
      assert.equal(
        (
          await pool.query(
            "SELECT COUNT(*)::int AS count FROM attendance WHERE student_id=$1 AND attendance_date=$2",
            [approvedStudentId, businessDate()],
          )
        ).rows[0].count,
        1,
      )
      const fourthCheckOut = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber, attemptId: randomUUID() },
      })
      assert.equal(fourthCheckOut.response.status, 200)
      assert.equal(fourthCheckOut.payload.attendance.status, "checked_out")

      const previousDate = businessDate(new Date(Date.now() - 24 * 60 * 60 * 1000))
      await pool.query(
        "UPDATE attendance SET attendance_date=$1::date WHERE id=$2",
        [previousDate, approvedOriginalAttendanceId],
      )
      await pool.query(
        `UPDATE attendance_second_checkins SET attendance_date=$1::date
         WHERE student_id=$2`,
        [previousDate, approvedStudentId],
      )
      await pool.query(
        `UPDATE second_checkin_requests SET attendance_date=$1::date
         WHERE student_id=$2`,
        [previousDate, approvedStudentId],
      )
      const nextDayFirstCheckIn = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })
      assert.equal(nextDayFirstCheckIn.response.status, 201)
      assert.equal(
        nextDayFirstCheckIn.payload.attendance.status,
        "entry_recorded",
      )
      assert.equal(
        (
          await pool.query(
            `SELECT COUNT(*)::int AS count FROM attendance
             WHERE student_id=$1`,
            [approvedStudentId],
          )
        ).rows[0].count,
        2,
      )
    })

    test("student checkout uses its bound session, stores database time once, and appears in Admin attendance", async () => {
      registerNumber = "PGTEST1010"

      const student = await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2) RETURNING id",
        [registerNumber, "Checkout Test"],
      )

      const first = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })
      assert.equal(first.response.status, 201)
      assert.match(first.response.headers.get("set-cookie"), /HttpOnly/)
      attendanceId = first.payload.attendance.id

      const restored = await api("/api/attendance/session", {
        studentAuthenticated: true,
      })
      assert.equal(restored.response.status, 200)
      assert.equal(restored.payload.attendance.id, attendanceId)
      assert.equal(
        new Date(restored.payload.attendance.entryTime).getTime(),
        new Date(first.payload.attendance.markedAt).getTime(),
      )
      assert.equal(restored.payload.attendance.status, "present")

      const unauthorized = await api("/api/attendance/check-out", {
        method: "POST",
      })
      assert.equal(unauthorized.response.status, 401)

      const checkedOut = await api("/api/attendance/check-out", {
        method: "POST",
        studentAuthenticated: true,
      })
      assert.equal(checkedOut.response.status, 200)
      assert.equal(checkedOut.payload.attendance.id, attendanceId)
      assert.equal(checkedOut.payload.attendance.status, "completed")

      const saved = await pool.query(
        "SELECT id,entry_time,exit_time,status FROM attendance WHERE student_id=$1",
        [student.rows[0].id],
      )
      assert.equal(saved.rowCount, 1)
      assert.equal(Number(saved.rows[0].id), attendanceId)
      assert.equal(saved.rows[0].status, "completed")
      assert.ok(saved.rows[0].exit_time >= saved.rows[0].entry_time)
      assert.equal(
        new Date(checkedOut.payload.attendance.exitTime).getTime(),
        saved.rows[0].exit_time.getTime(),
      )

      const repeatedCheckout = await api("/api/attendance/check-out", {
        method: "POST",
        studentAuthenticated: true,
      })
      assert.equal(repeatedCheckout.response.status, 409)
      const unchanged = await pool.query(
        "SELECT exit_time FROM attendance WHERE id=$1",
        [attendanceId],
      )
      assert.equal(
        unchanged.rows[0].exit_time.getTime(),
        saved.rows[0].exit_time.getTime(),
      )

      const attendanceDate = await pool.query(
        "SELECT attendance_date FROM attendance WHERE id=$1",
        [attendanceId],
      )
      const adminRecords = await api(
        `/api/admin/attendance?date=${attendanceDate.rows[0].attendance_date}`,
        { authenticated: true },
      )
      const adminRow = adminRecords.payload.attendance.find(
        (row) => row.id === attendanceId,
      )
      assert.equal(adminRecords.response.status, 200)
      assert.ok(adminRow)
      assert.equal(adminRow.status, "completed")
      assert.equal(
        new Date(adminRow.exit_time).getTime(),
        saved.rows[0].exit_time.getTime(),
      )
    })

    test("concurrent student check-outs cannot overwrite the first exit time", async () => {
      registerNumber = "PGTEST1011"
      await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2)",
        [registerNumber, "Concurrent Checkout Test"],
      )
      const first = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })
      const results = await Promise.all([
        api("/api/attendance/check-out", {
          method: "POST",
          studentAuthenticated: true,
        }),
        api("/api/attendance/check-out", {
          method: "POST",
          studentAuthenticated: true,
        }),
      ])
      assert.deepEqual(
        results.map((result) => result.response.status).sort(),
        [200, 409],
      )
      const row = await pool.query(
        "SELECT exit_time,status FROM attendance WHERE id=$1",
        [first.payload.attendance.id],
      )
      assert.equal(row.rows[0].status, "completed")
      const successfulResponse = results.find(
        (result) => result.response.status === 200,
      )
      assert.equal(
        new Date(successfulResponse.payload.attendance.exitTime).getTime(),
        row.rows[0].exit_time.getTime(),
      )
    })

    test("admin rejection preserves the active attendance entry for legacy requests", async () => {
      registerNumber = "PGTEST1003"

      const student = await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2) RETURNING id",
        [registerNumber, "Test Student"],
      )

      const first = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })
      const pendingRequestId = await createLegacyExitRequest(
        first.payload.attendance.id,
        student.rows[0].id,
      )

      const result = await api(
        `/api/admin/exit-requests/${pendingRequestId}/reject`,
        {
          method: "POST",

          authenticated: true,
        },
      )

      assert.equal(result.response.status, 200)

      const row = await pool.query(
        "SELECT exit_time,status FROM attendance WHERE student_id=$1",
        [student.rows[0].id],
      )

      assert.equal(row.rows[0].exit_time, null)

      assert.equal(row.rows[0].status, "present")

      const processedRequest = await pool.query(
        "SELECT status,processed_by,processed_at FROM login_requests WHERE id=$1",
        [pendingRequestId],
      )
      assert.equal(processedRequest.rows[0].status, "rejected")
      assert.ok(processedRequest.rows[0].processed_by)
      assert.ok(processedRequest.rows[0].processed_at)

      const requestList = await api("/api/admin/exit-requests", {
        authenticated: true,
      })
      const listedRequest = requestList.payload.requests.find(
        (item) => item.id === pendingRequestId,
      )
      assert.equal(listedRequest.status, "rejected")
      assert.ok(listedRequest.processed_at)
    })

    test("admin approval of a legacy request records an exit and subsequent check-in reuses the completed row", async () => {
      registerNumber = "PGTEST1004"

      await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2)",
        [registerNumber, "Test Student"],
      )

      const student = await pool.query(
        "SELECT id FROM students WHERE register_number=$1",
        [registerNumber],
      )

      const first = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })
      const pendingRequestId = await createLegacyExitRequest(
        first.payload.attendance.id,
        student.rows[0].id,
      )

      const result = await api(
        `/api/admin/exit-requests/${pendingRequestId}/approve`,
        {
          method: "POST",

          authenticated: true,
        },
      )

      assert.equal(result.response.status, 200)

      const row = await pool.query(
        "SELECT id,attendance_date,entry_time,exit_time,status FROM attendance WHERE student_id=$1",
        [student.rows[0].id],
      )

      assert.ok(row.rows[0].exit_time >= row.rows[0].entry_time)

      assert.equal(row.rows[0].status, "completed")

      const processedRequest = await pool.query(
        "SELECT status,processed_by,processed_at FROM login_requests WHERE id=$1",
        [pendingRequestId],
      )
      assert.equal(processedRequest.rows[0].status, "approved")
      assert.ok(processedRequest.rows[0].processed_by)
      assert.ok(processedRequest.rows[0].processed_at)

      const requestList = await api("/api/admin/exit-requests", {
        authenticated: true,
      })
      const listedRequest = requestList.payload.requests.find(
        (item) => item.id === pendingRequestId,
      )
      assert.equal(listedRequest.status, "approved")
      assert.equal(listedRequest.attendance_id, Number(row.rows[0].id))
      assert.ok(listedRequest.exit_time)

      const adminRecords = await api(
        `/api/admin/attendance?date=${row.rows[0].attendance_date}&search=${registerNumber}`,
        { authenticated: true },
      )
      assert.equal(adminRecords.response.status, 200)
      assert.equal(adminRecords.payload.attendance.length, 1)
      assert.equal(
        adminRecords.payload.attendance[0].id,
        Number(row.rows[0].id),
      )
      assert.equal(adminRecords.payload.attendance[0].status, "completed")
      assert.ok(adminRecords.payload.attendance[0].exit_time)

      const repeatedApproval = await api(
        `/api/admin/exit-requests/${pendingRequestId}/approve`,
        { method: "POST", authenticated: true },
      )
      assert.equal(repeatedApproval.response.status, 404)

      const subsequentCheckIn = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })
      assert.equal(subsequentCheckIn.response.status, 200)
      assert.equal(
        subsequentCheckIn.payload.attendance.status,
        "already_completed",
      )
      assert.equal(
        new Date(subsequentCheckIn.payload.attendance.exitTime).getTime(),
        row.rows[0].exit_time.getTime(),
      )
      assert.equal(
        (
          await pool.query(
            "SELECT COUNT(*)::int AS count FROM attendance WHERE student_id=$1",
            [student.rows[0].id],
          )
        ).rows[0].count,
        1,
      )
    })

    test("manual exit closes an active session and supersedes legacy pending requests", async () => {
      registerNumber = "PGTEST1005"

      const student = await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2) RETURNING id",

        [registerNumber, "Test Student"],
      )

      studentId = student.rows[0].id

      const first = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })

      attendanceId = first.payload.attendance.id
      const pendingRequestId = await createLegacyExitRequest(
        attendanceId,
        studentId,
      )

      const result = await api(
        `/api/admin/attendance/${attendanceId}/mark-exit`,
        {
          method: "POST",

          authenticated: true,
        },
      )

      assert.equal(result.response.status, 200)

      const request = await pool.query(
        "SELECT status FROM login_requests WHERE id=$1",
        [pendingRequestId],
      )

      assert.equal(request.rows[0].status, "rejected")

      const closedAttendance = await pool.query(
        "SELECT entry_time,exit_time,status FROM attendance WHERE id=$1",
        [attendanceId],
      )
      assert.ok(
        closedAttendance.rows[0].exit_time >=
          closedAttendance.rows[0].entry_time,
      )
      assert.equal(closedAttendance.rows[0].status, "completed")

      assert.equal(
        (
          await api(`/api/admin/attendance/${attendanceId}/mark-exit`, {
            method: "POST",
            authenticated: true,
          })
        ).response.status,
        404,
      )
    })

    test("attendance rollback keeps records out when a transaction-dependent write fails", async () => {
      registerNumber = "PGTEST1006"

      await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2)",
        [registerNumber, "Test Student"],
      )

      await pool.query(`
      CREATE FUNCTION fail_outbox_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected test failure'; END $$;
      CREATE TRIGGER fail_outbox BEFORE INSERT ON attendance_sync_outbox
      FOR EACH ROW EXECUTE FUNCTION fail_outbox_insert();
    `)

      const result = await api("/api/attendance", {
        method: "POST",
        body: { registerNumber },
      })

      await pool.query(
        "DROP TRIGGER fail_outbox ON attendance_sync_outbox; DROP FUNCTION fail_outbox_insert()",
      )

      assert.equal(result.response.status, 500)

      const count = await pool.query(
        "SELECT COUNT(*)::int AS count FROM attendance",
      )

      assert.equal(count.rows[0].count, 0)
    })

    test("admin APIs and promotion management are protected while active promotions are public", async () => {
      assert.equal((await api("/api/admin/attendance")).response.status, 401)
      assert.equal((await api("/api/admin/promotions")).response.status, 401)
      assert.equal((await api("/api/admin/exit-requests")).response.status, 401)
      assert.equal(
        (await api("/api/admin/second-check-in-requests")).response.status,
        401,
      )
      assert.equal((await api("/api/admin/leaves?month=2026-10")).response.status, 401)
      assert.equal(
        (
          await api(
            "/api/admin/reports/daily-attendance.xlsx?date=2026-10-15",
          )
        ).response.status,
        401,
      )
      assert.equal(
        (
          await api(
            "/api/admin/reports/month-end-attendance.xlsx?month=2026-10",
          )
        ).response.status,
        401,
      )
      assert.equal(
        (
          await api("/api/admin/leaves", {
            method: "POST",
            body: {
              date: "2026-10-15",
              scope: "staff",
              leaveType: "full_day",
              reason: "",
            },
          })
        ).response.status,
        401,
      )
      assert.equal(
        (
          await fetch(`${baseUrl}/api/admin/promotions`, {
            method: "POST",
            headers: {
              "X-Requested-With": "CSCAttendance",
              "Content-Type": "multipart/form-data; boundary=unused",
            },
          })

        ).status,
        401,
      )
      assert.equal(
        (
          await fetch(`${baseUrl}/api/admin/attendance/sync-retry`, {
            method: "POST",
            headers: { Cookie: cookie },
          })
        ).status,
        403,
      )
      const publicPromotions = await api("/api/promotions")
      assert.equal(publicPromotions.response.status, 200)
      assert.deepEqual(publicPromotions.payload.promotions, [])
    })

    test("student course and timing persist; monthly summaries exclude closures and approved leave", async () => {
      const created = await api("/api/students", {
        method: "POST",
        authenticated: true,
        body: {
          registerNumber: "PGCOURSE001",
          name: "Course Test",
          phoneNumber: "",
          address: "",
          course: "Office Automation",
          classTiming: "9:00 AM - 11:00 AM",
          active: true,
        },
      })
      assert.equal(created.response.status, 201)
      const id = created.payload.student.id
      assert.equal(created.payload.student.course, "Office Automation")
      assert.equal(created.payload.student.classTiming, "9:00 AM - 11:00 AM")

      const edited = await api(`/api/students/${id}`, {
        method: "PATCH",
        authenticated: true,
        body: {
          ...created.payload.student,
          course: "Web Development",
          classTiming: "1:00 PM - 3:00 PM",
        },
      })
      assert.equal(edited.response.status, 200)
      assert.equal(edited.payload.student.course, "Web Development")
      assert.equal(edited.payload.student.classTiming, "1:00 PM - 3:00 PM")
      await pool.query(
        "UPDATE students SET created_at='2020-01-01T00:00:00Z' WHERE id=$1",
        [id],
      )
      await pool.query(
        `INSERT INTO attendance(student_id,attendance_date,entry_time)
         VALUES($1,'2020-01-06',NOW())`,
        [id],
      )

      const closure = await api("/api/admin/calendar-events", {
        method: "POST",
        authenticated: true,
        body: {
          title: "Emergency closure",
          eventType: "emergency_leave",
          description: "Test closure",
          startDate: "2020-01-08",
          endDate: "2020-01-08",
          fullDay: true,
          startTime: null,
          endTime: null,
          affectsAttendance: true,
        },
      })
      assert.equal(closure.response.status, 201)
      const partial = await api("/api/admin/calendar-events", {
        method: "POST",
        authenticated: true,
        body: {
          title: "Partial event",
          eventType: "event",
          description: "",
          startDate: "2020-01-09",
          endDate: "2020-01-09",
          fullDay: false,
          startTime: "10:00",
          endTime: "12:00",
          affectsAttendance: false,
        },
      })
      assert.equal(partial.response.status, 201)
      assert.equal(partial.payload.event.startTime, "10:00:00")

      const overlap = await api("/api/admin/calendar-events", {
        method: "POST",
        authenticated: true,
        body: {
          title: "Duplicate closure",
          eventType: "csc_closed",
          description: "",
          startDate: "2020-01-08",
          endDate: "2020-01-10",
          fullDay: true,
          startTime: null,
          endTime: null,
          affectsAttendance: true,
        },
      })
      assert.equal(overlap.response.status, 409)
      assert.equal(overlap.payload.code, "CLOSURE_OVERLAP")

      const leave = await api(`/api/admin/students/${id}/leave`, {
        method: "POST",
        authenticated: true,
        body: { leaveDate: "2020-01-07" },
      })
      assert.equal(leave.response.status, 200)
      const summary = await api(
        "/api/admin/student-attendance-summary?month=2020-01",
        { authenticated: true },
      )
      const studentSummary = summary.payload.summaries.find(
        (item) => item.studentId === id,
      )
      assert.deepEqual(
        {
          presentDays: studentSummary.presentDays,
          absentDays: studentSummary.absentDays,
        },
        { presentDays: 1, absentDays: 20 },
      )
      const history = await api(
        `/api/admin/students/${id}/attendance?month=2020-01`,
        { authenticated: true },
      )
      assert.equal(history.response.status, 200)
      assert.deepEqual(history.payload.approvedLeaves, ["2020-01-07"])
      assert.equal(history.payload.attendance.length, 1)
      assert.equal(history.payload.attendance[0].exitTime, null)

      const events = await api(
        "/api/admin/calendar-events?month=2020-01",
        { authenticated: true },
      )
      assert.equal(events.payload.events.length, 2)
      const attendance = await pool.query(
        "SELECT COUNT(*)::int AS count FROM attendance WHERE student_id=$1",
        [id],
      )
      assert.equal(attendance.rows[0].count, 1)
    })

    test("scoped leave records persist, update, and remove without rewriting attendance", async () => {
      const student = await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2) RETURNING id",
        ["PGLEAVE0001", "Leave Test Student"],
      )
      const studentId = student.rows[0].id
      await pool.query(
        "UPDATE students SET created_at='2019-01-01T00:00:00Z' WHERE id=$1",
        [studentId],
      )
      await pool.query(
        `INSERT INTO attendance(student_id,attendance_date,entry_time)
         VALUES($1,'2020-02-03',NOW())`,
        [studentId],
      )

      const staffLeave = await api("/api/admin/leaves", {
        method: "POST",
        authenticated: true,
        body: {
          date: "2020-02-04",
          scope: "staff",
          leaveType: "full_day",
          reason: "Personal work",
        },
      })
      assert.equal(staffLeave.response.status, 201)
      assert.equal(staffLeave.payload.leave.affectsAttendance, false)
      assert.equal(staffLeave.payload.leave.createdByUsername, credentials.username)
      const updatedStaffLeave = await api(
        `/api/admin/leaves/${staffLeave.payload.leave.id}`,
        {
          method: "PUT",
          authenticated: true,
          body: {
            date: "2020-02-04",
            scope: "staff",
            leaveType: "full_day",
            reason: "Updated personal work",
          },
        },
      )
      assert.equal(updatedStaffLeave.response.status, 200)
      assert.equal(
        updatedStaffLeave.payload.leave.description,
        "Updated personal work",
      )

      const duplicate = await api("/api/admin/leaves", {
        method: "POST",
        authenticated: true,
        body: {
          date: "2020-02-04",
          scope: "staff",
          leaveType: "full_day",
          reason: "",
        },
      })
      assert.equal(duplicate.response.status, 409)
      assert.equal(duplicate.payload.code, "DUPLICATE_LEAVE")

      const classClosure = await api("/api/admin/leaves", {
        method: "POST",
        authenticated: true,
        body: {
          date: "2020-02-10",
          scope: "class_closed",
          leaveType: "full_day",
          reason: "Emergency closure",
        },
      })
      assert.equal(classClosure.response.status, 201)
      assert.equal(classClosure.payload.leave.affectsAttendance, true)
      const duplicateClosure = await api("/api/admin/leaves", {
        method: "POST",
        authenticated: true,
        body: {
          date: "2020-02-10",
          scope: "class_closed",
          leaveType: "full_day",
          reason: "",
        },
      })
      assert.equal(duplicateClosure.response.status, 409)

      const invalidPartial = await api("/api/admin/leaves", {
        method: "POST",
        authenticated: true,
        body: {
          date: "2020-02-11",
          scope: "class_closed",
          leaveType: "partial_time",
          startTime: "12:00",
          endTime: "10:00",
          reason: "",
        },
      })
      assert.equal(invalidPartial.response.status, 400)

      const partial = await api("/api/admin/leaves", {
        method: "POST",
        authenticated: true,
        body: {
          date: "2020-02-03",
          scope: "class_closed",
          leaveType: "partial_time",
          startTime: "10:00",
          endTime: "12:00",
          reason: "Maintenance",
        },
      })
      assert.equal(partial.response.status, 201)
      assert.equal(partial.payload.leave.affectsAttendance, false)
      const updated = await api(`/api/admin/leaves/${partial.payload.leave.id}`, {
        method: "PUT",
        authenticated: true,
        body: {
          date: "2020-02-03",
          scope: "class_closed",
          leaveType: "partial_time",
          startTime: "11:00",
          endTime: "12:30",
          reason: "Updated maintenance",
        },
      })
      assert.equal(updated.response.status, 200)
      assert.equal(updated.payload.leave.startTime, "11:00:00")

      const listed = await api("/api/admin/leaves?month=2020-02", {
        authenticated: true,
      })
      assert.equal(listed.payload.leaves.length, 3)
      const summary = await api(
        "/api/admin/student-attendance-summary?month=2020-02",
        { authenticated: true },
      )
      const studentSummary = summary.payload.summaries.find(
        (item) => item.studentId === studentId,
      )
      assert.deepEqual(
        {
          presentDays: studentSummary.presentDays,
          absentDays: studentSummary.absentDays,
          leaveDays: studentSummary.leaveDays,
        },
        { presentDays: 1, absentDays: 18, leaveDays: 1 },
      )
      const savedAttendance = await pool.query(
        "SELECT attendance_date,status FROM attendance WHERE student_id=$1",
        [studentId],
      )
      assert.equal(savedAttendance.rows.length, 1)
      assert.equal(savedAttendance.rows[0].status, "present")

      const workbook = await fetch(
        `${baseUrl}/api/admin/reports/monthly-attendance.xlsx?month=2020-02`,
        { headers: { Cookie: cookie, "X-Requested-With": "CSCAttendance" } },
      )
      assert.equal(workbook.status, 200)
      assert.match(workbook.headers.get("content-type"), /spreadsheetml\.sheet/)
      const workbookBytes = Buffer.from(await workbook.arrayBuffer())
      assert.equal(workbookBytes.readUInt32LE(0), 0x04034b50)

      const dailyWorkbook = await fetch(
        `${baseUrl}/api/admin/reports/daily-attendance.xlsx?date=2020-02-03`,
        { headers: { Cookie: cookie, "X-Requested-With": "CSCAttendance" } },
      )
      assert.equal(dailyWorkbook.status, 200)
      assert.equal(
        dailyWorkbook.headers.get("content-disposition"),
        'attachment; filename="CSC_Daily_Attendance_2020-02-03.xlsx"',
      )
      assert.match(
        dailyWorkbook.headers.get("content-type"),
        /spreadsheetml\.sheet/,
      )
      assert.equal(
        Buffer.from(await dailyWorkbook.arrayBuffer()).readUInt32LE(0),
        0x04034b50,
      )

      const monthEndWorkbook = await fetch(
        `${baseUrl}/api/admin/reports/month-end-attendance.xlsx?month=2020-02`,
        { headers: { Cookie: cookie, "X-Requested-With": "CSCAttendance" } },
      )
      assert.equal(monthEndWorkbook.status, 200)
      assert.equal(
        monthEndWorkbook.headers.get("content-disposition"),
        'attachment; filename="CSC_Monthly_Attendance_2020-02.xlsx"',
      )
      assert.match(
        monthEndWorkbook.headers.get("content-type"),
        /spreadsheetml\.sheet/,
      )
      assert.equal(
        Buffer.from(await monthEndWorkbook.arrayBuffer()).readUInt32LE(0),
        0x04034b50,
      )

      const removal = await api(
        `/api/admin/leaves/${classClosure.payload.leave.id}`,
        { method: "DELETE", authenticated: true },
      )
      assert.equal(removal.response.status, 200)
      const remaining = await pool.query(
        "SELECT COUNT(*)::int AS count FROM calendar_events WHERE leave_scope='class_closed' AND start_date='2020-02-10'",
      )
      assert.equal(remaining.rows[0].count, 0)
      const staffRemoval = await api(
        `/api/admin/leaves/${staffLeave.payload.leave.id}`,
        { method: "DELETE", authenticated: true },
      )
      assert.equal(staffRemoval.response.status, 200)
    })

    test("Cloudinary-backed promotion upload and replacement persist metadata only and cleanup old assets", async () => {
      const previousCloud = process.env.CLOUDINARY_CLOUD_NAME
      const previousKey = process.env.CLOUDINARY_API_KEY
      const previousSecret = process.env.CLOUDINARY_API_SECRET
      const originalUploadStream = cloudinary.uploader.upload_stream
      const originalDestroy = cloudinary.uploader.destroy
      const deletedAssets = []
      let uploaded = 0
      let failNextDelete = false
      process.env.CLOUDINARY_CLOUD_NAME = "test-cloud"
      process.env.CLOUDINARY_API_KEY = "test-key"
      process.env.CLOUDINARY_API_SECRET = "test-secret"
      cloudinary.uploader.upload_stream = (options, callback) => {
        void options
        return new Writable({
          write(_chunk, _encoding, done) {
            done()
          },
          final(done) {
          uploaded += 1
            callback(null, {
              secure_url: `https://res.cloudinary.com/test/image/upload/v1/asset-${uploaded}.png`,
              public_id: `asset-${uploaded}`,
            }),
            done()
          },
        })
      }
      cloudinary.uploader.destroy = async (publicId) => {
        deletedAssets.push(publicId)
        if (failNextDelete) {
          failNextDelete = false
          throw new Error("simulated provider deletion failure")
        }
        return { result: "ok" }
      }
      const uploadForm = () => {
        const form = new FormData()
        form.set(
          "image",
          new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], {
            type: "image/png",
          }),
          "banner.png",
        )
        form.set("title", "Student login banner")
        return form
      }
      try {
        const firstResponse = await fetch(`${baseUrl}/api/admin/promotions`, {
          method: "POST",
          headers: {
            "X-Requested-With": "CSCAttendance",
            Cookie: cookie,
          },
          body: uploadForm(),
        })
        const first = await firstResponse.json()
        assert.equal(firstResponse.status, 201)
        assert.equal(first.promotion.source.includes("cloudinary.com"), true)
        assert.equal(first.promotion.title, "Student login banner")

        const publicPage = await api("/api/promotions")
        assert.equal(publicPage.response.status, 200)
        assert.equal(publicPage.payload.promotions[0].id, first.promotion.id)

        const workingUploadStream = cloudinary.uploader.upload_stream
        cloudinary.uploader.upload_stream = (_options, callback) =>
          new Writable({
            write(_chunk, _encoding, done) {
              done()
            },
            final(done) {
              callback(new Error("simulated provider failure"))
              done()
            },
          })
        const failedReplacement = await fetch(
          `${baseUrl}/api/admin/promotions/${first.promotion.id}`,
          {
            method: "PUT",
            headers: {
              "X-Requested-With": "CSCAttendance",
              Cookie: cookie,
            },
            body: uploadForm(),
          },
        )
        assert.equal(failedReplacement.status, 502)
        const unchanged = await pool.query(
          "SELECT image_url,cloudinary_public_id FROM promotional_images WHERE id=$1",
          [first.promotion.id],
        )
        assert.equal(unchanged.rows[0].cloudinary_public_id, "asset-1")
        assert.deepEqual(deletedAssets, [])
        cloudinary.uploader.upload_stream = workingUploadStream

        const replaceResponse = await fetch(
          `${baseUrl}/api/admin/promotions/${first.promotion.id}`,
          {
            method: "PUT",
            headers: {
              "X-Requested-With": "CSCAttendance",
              Cookie: cookie,
            },
            body: uploadForm(),
          },
        )
        const replacement = await replaceResponse.json()
        assert.equal(replaceResponse.status, 200)
        assert.notEqual(replacement.promotion.source, first.promotion.source)
        assert.deepEqual(deletedAssets, ["asset-1"])

        const stored = await pool.query(
          "SELECT image_url,cloudinary_public_id FROM promotional_images WHERE id=$1",
          [first.promotion.id],
        )
        assert.equal(stored.rows[0].cloudinary_public_id, "asset-2")
        assert.equal(stored.rows[0].image_url, replacement.promotion.source)

        failNextDelete = true
        const removal = await fetch(
          `${baseUrl}/api/admin/promotions/${first.promotion.id}`,
          {
            method: "DELETE",
            headers: {
              "X-Requested-With": "CSCAttendance",
              Cookie: cookie,
            },
          },
        )
        assert.equal(removal.status, 200)
        const pendingCleanup = await pool.query(
          "SELECT attempts FROM cloudinary_asset_cleanup WHERE public_id='asset-2'",
        )
        assert.equal(pendingCleanup.rows[0].attempts, 1)

        await pool.query(
          "UPDATE cloudinary_asset_cleanup SET next_attempt_at=NOW() WHERE public_id='asset-2'",
        )
        await processCloudinaryCleanup(pool)
        assert.deepEqual(deletedAssets, ["asset-1", "asset-2", "asset-2"])
        assert.equal(
          (
            await pool.query(
              "SELECT COUNT(*)::int AS count FROM cloudinary_asset_cleanup",
            )
          ).rows[0].count,
          0,
        )
      } finally {
        cloudinary.uploader.upload_stream = originalUploadStream
        cloudinary.uploader.destroy = originalDestroy
        if (previousCloud === undefined) delete process.env.CLOUDINARY_CLOUD_NAME
        else process.env.CLOUDINARY_CLOUD_NAME = previousCloud
        if (previousKey === undefined) delete process.env.CLOUDINARY_API_KEY
        else process.env.CLOUDINARY_API_KEY = previousKey
        if (previousSecret === undefined) delete process.env.CLOUDINARY_API_SECRET
        else process.env.CLOUDINARY_API_SECRET = previousSecret
      }
    })

    test("invalid report dates and reversed date ranges are rejected", async () => {
      const invalidDate = await api("/api/admin/attendance?date=2026-02-30", {
        authenticated: true,
      })
      assert.equal(invalidDate.response.status, 400)
      const reversed = await api(
        "/api/admin/attendance?from=2026-10-12&to=2026-10-11",
        { authenticated: true },
      )
      assert.equal(reversed.response.status, 400)
    })

    test("failed Sheets sync is retried without rolling back PostgreSQL attendance", async () => {
      registerNumber = "PGTEST1007"

      await pool.query(
        "INSERT INTO students(register_number,name) VALUES($1,$2)",
        [registerNumber, "Test Student"],
      )

      await api("/api/attendance", { method: "POST", body: { registerNumber } })

      const record = await pool.query(
        "SELECT to_char(attendance_date,'YYYY-MM') AS month FROM attendance",
      )

      const date = record.rows[0].month

      await pool.query(
        "INSERT INTO spreadsheet_config(month_key,spreadsheet_id) VALUES($1,'test-sheet')",
        [date],
      )

      const previousEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL

      const previousKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY

      process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL =
        "integration-test@example.invalid"

      process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY = "not-a-private-key"

      try {
        await processSyncQueue(pool)
      } finally {
        if (previousEmail === undefined)
          delete process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL
        else process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = previousEmail

        if (previousKey === undefined)
          delete process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY
        else process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY = previousKey
      }

      const result = await pool.query(
        `SELECT a.id,o.attempts,o.last_error,o.synced_at
       FROM attendance a JOIN attendance_sync_outbox o ON o.attendance_id=a.id`,
      )

      assert.equal(result.rowCount, 1)

      assert.equal(result.rows[0].attempts, 1)

      assert.ok(result.rows[0].last_error)

      assert.equal(result.rows[0].synced_at, null)
    })

    test("admin logout revokes the database session and expires its cookie", async () => {
      const logout = await api("/api/admin/logout", {
        method: "POST",
        authenticated: true,
      })
      assert.equal(logout.response.status, 200)
      assert.match(logout.response.headers.get("set-cookie"), /Max-Age=0/)
      assert.equal(
        (await api("/api/admin/session", { authenticated: true })).response.status,
        401,
      )
    })
  },
)

if (configuredUrl && !testDatabaseIsExplicit) {
  test("PostgreSQL integration tests require TEST_DATABASE_URL to name a dedicated test database", () => {
    assert.fail(
      "Refusing to run PostgreSQL integration tests unless the database name includes 'test'.",
    )
  })
}
