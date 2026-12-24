import assert from "node:assert/strict"

import { afterEach, test } from "node:test"

import {
  adminApi,
  ApiError,
  attendanceApi,
  calendarApi,
  promotionApi,
  reportApi,
  studentApi,
} from "./api.ts"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

test("admin login sends credentials to the same-origin endpoint and accepts a successful response", async () => {
  let requestUrl

  let requestOptions

  globalThis.fetch = async (url, options) => {
    requestUrl = url

    requestOptions = options

    return new Response(JSON.stringify({ authenticated: true }), {
      status: 200,

      headers: { "Content-Type": "application/json" },
    })
  }

  const result = await adminApi.login("staff-id", "test-password")

  assert.equal(result.authenticated, true)

  assert.equal(requestUrl, "/api/admin/login")

  assert.equal(requestOptions.method, "POST")

  assert.equal(requestOptions.credentials, "same-origin")

  assert.equal(requestOptions.headers.get("X-Requested-With"), "CSCAttendance")

  assert.deepEqual(JSON.parse(requestOptions.body), {
    username: "staff-id",

    password: "test-password",
  })
})

test("admin login preserves invalid-credential responses as authentication errors", async () => {
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: "Staff ID or password is incorrect.",

        code: "INVALID_CREDENTIALS",
      }),

      {
        status: 401,

        headers: { "Content-Type": "application/json" },
      },
    )

  await assert.rejects(
    adminApi.login("staff-id", "wrong-password"),

    (error) =>
      error instanceof ApiError &&
      error.status === 401 &&
      error.code === "INVALID_CREDENTIALS" &&
      error.message === "Staff ID or password is incorrect.",
  )
})

test("admin login preserves server errors instead of reporting a network failure", async () => {
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: "Login service is unavailable." }), {
      status: 500,

      headers: { "Content-Type": "application/json" },
    })

  await assert.rejects(
    adminApi.login("staff-id", "test-password"),

    (error) =>
      error instanceof ApiError &&
      error.status === 500 &&
      error.message === "Login service is unavailable.",
  )
})

test("admin login reports network failures separately from rejected credentials", async () => {
  globalThis.fetch = async () => {
    throw new TypeError("fetch failed")
  }

  await assert.rejects(
    adminApi.login("staff-id", "test-password"),

    (error) =>
      error instanceof ApiError &&
      error.status === 0 &&
      error.message.includes("Cannot reach the attendance API") &&
      !error.message.includes("password"),
  )
})

