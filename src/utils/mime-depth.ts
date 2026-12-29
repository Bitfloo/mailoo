/**
 * Bound recursive walks of multipart and embedded messages to protect the stack.
 * Deeper body, calendar and attachment parts are ignored.
 */
const MAX_MIME_DEPTH = 32;

export default MAX_MIME_DEPTH;
