import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { test } from "node:test"

import { createPostgresApiServer } from "./postgres-index.mjs"

async function requestWithPool(pool, path, options = {}) {
  const { server } = createPostgresApiServer({
    pool,
    adminUsername: "test-admin",
    adminPassword: "integration-test-password",
    startWorker: false,
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })

  try {
    return await fetch(
      `http://127.0.0.1:${server.address().port}${path}`,
      options,
    )
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
}

test("student lookup returns only public verification fields for an active student using a parameterized read-only query", async () => {
  const queries = []
  const pool = new EventEmitter()
  pool.query = async (sql, values) => {
    queries.push({ sql, values })
    return {
      rowCount: 1,
      rows: [
        {
          id: 99,
          register_number: "TESTREG001",
          name: "Test Active Student",
          phone_number: "9999999999",
          address: "Private Address",
          course: "Sample Course",
          active: true,
        },
      ],
    }
  }

  const response = await requestWithPool(
    pool,
    "/api/attendance/student?registerNumber=testreg001",
  )

  assert.equal(response.status, 200)
  assert.equal(response.headers.get("set-cookie"), null)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.deepEqual(await response.json(), {
    student: {
      registerNumber: "TESTREG001",
      name: "Test Active Student",
      active: true,
    },
  })

  assert.equal(queries.length, 1)
  assert.match(queries[0].sql, /^SELECT register_number, name, active\s+FROM students/i)
  assert.doesNotMatch(queries[0].sql, /FOR UPDATE|INSERT|UPDATE|DELETE|phone_number|address/i)
  assert.match(queries[0].sql, /WHERE lower\(register_number\)=lower\(\$1\)/i)
  assert.deepEqual(queries[0].values, ["TESTREG001"])
})

test("student lookup returns 404 for an unknown register number", async () => {
  const pool = new EventEmitter()
  pool.query = async () => ({ rowCount: 0, rows: [] })

  const response = await requestWithPool(
    pool,
    "/api/attendance/student?registerNumber=UNKNOWN01",
  )

  assert.equal(response.status, 404)
  assert.deepEqual(await response.json(), {
    error: "Register number not found. Please check your register number.",
    code: "STUDENT_NOT_FOUND",
  })
})

test("student lookup returns 403 for an inactive student without exposing the student name", async () => {
  const pool = new EventEmitter()
  pool.query = async () => ({
    rowCount: 1,
    rows: [
      {
        register_number: "TESTREG002",
        name: "Private Inactive Name",
        active: false,
      },
    ],
  })

  const response = await requestWithPool(
    pool,
    "/api/attendance/student?registerNumber=TESTREG002",
  )

  assert.equal(response.status, 403)
  const payload = await response.json()
  assert.equal(payload.code, "STUDENT_INACTIVE")
  assert.equal("student" in payload, false)
  assert.equal(JSON.stringify(payload).includes("Private Inactive Name"), false)
})

test("student lookup rejects empty or missing register numbers without querying the database", async () => {
  let queried = false
  const pool = new EventEmitter()
  pool.query = async () => {
    queried = true
    return { rowCount: 0, rows: [] }
  }

  for (const path of [
    "/api/attendance/student",
    "/api/attendance/student?registerNumber=",
    "/api/attendance/student?registerNumber=%20%20",
  ]) {
    const response = await requestWithPool(pool, path)
    assert.equal(response.status, 400)
    const payload = await response.json()
    assert.equal(payload.code, "VALIDATION_ERROR")
  }

  assert.equal(queried, false)
})

test("student lookup uses parameterized SQL even when given SQL-like characters", async () => {
  const queries = []
  const pool = new EventEmitter()
  pool.query = async (sql, values) => {
    queries.push({ sql, values })
    return { rowCount: 0, rows: [] }
  }

  const input = "' OR 1=1 --"
  const response = await requestWithPool(
    pool,
    `/api/attendance/student?registerNumber=${encodeURIComponent(input)}`,
  )

  assert.equal(response.status, 404)
  assert.equal(queries.length, 1)
  assert.equal(queries[0].sql.includes("OR 1=1"), false)
  assert.deepEqual(queries[0].values, [input.toUpperCase()])
})

test("student lookup returns 503 on persistent database unavailability without leaking details", async () => {
  const pool = new EventEmitter()
  let attempts = 0
  pool.query = async () => {
    attempts += 1
    throw Object.assign(new Error("sensitive host credentials"), {
      code: "ECONNRESET",
    })
  }

  const response = await requestWithPool(
    pool,
    "/api/attendance/student?registerNumber=TESTREG001",
  )

  assert.equal(response.status, 503)
  assert.equal(attempts, 2)
  const payload = await response.json()
  assert.equal(payload.code, "DATABASE_UNAVAILABLE")
  assert.equal(JSON.stringify(payload).includes("credentials"), false)
})

test("POST /api/attendance continues looking up students by registerNumber and ignores frontend-supplied names", async () => {
  const queries = []
  const pool = new EventEmitter()
  pool.connect = async () => ({
    async query(sql, values) {
      queries.push({ sql, values })
      if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [] }
      if (/FROM students/i.test(sql)) {
        return { rowCount: 1, rows: [{ id: 12, active: false }] }
      }
      throw new Error(`Unexpected query: ${sql}`)
    },
    release() {},
  })

  const response = await requestWithPool(pool, "/api/attendance", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      registerNumber: "TESTREG003",
      name: "Spoofed Name",
      attemptId: randomUUID(),
    }),
  })

  assert.equal(response.status, 403)
  const payload = await response.json()
  assert.equal(payload.code, "STUDENT_INACTIVE")
  const studentQuery = queries.find((entry) => /FROM students/i.test(entry.sql))
  assert.ok(studentQuery)
  assert.match(studentQuery.sql, /SELECT id,active FROM students WHERE lower\(register_number\)=lower\(\$1\) FOR UPDATE/i)
  assert.deepEqual(studentQuery.values, ["TESTREG003"])
})