test("student check-out uses the same-origin authenticated route without a client-supplied timestamp", async () => {
  let requestUrl
  let requestOptions

  globalThis.fetch = async (url, options) => {
    requestUrl = url
    requestOptions = options
    return new Response(
      JSON.stringify({
        attendance: {
          id: 12,
          exitTime: "2026-10-13T13:00:00.000Z",
          status: "completed",
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )
  }

  const result = await attendanceApi.checkOut()

  assert.equal(requestUrl, "/api/attendance/check-out")
  assert.equal(requestOptions.method, "POST")
  assert.equal(requestOptions.credentials, "same-origin")
  assert.equal(requestOptions.headers.get("X-Requested-With"), "CSCAttendance")
  assert.equal(requestOptions.body, undefined)
  assert.equal(result.attendance.status, "completed")
})

test("student lookup uses the read-only same-origin endpoint with encoded register number and abort signal", async () => {
  let requestUrl
  let requestOptions
  const controller = new AbortController()

  globalThis.fetch = async (url, options) => {
    requestUrl = url
    requestOptions = options
    return new Response(
      JSON.stringify({
        student: {
          registerNumber: "REG/001",
          name: "Test Student",
          active: true,
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )
  }

  const result = await attendanceApi.lookupStudent("  REG/001  ", controller.signal)

  assert.equal(requestUrl, "/api/attendance/student?registerNumber=REG%2F001")
  assert.equal(requestOptions.credentials, "same-origin")
  assert.equal(requestOptions.headers.get("X-Requested-With"), "CSCAttendance")
  assert.equal(requestOptions.signal, controller.signal)
  assert.deepEqual(result.student, {
    registerNumber: "REG/001",
    name: "Test Student",
    active: true,
  })
})

test("student check-in sends the expected same-origin request and parses JSON", async () => {
  let requestUrl
  let requestOptions

  globalThis.fetch = async (url, options) => {
    requestUrl = url
    requestOptions = options
    return new Response(
      JSON.stringify({
        attendance: {
          id: 12,
          markedAt: "2026-10-16T08:00:00.000Z",
          exitTime: null,
          status: "entry_recorded",
        },
      }),
      { status: 201, headers: { "Content-Type": "application/json; charset=utf-8" } },
    )
  }

  const result = await attendanceApi.mark(
    "CSC1001",
    "d2c3d5d0-1000-4000-8000-000000000001",
  )

  assert.equal(requestUrl, "/api/attendance")
  assert.equal(requestOptions.method, "POST")
  assert.equal(requestOptions.credentials, "same-origin")
  assert.deepEqual(JSON.parse(requestOptions.body), {
    registerNumber: "CSC1001",
    attemptId: "d2c3d5d0-1000-4000-8000-000000000001",
  })
  assert.equal(result.attendance.status, "entry_recorded")
})

test("student register-number submission accepts a check-out response", async () => {
  let requestBody
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body)
    return new Response(
      JSON.stringify({
        attendance: {
          id: 12,
          markedAt: "2026-10-16T08:00:00.000Z",
          exitTime: "2026-10-16T12:00:00.000Z",
          status: "checked_out",
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )
  }

  const result = await attendanceApi.mark(
    "CSC1001",
    "d2c3d5d0-1000-4000-8000-000000000006",
  )

  assert.deepEqual(requestBody, {
    registerNumber: "CSC1001",
    attemptId: "d2c3d5d0-1000-4000-8000-000000000006",
  })
  assert.equal(result.attendance.status, "checked_out")
  assert.equal(result.attendance.exitTime, "2026-10-16T12:00:00.000Z")
})

test("student second check-in keeps approval pending and uses the authenticated completion route", async () => {
  const calls = []
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options })
    return new Response(
      JSON.stringify({
        attendance: {
          id: 12,
          markedAt: "2026-10-16T08:00:00.000Z",
          exitTime: null,
          status:
            url === "/api/attendance"
              ? "second_check_in_pending"
              : "second_entry_recorded",
        },
        ...(url === "/api/attendance"
          ? {
              secondCheckInRequest: {
                id: 8,
                requestedAt: "2026-10-16T08:01:00.000Z",
                status: "pending",
              },
            }
          : {}),
      }),
      {
        status: url === "/api/attendance" ? 202 : 201,
        headers: { "Content-Type": "application/json" },
      },
    )
  }

  const pending = await attendanceApi.mark(
    "CSC1001",
    "d2c3d5d0-1000-4000-8000-000000000002",
  )
  const completed = await attendanceApi.completeSecondCheckIn()

  assert.equal(pending.attendance.status, "second_check_in_pending")
  assert.equal(pending.secondCheckInRequest.status, "pending")
  assert.equal(calls[0].url, "/api/attendance")
  assert.equal(calls[1].url, "/api/attendance/second-check-in/complete")
  assert.equal(calls[1].options.method, "POST")
  assert.equal(calls[1].options.credentials, "same-origin")
  assert.equal(completed.attendance.status, "second_entry_recorded")
})

test("Admin second check-in request list and decisions use protected same-origin routes", async () => {
  const calls = []
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options })
    return new Response(
      JSON.stringify(
        url === "/api/admin/second-check-in-requests"
          ? { requests: [] }
          : { success: true, status: "approved" },
      ),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )
  }

  await attendanceApi.secondCheckInRequests()
  const result = await attendanceApi.processSecondCheckInRequest(8, "approve")

  assert.equal(calls[0].url, "/api/admin/second-check-in-requests")
  assert.equal(
    calls[1].url,
    "/api/admin/second-check-in-requests/8/approve",
  )
  assert.equal(calls[1].options.method, "POST")
  assert.equal(
    calls[1].options.headers.get("X-Requested-With"),
    "CSCAttendance",
  )
  assert.equal(result.status, "approved")
})

test("attendance API reports an empty success response instead of throwing a JSON parse error", async () => {
  globalThis.fetch = async () => new Response("", { status: 200 })

  await assert.rejects(
    attendanceApi.mark("CSC1001", "d2c3d5d0-1000-4000-8000-000000000003"),
    (error) =>
      error instanceof ApiError &&
      error.status === 502 &&
      error.code === "INVALID_API_RESPONSE" &&
      error.message.includes("empty or invalid response") &&
      !error.message.includes("Unexpected end of JSON"),
  )
})

test("attendance API reports malformed JSON with a useful service error", async () => {
  globalThis.fetch = async () =>
    new Response('{"error":', {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })

  await assert.rejects(
    attendanceApi.mark("CSC1001", "d2c3d5d0-1000-4000-8000-000000000004"),
    (error) =>
      error instanceof ApiError &&
      error.status === 502 &&
      error.code === "INVALID_API_RESPONSE" &&
      error.message.includes("empty or invalid response"),
  )
})

test("attendance API reports non-JSON server errors without exposing the response body", async () => {
  globalThis.fetch = async () =>
    new Response("<html>upstream failure</html>", {
      status: 502,
      headers: { "Content-Type": "text/html" },
    })

  await assert.rejects(
    attendanceApi.mark("CSC1001", "d2c3d5d0-1000-4000-8000-000000000005"),
    (error) =>
      error instanceof ApiError &&
      error.status === 502 &&
      error.code === "INVALID_API_RESPONSE" &&
      error.message.includes("invalid error response") &&
      !error.message.includes("<html>"),
  )
})

test("student check-in session is restored from its HttpOnly same-origin cookie", async () => {
  let requestUrl
  let requestOptions

  globalThis.fetch = async (url, options) => {
    requestUrl = url
    requestOptions = options
    return new Response(
      JSON.stringify({
        attendance: {
          id: 12,
          entryTime: "2026-10-13T08:00:00.000Z",
          exitTime: null,
          status: "present",
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )
  }

  const result = await attendanceApi.studentSession()

  assert.equal(requestUrl, "/api/attendance/session")
  assert.equal(requestOptions.credentials, "same-origin")
  assert.equal(result.attendance.status, "present")
})

test("student create and edit payloads include course and class timing", async () => {
  const bodies = []
  globalThis.fetch = async (_url, options) => {
    bodies.push(JSON.parse(options.body))
    return new Response(JSON.stringify({ student: { id: 1 } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }
  const student = {
    registerNumber: "CSC100",
    name: "Student",
    phoneNumber: "",
    address: "",
    course: "Office Automation",
    classTiming: "9:00 AM - 11:00 AM",
    active: true,
  }
  await studentApi.create(student)
  await studentApi.update(1, student)
  assert.deepEqual(bodies, [student, student])
})

test("permanent student removal uses the protected same-origin DELETE route", async () => {
  let requestUrl
  let requestOptions
  globalThis.fetch = async (url, options) => {
    requestUrl = url
    requestOptions = options
    return new Response(JSON.stringify({ deleted: true, studentId: 8 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }

  const result = await studentApi.remove(8)
  assert.equal(requestUrl, "/api/students/8")
  assert.equal(requestOptions.method, "DELETE")
  assert.equal(requestOptions.credentials, "same-origin")
  assert.equal(result.deleted, true)
})

test("calendar event create and update use persistent protected API routes", async () => {
  const requests = []
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options })
    return new Response(JSON.stringify({ event: { id: 4 } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }
  const event = {
    title: "Emergency closure",
    eventType: "emergency_leave",
    description: "",
    startDate: "2026-10-20",
    endDate: "2026-10-20",
    fullDay: true,
    startTime: null,
    endTime: null,
    affectsAttendance: true,
  }
  await calendarApi.create(event)
  await calendarApi.update(4, event)
  assert.equal(requests[0].url, "/api/admin/calendar-events")
  assert.equal(requests[0].options.method, "POST")
  assert.equal(requests[1].url, "/api/admin/calendar-events/4")
  assert.equal(requests[1].options.method, "PUT")
})

test("leave routes create, list, update, and delete scoped calendar records", async () => {
  const requests = []
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options })
    return new Response(JSON.stringify({ leaves: [], leave: { id: 7 }, deleted: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }
  const leave = {
    date: "2026-10-15",
    scope: "staff",
    leaveType: "full_day",
    reason: "Personal work",
    startTime: null,
    endTime: null,
  }
  await calendarApi.listLeaves("2026-10")
  await calendarApi.createLeave(leave)
  await calendarApi.updateLeave(7, leave)
  await calendarApi.removeLeave(7)

  assert.equal(requests[0].url, "/api/admin/leaves?month=2026-10")
  assert.equal(requests[1].options.method, "POST")
  assert.deepEqual(JSON.parse(requests[1].options.body), leave)
  assert.equal(requests[2].url, "/api/admin/leaves/7")
  assert.equal(requests[2].options.method, "PUT")
  assert.equal(requests[3].options.method, "DELETE")
  assert.ok(requests.every(({ options }) =>
    options.headers.get("X-Requested-With") === "CSCAttendance",
  ))
})

test("monthly Excel API returns a same-origin authenticated workbook response", async () => {
  let requestUrl
  let requestOptions
  globalThis.fetch = async (url, options) => {
    requestUrl = url
    requestOptions = options
    return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      },
    })
  }

  const workbook = await reportApi.monthlyAttendance("2026-10")
  assert.equal(requestUrl, "/api/admin/reports/monthly-attendance.xlsx?month=2026-10")
  assert.equal(requestOptions.credentials, "same-origin")
  assert.equal(requestOptions.headers["X-Requested-With"], "CSCAttendance")
  assert.deepEqual([...new Uint8Array(await workbook.arrayBuffer())], [0x50, 0x4b, 0x03, 0x04])
})

test("monthly register Excel API encodes the selected month and course", async () => {
  let requestUrl
  let requestOptions
  globalThis.fetch = async (url, options) => {
    requestUrl = url
    requestOptions = options
    return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      },
    })
  }

  await reportApi.monthlyRegister("2028-02", "Office Automation & Tally")
  assert.equal(
    requestUrl,
    "/api/admin/reports/monthly-register.xlsx?month=2028-02&course=Office+Automation+%26+Tally",
  )
  assert.equal(requestOptions.credentials, "same-origin")
  assert.equal(requestOptions.headers["X-Requested-With"], "CSCAttendance")
})

test("monthly In-Time / Out-Time Excel API encodes the selected month and course", async () => {
  let requestUrl
  let requestOptions
  globalThis.fetch = async (url, options) => {
    requestUrl = url
    requestOptions = options
    return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      },
    })
  }

  await reportApi.monthlyInOut("2026-12", "Office Automation & Tally")
  assert.equal(
    requestUrl,
    "/api/admin/reports/monthly-in-out.xlsx?month=2026-12&course=Office+Automation+%26+Tally",
  )
  assert.equal(requestOptions.credentials, "same-origin")
  assert.equal(requestOptions.headers["X-Requested-With"], "CSCAttendance")
})

test("daily and month-end Excel APIs request authenticated same-origin workbooks", async () => {
  const requests = []
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options })
    return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      },
    })
  }

  await reportApi.dailyAttendance("2026-10-15")
  await reportApi.monthEndAttendance("2026-10")

  assert.deepEqual(
    requests.map(({ url }) => url),
    [
      "/api/admin/reports/daily-attendance.xlsx?date=2026-10-15",
      "/api/admin/reports/month-end-attendance.xlsx?month=2026-10",
    ],
  )
  assert.ok(
    requests.every(
      ({ options }) =>
        options.credentials === "same-origin" &&
        options.headers["X-Requested-With"] === "CSCAttendance",
    ),
  )
})

