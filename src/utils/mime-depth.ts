/**
 * How many multipart containers deep a bodyStructure walk goes. Real mail nests a few levels
 * (mixed, related, alternative). A server-sent structure can nest without end, and a walk with no
 * limit would overflow the stack, so parts below this depth are ignored: the body is then read
 * from the message source, and an attachment or calendar part down there is not listed.
 */
const MAX_MIME_DEPTH = 32;

export default MAX_MIME_DEPTH;
