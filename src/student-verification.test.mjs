import assert from "node:assert/strict"
import { test } from "node:test"

import { ApiError } from "./api.ts"
import {
  canSubmitAttendance,
  createStudentVerificationController,
  INITIAL_STUDENT_VERIFICATION,
} from "./student-verification.ts"

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

test("active student lookup populates student name and enables attendance submission", async () => {
  const states = []
  const calls = []
  const controller = createStudentVerificationController({
    debounceMs: 5,
    onStateChange: (state) => states.push(state),
    lookup: async (registerNumber) => {
      calls.push(registerNumber)
      return {
        student: {
          registerNumber: "REG001",
          name: "Test Student A",
          active: true,
        },
      }
    },
  })

  controller.setRegisterNumber("reg001")
  assert.equal(states.at(-1).status, "verifying")
  assert.equal(states.at(-1).studentName, "")
  assert.equal(
    canSubmitAttendance("reg001", states.at(-1), "default", false),
    false,
  )

  await new Promise((resolve) => setTimeout(resolve, 25))
  await flush()

  assert.deepEqual(calls, ["REG001"])
  assert.deepEqual(states.at(-1), {
    status: "verified",
    registerNumber: "REG001",
    studentName: "Test Student A",
    message: "",
  })
  assert.equal(
    canSubmitAttendance("reg001", states.at(-1), "default", false),
    true,
  )
  assert.equal(
    canSubmitAttendance("reg001", states.at(-1), "loading", false),
    false,
  )
  assert.equal(
    canSubmitAttendance("reg001", states.at(-1), "default", true),
    false,
  )
  controller.dispose()
})

test("invalid register number clears previous student name and blocks submission", async () => {
  let currentState = INITIAL_STUDENT_VERIFICATION
  const controller = createStudentVerificationController({
    debounceMs: 0,
    onStateChange: (state) => {
      currentState = state
    },
    lookup: async (registerNumber) => {
      if (registerNumber === "REG001") {
        return {
          student: {
            registerNumber: "REG001",
            name: "Test Student A",
            active: true,
          },
        }
      }
      throw new ApiError(
        "Register number not found.",
        404,
        "STUDENT_NOT_FOUND",
      )
    },
  })

  controller.setRegisterNumber("REG001")
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(currentState.studentName, "Test Student A")

  controller.setRegisterNumber("NOPE999")
  assert.equal(currentState.studentName, "")
  assert.equal(currentState.status, "verifying")
  assert.equal(
    canSubmitAttendance("NOPE999", currentState, "default", false),
    false,
  )

  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(currentState.status, "not_found")
  assert.equal(currentState.studentName, "")
  assert.equal(
    currentState.message,
    "Register number not found. Please check your register number.",
  )
  assert.equal(
    canSubmitAttendance("NOPE999", currentState, "default", false),
    false,
  )
  controller.dispose()
})

test("inactive student does not display name as verified and blocks submission", async () => {
  let currentState = INITIAL_STUDENT_VERIFICATION
  const controller = createStudentVerificationController({
    debounceMs: 0,
    onStateChange: (state) => {
      currentState = state
    },
    lookup: async () => {
      throw new ApiError(
        "This student account is inactive and cannot mark attendance. Please contact your CSC administrator.",
        403,
        "STUDENT_INACTIVE",
      )
    },
  })

  controller.setRegisterNumber("INACTIVE1")
  await new Promise((resolve) => setTimeout(resolve, 15))

  assert.equal(currentState.status, "inactive")
  assert.equal(currentState.studentName, "")
  assert.match(currentState.message, /inactive/i)
  assert.equal(
    canSubmitAttendance("INACTIVE1", currentState, "default", false),
    false,
  )
  controller.dispose()
})

test("empty register number resets state immediately and cancels pending lookup", async () => {
  let currentState = INITIAL_STUDENT_VERIFICATION
  let calls = 0
  const controller = createStudentVerificationController({
    debounceMs: 30,
    onStateChange: (state) => {
      currentState = state
    },
    lookup: async () => {
      calls += 1
      return {
        student: { registerNumber: "REG001", name: "Test A", active: true },
      }
    },
  })

  controller.setRegisterNumber("REG001")
  controller.setRegisterNumber("   ")

  assert.deepEqual(currentState, INITIAL_STUDENT_VERIFICATION)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(calls, 0)
  assert.equal(
    canSubmitAttendance("   ", currentState, "default", false),
    false,
  )
  controller.dispose()
})

