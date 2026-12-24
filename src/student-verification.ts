import { ApiError } from "./api.ts"
import type { VerifiedStudent } from "./api.ts"

export type StudentVerificationStatus =
  | "idle"
  | "verifying"
  | "verified"
  | "not_found"
  | "inactive"
  | "error"

export type StudentVerificationState = {
  status: StudentVerificationStatus
  registerNumber: string
  studentName: string
  message: string
}

export const INITIAL_STUDENT_VERIFICATION: StudentVerificationState = {
  status: "idle",
  registerNumber: "",
  studentName: "",
  message: "",
}

export function normalizeRegisterNumber(value: string): string {
  return value.trim().toUpperCase()
}

export function canSubmitAttendance(
  registerNumber: string,
  verification: StudentVerificationState,
  attendanceState: string,
  isRestoring: boolean,
): boolean {
  const normalized = normalizeRegisterNumber(registerNumber)
  if (!normalized || isRestoring || attendanceState === "loading") return false
  return (
    verification.status === "verified" &&
    verification.registerNumber === normalized
  )
}

function isAbortError(error: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  )
}

export function createStudentVerificationController({
  lookup,
  onStateChange,
  debounceMs = 350,
}: {
  lookup: (
    registerNumber: string,
    signal: AbortSignal,
  ) => Promise<{ student: VerifiedStudent }>
  onStateChange: (state: StudentVerificationState) => void
  debounceMs?: number
}) {
  let timer: ReturnType<typeof setTimeout> | null = null
  let activeController: AbortController | null = null
  let requestSequence = 0
  let currentRegisterNumber = ""
  let currentState: StudentVerificationState = INITIAL_STUDENT_VERIFICATION

  const emit = (next: StudentVerificationState) => {
    currentState = next
    onStateChange(next)
  }

  const cancelPending = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (activeController) {
      activeController.abort()
      activeController = null
    }
  }

  const runLookup = async (normalized: string, requestId: number) => {
    const controller = new AbortController()
    activeController = controller

    try {
      const result = await lookup(normalized, controller.signal)
      if (requestId !== requestSequence || controller.signal.aborted) return

      const student = result?.student
      if (
        !student ||
        student.active !== true ||
        typeof student.registerNumber !== "string" ||
        typeof student.name !== "string" ||
        normalizeRegisterNumber(student.registerNumber) !== normalized
      ) {
        emit({
          status: "error",
          registerNumber: normalized,
          studentName: "",
          message: "Unable to verify student right now. Please try again.",
        })
        return
      }

      emit({
        status: "verified",
        registerNumber: normalized,
        studentName: student.name.trim(),
        message: "",
      })
    } catch (error) {
      if (
        requestId !== requestSequence ||
        controller.signal.aborted ||
        isAbortError(error)
      ) {
        return
      }

      if (error instanceof ApiError && error.code === "STUDENT_NOT_FOUND") {
        emit({
          status: "not_found",
          registerNumber: normalized,
          studentName: "",
          message:
            "Register number not found. Please check your register number.",
        })
      } else if (
        error instanceof ApiError &&
        error.code === "STUDENT_INACTIVE"
      ) {
        emit({
          status: "inactive",
          registerNumber: normalized,
          studentName: "",
          message:
            error.message ||
            "This student account is inactive and cannot mark attendance. Please contact your CSC administrator.",
        })
      } else if (error instanceof ApiError && error.status === 400) {
        emit({
          status: "not_found",
          registerNumber: normalized,
          studentName: "",
          message:
            error.message ||
            "Register number not found. Please check your register number.",
        })
      } else {
        emit({
          status: "error",
          registerNumber: normalized,
          studentName: "",
          message:
            error instanceof ApiError && error.message
              ? error.message
              : "Unable to verify student right now. Please try again.",
        })
      }
    } finally {
      if (activeController === controller) {
        activeController = null
      }
    }
  }

  return {
    setRegisterNumber(rawValue: string) {
      const normalized = normalizeRegisterNumber(rawValue)
      if (
        normalized &&
        normalized === currentRegisterNumber &&
        (currentState.status === "verified" ||
          currentState.status === "verifying")
      ) {
        return
      }

      cancelPending()
      requestSequence += 1
      currentRegisterNumber = normalized

      if (!normalized) {
        emit(INITIAL_STUDENT_VERIFICATION)
        return
      }

      const requestId = requestSequence
      emit({
        status: "verifying",
        registerNumber: normalized,
        studentName: "",
        message: "Verifying student...",
      })

      timer = setTimeout(() => {
        timer = null
        void runLookup(normalized, requestId)
      }, debounceMs)
    },

    retry() {
      if (!currentRegisterNumber) return
      cancelPending()
      requestSequence += 1
      const requestId = requestSequence
      emit({
        status: "verifying",
        registerNumber: currentRegisterNumber,
        studentName: "",
        message: "Verifying student...",
      })
      void runLookup(currentRegisterNumber, requestId)
    },

    reset() {
      cancelPending()
      requestSequence += 1
      currentRegisterNumber = ""
      emit(INITIAL_STUDENT_VERIFICATION)
    },

    dispose() {
      cancelPending()
      requestSequence += 1
    },
  }
}
