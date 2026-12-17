/** Base class for an error that carries its own HTTP status. Throw a subclass from `lib`; the
 * app's `onError` (`src/index.ts`) turns it into `{ error: message }` with `statusCode`, so routes
 * don't catch and remap. A 4xx message is returned to the caller, so it must be a fixed code, never
 * built from user data. */
export class HttpError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
  }
}

export class ValidationError extends HttpError {
  constructor(message: string) {
    super(message, 400);
    this.name = 'ValidationError';
  }
}

export class UnauthenticatedError extends HttpError {
  constructor() {
    super('Authentication required', 401);
    this.name = 'UnauthenticatedError';
  }
}

export class ForbiddenError extends HttpError {
  constructor(message: string) {
    super(message, 403);
    this.name = 'ForbiddenError';
  }
}

export class NotFoundError extends HttpError {
  constructor(message: string) {
    super(message, 404);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends HttpError {
  constructor(message: string) {
    super(message, 409);
    this.name = 'ConflictError';
  }
}

/** For something that existed but is no longer usable (an expired invite). */
export class GoneError extends HttpError {
  constructor(message: string) {
    super(message, 410);
    this.name = 'GoneError';
  }
}