test("network/server error blocks submission and supports retry", async () => {
  let currentState = INITIAL_STUDENT_VERIFICATION
  let attempt = 0
  const controller = createStudentVerificationController({
    debounceMs: 0,
    onStateChange: (state) => {
      currentState = state
    },
    lookup: async () => {
      attempt += 1
      if (attempt === 1) {
        throw new ApiError(
          "Cannot reach the attendance API. Check your connection and try again.",
          0,
        )
      }
      return {
        student: {
          registerNumber: "REG001",
          name: "Test Student A",
          active: true,
        },
      }
    },
  })

  controller.setRegisterNumber("REG001")
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(currentState.status, "error")
  assert.equal(currentState.studentName, "")
  assert.equal(
    canSubmitAttendance("REG001", currentState, "default", false),
    false,
  )

  controller.retry()
  await flush()
  assert.equal(currentState.status, "verified")
  assert.equal(currentState.studentName, "Test Student A")
  assert.equal(
    canSubmitAttendance("REG001", currentState, "default", false),
    true,
  )
  controller.dispose()
})

test("outdated lookup response cannot overwrite a newer register number even if abort is ignored", async () => {
  const deferreds = new Map()
  const abortedSignals = []
  let currentState = INITIAL_STUDENT_VERIFICATION

  const controller = createStudentVerificationController({
    debounceMs: 0,
    onStateChange: (state) => {
      currentState = state
    },
    lookup: (registerNumber, signal) => {
      signal.addEventListener("abort", () => abortedSignals.push(registerNumber))
      const deferred = createDeferred()
      deferreds.set(registerNumber, deferred)
      return deferred.promise
    },
  })

  controller.setRegisterNumber("REG001")
  await new Promise((resolve) => setTimeout(resolve, 10))
  controller.setRegisterNumber("REG002")
  await new Promise((resolve) => setTimeout(resolve, 10))

  assert.deepEqual(abortedSignals, ["REG001"])

  deferreds.get("REG002").resolve({
    student: { registerNumber: "REG002", name: "Test Student B", active: true },
  })
  await flush()
  assert.equal(currentState.registerNumber, "REG002")
  assert.equal(currentState.studentName, "Test Student B")

  deferreds.get("REG001").resolve({
    student: { registerNumber: "REG001", name: "Test Student A", active: true },
  })
  await flush()
  assert.equal(currentState.status, "verified")
  assert.equal(currentState.registerNumber, "REG002")
  assert.equal(currentState.studentName, "Test Student B")
  controller.dispose()
})

test("changing register number clears previously verified name immediately and never submits with stale verification", async () => {
  let currentState = INITIAL_STUDENT_VERIFICATION
  const deferredB = createDeferred()

  const controller = createStudentVerificationController({
    debounceMs: 0,
    onStateChange: (state) => {
      currentState = state
    },
    lookup: (registerNumber) => {
      if (registerNumber === "REG001") {
        return Promise.resolve({
          student: {
            registerNumber: "REG001",
            name: "Test Student A",
            active: true,
          },
        })
      }
      return deferredB.promise
    },
  })

  controller.setRegisterNumber("REG001")
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(currentState.studentName, "Test Student A")
  assert.equal(
    canSubmitAttendance("REG001", currentState, "default", false),
    true,
  )

  controller.setRegisterNumber("REG002")
  assert.equal(currentState.studentName, "")
  assert.equal(currentState.status, "verifying")
  assert.equal(
    canSubmitAttendance("REG002", currentState, "default", false),
    false,
  )

  deferredB.resolve({
    student: { registerNumber: "REG002", name: "Test Student B", active: true },
  })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(currentState.studentName, "Test Student B")
  assert.equal(
    canSubmitAttendance("REG002", currentState, "default", false),
    true,
  )
  assert.equal(
    canSubmitAttendance("REG003", currentState, "default", false),
    false,
  )
  controller.dispose()
})
