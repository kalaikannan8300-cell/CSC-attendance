import { deflateRawSync } from "node:zlib"

import { businessDate } from "./business-date.mjs"

const DAY_MS = 86_400_000
const EXCEL_EPOCH_OFFSET = 25_569

const DAILY_HEADERS = [
  "Register No.",
  "Student Name",
  "Course",
  "Date",
  "Entry Time",
  "Exit Time",
  "Status",
  "Leave Details",
]

const SUMMARY_HEADERS = [
  "Register No.",
  "Student Name",
  "Course",
  "Date",
  "Present",
  "Absent",
  "Total",
  "Attendance Status",
  "Leave Details",
]

const DAILY_EXPORT_HEADERS = [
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
]

const MONTH_END_HEADERS = [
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
]

const REGISTER_DATA_HEADERS = [
  "Register No.",
  "Student Name",
  "Course",
  "Date",
  "Present",
  "Absent",
  "Leave",
  "Total",
]

function dateString(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return String(value).slice(0, 10)
}

function dateToExcelSerial(value) {
  const date = dateString(value)
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY_MS) + EXCEL_EPOCH_OFFSET
}

export function validateReportMonth(value) {
  if (typeof value !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value))
    throw Object.assign(new Error("Month must use YYYY-MM format."), {
      status: 400,
      code: "VALIDATION_ERROR",
    })

  const year = Number(value.slice(0, 4))
  const month = Number(value.slice(5, 7))
  const end = new Date(0)
  end.setUTCHours(0, 0, 0, 0)
  end.setUTCFullYear(year, month, 0)
  if (!Number.isFinite(end.getTime()) || year < 1)
    throw Object.assign(new Error("Month must be a valid calendar month."), {
      status: 400,
      code: "VALIDATION_ERROR",
    })

  return {
    month: value,
    startDate: `${value}-01`,
    endDate: end.toISOString().slice(0, 10),
  }
}

export function validateReportDate(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value)
  ) {
    throw Object.assign(new Error("Date must use a valid YYYY-MM-DD value."), {
      status: 400,
      code: "VALIDATION_ERROR",
    })
  }

  const [year, month, day] = value.split("-").map(Number)
  const date = new Date(0)
  date.setUTCHours(0, 0, 0, 0)
  date.setUTCFullYear(year, month - 1, day)
  if (
    year < 1 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw Object.assign(new Error("Date must be a valid calendar date."), {
      status: 400,
      code: "VALIDATION_ERROR",
    })
  }
  return value
}

