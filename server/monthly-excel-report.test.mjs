import assert from "node:assert/strict"
import { inflateRawSync } from "node:zlib"
import { test } from "node:test"

import {
  buildMonthlyAttendanceRegister,
  buildMonthlyReportData,
  createDailyAttendanceWorkbook,
  createMonthlyAttendanceRegisterWorkbook,
  createMonthlyAttendanceWorkbook,
  createMonthEndAttendanceWorkbook,
  mergeApprovedSecondCheckins,
  monthlyReportHeaders,
  validateReportDate,
  validateReportMonth,
} from "./monthly-excel-report.mjs"

function readZipTextFile(archive, expectedName) {
  let offset = 0
  while (offset + 30 < archive.length && archive.readUInt32LE(offset) === 0x04034b50) {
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
  throw new Error(`Workbook entry not found: ${expectedName}`)
}

function readInlineHeaderRow(worksheet) {
  const headerRow = worksheet.match(/<row r="1"[^>]*>(.*?)<\/row>/)?.[1]
  assert.ok(headerRow, "worksheet should contain a header row")
  return [...headerRow.matchAll(/<c\b[^>]*><is><t[^>]*>(.*?)<\/t><\/is><\/c>/g)]
    .map((match) => match[1])
}

function readInlineRow(worksheet, rowNumber) {
  const row = worksheet.match(
    new RegExp(`<row r="${rowNumber}".*?>(.*?)</row>`),
  )?.[1]
  assert.ok(row, `worksheet should contain row ${rowNumber}`)
  return [...row.matchAll(/<c\b[^>]*><is><t[^>]*>(.*?)<\/t><\/is><\/c>/g)]
    .map((match) => match[1])
}

function readSheetNames(workbookXml) {
  return [...workbookXml.matchAll(/<sheet name="([^"]+)"/g)].map(
    (match) => match[1],
  )
}

test("daily export date validation accepts real dates and rejects malformed dates", () => {
  assert.equal(validateReportDate("2026-10-15"), "2026-10-15")
  for (const date of ["2026-02-30", "2026-13-01", "2026-1-01", "invalid"]) {
    assert.throws(() => validateReportDate(date), {
      code: "VALIDATION_ERROR",
    })
  }
})

test("monthly register month validation handles 28, 29, 30, 31 days, leap years, and future years", () => {
  const expectations = new Map([
    ["2025-02", "2025-02-28"],
    ["2024-02", "2024-02-29"],
    ["2028-02", "2028-02-29"],
    ["2400-02", "2400-02-29"],
    ["2026-04", "2026-04-30"],
    ["2026-01", "2026-01-31"],
    ["9000-12", "9000-12-31"],
  ])
  for (const [month, endDate] of expectations) {
    assert.equal(validateReportMonth(month).endDate, endDate)
    const report = buildMonthlyReportData({
      month,
      today: endDate,
      students: [],
      attendance: [],
      events: [],
      approvedLeaves: [],
      workingDays: [1, 2, 3, 4, 5],
    })
    assert.equal(
      buildMonthlyAttendanceRegister(report).dayCount,
      Number(endDate.slice(-2)),
    )
  }
})

