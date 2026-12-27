const { verifySession } = require("./utils/auth");
const crypto = require("crypto");
const { classifyError } = require("./utils/errors");
const schoolService = require("./services/school");

// Actions that do not require login
const PUBLIC_ACTIONS = new Set([
  "registerSchool",
  "getRegistrationStatus",
  "getPublicSchoolVerifications",
  "uploadRegistrationDocument",
  "cancelRegistration",
  "schoolLogin",
  "googleSchoolLogin",
  "checkSchoolSlug",
  "verifyReferral",
  "getSecretQuestions",
  "startPasswordRecovery",
  "verifyPasswordRecoveryAnswer",
  "resetSchoolPassword",
  "getPublicWebsite"
]);

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  // Only POST requests
  if (event.httpMethod !== "POST") {
    return response(405, { success: false, error: "Method Not Allowed" });
  }

  try {
    const body = JSON.parse(event.body || "{}");
    const { action, data = {} } = body;

    if (!action) {
      return response(400, {
        success: false,
        error: "Missing action.",
        code: "MISSING_ACTION"
      });
    }

    // Verify session for protected routes
    let session = null;

    if (!PUBLIC_ACTIONS.has(action)) {
      const token = event.headers.authorization?.replace("Bearer ", "");

      session = await verifySession(token);

      if (!session) {
        return response(401, {
          success: false,
          error: "Your session has expired. Please sign in again.",
          code: "SESSION_INVALID"
        });
      }
    }

    switch (action) {

      case "registerSchool":
        return ok(await schoolService.registerSchool(data));

      case "getRegistrationStatus":
        return ok(await schoolService.getRegistrationStatus(data));

      case "getPublicSchoolVerifications":
        return ok(await schoolService.getPublicSchoolVerifications(data));

      case "uploadRegistrationDocument":
        return ok(await schoolService.uploadRegistrationDocument(data));

      case "cancelRegistration":
        return ok(await schoolService.cancelRegistration(data));

      case "checkSchoolSlug":
        return ok(await schoolService.checkSchoolSlug(data));

      case "verifyReferral":
        return ok(await schoolService.verifyReferral(data));

      case "getSecretQuestions":
        return ok(await schoolService.getSecretQuestions());

      case "schoolLogin":
        return ok(await schoolService.schoolLogin(data));

      case "googleSchoolLogin":
        return ok(await schoolService.googleSchoolLogin(data));

      case "startPasswordRecovery":
        return ok(await schoolService.startPasswordRecovery(data));

      case "verifyPasswordRecoveryAnswer":
        return ok(await schoolService.verifyPasswordRecoveryAnswer(data));

      case "resetSchoolPassword":
        return ok(await schoolService.resetSchoolPassword(data));

      case "getPublicWebsite": {
        const websiteSubscription = require("./services/websiteSubscription");
        return ok(await websiteSubscription.getPublicWebsite(data));
      }

      case "loadDashboard":
        return ok(await schoolService.loadDashboard(session));

      case "updateSchoolProfile":
        return ok(await schoolService.updateProfile(session, data));

      case "logout":
        return ok(await schoolService.logout(session));

      default:
        return response(400, {
          success: false,
          error: `Unknown action: ${action}`,
          code: "UNKNOWN_ACTION"
        });
    }

  } catch (err) {
    // Every failure gets its own machine code and a short reference id. The full
    // error (never the key/stack) is logged server-side under that id, and the
    // browser receives an honest category instead of a catch-all message.
    const requestId = crypto.randomBytes(4).toString("hex");
    const c = classifyError(err);

    if (err instanceof SyntaxError && /JSON/i.test(String(err.message))) {
      return response(400, {
        success: false,
        error: "The request could not be read. Please refresh the page and try again.",
        code: "BAD_JSON",
        requestId
      });
    }

    console.error(JSON.stringify({
      requestId,
      code: c.code,
      status: c.status,
      expected: c.expected,
      errorCode: err && err.code,
      message: String((err && err.message) || "").slice(0, 500)
    }));

    return response(c.status, {
      success: false,
      error: c.message,
      code: c.code,
      requestId
    });
  }
};

function ok(data) {
  return response(200, data);
}

function response(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  };
}