export function buildMonthlyReportData({
  month,
  today = businessDate(),
  students,
  attendance,
  events,
  approvedLeaves,
  workingDays,
}) {
  const { startDate, endDate } = validateReportMonth(month)
  const lastDueDate = today < endDate ? today : endDate
  const workWeek = new Set(workingDays)
  const attendanceByStudentDate = new Set()
  const dailyRows = [...attendance]
    .sort((a, b) => {
      const dateCompare = dateString(a.attendance_date).localeCompare(
        dateString(b.attendance_date),
      )
      if (dateCompare !== 0) return dateCompare
      return String(a.register_number).localeCompare(String(b.register_number))
    })
    .filter((row) => {
      const date = dateString(row.attendance_date)
      if (date < startDate || date > endDate) return false
      const key = `${row.student_id}:${date}`
      if (attendanceByStudentDate.has(key)) return false
      attendanceByStudentDate.add(key)
      return true
    })
    .map((row) => ({
      registerNumber: row.register_number,
      studentName: row.name,
      course: row.course ?? "",
      date: dateString(row.attendance_date),
      entryTime: row.entry_time,
      exitTime: row.exit_time,
      status: row.status === "present" ? "PRESENT" : "COMPLETED",
      leaveInfo: "",
    }))

  const leaveDetailsByDate = new Map()
  const leaveFieldsByDate = new Map()
  const pushLeaveDetail = (date, value) => {
    if (!leaveDetailsByDate.has(date)) leaveDetailsByDate.set(date, [])
    leaveDetailsByDate.get(date).push(value)
  }
  const addLeaveFields = (date, leave) => {
    if (!leaveFieldsByDate.has(date)) leaveFieldsByDate.set(date, [])
    leaveFieldsByDate.get(date).push(leave)
  }
  const actualDatesByStudent = new Map()
  for (const attendanceRecord of attendance) {
    const date = dateString(attendanceRecord.attendance_date)
    if (date < startDate || date > endDate) continue
    const key = String(attendanceRecord.student_id)
    if (!actualDatesByStudent.has(key)) actualDatesByStudent.set(key, new Set())
    actualDatesByStudent.get(key).add(date)
  }

  const closedDates = new Set()
  for (const event of events) {
    if (
      event.leave_scope === "staff" ||
      (!event.affects_attendance && !event.leave_scope)
    ) {
      if (event.leave_scope) {
        const date = dateString(event.start_date)
        const partial = !event.full_day
        const detail = event.full_day
          ? "Staff/Admin leave — full day"
          : `Staff/Admin leave — ${String(event.start_time).slice(0, 5)}–${String(event.end_time).slice(0, 5)} (${formatDuration(event.start_time, event.end_time)})`
        pushLeaveDetail(date, detail)
        addLeaveFields(date, {
          type: "Staff/Admin Leave (no attendance impact)",
          startTime: partial ? String(event.start_time).slice(0, 5) : "",
          endTime: partial ? String(event.end_time).slice(0, 5) : "",
          duration: partial ? formatDuration(event.start_time, event.end_time) : "",
          scope: "staff",
        })
      }
      continue
    }
    if (event.leave_scope === "class_closed" && !event.full_day) {
      const date = dateString(event.start_date)
      const startTime = String(event.start_time).slice(0, 5)
      const endTime = String(event.end_time).slice(0, 5)
      const duration = formatDuration(event.start_time, event.end_time)
      pushLeaveDetail(
        date,
        `Class closed — ${startTime}–${endTime} (${duration})`,
      )
      addLeaveFields(date, {
        type: "Class Closed — Partial Time",
        startTime,
        endTime,
        duration,
        scope: "class_closed",
      })
      continue
    }
    if (!event.full_day || !event.affects_attendance) continue
    let cursor = new Date(`${dateString(event.start_date)}T00:00:00Z`)
    const end = new Date(`${dateString(event.end_date)}T00:00:00Z`)
    while (cursor <= end) {
      const date = cursor.toISOString().slice(0, 10)
      closedDates.add(date)
      if (event.leave_scope === "class_closed" || event.affects_attendance) {
        pushLeaveDetail(date, "Class closed — full day")
        addLeaveFields(date, {
          type: "Class Closed — Full Day",
          startTime: "",
          endTime: "",
          duration: "",
          scope: "class_closed",
        })
      }
      cursor.setUTCDate(cursor.getUTCDate() + 1)
    }
  }

  const leaveDatesByStudent = new Map()
  for (const leave of approvedLeaves) {
    const key = String(leave.student_id)
    if (!leaveDatesByStudent.has(key)) leaveDatesByStudent.set(key, new Set())
    leaveDatesByStudent.get(key).add(dateString(leave.leave_date))
  }

  const summaryRows = []
  const sortedStudents = [...students].sort((a, b) =>
    String(a.register_number).localeCompare(String(b.register_number)),
  )

  for (const student of sortedStudents) {
    const studentKey = String(student.id)
    const presentDates = actualDatesByStudent.get(studentKey) ?? new Set()
    const leaveDates = leaveDatesByStudent.get(studentKey) ?? new Set()
    const enrollmentDate = businessDate(new Date(student.created_at))
    const firstDate = enrollmentDate > startDate ? enrollmentDate : startDate
    const cursor = new Date(`${firstDate}T00:00:00Z`)
    const monthEnd = new Date(`${endDate}T00:00:00Z`)

    while (cursor <= monthEnd) {
      const date = cursor.toISOString().slice(0, 10)
      const weekday = cursor.getUTCDay()
      const present = presentDates.has(date) ? 1 : 0
      const studentLeave = leaveDates.has(date)
      const classLeave = closedDates.has(date)
      const isWorkingDay = workWeek.has(weekday)
      const includeRow =
        isWorkingDay || present > 0 || studentLeave || classLeave
      if (includeRow) {
        const isDue = date <= lastDueDate
        const absent =
          isDue && isWorkingDay && !classLeave && !studentLeave &&
          student.active && present === 0
            ? 1
            : 0
        const status = present
          ? "PRESENT"
          : studentLeave || classLeave
            ? "LEAVE"
            : !isDue
              ? "UPCOMING"
              : student.active && isWorkingDay
                ? "ABSENT"
                : "—"
        const leaveInfo = [
          ...(leaveDetailsByDate.get(date) ?? []),
          ...(studentLeave ? ["Approved student leave"] : []),
        ].join("; ")
        const leaveFields = [...(leaveFieldsByDate.get(date) ?? [])]
        if (studentLeave) {
          leaveFields.push({
            type: "Approved Student Leave",
            startTime: "",
            endTime: "",
            duration: "",
            scope: "student",
          })
        }
        const classLeaveFields = leaveFields.filter(
          (leave) => leave.scope === "class_closed",
        )
        const selectedLeaveFields = classLeaveFields.length
          ? classLeaveFields
          : leaveFields
        const leaveType = [
          ...new Set(selectedLeaveFields.map((leave) => leave.type)),
        ].join("; ")
        const partialLeave = selectedLeaveFields.find(
          (leave) => leave.startTime && leave.endTime,
        )
        summaryRows.push({
          registerNumber: student.register_number,
          studentName: student.name,
          course: student.course ?? "",
          date,
          present,
          absent,
          total: present + absent,
          status,
          leaveInfo,
          entryTime: null,
          exitTime: null,
          leaveType,
          leaveStartTime: partialLeave?.startTime ?? "",
          leaveEndTime: partialLeave?.endTime ?? "",
          leaveDuration: partialLeave?.duration ?? "",
        })
      }
      cursor.setUTCDate(cursor.getUTCDate() + 1)
    }
  }

  const detailsForDate = (date) =>
    (leaveDetailsByDate.get(date) ?? []).join("; ")
  for (const row of dailyRows) {
    row.leaveInfo = detailsForDate(row.date)
    const leaveFields = leaveFieldsByDate.get(row.date) ?? []
    const classLeaveFields = leaveFields.filter(
      (leave) => leave.scope === "class_closed",
    )
    const selectedLeaveFields = classLeaveFields.length
      ? classLeaveFields
      : leaveFields
    const partialLeave = selectedLeaveFields.find(
      (leave) => leave.startTime && leave.endTime,
    )
    row.leaveType = [
      ...new Set(selectedLeaveFields.map((leave) => leave.type)),
    ].join("; ")
    row.leaveStartTime = partialLeave?.startTime ?? ""
    row.leaveEndTime = partialLeave?.endTime ?? ""
    row.leaveDuration = partialLeave?.duration ?? ""
  }

  const attendanceByKey = new Map()
  for (const row of dailyRows) {
    attendanceByKey.set(`${row.registerNumber}:${row.date}`, row)
  }
  for (const row of summaryRows) {
    const attendanceRow = attendanceByKey.get(
      `${row.registerNumber}:${row.date}`,
    )
    if (attendanceRow) {
      row.entryTime = attendanceRow.entryTime
      row.exitTime = attendanceRow.exitTime
    }
  }

  const seenSessions = new Set()
  const sessions = [...attendance]
    .filter((row) => {
      const date = dateString(row.attendance_date)
      if (date < startDate || date > endDate) return false
      const entryKey =
        row.entry_time instanceof Date
          ? row.entry_time.toISOString()
          : String(row.entry_time ?? "")
      const exitKey =
        row.exit_time instanceof Date
          ? row.exit_time.toISOString()
          : String(row.exit_time ?? "")
      const key =
        row.session_id !== undefined && row.session_id !== null
          ? `${row.session_source ?? "primary"}:${row.session_id}`
          : `${row.student_id ?? row.register_number}:${date}:${entryKey}:${exitKey}`
      if (seenSessions.has(key)) return false
      seenSessions.add(key)
      return true
    })
    .sort((a, b) => {
      const dateCompare = dateString(a.attendance_date).localeCompare(
        dateString(b.attendance_date),
      )
      if (dateCompare !== 0) return dateCompare
      const regCompare = String(a.register_number).localeCompare(
        String(b.register_number),
      )
      if (regCompare !== 0) return regCompare
      const timeA = a.entry_time ? new Date(a.entry_time).getTime() : NaN
      const timeB = b.entry_time ? new Date(b.entry_time).getTime() : NaN
      const sortA = Number.isFinite(timeA) ? timeA : Infinity
      const sortB = Number.isFinite(timeB) ? timeB : Infinity
      if (sortA !== sortB) return sortA - sortB
      const sourceA = a.session_source === "second" ? 1 : 0
      const sourceB = b.session_source === "second" ? 1 : 0
      if (sourceA !== sourceB) return sourceA - sourceB
      return Number(a.session_id ?? 0) - Number(b.session_id ?? 0)
    })
    .map((row) => ({
      sessionId: row.session_id ?? null,
      sessionSource: row.session_source ?? "primary",
      studentId: row.student_id,
      registerNumber: row.register_number,
      studentName: row.name,
      course: row.course ?? "",
      date: dateString(row.attendance_date),
      entryTime: row.entry_time ?? null,
      exitTime: row.exit_time ?? null,
      status: row.exit_time ? "COMPLETED" : "PRESENT",
    }))

  return {
    month,
    today,
    workingDays: [...workWeek],
    students: sortedStudents,
    dailyRows,
    summaryRows,
    sessions,
    hasAttendance: dailyRows.length > 0,
  }
}