test("monthly register includes only approved later sessions and deduplicates each student's date", () => {
  const attendance = [
    { student_id: 1, register_number: "CSC001", name: "Student", attendance_date: "2024-02-01", status: "present" },
  ]
  const combined = mergeApprovedSecondCheckins(attendance, [
    { student_id: 1, register_number: "CSC001", name: "Student", attendance_date: "2024-02-01", approval_status: "completed" },
    { student_id: 1, register_number: "CSC001", name: "Student", attendance_date: "2024-02-02", approval_status: "completed" },
    { student_id: 1, register_number: "CSC001", name: "Student", attendance_date: "2024-02-05", approval_status: "pending" },
    { student_id: 1, register_number: "CSC001", name: "Student", attendance_date: "2024-02-06", approval_status: "rejected" },
  ])
  const report = buildMonthlyReportData({
    month: "2024-02",
    today: "2024-02-29",
    students: [
      {
        id: 1,
        register_number: "CSC001",
        name: '=HYPERLINK("https://example.invalid")',
        course: "Office Automation",
        class_timing: "Morning 9:00-12:00",
        active: true,
        created_at: "2020-01-01T00:00:00.000Z",
      },
    ],
    attendance: [
      ...combined,
      { ...combined[0], attendance_date: "2024-02-01" },
    ],
    events: [
      {
        start_date: "2024-02-07",
        end_date: "2024-02-07",
        full_day: true,
        affects_attendance: true,
        leave_scope: "class_closed",
      },
      {
        start_date: "2024-02-09",
        end_date: "2024-02-09",
        full_day: false,
        start_time: "10:00",
        end_time: "12:00",
        affects_attendance: false,
        leave_scope: "class_closed",
      },
    ],
    approvedLeaves: [{ student_id: 1, leave_date: "2024-02-08" }],
    workingDays: [1, 2, 3, 4, 5],
  })
  const register = buildMonthlyAttendanceRegister(report)

  assert.equal(register.dayCount, 29)
  assert.equal(register.students[0].marks[0], "P")
  assert.equal(register.students[0].marks[1], "P")
  assert.equal(register.students[0].marks[4], "A")
  assert.equal(register.students[0].marks[5], "A")
  assert.equal(register.students[0].marks[6], "L")
  assert.equal(register.students[0].marks[7], "L")
  assert.equal(register.students[0].marks[28], "")
  assert.equal(register.students[0].presentDays, 2)
  assert.equal(register.students[0].absentDays, 16)
  assert.equal(register.students[0].leaveDays, 2)
  assert.equal(register.students[0].presentPercentage, 2 / 18)
  assert.equal(register.students[0].absentPercentage, 16 / 18)
  assert.equal(register.students[0].attendancePercentage, 2 / 18)
  assert.equal(
    register.students[0].totalWorkingDays,
    register.students[0].presentDays + register.students[0].absentDays,
  )
  assert.equal(register.dailyRows.length, 20)

  const workbook = createMonthlyAttendanceRegisterWorkbook(report)
  const workbookXml = readZipTextFile(workbook, "xl/workbook.xml")
  const registerSheet = readZipTextFile(
    workbook,
    "xl/worksheets/sheet1.xml",
  )
  const dataSheet = readZipTextFile(workbook, "xl/worksheets/sheet2.xml")
  const styles = readZipTextFile(workbook, "xl/styles.xml")
  assert.deepEqual(readSheetNames(workbookXml), [
    "Monthly Attendance Register",
    "Attendance Data",
  ])
  assert.deepEqual(readInlineRow(registerSheet, 9), [
    "Register Number",
    "Student Name",
    ...Array.from({ length: 29 }, (_, index) => String(index + 1)),
    "PRESENT DAYS",
    "ABSENT DAYS",
    "LEAVE DAYS",
    "APPLICABLE WORKING DAYS",
    "PRESENT %",
    "ABSENT %",
    "ATTENDANCE %",
  ])
  assert.deepEqual(readInlineHeaderRow(dataSheet), [
    "Register No.",
    "Student Name",
    "Course",
    "Date",
    "Present",
    "Absent",
    "Leave",
    "Total",
  ])
  assert.match(registerSheet, /xSplit="2" ySplit="9"/)
  assert.match(registerSheet, /orientation="landscape" fitToWidth="1"/)
  assert.match(registerSheet, /COUNTIF\(C10:AE10,"P"\)/)
  assert.match(registerSheet, /COUNTIF\(C10:AE10,"A"\)/)
  assert.match(registerSheet, /COUNTIF\(C10:AE10,"L"\)/)
  assert.match(registerSheet, /IF\(AI10=0,0,AF10\/AI10\)/)
  assert.match(registerSheet, /IF\(AI10=0,0,AG10\/AI10\)/)
  assert.equal(
    [...registerSheet.matchAll(/<f>IF\(AI10=0,0,AF10\/AI10\)<\/f>/g)].length,
    2,
  )
  assert.match(registerSheet, /&quot;https:\/\/example\.invalid&quot;/)
  assert.doesNotMatch(registerSheet, /<f>HYPERLINK/)
  assert.match(registerSheet, /STUDENT TOTALS/)
  assert.match(registerSheet, /Morning 9:00-12:00/)
  assert.match(registerSheet, /PRESENT %/)
  assert.match(registerSheet, /ABSENT %/)
  assert.match(registerSheet, /ATTENDANCE %/)
  assert.match(styles, /rgb="FFE5F2E8"/)
  assert.match(styles, /rgb="FFF9E6E3"/)
  assert.match(styles, /rgb="FFFFF3D6"/)
  assert.match(dataSheet, /xSplit="3" ySplit="1"/)
  assert.match(dataSheet, /SUM\(E2:G2\)/)
  assert.match(dataSheet, /s="13"><v>\d+<\/v>/)
  assert.match(styles, /formatCode="dd\/mm\/yyyy"/)
  assert.match(styles, /numFmtId="10"/)
  assert.match(workbookXml, /Monthly Attendance Register'!\$1:\$9/)
  assert.match(registerSheet, /A8:B8/)
  assert.match(registerSheet, /autoFilter ref="A9:/)
})

test("monthly register leaves future, pre-enrollment, and zero-working-day cells blank", () => {
  const noSchedule = buildMonthlyReportData({
    month: "2026-04",
    today: "2026-04-15",
    students: [
      {
        id: 1,
        register_number: "CSC002",
        name: "Future Student",
        course: "Course",
        active: true,
        created_at: "2026-04-10T00:00:00.000Z",
      },
    ],
    attendance: [],
    events: [],
    approvedLeaves: [],
    workingDays: [],
  })
  const emptyRegister = buildMonthlyAttendanceRegister(noSchedule)
  assert.equal(emptyRegister.dayCount, 30)
  assert.equal(emptyRegister.students[0].marks.every((mark) => mark === ""), true)
  assert.equal(emptyRegister.students[0].totalWorkingDays, 0)
  assert.equal(emptyRegister.students[0].attendancePercentage, 0)
  assert.equal(emptyRegister.dailyRows.length, 0)
  const emptyWorkbook = createMonthlyAttendanceRegisterWorkbook(noSchedule)
  const emptyDataSheet = readZipTextFile(
    emptyWorkbook,
    "xl/worksheets/sheet2.xml",
  )
  assert.doesNotMatch(emptyDataSheet, /<row r="2"/)

  const enrolledMidMonth = buildMonthlyReportData({
    month: "2026-04",
    today: "2026-04-15",
    students: [
      {
        id: 2,
        register_number: "CSC003",
        name: "New Student",
        course: "Course",
        active: true,
        created_at: "2026-04-10T00:00:00.000Z",
      },
    ],
    attendance: [],
    events: [],
    approvedLeaves: [],
    workingDays: [1, 2, 3, 4, 5],
  })
  const enrolledRegister = buildMonthlyAttendanceRegister(enrolledMidMonth)
  assert.equal(
    enrolledRegister.students[0].marks.slice(0, 9).every((mark) => mark === ""),
    true,
  )
  assert.equal(enrolledRegister.students[0].marks[14], "")
})

test("daily and month-end Excel exports use the requested single-sheet columns and leave values", () => {
  const report = buildMonthlyReportData({
    month: "2026-10",
    today: "2026-10-15",
    students: [
      {
        id: 1,
        register_number: "CSC001",
        name: "Test Student",
        course: "Office Automation",
        active: true,
        created_at: "2020-01-01T00:00:00.000Z",
      },
    ],
    attendance: [
      {
        student_id: 1,
        register_number: "CSC001",
        name: "Test Student",
        course: "Office Automation",
        attendance_date: "2026-10-13",
        entry_time: "2026-10-13T04:00:00.000Z",
        exit_time: null,
        status: "present",
      },
    ],
    events: [
      {
        start_date: "2026-10-14",
        end_date: "2026-10-14",
        full_day: true,
        affects_attendance: true,
        leave_scope: "class_closed",
      },
      {
        start_date: "2026-10-13",
        end_date: "2026-10-13",
        full_day: false,
        start_time: "17:00",
        end_time: "18:00",
        affects_attendance: false,
        leave_scope: "class_closed",
      },
      {
        start_date: "2026-10-15",
        end_date: "2026-10-15",
        full_day: true,
        affects_attendance: false,
        leave_scope: "staff",
      },
    ],
    approvedLeaves: [],
    workingDays: [1, 2, 3, 4, 5],
  })

  assert.deepEqual(monthlyReportHeaders.dailyExport, [
    "Register No.",
    "Student Name",
    "Course",
    "Date",
    "Entry Time",
    "Exit Time",
    "Attendance Status",
    "Leave Type",
    "Leave Start Time",
    "Leave End Time",
    "Leave Duration",
  ])
  assert.deepEqual(monthlyReportHeaders.monthEnd, [
    "Register No.",
    "Student Name",
    "Course",
    "Date",
    "Present",
    "Absent",
    "Total",
    "Attendance Status",
    "Entry Time",
    "Exit Time",
    "Leave Type",
    "Leave Start Time",
    "Leave End Time",
    "Leave Duration",
  ])
  const presentPartial = report.summaryRows.find(
    (row) => row.date === "2026-10-13",
  )
  const fullDayClosure = report.summaryRows.find(
    (row) => row.date === "2026-10-14",
  )
  const staffLeave = report.summaryRows.find(
    (row) => row.date === "2026-10-15",
  )
  assert.deepEqual(
    {
      status: presentPartial.status,
      present: presentPartial.present,
      absent: presentPartial.absent,
      entryTime: presentPartial.entryTime,
      exitTime: presentPartial.exitTime,
      leaveType: presentPartial.leaveType,
      leaveStartTime: presentPartial.leaveStartTime,
      leaveEndTime: presentPartial.leaveEndTime,
      leaveDuration: presentPartial.leaveDuration,
    },
    {
      status: "PRESENT",
      present: 1,
      absent: 0,
      entryTime: "2026-10-13T04:00:00.000Z",
      exitTime: null,
      leaveType: "Class Closed — Partial Time",
      leaveStartTime: "17:00",
      leaveEndTime: "18:00",
      leaveDuration: "1 hour",
    },
  )
  assert.deepEqual(
    {
      status: fullDayClosure.status,
      present: fullDayClosure.present,
      absent: fullDayClosure.absent,
      total: fullDayClosure.total,
      leaveType: fullDayClosure.leaveType,
    },
    {
      status: "LEAVE",
      present: 0,
      absent: 0,
      total: 0,
      leaveType: "Class Closed — Full Day",
    },
  )
  assert.notEqual(staffLeave.status, "LEAVE")
  assert.equal(staffLeave.leaveType, "Staff/Admin Leave (no attendance impact)")

  const dailyWorkbook = createDailyAttendanceWorkbook(report, "2026-10-13")
  const dailyWorkbookXml = readZipTextFile(dailyWorkbook, "xl/workbook.xml")
  const dailySheet = readZipTextFile(
    dailyWorkbook,
    "xl/worksheets/sheet1.xml",
  )
  assert.deepEqual(readSheetNames(dailyWorkbookXml), ["Daily Attendance"])
  assert.deepEqual(
    readInlineHeaderRow(dailySheet),
    monthlyReportHeaders.dailyExport,
  )
  assert.match(dailySheet, /Office Automation/)
  assert.match(dailySheet, />PRESENT</)
  assert.match(dailySheet, />17:00</)
  assert.match(dailySheet, />18:00</)
  assert.match(dailySheet, />1 hour</)
  assert.match(dailySheet, /autoFilter/)
  assert.match(dailySheet, /state="frozen"/)

  const monthlyWorkbook = createMonthEndAttendanceWorkbook(report)
  const monthlyWorkbookXml = readZipTextFile(
    monthlyWorkbook,
    "xl/workbook.xml",
  )
  const monthlySheet = readZipTextFile(
    monthlyWorkbook,
    "xl/worksheets/sheet1.xml",
  )
  assert.deepEqual(readSheetNames(monthlyWorkbookXml), ["Attendance Report"])
  assert.deepEqual(
    readInlineHeaderRow(monthlySheet),
    monthlyReportHeaders.monthEnd,
  )
  assert.match(monthlySheet, /Office Automation/)
  assert.match(monthlySheet, />LEAVE</)
  assert.match(monthlySheet, /Class Closed — Full Day/)
  assert.match(monthlySheet, /Class Closed — Partial Time/)
  assert.match(monthlySheet, />17:00</)
  assert.match(monthlySheet, />18:00</)
  assert.match(monthlySheet, />1 hour</)
})

test("monthly export marks class closure LEAVE and keeps attendance present on a partial leave date", () => {
  const report = buildMonthlyReportData({
    month: "2026-10",
    today: "2026-10-15",
    students: [
      {
        id: 1,
        register_number: "CSC001",
        name: "Test Student",
        course: "Course",
        active: true,
        created_at: "2020-01-01T00:00:00.000Z",
      },
    ],
    attendance: [
      {
        student_id: 1,
        register_number: "CSC001",
        name: "Test Student",
        course: "Course",
        attendance_date: "2026-10-13",
        entry_time: "2026-10-13T04:00:00.000Z",
        exit_time: null,
        status: "present",
      },
    ],
    events: [
      {
        start_date: "2026-10-14",
        end_date: "2026-10-14",
        full_day: true,
        affects_attendance: true,
        leave_scope: "class_closed",
      },
      {
        start_date: "2026-10-13",
        end_date: "2026-10-13",
        full_day: false,
        start_time: "10:00",
        end_time: "12:00",
        affects_attendance: false,
        leave_scope: "class_closed",
      },
      {
        start_date: "2026-10-15",
        end_date: "2026-10-15",
        full_day: false,
        start_time: "10:00",
        end_time: "12:00",
        affects_attendance: false,
        leave_scope: "staff",
      },
    ],
    approvedLeaves: [],
    workingDays: [1, 2, 3, 4, 5],
  })

  const closed = report.summaryRows.find((row) => row.date === "2026-10-14")
  const presentPartial = report.summaryRows.find((row) => row.date === "2026-10-13")
  const staffPartial = report.summaryRows.find((row) => row.date === "2026-10-15")
  assert.equal(closed.status, "LEAVE")
  assert.equal(closed.absent, 0)
  assert.equal(presentPartial.status, "PRESENT")
  assert.equal(presentPartial.leaveInfo, "Class closed — 10:00–12:00 (2 hours)")
  assert.equal(staffPartial.status, "ABSENT")
  assert.equal(staffPartial.leaveInfo, "Staff/Admin leave — 10:00–12:00 (2 hours)")
  assert.ok(monthlyReportHeaders.summary.includes("Attendance Status"))

  const workbook = createMonthlyAttendanceWorkbook(report)
  const summarySheet = readZipTextFile(
    workbook,
    "xl/worksheets/sheet2.xml",
  )
  assert.match(summarySheet, /Attendance Status/)
  assert.match(summarySheet, />LEAVE</)
  assert.match(summarySheet, /Class closed/)
  assert.match(summarySheet, /Staff\/Admin leave/)
})

test("future dates are not marked absent and duplicate daily attendance is exported once", () => {
  const report = buildMonthlyReportData({
    month: "2026-11",
    today: "2026-10-15",
    students: [
      {
        id: 1,
        register_number: "CSC001",
        name: "Test Student",
        active: true,
        created_at: "2020-01-01T00:00:00.000Z",
      },
    ],
    attendance: [
      { student_id: 1, register_number: "CSC001", name: "Test Student", attendance_date: "2026-11-02", status: "present" },
      { student_id: 1, register_number: "CSC001", name: "Test Student", attendance_date: "2026-11-02", status: "present" },
    ],
    events: [],
    approvedLeaves: [],
    workingDays: [1, 2, 3, 4, 5],
  })

  assert.equal(report.dailyRows.length, 1)
  assert.ok(report.summaryRows.every((row) => row.absent === 0))
  assert.equal(
    report.summaryRows.find((row) => row.date === "2026-11-02").status,
    "PRESENT",
  )
  assert.ok(
    report.summaryRows
      .filter((row) => row.date !== "2026-11-02")
      .every((row) => row.status === "UPCOMING"),
  )
})