test("Excel API reports a non-workbook server response instead of downloading it", async () => {
  globalThis.fetch = async () =>
    new Response("database unavailable", {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    })

  await assert.rejects(
    reportApi.dailyAttendance("2026-10-15"),
    /server did not return an Excel workbook/,
  )
})

test("Excel API surfaces database availability errors", async () => {
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: "Attendance data is temporarily unavailable. Please try again.",
        code: "DATABASE_UNAVAILABLE",
      }),
      {
        status: 503,
        headers: { "Content-Type": "application/json" },
      },
    )

  await assert.rejects(
    reportApi.monthEndAttendance("2026-10"),
    (error) =>
      error instanceof ApiError &&
      error.status === 503 &&
      error.code === "DATABASE_UNAVAILABLE" &&
      error.message.includes("temporarily unavailable"),
  )
})

test("daily dashboard API follows the selected date and sends same-origin admin requests", async () => {
  const requests = []
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options })
    return new Response(
      JSON.stringify({
        date: "2026-10-15",
        totalActiveStudents: 0,
        presentStudents: [],
        absentStudents: [],
        isEligibleWorkingDay: true,
        isFullDayClassClosure: false,
        closureTitle: null,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )
  }

  await attendanceApi.dashboard("2026-10-15")
  await attendanceApi.dashboard("2026-10-16")

  assert.deepEqual(
    requests.map(({ url }) => url),
    [
      "/api/admin/dashboard-attendance?date=2026-10-15",
      "/api/admin/dashboard-attendance?date=2026-10-16",
    ],
  )
  assert.ok(
    requests.every(
      ({ options }) =>
        options.credentials === "same-origin" &&
        options.headers.get("X-Requested-With") === "CSCAttendance",
    ),
  )
})