export function mergeApprovedSecondCheckins(attendance, secondCheckins) {
  const approvedSessions = secondCheckins
    .filter((session) =>
      ["approved", "completed"].includes(session.approval_status),
    )
    .map((session) => ({
      session_id: session.session_id ?? session.id ?? null,
      session_source: session.session_source ?? "second",
      student_id: session.student_id,
      register_number: session.register_number,
      name: session.name,
      course: session.course,
      attendance_date: session.attendance_date,
      entry_time: session.entry_time,
      exit_time: session.exit_time,
      status: session.exit_time ? "completed" : "present",
    }))
  return [...attendance, ...approvedSessions]
}

export function buildMonthlyAttendanceRegister(report) {
  const { startDate, endDate } = validateReportMonth(report.month)
  const dayCount = Number(endDate.slice(-2))
  const workWeek = new Set(report.workingDays ?? [])
  const statusByStudentDate = new Map()

  for (const row of report.summaryRows) {
    statusByStudentDate.set(
      `${row.registerNumber}:${row.date}`,
      row.status,
    )
  }

  const students = report.students ?? [
    ...new Map(
      report.summaryRows.map((row) => [
        row.registerNumber,
        {
          register_number: row.registerNumber,
          name: row.studentName,
          course: row.course,
        },
      ]),
    ).values(),
  ]
  const roster = [...students].sort((a, b) =>
    String(a.register_number).localeCompare(String(b.register_number)),
  )
  const dailyRows = []
  const summarizedStudents = roster.map((student) => {
    const marks = []
    const registerNumber = student.register_number
    for (let day = 1; day <= dayCount; day += 1) {
      const date = `${report.month}-${String(day).padStart(2, "0")}`
      const status = statusByStudentDate.get(`${registerNumber}:${date}`)
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay()
      const mark =
        date > report.today
          ? ""
          : status === "PRESENT"
            ? "P"
            : status === "ABSENT" && date !== report.today
              ? "A"
              : status === "LEAVE" && workWeek.has(weekday)
                ? "L"
                : ""
      marks.push(mark)
      if (mark) {
        dailyRows.push({
          registerNumber,
          studentName: student.name,
          course: student.course ?? "",
          date,
          present: mark === "P" ? 1 : 0,
          absent: mark === "A" ? 1 : 0,
          leave: mark === "L" ? 1 : 0,
          total: 1,
        })
      }
    }

    const presentDays = marks.filter((mark) => mark === "P").length
    const absentDays = marks.filter((mark) => mark === "A").length
    const leaveDays = marks.filter((mark) => mark === "L").length
    const totalWorkingDays = presentDays + absentDays
    const presentPercentage =
      totalWorkingDays > 0 ? presentDays / totalWorkingDays : 0
    const absentPercentage =
      totalWorkingDays > 0 ? absentDays / totalWorkingDays : 0
    return {
      ...student,
      marks,
      presentDays,
      absentDays,
      leaveDays,
      totalWorkingDays,
      presentPercentage,
      absentPercentage,
      attendancePercentage: presentPercentage,
    }
  })

  const courseNames = [
    ...new Set(
      summarizedStudents
        .map((student) => String(student.course ?? "").trim())
        .filter(Boolean),
    ),
  ].sort((a, b) => a.localeCompare(b))

  return {
    month: report.month,
    startDate,
    endDate,
    dayCount,
    students: summarizedStudents,
    dailyRows,
    courses: courseNames,
    courseFilter: report.courseFilter ?? null,
    hasAttendance: dailyRows.some((row) => row.present > 0),
  }
}

