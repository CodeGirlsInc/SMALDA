import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response } from 'express';
// NOTE: NextFunction is used below but never imported. Add it:
// import { Request, Response, NextFunction } from 'express';

/**
 * Middleware that assigns a correlation ID to every incoming HTTP request.
 *
 * The correlation ID lets you trace a single request across logs, services,
 * and async operations. If the client (or an upstream gateway) already sent
 * an `x-request-id` header, that value is reused; otherwise a new one is
 * generated. The ID is then:
 *   1. Attached to the request object for use in controllers/services
 *   2. Echoed back to the client in the `X-Request-Id` response header
 *   3. Stored in async local storage so it's available anywhere in the
 *      call chain without passing it around manually (e.g. in a logger)
 */
// NOTE: `Injectable` is imported but the decorator is missing. Add
// @Injectable() above the class so Nest can manage it as a provider.
export class CorrelationIdMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction) {
    // Reuse the incoming x-request-id if present, otherwise generate a fresh one.
    // (generateCorrelationId is expected to validate/sanitize the incoming value.)
    const requestId = generateCorrelationId(req.headers['x-request-id']);

    // Make the ID available to downstream handlers via the request object.
    // NOTE: `requestId` isn't on Express's Request type by default, so you'll
    // need a type augmentation (declaration merging) for this to compile.
    req.requestId = requestId;

    // Return the ID to the client so they can quote it when reporting issues
    // and so it can be correlated with server-side logs.
    res.setHeader('X-Request-Id', requestId);

    // Run the rest of the request lifecycle inside an AsyncLocalStorage context.
    // Anything executed within `next()`, including async work, can read the
    // current requestId from `correlationIdStorage` without it being passed in.
    correlationIdStorage.run(requestId, () => {
      next();
    });
  }
}
