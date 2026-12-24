import assert from "node:assert/strict"
import { inflateRawSync } from "node:zlib"
import { test } from "node:test"

import {
  buildDailyInOutRegister,
  buildMonthlyAttendanceRegister,
  buildMonthlyReportData,
  createDailyAttendanceWorkbook,
  createMonthlyAttendanceRegisterWorkbook,
  createMonthlyAttendanceWorkbook,
  createMonthlyInOutWorkbook,
  createMonthEndAttendanceWorkbook,
  formatIndiaTime12Hour,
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
    "DAILY IN-OUT REGISTER",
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
  const workbookXml = readZipTextFile(workbook, "xl/workbook.xml")
  assert.deepEqual(readSheetNames(workbookXml), [
    "Daily Attendance",
    "Monthly Summary",
    "DAILY IN-OUT REGISTER",
  ])
  const summarySheet = readZipTextFile(
    workbook,
    "xl/worksheets/sheet2.xml",
  )
  assert.match(summarySheet, /Attendance Status/)
  assert.match(summarySheet, />LEAVE</)
  assert.match(summarySheet, /Class closed/)
  assert.match(summarySheet, /Staff\/Admin leave/)
  const inOutSheet = readZipTextFile(
    workbook,
    "xl/worksheets/sheet3.xml",
  )
  assert.match(inOutSheet, /<mergeCell ref="D3:E3"\/>/)
  assert.equal(readCellText(inOutSheet, "A3"), "S.No.")
  assert.equal(readCellText(inOutSheet, "B3"), "Register Number")
  assert.equal(readCellText(inOutSheet, "C3"), "Student Name")
  assert.equal(readCellText(inOutSheet, "D4"), "In-Time")
  assert.equal(readCellText(inOutSheet, "E4"), "Out-Time")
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

function readCellText(worksheet, reference) {
  const inlineMatch = worksheet.match(
    new RegExp(`<c r="${reference}"[^>]*t="inlineStr"><is><t[^>]*>(.*?)</t></is></c>`),
  )
  if (inlineMatch) return inlineMatch[1]
  const valueMatch = worksheet.match(
    new RegExp(`<c r="${reference}"[^>]*><v>(.*?)</v></c>`),
  )
  if (valueMatch) return valueMatch[1]
  return ""
}

test("formatIndiaTime12Hour formats IST timestamps in 12-hour AM/PM and leaves missing values blank", () => {
  assert.equal(formatIndiaTime12Hour("2026-12-01T03:30:00.000Z"), "09:00 AM")
  assert.equal(formatIndiaTime12Hour("2026-12-01T06:45:00.000Z"), "12:15 PM")
  assert.equal(formatIndiaTime12Hour("2026-12-01T13:05:00.000Z"), "06:35 PM")
  assert.equal(formatIndiaTime12Hour(null), "")
  assert.equal(formatIndiaTime12Hour(undefined), "")
  assert.equal(formatIndiaTime12Hour(""), "")
})

test("DAILY IN-OUT REGISTER dynamically generates 28, 29, 30, and 31 merged date groups in one worksheet", () => {
  const cases = [
    ["2025-02", "2025-02-28", 28, 56, "D3:E3", "BF3:BG3"],
    ["2028-02", "2028-02-29", 29, 58, "D3:E3", "BH3:BI3"],
    ["2027-04", "2027-04-30", 30, 60, "D3:E3", "BJ3:BK3"],
    ["2026-12", "2026-12-31", 31, 62, "D3:E3", "BL3:BM3"],
  ]

  for (const [month, today, expectedDays, expectedTimeCols, firstMerge, lastMerge] of cases) {
    const report = buildMonthlyReportData({
      month,
      today,
      students: [
        {
          id: 1,
          register_number: "TEST001",
          name: "Test Student",
          course: "Sample Course",
          active: true,
          created_at: "2020-01-01T00:00:00.000Z",
        },
      ],
      attendance: [],
      events: [],
      approvedLeaves: [],
      workingDays: [1, 2, 3, 4, 5],
    })

    const register = buildDailyInOutRegister(report)
    assert.equal(register.dayCount, expectedDays)
    assert.equal(register.totalTimeColumns, expectedTimeCols)

    const workbook = createMonthlyAttendanceRegisterWorkbook(report)
    const workbookXml = readZipTextFile(workbook, "xl/workbook.xml")
    assert.deepEqual(readSheetNames(workbookXml), [
      "Monthly Attendance Register",
      "Attendance Data",
      "DAILY IN-OUT REGISTER",
    ])
    const sheet3 = readZipTextFile(workbook, "xl/worksheets/sheet3.xml")
    assert.match(sheet3, new RegExp(`<mergeCell ref="${firstMerge}"/>`))
    assert.match(sheet3, new RegExp(`<mergeCell ref="${lastMerge}"/>`))
    assert.match(sheet3, /<mergeCell ref="A3:A4"\/>/)
    assert.match(sheet3, /<mergeCell ref="B3:B4"\/>/)
    assert.match(sheet3, /<mergeCell ref="C3:C4"\/>/)
    assert.equal(readCellText(sheet3, "A3"), "S.No.")
    assert.equal(readCellText(sheet3, "B3"), "Register Number")
    assert.equal(readCellText(sheet3, "C3"), "Student Name")
    assert.equal(readCellText(sheet3, "D3"), "01")
    assert.equal(readCellText(sheet3, "D4"), "In-Time")
    assert.equal(readCellText(sheet3, "E4"), "Out-Time")
    assert.equal(readCellText(sheet3, "F3"), "02")
    assert.equal(readCellText(sheet3, "F4"), "In-Time")
    assert.equal(readCellText(sheet3, "G4"), "Out-Time")
    assert.match(sheet3, /xSplit="3" ySplit="4"/)
    assert.match(sheet3, /orientation="landscape" fitToWidth="1"/)
    assert.match(sheet3, /autoFilter ref="A4:/)
    assert.match(workbookXml, /DAILY IN-OUT REGISTER'!\$1:\$4/)
  }
})

test("DAILY IN-OUT REGISTER keeps one row per student, preserves multiple approved sessions, handles active sessions, and excludes rejected/pending requests", () => {
  const attendance = [
    {
      student_id: 1,
      register_number: "TEST001",
      name: "Test Student One",
      course: "Course A",
      attendance_date: "2026-12-01",
      entry_time: "2026-12-01T03:30:00.000Z", // 09:00 AM IST
      exit_time: "2026-12-01T05:30:00.000Z", // 11:00 AM IST
      status: "completed",
    },
    {
      student_id: 2,
      register_number: "TEST002",
      name: "Test Student Two",
      course: "Course A",
      attendance_date: "2026-12-01",
      entry_time: "2026-12-01T04:00:00.000Z", // 09:30 AM IST (active)
      exit_time: null,
      status: "present",
    },
    {
      student_id: 1,
      register_number: "TEST001",
      name: "Test Student One",
      course: "Course A",
      attendance_date: "2026-12-02",
      entry_time: "2026-12-02T03:45:00.000Z", // 09:15 AM IST
      exit_time: "2026-12-02T06:30:00.000Z", // 12:00 PM IST
      status: "completed",
    },
  ]

  const merged = mergeApprovedSecondCheckins(attendance, [
    {
      student_id: 1,
      register_number: "TEST001",
      name: "Test Student One",
      course: "Course A",
      attendance_date: "2026-12-01",
      entry_time: "2026-12-01T08:30:00.000Z", // 02:00 PM IST
      exit_time: "2026-12-01T10:30:00.000Z", // 04:00 PM IST
      approval_status: "completed",
    },
    {
      student_id: 1,
      register_number: "TEST001",
      name: "Test Student One",
      course: "Course A",
      attendance_date: "2026-12-01",
      entry_time: "2026-12-01T11:00:00.000Z", // must be excluded
      exit_time: "2026-12-01T12:00:00.000Z",
      approval_status: "pending",
    },
    {
      student_id: 2,
      register_number: "TEST002",
      name: "Test Student Two",
      course: "Course A",
      attendance_date: "2026-12-02",
      entry_time: "2026-12-02T08:00:00.000Z", // must be excluded
      exit_time: "2026-12-02T09:00:00.000Z",
      approval_status: "rejected",
    },
  ])

  const report = buildMonthlyReportData({
    month: "2026-12",
    today: "2026-12-31",
    students: [
      {
        id: 2,
        register_number: "TEST002",
        name: "Test Student Two",
        course: "Course A",
        active: true,
        created_at: "2020-01-01T00:00:00.000Z",
      },
      {
        id: 1,
        register_number: "TEST001",
        name: "Test Student One",
        course: "Course A",
        active: true,
        created_at: "2020-01-01T00:00:00.000Z",
      },
    ],
    attendance: merged,
    events: [],
    approvedLeaves: [],
    workingDays: [1, 2, 3, 4, 5],
  })

  const workbook = createMonthlyAttendanceRegisterWorkbook(report)
  const sheet3 = readZipTextFile(workbook, "xl/worksheets/sheet3.xml")

  // Title includes selected month and year
  assert.match(sheet3, /DAILY IN-OUT REGISTER — December 2026/)
  // Date 01 has 2 sessions => merged across 4 columns (D3:G3)
  assert.match(sheet3, /<mergeCell ref="D3:G3"\/>/)
  assert.equal(readCellText(sheet3, "D3"), "01")
  assert.equal(readCellText(sheet3, "D4"), "Session 1 In-Time")
  assert.equal(readCellText(sheet3, "E4"), "Session 1 Out-Time")
  assert.equal(readCellText(sheet3, "F4"), "Session 2 In-Time")
  assert.equal(readCellText(sheet3, "G4"), "Session 2 Out-Time")

  // Date 02 has only 1 session => stays 2 columns (H3:I3)
  assert.match(sheet3, /<mergeCell ref="H3:I3"\/>/)
  assert.equal(readCellText(sheet3, "H3"), "02")
  assert.equal(readCellText(sheet3, "H4"), "In-Time")
  assert.equal(readCellText(sheet3, "I4"), "Out-Time")

  // Exactly two student rows (rows 5 and 6) — no duplicate student rows
  assert.equal(readCellText(sheet3, "A5"), "1")
  assert.equal(readCellText(sheet3, "B5"), "TEST001")
  assert.equal(readCellText(sheet3, "C5"), "Test Student One")
  assert.equal(readCellText(sheet3, "A6"), "2")
  assert.equal(readCellText(sheet3, "B6"), "TEST002")
  assert.equal(readCellText(sheet3, "C6"), "Test Student Two")
  assert.doesNotMatch(sheet3, /<row r="7"/)

  // Student 1, Date 01: both sessions preserved cleanly and separately
  assert.equal(readCellText(sheet3, "D5"), "09:00 AM")
  assert.equal(readCellText(sheet3, "E5"), "11:00 AM")
  assert.equal(readCellText(sheet3, "F5"), "02:00 PM")
  assert.equal(readCellText(sheet3, "G5"), "04:00 PM")
  // Student 1, Date 02: single session
  assert.equal(readCellText(sheet3, "H5"), "09:15 AM")
  assert.equal(readCellText(sheet3, "I5"), "12:00 PM")
  // Student 1, Date 03: no attendance -> blank
  assert.equal(readCellText(sheet3, "J5"), "")
  assert.equal(readCellText(sheet3, "K5"), "")

  // Student 2, Date 01: active session has In-Time, Out-Time blank, Session 2 blank
  assert.equal(readCellText(sheet3, "D6"), "09:30 AM")
  assert.equal(readCellText(sheet3, "E6"), "")
  assert.equal(readCellText(sheet3, "F6"), "")
  assert.equal(readCellText(sheet3, "G6"), "")
  // Student 2, Date 02: rejected request excluded -> blank
  assert.equal(readCellText(sheet3, "H6"), "")
  assert.equal(readCellText(sheet3, "I6"), "")

  // Monthly Attendance Register (Sheet 1) still counts Student 1 Date 01 as 1 present day (not 2)
  assert.equal(report.dailyRows.filter((row) => row.registerNumber === "TEST001" && row.date === "2026-12-01").length, 1)
})

test("createMonthlyInOutWorkbook exports standalone DAILY IN-OUT REGISTER and preserves distinct sessions by session_id", () => {
  const attendance = [
    {
      session_id: 101,
      session_source: "primary",
      student_id: 1,
      register_number: "TEST001",
      name: "Test Student One",
      course: "Course A",
      attendance_date: "2026-12-01",
      entry_time: "2026-12-01T03:30:00.000Z", // 09:00 AM IST
      exit_time: "2026-12-01T07:30:00.000Z", // 01:00 PM IST
      status: "completed",
    },
  ]
  const merged = mergeApprovedSecondCheckins(attendance, [
    {
      session_id: 201,
      session_source: "second",
      student_id: 1,
      register_number: "TEST001",
      name: "Test Student One",
      course: "Course A",
      attendance_date: "2026-12-01",
      entry_time: "2026-12-01T08:30:00.000Z", // 02:00 PM IST
      exit_time: "2026-12-01T10:30:00.000Z", // 04:00 PM IST
      approval_status: "completed",
    },
  ])
  const report = buildMonthlyReportData({
    month: "2026-12",
    today: "2026-12-31",
    students: [
      {
        id: 1,
        register_number: "TEST001",
        name: "Test Student One",
        course: "Course A",
        active: true,
        created_at: "2020-01-01T00:00:00.000Z",
      },
    ],
    attendance: merged,
    events: [],
    approvedLeaves: [],
    workingDays: [1, 2, 3, 4, 5],
  })

  assert.equal(report.sessions.length, 2)
  assert.equal(report.sessions[0].sessionId, 101)
  assert.equal(report.sessions[1].sessionId, 201)

  const workbook = createMonthlyInOutWorkbook(report)
  const workbookXml = readZipTextFile(workbook, "xl/workbook.xml")
  assert.deepEqual(readSheetNames(workbookXml), ["DAILY IN-OUT REGISTER"])
  assert.match(workbookXml, /DAILY IN-OUT REGISTER'!\$1:\$4/)
  const sheet1 = readZipTextFile(workbook, "xl/worksheets/sheet1.xml")
  assert.match(sheet1, /<mergeCell ref="D3:G3"\/>/)
  assert.match(sheet1, /<mergeCell ref="BN3:BO3"\/>/)
  assert.equal(readCellText(sheet1, "A3"), "S.No.")
  assert.equal(readCellText(sheet1, "B3"), "Register Number")
  assert.equal(readCellText(sheet1, "C3"), "Student Name")
  assert.equal(readCellText(sheet1, "D3"), "01")
  assert.equal(readCellText(sheet1, "D4"), "Session 1 In-Time")
  assert.equal(readCellText(sheet1, "E4"), "Session 1 Out-Time")
  assert.equal(readCellText(sheet1, "F4"), "Session 2 In-Time")
  assert.equal(readCellText(sheet1, "G4"), "Session 2 Out-Time")
  assert.equal(readCellText(sheet1, "D5"), "09:00 AM")
  assert.equal(readCellText(sheet1, "E5"), "01:00 PM")
  assert.equal(readCellText(sheet1, "F5"), "02:00 PM")
  assert.equal(readCellText(sheet1, "G5"), "04:00 PM")
  assert.equal(readCellText(sheet1, "H3"), "02")
  assert.equal(readCellText(sheet1, "H4"), "In-Time")
  assert.equal(readCellText(sheet1, "I4"), "Out-Time")
  assert.match(sheet1, /xSplit="3" ySplit="4"/)
})