export function buildDailyInOutRegister(report) {
  const { startDate, endDate } = validateReportMonth(report.month)
  const dayCount = Number(endDate.slice(-2))
  const sourceStudents = report.students ?? [
    ...new Map(
      (report.summaryRows ?? []).map((row) => [
        row.registerNumber,
        {
          register_number: row.registerNumber,
          name: row.studentName,
          course: row.course ?? "",
        },
      ]),
    ).values(),
  ]
  const roster = [...sourceStudents].sort((a, b) =>
    String(a.register_number).localeCompare(String(b.register_number)),
  )
  const uniqueRoster = []
  const seenRoster = new Set()
  for (const student of roster) {
    const key = String(student.register_number).toUpperCase()
    if (seenRoster.has(key)) continue
    seenRoster.add(key)
    uniqueRoster.push(student)
  }

  const rawSessions = report.sessions ?? report.dailyRows ?? []
  const sessionsByStudentDate = new Map()
  const maxSessionsByDate = new Map()

  for (const session of rawSessions) {
    const date = dateString(session.date ?? session.attendance_date)
    if (date < startDate || date > endDate) continue
    const regKey = String(
      session.registerNumber ?? session.register_number ?? "",
    ).toUpperCase()
    if (!regKey) continue
    const key = `${regKey}:${date}`
    if (!sessionsByStudentDate.has(key)) sessionsByStudentDate.set(key, [])
    sessionsByStudentDate.get(key).push({
      entryTime: session.entryTime ?? session.entry_time ?? null,
      exitTime: session.exitTime ?? session.exit_time ?? null,
      status:
        session.status ??
        (session.exitTime || session.exit_time ? "COMPLETED" : "PRESENT"),
    })
  }

  for (const [key, list] of sessionsByStudentDate.entries()) {
    list.sort((a, b) => {
      const timeA = a.entryTime ? new Date(a.entryTime).getTime() : NaN
      const timeB = b.entryTime ? new Date(b.entryTime).getTime() : NaN
      const sortA = Number.isFinite(timeA) ? timeA : Infinity
      const sortB = Number.isFinite(timeB) ? timeB : Infinity
      return sortA - sortB
    })
    const date = key.slice(key.lastIndexOf(":") + 1)
    maxSessionsByDate.set(
      date,
      Math.max(maxSessionsByDate.get(date) ?? 1, list.length),
    )
  }

  const days = Array.from({ length: dayCount }, (_, index) => {
    const dayNumber = String(index + 1).padStart(2, "0")
    const date = `${report.month}-${dayNumber}`
    return {
      dayNumber,
      date,
      sessionSlots: Math.max(1, maxSessionsByDate.get(date) ?? 1),
    }
  })

  const students = uniqueRoster.map((student, index) => {
    const regKey = String(student.register_number).toUpperCase()
    const sessionsByDate = {}
    for (const day of days) {
      const list = sessionsByStudentDate.get(`${regKey}:${day.date}`) ?? []
      if (list.length) sessionsByDate[day.date] = list
    }
    return {
      serialNumber: index + 1,
      registerNumber: student.register_number,
      name: student.name,
      course: student.course ?? "",
      sessionsByDate,
    }
  })

  const courses = [
    ...new Set(
      uniqueRoster
        .map((student) => String(student.course ?? "").trim())
        .filter(Boolean),
    ),
  ].sort((a, b) => a.localeCompare(b))

  return {
    month: report.month,
    startDate,
    endDate,
    dayCount,
    days,
    students,
    courses,
    courseFilter: report.courseFilter ?? null,
    totalTimeColumns: days.reduce((sum, day) => sum + day.sessionSlots * 2, 0),
  }
}

function formatDuration(startTime, endTime) {
  const minutes = (value) => {
    const [hours, mins] = String(value).slice(0, 5).split(":").map(Number)
    return hours * 60 + mins
  }
  const duration = minutes(endTime) - minutes(startTime)
  if (duration <= 0) return ""
  const hours = Math.floor(duration / 60)
  const remainder = duration % 60
  return [
    hours ? `${hours} hour${hours === 1 ? "" : "s"}` : "",
    remainder ? `${remainder} minute${remainder === 1 ? "" : "s"}` : "",
  ].filter(Boolean).join(" ")
}

