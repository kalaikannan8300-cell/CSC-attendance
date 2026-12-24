import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { inflateRawSync } from "node:zlib"
import { test } from "node:test"

import { inOutRegisterFilename } from "./monthly-excel-report.mjs"
import { createPostgresApiServer } from "./postgres-index.mjs"

function readZipEntry(archive, expectedName) {
  let offset = 0
  while (
    offset + 30 < archive.length &&
    archive.readUInt32LE(offset) === 0x04034b50
  ) {
    const compressedSize = archive.readUInt32LE(offset + 18)
    const fileNameLength = archive.readUInt16LE(offset + 26)
    const extraLength = archive.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const name = archive.toString("utf8", nameStart, nameStart + fileNameLength)
    const contentStart = nameStart + fileNameLength + extraLength
    if (name === expectedName) {
      return inflateRawSync(
        archive.subarray(contentStart, contentStart + compressedSize),
      ).toString("utf8")
    }
    offset = contentStart + compressedSize
  }
  throw new Error(`Missing zip entry: ${expectedName}`)
}

function readSheetNames(workbookXml) {
  return [...workbookXml.matchAll(/<sheet name="([^"]+)"/g)].map(
    (match) => match[1],
  )
}

function readCellText(worksheet, reference) {
  const inlineMatch = worksheet.match(
    new RegExp(
      `<c r="${reference}"[^>]*t="inlineStr"><is><t[^>]*>(.*?)</t></is></c>`,
    ),
  )
  if (inlineMatch) return inlineMatch[1]
  const valueMatch = worksheet.match(
    new RegExp(`<c r="${reference}"[^>]*><v>(.*?)</v></c>`),
  )
  return valueMatch ? valueMatch[1] : ""
}

function createMockPool() {
  const capturedQueries = []
  const pool = new EventEmitter()
  pool.query = async (sql, values) => {
    capturedQueries.push({ sql, values })
    if (/admin_sessions/i.test(sql)) {
      return { rowCount: 1, rows: [{ id: 1, username: "test-admin" }] }
    }
    if (/FROM students/i.test(sql)) {
      return {
        rowCount: 2,
        rows: [
          {
            id: 1,
            register_number: "TEST001",
            name: "Test Student One",
            course: "Office Automation",
            class_timing: "9:00 AM - 11:00 AM",
            active: true,
            created_at: "2020-01-01T00:00:00.000Z",
          },
          {
            id: 2,
            register_number: "TEST002",
            name: "Test Student Two",
            course: "Office Automation",
            class_timing: "9:00 AM - 11:00 AM",
            active: true,
            created_at: "2020-01-01T00:00:00.000Z",
          },
        ],
      }
    }
    if (/FROM attendance_second_checkins/i.test(sql)) {
      return {
        rowCount: 1,
        rows: [
          {
            session_id: 201,
            session_source: "second",
            student_id: 1,
            register_number: "TEST001",
            name: "Test Student One",
            course: "Office Automation",
            attendance_date: "2026-12-01",
            entry_time: "2026-12-01T08:30:00.000Z", // 02:00 PM IST
            exit_time: "2026-12-01T10:30:00.000Z", // 04:00 PM IST
            approval_status: "completed",
          },
        ],
      }
    }
    if (/FROM attendance /i.test(sql)) {
      return {
        rowCount: 2,
        rows: [
          {
            session_id: 101,
            session_source: "primary",
            student_id: 1,
            register_number: "TEST001",
            name: "Test Student One",
            course: "Office Automation",
            attendance_date: "2026-12-01",
            entry_time: "2026-12-01T03:30:00.000Z", // 09:00 AM IST
            exit_time: "2026-12-01T07:30:00.000Z", // 01:00 PM IST
            status: "completed",
          },
          {
            session_id: 102,
            session_source: "primary",
            student_id: 2,
            register_number: "TEST002",
            name: "Test Student Two",
            course: "Office Automation",
            attendance_date: "2026-12-01",
            entry_time: "2026-12-01T03:45:00.000Z", // 09:15 AM IST
            exit_time: null,
            status: "present",
          },
        ],
      }
    }
    if (/attendance_calendar_settings/i.test(sql)) {
      return { rows: [{ working_days: [1, 2, 3, 4, 5, 6] }] }
    }
    return { rows: [] }
  }
  return { pool, capturedQueries }
}

