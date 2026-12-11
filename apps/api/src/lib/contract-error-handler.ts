/**
 * Contract error handler for the MFA device-request surface.
 *
 * The approved contract (`odd/tasks/mfa-device-requests-push.md`, S5) defines
 * the error envelope of THIS surface:
 *
 *   - `400 validation_error` with a field-level `message` (the app shows it
 *     verbatim) and `details: [{ field, error }]`;
 *   - `500 internal_error` with `No se pudo procesar la solicitud.`;
 *   - `traceId` on every answer, for support correlation.
 *
 * The instance-wide handler (`lib/errors.ts`) answers `validation_error` with a
 * generic `request payload failed validation` message and `internal` for the
 * unhandled branch, because the other surfaces of the API (marbetes, bulk
 * XLSX,OTP grants) were built against that shape. Changing it globally would
 * change the answers of surfaces this work never touched, so the contract
 * envelope is scoped to the routes that declare this handler.
 */
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodError } from 'zod';
import { AppError } from './errors';

export interface ContractErrorEnvelope {
  code: string;
  message: string;
  details?: unknown;
  traceId?: string;
}

/** The message the app shows when the request could not be processed. */
export const CONTRACT_INTERNAL_MESSAGE = 'No se pudo procesar la solicitud.';

/**
 * Build the `details` array of a validation failure: the contract asks for
 * `field` and `error`; `path` and `message` stay so a reader that already
 * consumes the instance-wide shape keeps working.
 */
export function contractValidationDetails(error: ZodError): {
  field: string;
  error: string;
  path: unknown[];
  message: string;
}[] {
  return error.issues.map((issue) => ({
    field: issue.path.join('.'),
    error: issue.code,
    path: issue.path,
    message: issue.message,
  }));
}

/**
 * The route-level error handler of the device-request surface.
 *
 * It must handle every branch the instance-wide handler handles, because a
 * route-level handler REPLACES it for that route.
 */
export function deviceRequestErrorHandler(
  err: FastifyError | AppError | ZodError | Error,
  req: FastifyRequest,
  reply: FastifyReply,
): void {
  const traceId = req.id;

  if (err instanceof AppError) {
    req.log.warn({ err: { code: err.code, message: err.message }, traceId }, 'app_error');
    const envelope: ContractErrorEnvelope = { code: err.code, message: err.message, traceId };
    if (err.details !== undefined) envelope.details = err.details;
    reply.status(err.httpStatus).send(envelope);
    return;
  }

  if ('issues' in (err as ZodError) && Array.isArray((err as ZodError).issues)) {
    const zodErr = err as ZodError;
    const envelope: ContractErrorEnvelope = {
      code: 'validation_error',
      // The first issue names the field in the operator's language; the app
      // shows this sentence as-is.
      message: zodErr.issues[0]?.message ?? 'El payload de la solicitud no es válido.',
      details: contractValidationDetails(zodErr),
      traceId,
    };
    req.log.warn({ traceId }, 'validation_error');
    reply.status(400).send(envelope);
    return;
  }

  if ('validation' in (err as FastifyError) && (err as FastifyError).validation) {
    const fe = err as FastifyError;
    const envelope: ContractErrorEnvelope = {
      code: 'validation_error',
      message: fe.message,
      details: fe.validation,
      traceId,
    };
    reply.status(fe.statusCode ?? 400).send(envelope);
    return;
  }

  req.log.error({ err, traceId }, 'unhandled_error');
  const envelope: ContractErrorEnvelope = {
    code: 'internal_error',
    message: CONTRACT_INTERNAL_MESSAGE,
    traceId,
  };
  reply.status(500).send(envelope);
}