function xmlEscape(value) {
  return String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

function columnName(index) {
  let current = index + 1
  let name = ""
  while (current > 0) {
    const remainder = (current - 1) % 26
    name = String.fromCharCode(65 + remainder) + name
    current = Math.floor((current - 1) / 26)
  }
  return name
}

function cellXml(value, rowIndex, columnIndex, dateColumns) {
  const reference = `${columnName(columnIndex)}${rowIndex + 1}`
  const style = rowIndex === 0 ? ' s="1"' : dateColumns.has(columnIndex) ? ' s="2"' : ""
  if (rowIndex > 0 && dateColumns.has(columnIndex)) {
    return `<c r="${reference}"${style}><v>${dateToExcelSerial(value)}</v></c>`
  }
  if (typeof value === "number") {
    return `<c r="${reference}"${style}><v>${value}</v></c>`
  }
  return `<c r="${reference}"${style} t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value ?? "")}</t></is></c>`
}

function worksheetXml({ headers, rows, widths, dateColumns }) {
  const allRows = [headers, ...rows]
  const sheetRows = allRows
    .map(
      (row, rowIndex) =>
        `<row r="${rowIndex + 1}">${row
          .map((value, columnIndex) =>
            cellXml(value, rowIndex, columnIndex, dateColumns),
          )
          .join("")}</row>`,
    )
    .join("")
  const columns = widths
    .map(
      (width, index) =>
        `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`,
    )
    .join("")
  const lastColumn = columnName(headers.length - 1)

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="18"/><cols>${columns}</cols><sheetData>${sheetRows}</sheetData><autoFilter ref="A1:${lastColumn}${Math.max(allRows.length, 1)}"/><pageMargins left="0.25" right="0.25" top="0.5" bottom="0.5" header="0.2" footer="0.2"/></worksheet>`
}

function registerCellXml(value, rowNumber, columnIndex, styleId = 0) {
  const reference = `${columnName(columnIndex)}${rowNumber}`
  const style = styleId ? ` s="${styleId}"` : ""
  if (value && typeof value === "object" && "formula" in value) {
    return `<c r="${reference}"${style}><f>${value.formula}</f><v>${value.cached}</v></c>`
  }
  if (value === null || value === undefined || value === "") {
    return `<c r="${reference}"${style}/>`
  }
  if (typeof value === "number") {
    return `<c r="${reference}"${style}><v>${value}</v></c>`
  }
  return `<c r="${reference}"${style} t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>`
}

function registerWorksheetXml({
  rows,
  widths,
  freezeColumns,
  freezeRows,
  filterHeaderRow,
  merges = [],
  landscape = true,
}) {
  const sheetRows = rows
    .map(({ cells, height }, rowIndex) => {
      const rowNumber = rowIndex + 1
      const rowHeight = height ? ` ht="${height}" customHeight="1"` : ""
      const cellsXml = cells
        .map(({ value, style = 0 }, columnIndex) =>
          registerCellXml(value, rowNumber, columnIndex, style),
        )
        .join("")
      return `<row r="${rowNumber}"${rowHeight}>${cellsXml}</row>`
    })
    .join("")
  const columns = widths
    .map(
      (width, index) =>
        `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`,
    )
    .join("")
  const lastColumn = columnName(widths.length - 1)
  const lastRow = Math.max(rows.length, filterHeaderRow)
  const mergeXml = merges.length
    ? `<mergeCells count="${merges.length}">${merges.map((range) => `<mergeCell ref="${range}"/>`).join("")}</mergeCells>`
    : ""
  const freezePane =
    freezeColumns || freezeRows
      ? `<pane${freezeColumns ? ` xSplit="${freezeColumns}"` : ""}${freezeRows ? ` ySplit="${freezeRows}"` : ""} topLeftCell="${columnName(freezeColumns)}${freezeRows + 1}" activePane="bottomRight" state="frozen"/><selection pane="bottomRight" activeCell="${columnName(freezeColumns)}${freezeRows + 1}" sqref="${columnName(freezeColumns)}${freezeRows + 1}"/>`
      : ""

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><pageSetUpPr fitToPage="1" autoPageBreaks="0"/></sheetPr><sheetViews><sheetView workbookViewId="0">${freezePane}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="19"/><cols>${columns}</cols><sheetData>${sheetRows}</sheetData><autoFilter ref="A${filterHeaderRow}:${lastColumn}${lastRow}"/>${mergeXml}<pageMargins left="0.25" right="0.25" top="0.4" bottom="0.4" header="0.2" footer="0.2"/><pageSetup paperSize="9" orientation="${landscape ? "landscape" : "portrait"}" fitToWidth="1" fitToHeight="0"/></worksheet>`
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let value = n
    for (let bit = 0; bit < 8; bit += 1)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[n] = value >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function zipFiles(files) {
  const localParts = []
  const centralParts = []
  let offset = 0
  const dosTime = 0
  const dosDate = 0x21

  for (const [name, content] of files) {
    const nameBytes = Buffer.from(name, "utf8")
    const source = Buffer.from(content, "utf8")
    const compressed = deflateRawSync(source)
    const checksum = crc32(source)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(source.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBytes, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(source.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBytes)
    offset += local.length + nameBytes.length + compressed.length
  }

  const centralDirectory = Buffer.concat(centralParts)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, centralDirectory, end])
}

const REGISTER_IN_OUT_STYLES = {
  title: 1,
  meta: 17,
  idHeader: 3,
  dateHeader: 14,
  inSubHeader: 15,
  outSubHeader: 16,
  leftCell: 4,
  centerCell: 5,
}

const MONTHLY_IN_OUT_STYLES = {
  title: 3,
  meta: 10,
  idHeader: 4,
  dateHeader: 7,
  inSubHeader: 8,
  outSubHeader: 9,
  leftCell: 5,
  centerCell: 6,
}

function buildDailyInOutRegisterWorksheet(report, styles = REGISTER_IN_OUT_STYLES) {
  const inOutRegister = buildDailyInOutRegister(report)
  const monthName = new Intl.DateTimeFormat("en-US", {
    month: "long",
    timeZone: "UTC",
  }).format(new Date(`${inOutRegister.month}-01T00:00:00Z`))
  const year = inOutRegister.month.slice(0, 4)
  const inOutTotalColumns = 3 + inOutRegister.totalTimeColumns
  const inOutLastColumn = columnName(inOutTotalColumns - 1)
  const inOutDateHeaderCells = [
    { value: "S.No.", style: styles.idHeader },
    { value: "Register Number", style: styles.idHeader },
    { value: "Student Name", style: styles.idHeader },
  ]
  const inOutSubHeaderCells = [
    { value: "", style: styles.idHeader },
    { value: "", style: styles.idHeader },
    { value: "", style: styles.idHeader },
  ]
  const inOutMerges = [
    `A1:${inOutLastColumn}1`,
    `A2:${inOutLastColumn}2`,
    "A3:A4",
    "B3:B4",
    "C3:C4",
  ]
  const inOutWidths = [7, 18, 28]
  let inOutColCursor = 3
  for (const day of inOutRegister.days) {
    const startCol = columnName(inOutColCursor)
    const endCol = columnName(inOutColCursor + day.sessionSlots * 2 - 1)
    inOutMerges.push(`${startCol}3:${endCol}3`)
    inOutDateHeaderCells.push({ value: day.dayNumber, style: styles.dateHeader })
    for (let pad = 1; pad < day.sessionSlots * 2; pad += 1) {
      inOutDateHeaderCells.push({ value: "", style: styles.dateHeader })
    }
    for (let slot = 1; slot <= day.sessionSlots; slot += 1) {
      inOutSubHeaderCells.push(
        {
          value: day.sessionSlots > 1 ? `Session ${slot} In-Time` : "In-Time",
          style: styles.inSubHeader,
        },
        {
          value: day.sessionSlots > 1 ? `Session ${slot} Out-Time` : "Out-Time",
          style: styles.outSubHeader,
        },
      )
      const colWidth = day.sessionSlots > 1 ? 14 : 12
      inOutWidths.push(colWidth, colWidth)
    }
    inOutColCursor += day.sessionSlots * 2
  }
  const inOutCourseLabel =
    inOutRegister.courseFilter || inOutRegister.courses.join(", ") || "All courses"
  const titleCells = Array.from({ length: inOutTotalColumns }, (_, index) => ({
    value:
      index === 0
        ? `CSC COMPUTER SOFTWARE COLLEGE - DAILY IN-OUT REGISTER — ${monthName} ${year}`
        : "",
    style: styles.title,
  }))
  const metaCells = Array.from({ length: inOutTotalColumns }, (_, index) => ({
    value:
      index === 0
        ? `Month / Year: ${monthName} ${year} | Course / Batch: ${inOutCourseLabel} | Timezone: IST (12-hour AM/PM) | Active session = In-Time shown, Out-Time blank`
        : "",
    style: styles.meta,
  }))
  const inOutRows = [
    { cells: titleCells, height: 27 },
    { cells: metaCells, height: 20 },
    { cells: inOutDateHeaderCells, height: 24 },
    { cells: inOutSubHeaderCells, height: 32 },
  ]
  for (const student of inOutRegister.students) {
    const cells = [
      { value: student.serialNumber, style: styles.centerCell },
      { value: student.registerNumber, style: styles.leftCell },
      { value: student.name, style: styles.leftCell },
    ]
    for (const day of inOutRegister.days) {
      const daySessions = student.sessionsByDate[day.date] ?? []
      for (let slot = 0; slot < day.sessionSlots; slot += 1) {
        const session = daySessions[slot]
        cells.push(
          {
            value: session ? formatIndiaTime12Hour(session.entryTime) : "",
            style: styles.centerCell,
          },
          {
            value: session ? formatIndiaTime12Hour(session.exitTime) : "",
            style: styles.centerCell,
          },
        )
      }
    }
    inOutRows.push({ cells })
  }
  return registerWorksheetXml({
    rows: inOutRows,
    widths: inOutWidths,
    freezeColumns: 3,
    freezeRows: 4,
    filterHeaderRow: 4,
    merges: inOutMerges,
  })
}

export function createMonthlyAttendanceRegisterWorkbook(report) {
  const register = buildMonthlyAttendanceRegister(report)
  const headerRow = [
    "Register Number",
    "Student Name",
    ...Array.from({ length: register.dayCount }, (_, index) =>
      String(index + 1),
    ),
    "PRESENT DAYS",
    "ABSENT DAYS",
    "LEAVE DAYS",
    "APPLICABLE WORKING DAYS",
    "PRESENT %",
    "ABSENT %",
    "ATTENDANCE %",
  ]
  const dayColumnStart = 2
  const presentColumn = dayColumnStart + register.dayCount
  const absentColumn = presentColumn + 1
  const workingDaysColumn = presentColumn + 3
  const attendancePercentColumn = presentColumn + 6
  const lastDayColumnName = columnName(dayColumnStart + register.dayCount - 1)
  const monthName = new Intl.DateTimeFormat("en-US", {
    month: "long",
    timeZone: "UTC",
  }).format(new Date(`${register.month}-01T00:00:00Z`))
  const classTimings = [
    ...new Set(
      register.students
        .map((student) => String(student.class_timing ?? "").trim())
        .filter(Boolean),
    ),
  ].sort((a, b) => a.localeCompare(b))
  const summaryStart = columnName(presentColumn)
  const summaryEnd = columnName(attendancePercentColumn)
  const dailyEnd = columnName(dayColumnStart + register.dayCount - 1)
  const groupHeader = Array.from({ length: headerRow.length }, () => ({
    value: "",
    style: 3,
  }))
  groupHeader[0] = { value: "STUDENT INFORMATION", style: 3 }
  groupHeader[dayColumnStart] = { value: "DAILY ATTENDANCE", style: 3 }
  groupHeader[presentColumn] = { value: "STUDENT TOTALS", style: 3 }
  const gridRows = [
    {
      cells: [
        {
          value: "CSC COMPUTER SOFTWARE COLLEGE - MONTHLY ATTENDANCE REGISTER",
          style: 1,
        },
      ],
      height: 27,
    },
    {
      cells: [
        { value: "Subject / Course", style: 2 },
        {
          value: `${register.courseFilter || register.courses.join(", ") || "All courses"} | Group / Batch: Not configured`,
          style: 12,
        },
      ],
    },
    {
      cells: [
        { value: "Time / Class Timing", style: 2 },
        { value: classTimings.join(", ") || "Not configured", style: 12 },
      ],
    },
    {
      cells: [
        { value: "Location", style: 2 },
        { value: "Not configured", style: 12 },
      ],
    },
    {
      cells: [
        { value: "Month / Year", style: 2 },
        { value: `${monthName} ${register.month.slice(0, 4)}`, style: 12 },
      ],
    },
    {
      cells: [
        { value: "Key", style: 2 },
        {
          value: "P = Present; A = Absent; L = Leave; blank = not applicable, pre-joining, future, or current unfinished date",
          style: 12,
        },
      ],
    },
    {
      cells: [
        { value: "Partial closures", style: 2 },
        {
          value: "Existing daily-report rules apply; partial days are not fractional. Working days = Present + Absent; leave is excluded from percentages.",
          style: 12,
        },
      ],
    },
    { cells: groupHeader, height: 22 },
    {
      cells: headerRow.map((value) => ({ value, style: 3 })),
      height: 38,
    },
  ]

  for (const [studentIndex, student] of register.students.entries()) {
    const rowNumber = studentIndex + 10
    const dateCells = student.marks.map((mark) => ({
      value: mark,
      style: mark === "P" ? 6 : mark === "A" ? 7 : mark === "L" ? 8 : 5,
    }))
    gridRows.push({
      cells: [
        { value: student.register_number, style: 4 },
        { value: student.name, style: 4 },
        ...dateCells,
        {
          value: {
            formula: `COUNTIF(C${rowNumber}:${lastDayColumnName}${rowNumber},"P")`,
            cached: student.presentDays,
          },
          style: 9,
        },
        {
          value: {
            formula: `COUNTIF(C${rowNumber}:${lastDayColumnName}${rowNumber},"A")`,
            cached: student.absentDays,
          },
          style: 9,
        },
        {
          value: {
            formula: `COUNTIF(C${rowNumber}:${lastDayColumnName}${rowNumber},"L")`,
            cached: student.leaveDays,
          },
          style: 9,
        },
        {
          value: {
            formula: `SUM(${columnName(presentColumn)}${rowNumber},${columnName(absentColumn)}${rowNumber})`,
            cached: student.totalWorkingDays,
          },
          style: 9,
        },
        {
          value: {
            formula: `IF(${columnName(workingDaysColumn)}${rowNumber}=0,0,${columnName(presentColumn)}${rowNumber}/${columnName(workingDaysColumn)}${rowNumber})`,
            cached: student.presentPercentage,
          },
          style: 10,
        },
        {
          value: {
            formula: `IF(${columnName(workingDaysColumn)}${rowNumber}=0,0,${columnName(absentColumn)}${rowNumber}/${columnName(workingDaysColumn)}${rowNumber})`,
            cached: student.absentPercentage,
          },
          style: 10,
        },
        {
          value: {
            formula: `IF(${columnName(workingDaysColumn)}${rowNumber}=0,0,${columnName(presentColumn)}${rowNumber}/${columnName(workingDaysColumn)}${rowNumber})`,
            cached: student.attendancePercentage,
          },
          style: 10,
        },
      ],
    })
  }

  const dataRows = [
    {
      cells: REGISTER_DATA_HEADERS.map((value) => ({ value, style: 3 })),
      height: 30,
    },
    ...register.dailyRows.map((row, index) => {
      const rowNumber = index + 2
      return {
        cells: [
          { value: row.registerNumber, style: 4 },
          { value: row.studentName, style: 4 },
          { value: row.course, style: 4 },
          { value: dateToExcelSerial(row.date), style: 13 },
          { value: row.present, style: 5 },
          { value: row.absent, style: 5 },
          { value: row.leave, style: 5 },
          {
            value: {
              formula: `SUM(E${rowNumber}:G${rowNumber})`,
              cached: row.total,
            },
            style: 9,
          },
        ],
      }
    }),
  ]
  const gridWidths = [
    18,
    30,
    ...Array(register.dayCount).fill(3.3),
    9,
    9,
    9,
    15,
    9,
    9,
    11,
  ]
  const gridWorksheet = registerWorksheetXml({
    rows: gridRows,
    widths: gridWidths,
    freezeColumns: 2,
    freezeRows: 9,
    filterHeaderRow: 9,
    merges: [
      `A1:${summaryEnd}1`,
      "A8:B8",
      `C8:${dailyEnd}8`,
      `${summaryStart}8:${summaryEnd}8`,
    ],
  })
  const dataWorksheet = registerWorksheetXml({
    rows: dataRows,
    widths: [20, 30, 24, 14, 12, 12, 12, 12],
    freezeColumns: 3,
    freezeRows: 1,
    filterHeaderRow: 1,
  })
  const inOutWorksheet = buildDailyInOutRegisterWorksheet(
    report,
    REGISTER_IN_OUT_STYLES,
  )
  const workbookStyles =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><fonts count="4"><font><sz val="10"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="10"/><name val="Calibri"/></font><font><b/><color rgb="FF234333"/><sz val="15"/><name val="Calibri"/></font><font><b/><color rgb="FF234333"/><sz val="10"/><name val="Calibri"/></font></fonts><fills count="9"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF315C46"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE5F2E8"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF9E6E3"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFF3D6"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFDCEBE0"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF426D57"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF4F7F5"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFD4DDD7"/></left><right style="thin"><color rgb="FFD4DDD7"/></right><top style="thin"><color rgb="FFD4DDD7"/></top><bottom style="thin"><color rgb="FFD4DDD7"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="18"><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="3" fillId="5" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="10" fontId="3" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0"/><xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="3" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="1" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="3" fillId="8" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`

  return zipFiles([
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    ],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    ],
    [
      "docProps/core.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>CSC Monthly Attendance Register ${xmlEscape(register.month)}</dc:title><dc:creator>CSC Attendance System</dc:creator></cp:coreProperties>`,
    ],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets><sheet name="Monthly Attendance Register" sheetId="1" r:id="rId1"/><sheet name="Attendance Data" sheetId="2" r:id="rId2"/><sheet name="DAILY IN-OUT REGISTER" sheetId="3" r:id="rId3"/></sheets><definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">'Monthly Attendance Register'!$1:$9</definedName><definedName name="_xlnm.Print_Titles" localSheetId="1">'Attendance Data'!$1:$1</definedName><definedName name="_xlnm.Print_Titles" localSheetId="2">'DAILY IN-OUT REGISTER'!$1:$4</definedName></definedNames><calcPr calcId="191029" fullCalcOnLoad="1" forceFullCalc="1"/></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ],
    ["xl/styles.xml", workbookStyles],
    ["xl/worksheets/sheet1.xml", gridWorksheet],
    ["xl/worksheets/sheet2.xml", dataWorksheet],
    ["xl/worksheets/sheet3.xml", inOutWorksheet],
  ])
}