async function withMockServer(pool, callback) {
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
    await callback(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
}

test("inOutRegisterFilename formats human-readable month and year filenames", () => {
  assert.equal(
    inOutRegisterFilename("2026-12"),
    "CSC_Daily_In_Out_Register_December_2026.xlsx",
  )
  assert.equal(
    inOutRegisterFilename("2028-02"),
    "CSC_Daily_In_Out_Register_February_2028.xlsx",
  )
})

test("GET /api/admin/reports/monthly-in-out.xlsx returns standalone DAILY IN-OUT REGISTER honoring month and course", async () => {
  const { pool, capturedQueries } = createMockPool()
  await withMockServer(pool, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/admin/reports/monthly-in-out.xlsx?month=2026-12&course=Office+Automation`,
      {
        headers: {
          Cookie: "csc_admin_session=valid-token",
          "X-Requested-With": "CSCAttendance",
        },
      },
    )

    assert.equal(response.status, 200)
    assert.equal(
      response.headers.get("content-type"),
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )
    assert.equal(
      response.headers.get("content-disposition"),
      'attachment; filename="CSC_Daily_In_Out_Register_December_2026.xlsx"',
    )

    const studentQuery = capturedQueries.find((entry) =>
      /FROM students\b/i.test(entry.sql),
    )
    assert.deepEqual(studentQuery.values, ["Office Automation"])
    const attendanceQuery = capturedQueries.find((entry) =>
      /FROM attendance /i.test(entry.sql),
    )
    assert.deepEqual(attendanceQuery.values, [
      "2026-12-01",
      "2026-12-31",
      "Office Automation",
    ])

    const workbook = Buffer.from(await response.arrayBuffer())
    const workbookXml = readZipEntry(workbook, "xl/workbook.xml")
    assert.deepEqual(readSheetNames(workbookXml), ["DAILY IN-OUT REGISTER"])

    const sheet = readZipEntry(workbook, "xl/worksheets/sheet1.xml")
    assert.match(sheet, /<mergeCell ref="D3:G3"\/>/)
    assert.match(sheet, /<mergeCell ref="H3:I3"\/>/)
    assert.match(sheet, /<mergeCell ref="BN3:BO3"\/>/)
    assert.equal(readCellText(sheet, "A3"), "S.No.")
    assert.equal(readCellText(sheet, "B3"), "Register Number")
    assert.equal(readCellText(sheet, "C3"), "Student Name")
    assert.equal(readCellText(sheet, "D3"), "01")
    assert.equal(readCellText(sheet, "D4"), "Session 1 In-Time")
    assert.equal(readCellText(sheet, "E4"), "Session 1 Out-Time")
    assert.equal(readCellText(sheet, "F4"), "Session 2 In-Time")
    assert.equal(readCellText(sheet, "G4"), "Session 2 Out-Time")
    assert.equal(readCellText(sheet, "D5"), "09:00 AM")
    assert.equal(readCellText(sheet, "E5"), "01:00 PM")
    assert.equal(readCellText(sheet, "F5"), "02:00 PM")
    assert.equal(readCellText(sheet, "G5"), "04:00 PM")
    assert.equal(readCellText(sheet, "D6"), "09:15 AM")
    assert.equal(readCellText(sheet, "E6"), "")
  })
})

test("GET /api/admin/reports/monthly-register.xlsx remains independent and keeps existing register worksheets", async () => {
  const { pool } = createMockPool()
  await withMockServer(pool, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/admin/reports/monthly-register.xlsx?month=2026-12&course=Office+Automation`,
      {
        headers: {
          Cookie: "csc_admin_session=valid-token",
          "X-Requested-With": "CSCAttendance",
        },
      },
    )

    assert.equal(response.status, 200)
    assert.equal(
      response.headers.get("content-disposition"),
      'attachment; filename="CSC_Monthly_Attendance_Register_2026-12.xlsx"',
    )
    const workbook = Buffer.from(await response.arrayBuffer())
    const workbookXml = readZipEntry(workbook, "xl/workbook.xml")
    assert.deepEqual(readSheetNames(workbookXml), [
      "Monthly Attendance Register",
      "Attendance Data",
      "DAILY IN-OUT REGISTER",
    ])
  })
})

test("GET /api/admin/reports/monthly-in-out.xlsx requires admin authentication", async () => {
  const pool = new EventEmitter()
  pool.query = async () => ({ rowCount: 0, rows: [] })
  await withMockServer(pool, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/admin/reports/monthly-in-out.xlsx?month=2026-12`,
    )
    assert.equal(response.status, 401)
  })
})