test("daily dashboard API preserves Admin authorization failures", async () => {
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: "Admin sign-in is required.",
        code: "UNAUTHORIZED",
      }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    )
  await assert.rejects(
    attendanceApi.dashboard("2026-10-15"),
    (error) =>
      error instanceof ApiError &&
      error.status === 401 &&
      error.code === "UNAUTHORIZED" &&
      error.message === "Admin sign-in is required.",
  )
})

test("monthly student summaries use one batch request for the selected month", async () => {
  const requests = []
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options })
    return new Response(JSON.stringify({ summaries: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }

  await studentApi.monthlySummary("2026-10")
  await studentApi.monthlySummary("2026-11")

  assert.deepEqual(
    requests.map(({ url }) => url),
    [
      "/api/admin/student-attendance-summary?month=2026-10",
      "/api/admin/student-attendance-summary?month=2026-11",
    ],
  )
  assert.ok(
    requests.every(({ options }) =>
      options.headers.get("X-Requested-With") === "CSCAttendance",
    ),
  )
})

test("daily dashboard API surfaces server errors without substituting empty data", async () => {
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: "Attendance data is temporarily unavailable.",
        code: "DATABASE_UNAVAILABLE",
      }),
      { status: 503, headers: { "Content-Type": "application/json" } },
    )
  await assert.rejects(
    attendanceApi.dashboard("2026-10-15"),
    (error) =>
      error instanceof ApiError &&
      error.status === 503 &&
      error.code === "DATABASE_UNAVAILABLE" &&
      error.message.includes("temporarily unavailable"),
  )
})

test("promotional upload sends multipart bytes without setting or exposing Cloudinary secrets", async () => {
  let requestUrl
  let requestOptions
  globalThis.fetch = async (url, options) => {
    requestUrl = url
    requestOptions = options
    return new Response(JSON.stringify({ promotion: { id: 1 } }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    })
  }
  await promotionApi.upload(new File(["fake-image"], "banner.png", { type: "image/png" }), "Banner")
  assert.equal(requestUrl, "/api/admin/promotions")
  assert.equal(requestOptions.method, "POST")
  assert.ok(requestOptions.body instanceof FormData)
  assert.equal(requestOptions.headers.has("Content-Type"), false)
  assert.equal(JSON.stringify(requestOptions).includes("CLOUDINARY_API_SECRET"), false)
})