export function createMonthlyAttendanceWorkbook(report) {
  const dailyData = report.dailyRows.map((row) => [
    row.registerNumber,
    row.studentName,
    row.course,
    row.date,
    formatIndiaTime(row.entryTime),
    formatIndiaTime(row.exitTime),
    row.status,
    row.leaveInfo,
  ])
  const summaryData = report.summaryRows.map((row) => [
    row.registerNumber,
    row.studentName,
    row.course,
    row.date,
    row.present,
    row.absent,
    row.total,
    row.status,
    row.leaveInfo,
  ])
  const dailySheet = worksheetXml({
    headers: DAILY_HEADERS,
    rows: dailyData,
    widths: [19, 28, 24, 14, 17, 17, 19, 44],
    dateColumns: new Set([3]),
  })
  const summarySheet = worksheetXml({
    headers: SUMMARY_HEADERS,
    rows: summaryData,
    widths: [19, 28, 24, 14, 12, 12, 12, 20, 44],
    dateColumns: new Set([3]),
  })
  const inOutSheet = buildDailyInOutRegisterWorksheet(
    report,
    MONTHLY_IN_OUT_STYLES,
  )

  return zipFiles([
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    ],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    ],
    [
      "docProps/core.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>CSC Attendance Report ${xmlEscape(report.month)}</dc:title><dc:creator>CSC Attendance System</dc:creator></cp:coreProperties>`,
    ],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><fileVersion appName="xl"/><workbookPr/><bookViews><workbookView/></bookViews><sheets><sheet name="Daily Attendance" sheetId="1" r:id="rId1"/><sheet name="Monthly Summary" sheetId="2" r:id="rId2"/><sheet name="DAILY IN-OUT REGISTER" sheetId="3" r:id="rId3"/></sheets><definedNames><definedName name="_xlnm.Print_Titles" localSheetId="2">'DAILY IN-OUT REGISTER'!$1:$4</definedName></definedNames><calcPr calcId="191029"/></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ],
    [
      "xl/styles.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><fonts count="4"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FF234333"/><sz val="15"/><name val="Calibri"/></font><font><b/><color rgb="FF234333"/><sz val="10"/><name val="Calibri"/></font></fonts><fills count="6"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF315C46"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFDCEBE0"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF426D57"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF4F7F5"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFD4DDD7"/></left><right style="thin"><color rgb="FFD4DDD7"/></right><top style="thin"><color rgb="FFD4DDD7"/></top><bottom style="thin"><color rgb="FFD4DDD7"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="11"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="1" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="3" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    ],
    ["xl/worksheets/sheet1.xml", dailySheet],
    ["xl/worksheets/sheet2.xml", summarySheet],
    ["xl/worksheets/sheet3.xml", inOutSheet],
  ])
}

function createSingleSheetAttendanceWorkbook({
  title,
  sheetName,
  headers,
  rows,
  widths,
}) {
  const worksheet = worksheetXml({
    headers,
    rows,
    widths,
    dateColumns: new Set([3]),
  })
  const escapedSheetName = xmlEscape(sheetName)
  return zipFiles([
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    ],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    ],
    [
      "docProps/core.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xmlEscape(title)}</dc:title><dc:creator>CSC Attendance System</dc:creator></cp:coreProperties>`,
    ],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><fileVersion appName="xl"/><workbookPr/><bookViews><workbookView/></bookViews><sheets><sheet name="${escapedSheetName}" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="191029"/></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ],
    [
      "xl/styles.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF315C46"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    ],
    ["xl/worksheets/sheet1.xml", worksheet],
  ])
}

export function inOutRegisterFilename(month) {
  const validated = validateReportMonth(month).month
  const year = validated.slice(0, 4)
  const monthName = new Intl.DateTimeFormat("en-US", {
    month: "long",
    timeZone: "UTC",
  }).format(new Date(`${validated}-01T00:00:00Z`))
  return `CSC_Daily_In_Out_Register_${monthName}_${year}.xlsx`
}

export function createMonthlyInOutWorkbook(report) {
  const inOutSheet = buildDailyInOutRegisterWorksheet(
    report,
    MONTHLY_IN_OUT_STYLES,
  )
  return zipFiles([
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    ],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    ],
    [
      "docProps/core.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>CSC Daily In-Out Register ${xmlEscape(report.month)}</dc:title><dc:creator>CSC Attendance System</dc:creator></cp:coreProperties>`,
    ],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><fileVersion appName="xl"/><workbookPr/><bookViews><workbookView/></bookViews><sheets><sheet name="DAILY IN-OUT REGISTER" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">'DAILY IN-OUT REGISTER'!$1:$4</definedName></definedNames><calcPr calcId="191029"/></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ],
    [
      "xl/styles.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><fonts count="4"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FF234333"/><sz val="15"/><name val="Calibri"/></font><font><b/><color rgb="FF234333"/><sz val="10"/><name val="Calibri"/></font></fonts><fills count="6"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF315C46"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFDCEBE0"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF426D57"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF4F7F5"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFD4DDD7"/></left><right style="thin"><color rgb="FFD4DDD7"/></right><top style="thin"><color rgb="FFD4DDD7"/></top><bottom style="thin"><color rgb="FFD4DDD7"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="11"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="1" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="3" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    ],
    ["xl/worksheets/sheet1.xml", inOutSheet],
  ])
}

export function createDailyAttendanceWorkbook(report, date) {
  const rows = report.summaryRows
    .filter((row) => row.date === date)
    .map((row) => [
      row.registerNumber,
      row.studentName,
      row.course,
      row.date,
      formatIndiaTime(row.entryTime),
      formatIndiaTime(row.exitTime),
      row.status,
      row.leaveType,
      row.leaveStartTime,
      row.leaveEndTime,
      row.leaveDuration,
    ])
  return createSingleSheetAttendanceWorkbook({
    title: `CSC Daily Attendance ${date}`,
    sheetName: "Daily Attendance",
    headers: DAILY_EXPORT_HEADERS,
    rows,
    widths: [19, 28, 24, 14, 17, 17, 20, 34, 18, 18, 22],
  })
}

export function createMonthEndAttendanceWorkbook(report) {
  const rows = report.summaryRows.map((row) => [
    row.registerNumber,
    row.studentName,
    row.course,
    row.date,
    row.present,
    row.absent,
    row.total,
    row.status,
    formatIndiaTime(row.entryTime),
    formatIndiaTime(row.exitTime),
    row.leaveType,
    row.leaveStartTime,
    row.leaveEndTime,
    row.leaveDuration,
  ])
  return createSingleSheetAttendanceWorkbook({
    title: `CSC Monthly Attendance ${report.month}`,
    sheetName: "Attendance Report",
    headers: MONTH_END_HEADERS,
    rows,
    widths: [19, 28, 24, 14, 12, 12, 12, 20, 17, 17, 34, 18, 18, 22],
  })
}

export function formatIndiaTime(value) {
  if (value === null || value === undefined || value === "") return ""
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ""
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(date)
}

export function formatIndiaTime12Hour(value) {
  if (value === null || value === undefined || value === "") return ""
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ""
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  })
    .format(date)
    .replace(/\u202f|\u00a0/g, " ")
    .toUpperCase()
}

export const monthlyReportHeaders = {
  daily: DAILY_HEADERS,
  summary: SUMMARY_HEADERS,
  dailyExport: DAILY_EXPORT_HEADERS,
  monthEnd: MONTH_END_HEADERS,
}
